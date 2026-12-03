import { describe, expect, it } from 'vitest'

import { memoryIdentityFixture } from './__tests__/identity'

describe('Memory MCP AgentRun identity', () => {
  it('uses the TokenReview subject and the controller-published Job, including workflow jobs', async () => {
    const { verify, run } = memoryIdentityFixture()
    run.status.runtimeRef.type = 'workflow'
    await expect(verify('test-projected-token')).resolves.toEqual({
      agentRun: 'memory-canary',
      agentRunUid: 'run-uid',
      namespace: 'synthesis',
      serviceAccount: 'test-runner',
      providerName: 'custom-provider',
      repository: 'proompteng/lab',
      memoryReadOnly: false,
    })
  })

  it.each([
    [
      'unauthenticated',
      401,
      ({ review }) => {
        review.authenticated = false
      },
    ],
    [
      'wrong audience',
      401,
      ({ review }) => {
        review.audiences = ['agents.proompteng.ai/auto-ontology-mcp']
      },
    ],
    [
      'out of scope namespace',
      403,
      ({ review }) => {
        review.username = 'system:serviceaccount:other:runner'
      },
    ],
    [
      'non-pod token',
      403,
      ({ review }) => {
        review.extra = {}
      },
    ],
    [
      'a replaced Pod',
      403,
      ({ pod }) => {
        pod.metadata.uid = 'replacement-pod'
      },
    ],
    [
      'an unrelated Job',
      403,
      ({ job }) => {
        job.metadata.ownerReferences = []
      },
    ],
    [
      'an unrecorded Job even with matching owner labels',
      403,
      ({ run }) => {
        run.status.runtimeRef.uid = 'unbound-job'
      },
    ],
    [
      'a replaced AgentRun',
      403,
      ({ run }) => {
        run.metadata.uid = 'replacement-run'
      },
    ],
    [
      'a terminal AgentRun',
      403,
      ({ run }) => {
        run.status.phase = 'Succeeded'
      },
    ],
    [
      'wrong provider',
      403,
      ({ agent }) => {
        agent.spec.providerRef.name = 'different-provider'
      },
    ],
    [
      'no memory projection in the Job',
      403,
      ({ job }) => {
        job.spec.template.spec.volumes = []
      },
    ],
    [
      'wrong Pod service account',
      403,
      ({ pod }) => {
        pod.spec.serviceAccountName = 'unknown-runner'
      },
    ],
  ] as [string, number, (fixture: ReturnType<typeof memoryIdentityFixture>) => void][])(
    'rejects %s',
    async (_reason, status, change) => {
      const fixture = memoryIdentityFixture()
      change(fixture)
      await expect(fixture.verify('test-projected-token')).rejects.toMatchObject({ status })
    },
  )
})
