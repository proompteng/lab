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
  type ObservedBrokerSnapshot,
} from '../../broker/alpaca/observed-snapshot'
import { freezeMaterialization } from '../../immutable-evidence'
import { yieldToEventLoop } from '../../event-loop-yield'
import { canonicalHashV1Effect, canonicalHashV1Result, sha256, sha256Effect } from '../../hash'
import { Sha256Schema, strictParseOptions } from '../../schemas'
import { withObservedStage } from '../../telemetry'
import { maximumValkeyValueLength, type ValkeyCache } from '../../valkey-cache'
import {
  decodeHistoryCoreWire,
  isBrokerSnapshotEnvelopeV2Candidate,
  isValidBrokerSnapshotEnvelopeV2,
  rehydrateObservedBrokerSnapshot,
  type RetainedBrokerHistoryCore,
} from './snapshot-materialization'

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
  const payloadKey = (kind: 'snapshot' | 'state' | 'history', hash: string) =>
    Result.map(
      canonicalHashV1Result({ accountId, sourceRevision, hash }),
      (keyHash) => `bayn:broker:${kind}:${keyHash}`,
    )

  let materializationEpoch = 0
  let retainedHistory: RetainedBrokerHistoryCore | undefined

  const readHistoryCore = (coreHash: string, epoch: number) =>
    Effect.gen(function* () {
      const key = yield* Effect.fromResult(payloadKey('history', coreHash))
      const previous =
        epoch === materializationEpoch && retainedHistory?.hash === coreHash ? retainedHistory : undefined
      let payload = yield* cache.getVersioned(key, previous?.version)
      if (payload._tag === 'Unchanged' && epoch !== materializationEpoch) {
        payload = yield* cache.getVersioned(key)
      }
      const canRetainAtStart = epoch === materializationEpoch
      if (payload._tag === 'Missing') {
        if (canRetainAtStart) retainedHistory = undefined
        return yield* observationUnavailable('Required Valkey broker history materialization is absent')
      }
      if (payload._tag === 'Unchanged') {
        if (previous === undefined || !canRetainAtStart) {
          return yield* observationUnavailable(
            'Valkey reported unchanged history materialization without a retained version',
          )
        }
        return { history: previous, reused: true as const, transferredBytes: 0 }
      }
      if (canRetainAtStart) retainedHistory = undefined
      const wire = payload.value
      const wireBytes = Buffer.byteLength(wire)
      const core = yield* decodeHistoryCoreWire(wire, coreHash)
      const entry: RetainedBrokerHistoryCore = {
        hash: coreHash,
        version: payload.version,
        wireBytes,
        core,
      }
      if (epoch === materializationEpoch && wireBytes <= maximumValkeyValueLength) {
        retainedHistory = entry
      }
      return { history: entry, reused: false as const, transferredBytes: wireBytes }
    })

  const makeStatePayloadReader = () => {
    const decode = Schema.decodeUnknownResult(Schema.fromJsonString(StateMaterialization), strictParseOptions)
    let retained:
      | {
          readonly hash: string
          readonly version: symbol
          readonly bytes: number
          readonly value: typeof StateMaterialization.Type
        }
      | undefined
    const clear = () => {
      retained = undefined
    }
    const read = (hash: string, epoch: number) =>
      Effect.gen(function* () {
        const key = yield* Effect.fromResult(payloadKey('state', hash))
        const previous = epoch === materializationEpoch && retained?.hash === hash ? retained : undefined
        let payload = yield* cache.getVersioned(key, previous?.version)
        if (payload._tag === 'Unchanged' && epoch !== materializationEpoch) {
          payload = yield* cache.getVersioned(key)
        }
        const canRetainAtStart = epoch === materializationEpoch
        if (payload._tag === 'Missing') {
          if (canRetainAtStart) clear()
          return yield* observationUnavailable('Required Valkey broker materialization is absent')
        }
        const reused = payload._tag === 'Unchanged'
        let bytes: number
        let value: typeof StateMaterialization.Type
        if (payload._tag === 'Unchanged') {
          if (previous === undefined || !canRetainAtStart)
            return yield* observationUnavailable('Valkey reported unchanged materialization without a retained version')
          bytes = previous.bytes
          value = previous.value
        } else {
          if (canRetainAtStart) clear()
          const encoded = payload.value
          bytes = Buffer.byteLength(encoded)
          const parsed = parseJsonSafely(encoded)
          if (parsed.ok && isValidStateMaterialization(parsed.value)) {
            value = parsed.value
          } else {
            const decoded = decode(encoded)
            if (Result.isFailure(decoded)) return yield* decoded.failure
            value = decoded.success
          }
          const encodedDigest = sha256(encoded)
          if (encodedDigest !== hash) {
            const contentHash = yield* Effect.fromResult(canonicalHashV1Result(value))
            if (contentHash !== hash)
              return yield* observationUnavailable('Valkey broker materialization content hash changed')
          }
          if (epoch === materializationEpoch && bytes <= maximumValkeyValueLength) {
            freezeMaterialization(value)
            if (epoch === materializationEpoch) {
              retained = { hash, version: payload.version, bytes, value }
            }
          }
        }
        yield* Metric.update(
          materializationBytes.pipe(Metric.withAttributes({ namespace: 'bayn', kind: 'state' })),
          bytes,
        )
        yield* Effect.annotateCurrentSpan({
          'bayn.broker.payload_kind': 'state',
          'bayn.broker.payload_bytes': bytes,
          'bayn.broker.payload_transferred_bytes': reused ? 0 : bytes,
          'bayn.broker.payload_decode_reused': reused,
        })
        return value
      }).pipe(
        withObservedStage('bayn.broker.observation.materialization', { dependency: 'valkey', operation: 'state' }),
      )
    return { read, clear }
  }

  const makeSnapshotPayloadReader = () => {
    const decode = Schema.decodeUnknownResult(Schema.fromJsonString(ObservedBrokerSnapshotSchema), strictParseOptions)
    let retained:
      | {
          readonly hash: string
          readonly version: symbol
          readonly bytes: number
          readonly value: ObservedBrokerSnapshot
          readonly historyCoreHash?: string
        }
      | undefined
    const clear = () => {
      retained = undefined
    }
    const read = (hash: string, epoch: number) =>
      Effect.gen(function* () {
        const key = yield* Effect.fromResult(payloadKey('snapshot', hash))
        const previous = epoch === materializationEpoch && retained?.hash === hash ? retained : undefined
        const previousHistory =
          previous?.historyCoreHash !== undefined && retainedHistory?.hash === previous.historyCoreHash
            ? retainedHistory
            : undefined

        let reused = false
        let historyReused = false
        let format: 'inline-v1' | 'split-v2' = 'inline-v1'
        let bytes = 0
        let transferredBytes = 0
        let value: ObservedBrokerSnapshot | undefined

        if (previous !== undefined && previousHistory !== undefined) {
          const historyKey = yield* Effect.fromResult(payloadKey('history', previousHistory.hash))
          const unchanged = yield* cache.existsAll([key, historyKey], [previous.version, previousHistory.version])
          if (unchanged && epoch === materializationEpoch) {
            reused = true
            historyReused = true
            format = 'split-v2'
            bytes = previous.bytes
            transferredBytes = 0
            value = previous.value
          }
        }

        if (value === undefined) {
          const currentPrevious = epoch === materializationEpoch && retained?.hash === hash ? retained : undefined
          let payload = yield* cache.getVersioned(key, currentPrevious?.version)
          if (payload._tag === 'Unchanged' && epoch !== materializationEpoch) {
            payload = yield* cache.getVersioned(key)
          }
          const canRetainAtStart = epoch === materializationEpoch
          if (payload._tag === 'Missing') {
            if (canRetainAtStart) clear()
            return yield* observationUnavailable('Required Valkey broker materialization is absent')
          }
          reused = payload._tag === 'Unchanged'

          if (payload._tag === 'Unchanged') {
            if (currentPrevious === undefined || !canRetainAtStart)
              return yield* observationUnavailable(
                'Valkey reported unchanged materialization without a retained version',
              )
            if (currentPrevious.historyCoreHash !== undefined) {
              format = 'split-v2'
              const historyCheck = yield* readHistoryCore(currentPrevious.historyCoreHash, epoch)
              historyReused = historyCheck.reused
              bytes = currentPrevious.bytes
              transferredBytes = historyCheck.transferredBytes
              value = currentPrevious.value
            } else {
              bytes = currentPrevious.bytes
              transferredBytes = 0
              value = currentPrevious.value
            }
          } else {
            if (canRetainAtStart) clear()
            const encoded = payload.value
            const envelopeBytes = Buffer.byteLength(encoded)
            const large = encoded.length >= asyncMaterializationMinChars
            const parsed = parseJsonSafely(encoded)
            if (large) yield* yieldToEventLoop

            if (parsed.ok && isBrokerSnapshotEnvelopeV2Candidate(parsed.value)) {
              format = 'split-v2'
              if (!isValidBrokerSnapshotEnvelopeV2(parsed.value)) {
                return yield* observationUnavailable('Valkey broker snapshot envelope failed schema validation')
              }
              const envelope = parsed.value
              const encodedDigest = large ? yield* sha256Effect(encoded) : sha256(encoded)
              if (encodedDigest !== hash) {
                const contentHash = large
                  ? yield* canonicalHashV1Effect(envelope)
                  : yield* Effect.fromResult(canonicalHashV1Result(envelope))
                if (contentHash !== hash)
                  return yield* observationUnavailable('Valkey broker materialization content hash changed')
              }
              const historyRead = yield* readHistoryCore(envelope.snapshot.history.coreHash, epoch)
              historyReused = historyRead.reused
              value = yield* rehydrateObservedBrokerSnapshot(envelope, historyRead.history)
              bytes = envelopeBytes + historyRead.history.wireBytes
              transferredBytes = envelopeBytes + historyRead.transferredBytes
              if (epoch === materializationEpoch && envelopeBytes <= maximumValkeyValueLength) {
                retained = {
                  hash,
                  version: payload.version,
                  bytes,
                  value,
                  historyCoreHash: envelope.snapshot.history.coreHash,
                }
              }
            } else {
              const fastValid = !parsed.ok
                ? false
                : large
                  ? yield* isValidObservedBrokerSnapshotEffect(parsed.value)
                  : isValidObservedBrokerSnapshot(parsed.value)
              if (parsed.ok && fastValid) {
                value = parsed.value as ObservedBrokerSnapshot
              } else {
                const decoded = decode(encoded)
                if (Result.isFailure(decoded)) return yield* decoded.failure
                value = decoded.success
              }
              if (large) yield* yieldToEventLoop
              const encodedDigest = large ? yield* sha256Effect(encoded) : sha256(encoded)
              if (encodedDigest !== hash) {
                const contentHash = large
                  ? yield* canonicalHashV1Effect(value)
                  : yield* Effect.fromResult(canonicalHashV1Result(value))
                if (contentHash !== hash)
                  return yield* observationUnavailable('Valkey broker materialization content hash changed')
              }
              bytes = envelopeBytes
              transferredBytes = envelopeBytes
              if (epoch === materializationEpoch && bytes <= maximumValkeyValueLength) {
                if (large) {
                  yield* yieldToEventLoop
                  yield* freezeVerifiedBrokerObservationEffect(value)
                } else {
                  freezeVerifiedBrokerObservation(value)
                }
                if (epoch === materializationEpoch) {
                  retained = { hash, version: payload.version, bytes, value }
                }
              }
            }
            reused = false
          }
        }
        yield* Metric.update(
          materializationBytes.pipe(Metric.withAttributes({ namespace: 'bayn', kind: 'snapshot' })),
          bytes,
        )
        yield* Effect.annotateCurrentSpan({
          'bayn.broker.payload_kind': 'snapshot',
          'bayn.broker.payload_format': format,
          'bayn.broker.payload_bytes': bytes,
          'bayn.broker.payload_transferred_bytes': transferredBytes,
          'bayn.broker.payload_decode_reused': reused,
          'bayn.broker.payload_history_reused': historyReused,
        })
        return value
      }).pipe(
        withObservedStage('bayn.broker.observation.materialization', { dependency: 'valkey', operation: 'snapshot' }),
      )
    return { read, clear }
  }

  const snapshotPayload = makeSnapshotPayloadReader()
  const statePayload = makeStatePayloadReader()

  return {
    payloadKey,
    currentEpoch: () => materializationEpoch,
    advanceAndClear: () => {
      // A read that started before invalidation cannot repopulate any slot.
      // Content-addressed retainedHistory stays warm across invalidate(): it is keyed
      // by immutable coreHash and still verified via Valkey tracking + EXISTS.
      materializationEpoch++
      snapshotPayload.clear()
      statePayload.clear()
    },
    snapshotPayload,
    statePayload,
  }
}

export type BrokerPayloadCache = ReturnType<typeof makeBrokerPayloadCache>
