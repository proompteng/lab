import { Effect, Metric, Result, Schema } from 'effect'

import {
  ObservedBrokerSnapshotSchema,
  ObservedBrokerStateSchema,
  freezeVerifiedBrokerObservation,
  freezeVerifiedBrokerObservationEffect,
  isValidObservedBrokerSnapshot,
  isValidObservedBrokerSnapshotEffect,
  isValidObservedBrokerState,
  observationUnavailable,
} from '../../broker/alpaca/observed-snapshot'
import { freezeMaterialization, freezeMaterializationEffect } from '../../immutable-evidence'
import { yieldToEventLoop } from '../../event-loop-yield'
import { canonicalHashV1Effect, canonicalHashV1Result, sha256, sha256Effect } from '../../hash'
import { Sha256Schema, strictParseOptions } from '../../schemas'
import { withObservedStage } from '../../telemetry'
import { maximumValkeyValueLength, type ValkeyCache } from '../../valkey-cache'

const asyncMaterializationMinChars = 65_536

const materializationBytes = Metric.histogram('bayn_broker_materialization_bytes', {
  boundaries: [4096, 16384, 65536, 262144, 1048576, 4194304, maximumValkeyValueLength],
})

const StateMaterialization = Schema.Struct({ snapshotHash: Sha256Schema, state: ObservedBrokerStateSchema })
const stateHashPattern = /^[a-f0-9]{64}$/

const isValidStateMaterialization = (value: unknown): value is typeof StateMaterialization.Type => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  let keys = 0
  for (const key in value) {
    if (Object.hasOwn(value, key)) keys++
  }
  if (keys !== 2 || !Object.hasOwn(value, 'snapshotHash') || !Object.hasOwn(value, 'state')) return false
  const snapshotHash: unknown = Reflect.get(value, 'snapshotHash')
  const state: unknown = Reflect.get(value, 'state')
  return typeof snapshotHash === 'string' && stateHashPattern.test(snapshotHash) && isValidObservedBrokerState(state)
}

const parseJsonSafely = (raw: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    return { ok: false }
  }
}

export const makeBrokerPayloadCache = (accountId: string, sourceRevision: string, cache: ValkeyCache['Service']) => {
  const payloadKey = (kind: 'snapshot' | 'state', hash: string) =>
    Result.map(
      canonicalHashV1Result({ accountId, sourceRevision, hash }),
      (keyHash) => `bayn:broker:${kind}:${keyHash}`,
    )

  let materializationEpoch = 0

  const makePayloadReader = <A>(
    kind: 'snapshot' | 'state',
    schema: Schema.Codec<A, unknown>,
    fastValidate: (value: unknown) => value is A,
    freeze: (value: A) => void = freezeMaterialization,
    fastValidateEffect?: (value: unknown) => Effect.Effect<boolean>,
    freezeEffect: (value: A) => Effect.Effect<void> = freezeMaterializationEffect,
  ) => {
    const decode = Schema.decodeUnknownResult(Schema.fromJsonString(schema), strictParseOptions)
    // One slot per payload reader, scoped to this store's expected account and source revision.
    let retained:
      | { readonly hash: string; readonly version: symbol; readonly bytes: number; readonly value: A }
      | undefined
    const clear = () => {
      retained = undefined
    }
    const read = (hash: string, epoch: number) =>
      Effect.gen(function* () {
        const key = yield* Effect.fromResult(payloadKey(kind, hash))
        const previous = epoch === materializationEpoch && retained?.hash === hash ? retained : undefined
        let payload = yield* cache.getVersioned(key, previous?.version)
        if (payload._tag === 'Unchanged' && epoch !== materializationEpoch) {
          // The local invalidation raced the presence check. Reverify the bytes without refilling the slot.
          payload = yield* cache.getVersioned(key)
        }
        const canRetainAtStart = epoch === materializationEpoch
        if (payload._tag === 'Missing') {
          if (canRetainAtStart) clear()
          return yield* observationUnavailable('Required Valkey broker materialization is absent')
        }
        const reused = payload._tag === 'Unchanged'
        let bytes: number
        let value: A
        if (payload._tag === 'Unchanged') {
          if (previous === undefined || !canRetainAtStart)
            return yield* observationUnavailable('Valkey reported unchanged materialization without a retained version')
          bytes = previous.bytes
          value = previous.value
        } else {
          if (canRetainAtStart) clear()
          const encoded = payload.value
          bytes = Buffer.byteLength(encoded)
          const large = encoded.length >= asyncMaterializationMinChars
          const parsed = parseJsonSafely(encoded)
          if (large) yield* yieldToEventLoop
          const fastValid = !parsed.ok
            ? false
            : large && fastValidateEffect !== undefined
              ? yield* fastValidateEffect(parsed.value)
              : fastValidate(parsed.value)
          if (parsed.ok && fastValid) {
            value = parsed.value as A
          } else {
            const decoded = decode(encoded)
            if (Result.isFailure(decoded)) return yield* decoded.failure
            value = decoded.success
          }
          // When publish() stored canonical JSON, sha256(encoded) equals the PostgreSQL-fenced
          // canonical hash directly. Non-canonical JSON falls through to full canonical hashing.
          if (large) yield* yieldToEventLoop
          const encodedDigest = large ? yield* sha256Effect(encoded) : sha256(encoded)
          if (encodedDigest !== hash) {
            const contentHash = large
              ? yield* canonicalHashV1Effect(value)
              : yield* Effect.fromResult(canonicalHashV1Result(value))
            if (contentHash !== hash)
              return yield* observationUnavailable('Valkey broker materialization content hash changed')
          }
          if (epoch === materializationEpoch && bytes <= maximumValkeyValueLength) {
            if (large) {
              yield* yieldToEventLoop
              yield* freezeEffect(value)
            } else {
              freeze(value)
            }
            if (epoch === materializationEpoch) {
              retained = { hash, version: payload.version, bytes, value }
            }
          }
        }
        yield* Metric.update(materializationBytes.pipe(Metric.withAttributes({ namespace: 'bayn', kind })), bytes)
        yield* Effect.annotateCurrentSpan({
          'bayn.broker.payload_kind': kind,
          'bayn.broker.payload_bytes': bytes,
          'bayn.broker.payload_transferred_bytes': reused ? 0 : bytes,
          'bayn.broker.payload_decode_reused': reused,
        })
        return value
      }).pipe(withObservedStage('bayn.broker.observation.materialization', { dependency: 'valkey', operation: kind }))
    return { read, clear }
  }

  const snapshotPayload = makePayloadReader(
    'snapshot',
    ObservedBrokerSnapshotSchema,
    isValidObservedBrokerSnapshot,
    freezeVerifiedBrokerObservation,
    isValidObservedBrokerSnapshotEffect,
    freezeVerifiedBrokerObservationEffect,
  )
  const statePayload = makePayloadReader('state', StateMaterialization, isValidStateMaterialization)

  return {
    payloadKey,
    currentEpoch: () => materializationEpoch,
    advanceAndClear: () => {
      // A read that started before invalidation cannot repopulate either slot.
      materializationEpoch++
      snapshotPayload.clear()
      statePayload.clear()
    },
    snapshotPayload,
    statePayload,
  }
}

export type BrokerPayloadCache = ReturnType<typeof makeBrokerPayloadCache>
