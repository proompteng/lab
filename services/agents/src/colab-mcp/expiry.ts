import { once } from 'node:events'

import { z } from 'zod'

import { type KubernetesClient, RESOURCE_MAP } from '../server/kube-types'
import type { ColabIdentity } from './identity'
import { recordColabRuntimeReaped } from '../server/metrics'
import { asString, readNested } from '../server/primitives'
import { COLAB_DISCOVERY_TIMEOUT_MS } from './config'
import { ColabError } from './errors'
import { colabCaller, ownerPrefix, runtimeOwnerPrefix } from './policy'
import { type ColabUpstream, toolPayload } from './upstream'

const MAX_RUNTIME_AGE_MS = 24 * 60 * 60 * 1000
const leaseName = /^runtimes\/run-[a-f0-9]{12}-bayn-exp-(\d{10})-[a-f0-9]{16}$/
const runtime = z.object({
  name: z.string().startsWith('runtimes/'),
  createTime: z.unknown().optional(),
  create_time: z.unknown().optional(),
})
const createdAt = z.iso.datetime({ offset: true })
const runtimeList = z.strictObject({
  runtimes: z.array(runtime).optional(),
  nextPageToken: z.string().optional(),
  next_page_token: z.string().optional(),
  unreachable: z.array(z.string()).optional(),
})

type OwnerReason = 'owner_terminal' | 'owner_missing' | null
type RuntimePolicy = {
  firstSeen: Map<string, number>
  checkOwner: (prefix: string) => Promise<OwnerReason>
}

const maxAgeReached = (entry: z.infer<typeof runtime>, firstSeen: Map<string, number>, now: number) => {
  const created = createdAt.safeParse(entry.createTime ?? entry.create_time)
  const timestamp = created.success ? Date.parse(created.data) : NaN
  const since = timestamp <= now ? timestamp : (firstSeen.get(entry.name) ?? now)
  firstSeen.set(entry.name, since)
  return now - since >= MAX_RUNTIME_AGE_MS
}

// With no owner policy, preserve the original opt-in Bayn lease sweep.
export async function expireBaynColabLeases(
  upstream: ColabUpstream,
  signal: AbortSignal,
  now = Date.now(),
  policy?: RuntimePolicy,
): Promise<number> {
  const token = await upstream.getToken()
  const context = { signal }
  const result = await upstream.callTool('list_runtimes', {}, token, context, COLAB_DISCOVERY_TIMEOUT_MS)
  const parsed = runtimeList.safeParse(toolPayload(result))
  if (result.isError || !parsed.success) throw new ColabError('colab_lease_list_invalid', 'Cannot verify runtime list.')
  const { runtimes = [], nextPageToken, next_page_token, unreachable = [] } = parsed.data
  if (nextPageToken || next_page_token || unreachable.length) {
    throw new ColabError('colab_lease_list_incomplete', 'Cannot verify a fully enumerated runtime list.')
  }

  const listed = new Map(runtimes.map((runtime) => [runtime.name, runtime]))
  if (policy) {
    for (const name of policy.firstSeen.keys()) if (!listed.has(name)) policy.firstSeen.delete(name)
  }
  const checked = new Map<string, OwnerReason>()
  let lookupFailed = false
  let expired = 0
  for (const [name, entry] of listed) {
    const prefix = runtimeOwnerPrefix(name)
    if (!prefix) continue
    const match = leaseName.exec(name)
    let reason: OwnerReason | 'bayn_expired' | 'max_age'
    if (match && Number(match[1]) * 1000 <= now) reason = 'bayn_expired'
    else if (!policy) continue
    else if (maxAgeReached(entry, policy.firstSeen, now)) reason = 'max_age'
    else {
      if (!checked.has(prefix)) {
        // A failed GET is not a missing owner. Keep sweeping independent leases.
        try {
          checked.set(prefix, await policy.checkOwner(prefix))
        } catch {
          checked.set(prefix, null)
          lookupFailed = true
        }
      }
      reason = checked.get(prefix) ?? null
    }
    if (!reason) continue
    signal.throwIfAborted()
    const deleted = await upstream.callTool(
      'delete_runtime',
      { name, allowMissing: true },
      token,
      context,
      COLAB_DISCOVERY_TIMEOUT_MS,
    )
    if (deleted.isError)
      throw new ColabError('colab_lease_delete_failed', 'Colab did not confirm expired lease deletion.')
    policy?.firstSeen.delete(name)
    recordColabRuntimeReaped(reason)
    expired++
  }
  if (lookupFailed) throw new Error('Cannot verify one or more Colab runtime owners.')
  return expired
}

export const createColabRuntimeReaper = (upstream: ColabUpstream, kube: Pick<KubernetesClient, 'get'>) => {
  // Gateway RBAC permits individual GETs, not listing all AgentRuns. An unknown
  // prefix after restart must wait for a verified request or the age limit.
  const owners = new Map<string, { identity: ColabIdentity; seenAt: number }>()
  const firstSeen = new Map<string, number>()
  const checkOwner = async (prefix: string): Promise<OwnerReason> => {
    const owner = owners.get(prefix)
    if (!owner) return null
    const identity = owner.identity
    const pod = 'podUid' in identity
    const kind = pod ? 'pod' : RESOURCE_MAP.AgentRun
    const name = pod ? identity.podName : identity.agentRun
    const expectedUid = pod ? identity.podUid : identity.agentRunUid
    const deadline = AbortSignal.timeout(COLAB_DISCOVERY_TIMEOUT_MS)
    const run = await Promise.race([
      kube.get(kind, name, identity.namespace),
      once(deadline, 'abort').then(() => {
        throw deadline.reason
      }),
    ])
    if (run === null) return 'owner_missing'
    const uid = asString(readNested(run, ['metadata', 'uid']))
    if (!uid) throw new Error('AgentRun UID is unavailable.')
    if (uid !== expectedUid) return 'owner_missing'
    const phase = readNested(run, ['status', 'phase'])
    if (pod && readNested(run, ['metadata', 'deletionTimestamp'])) return 'owner_terminal'
    return phase === 'Succeeded' || phase === 'Failed' || phase === 'Cancelled' ? 'owner_terminal' : null
  }
  return {
    rememberOwner: (identity: ColabIdentity, seenAt = Date.now()) => {
      owners.set(ownerPrefix(colabCaller(identity)), { identity, seenAt })
    },
    sweep: (signal: AbortSignal, now = Date.now()) => {
      for (const [prefix, owner] of owners) if (now - owner.seenAt > MAX_RUNTIME_AGE_MS) owners.delete(prefix)
      return expireBaynColabLeases(upstream, signal, now, { firstSeen, checkOwner })
    },
  }
}
