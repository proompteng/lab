import { z } from 'zod'

import { ColabError } from './errors'
import { type ColabUpstream, toolPayload } from './upstream'

const leaseName = /^runtimes\/run-[a-f0-9]{12}-bayn-exp-(\d{10})-[a-f0-9]{16}$/
const runtimeList = z.strictObject({
  runtimes: z.array(z.object({ name: z.string().startsWith('runtimes/') })).optional(),
  nextPageToken: z.string().optional(),
  next_page_token: z.string().optional(),
  unreachable: z.array(z.string()).optional(),
})

/** Reclaim only opted-in, gateway-scoped leases, including those left by a killed AgentRun. */
export async function expireBaynColabLeases(
  upstream: ColabUpstream,
  signal: AbortSignal,
  now = Date.now(),
): Promise<number> {
  const token = await upstream.getToken()
  const context = { signal }
  const result = await upstream.callTool('list_runtimes', {}, token, context, 10_000)
  const parsed = runtimeList.safeParse(toolPayload(result))
  if (result.isError || !parsed.success) throw new ColabError('colab_lease_list_invalid', 'Cannot verify runtime list.')
  const { runtimes = [], nextPageToken, next_page_token, unreachable = [] } = parsed.data
  if (nextPageToken || next_page_token || unreachable.length) {
    throw new ColabError('colab_lease_list_incomplete', 'Cannot verify a fully enumerated runtime list.')
  }

  let expired = 0
  for (const { name } of runtimes) {
    const match = leaseName.exec(name)
    if (!match || Number(match[1]) * 1000 > now) continue
    const deleted = await upstream.callTool('delete_runtime', { name, allowMissing: true }, token, context, 10_000)
    if (deleted.isError)
      throw new ColabError('colab_lease_delete_failed', 'Colab did not confirm expired lease deletion.')
    expired++
  }
  return expired
}
