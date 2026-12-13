import { createEndpointHandler } from '@restatedev/restate-sdk/fetch'
import { makeApprovalServices } from '../approval-server'

const apiBaseUrl = process.env.FROUSSARD_TEST_GITHUB_URL ?? ''
if (new URL(apiBaseUrl).hostname !== '127.0.0.1') throw new Error('Integration GitHub must be local')
const rawCoalesceMs = process.env.FROUSSARD_TEST_COALESCE_MS?.trim()
const coalesceDelayMs = rawCoalesceMs ? Number(rawCoalesceMs) : 1_500
const handler = createEndpointHandler({
  services: makeApprovalServices(
    {
      github: { token: 'test-token', ackReaction: '+1', apiBaseUrl, userAgent: 'froussard-test' },
      webhookSecret: 'test-webhook-secret',
      coalesceDelayMs,
    },
    apiBaseUrl + '/v1/chat/completions',
  ),
})
const server = Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.FROUSSARD_TEST_PORT ?? 0), fetch: handler })
process.stdout.write(`${JSON.stringify({ port: server.port })}\n`)
