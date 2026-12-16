import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createGitHubCiVerifier } from './ci-verifier'
import {
  buildKargoRetryPromotionManifest,
  createKubernetesDeliveryBackend,
  projectArgoApplication,
  projectKargoFreight,
  projectKargoPromotion,
  projectKargoStage,
} from './k8s-delivery'

const COMMIT_A = 'fd0af94f8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d'
const COMMIT_B = '11baccaa89904d65d99c550e940ea1ae9c12e224'

describe('GitHub CI release verifier', () => {
  let server: Server
  let baseUrl: URL
  let scenario: 'passing' | 'draft' | 'changes_requested' | 'ci_failed' | 'superseded' | 'outage' = 'passing'

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (scenario === 'outage') {
        res.writeHead(503).end('unavailable')
        return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const sendJson = (value: unknown) =>
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
      if (url.pathname === '/repos/proompteng/lab/git/ref/heads/main') {
        sendJson({ object: { sha: scenario === 'superseded' ? COMMIT_B : COMMIT_A } })
        return
      }
      if (url.pathname === `/repos/proompteng/lab/compare/${COMMIT_A}...main`) {
        sendJson({ status: scenario === 'superseded' ? 'ahead' : 'identical' })
        return
      }
      if (url.pathname === `/repos/proompteng/lab/commits/${COMMIT_A}/pulls`) {
        sendJson([
          {
            number: 17223,
            title: 'feat(saigak): add bounded fair scheduling',
            merged_at: '2026-12-14T01:14:42Z',
            merge_commit_sha: COMMIT_A,
            draft: scenario === 'draft',
            base: { ref: 'main' },
          },
        ])
        return
      }
      if (url.pathname === '/repos/proompteng/lab/pulls/17223/reviews') {
        sendJson([
          {
            user: { login: 'gregkonush' },
            state: scenario === 'changes_requested' ? 'CHANGES_REQUESTED' : 'APPROVED',
          },
        ])
        return
      }
      if (url.pathname === `/repos/proompteng/lab/commits/${COMMIT_A}/check-runs`) {
        sendJson({
          check_runs: [
            {
              id: 101,
              name: 'CI / saigak',
              status: 'completed',
              conclusion: scenario === 'ci_failed' ? 'failure' : 'success',
            },
          ],
        })
        return
      }
      res.writeHead(404).end('not found')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as AddressInfo
    baseUrl = new URL(`http://127.0.0.1:${addr.port}`)
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('verifies reviewed merged commits with passing required CI and fails closed on draft, unapproved, failed CI, superseded head, or outages', async () => {
    const verifier = createGitHubCiVerifier({ apiBaseUrl: baseUrl })

    scenario = 'passing'
    const pass = await verifier.verifyCommitEligibility(
      {
        repository: 'proompteng/lab',
        sourceCommit: COMMIT_A,
        targetBranch: 'main',
        requiredChecks: ['CI / saigak'],
      },
      AbortSignal.timeout(5_000),
    )
    expect(pass.verified).toBe(true)
    expect(pass.mergedPr?.number).toBe(17223)
    expect(pass.mergedPr?.reviewState).toBe('approved')

    scenario = 'draft'
    const draft = await verifier.verifyCommitEligibility(
      { repository: 'proompteng/lab', sourceCommit: COMMIT_A, targetBranch: 'main' },
      AbortSignal.timeout(5_000),
    )
    expect(draft.verified).toBe(false)
    expect(draft.blockers.some((b) => b.code === 'unmerged_or_unreviewed_commit')).toBe(true)

    scenario = 'changes_requested'
    const unapproved = await verifier.verifyCommitEligibility(
      { repository: 'proompteng/lab', sourceCommit: COMMIT_A, targetBranch: 'main' },
      AbortSignal.timeout(5_000),
    )
    expect(unapproved.verified).toBe(false)
    expect(unapproved.blockers.some((b) => b.code === 'pr_not_reviewed')).toBe(true)

    scenario = 'ci_failed'
    const ciFailed = await verifier.verifyCommitEligibility(
      { repository: 'proompteng/lab', sourceCommit: COMMIT_A, targetBranch: 'main', requiredChecks: ['CI / saigak'] },
      AbortSignal.timeout(5_000),
    )
    expect(ciFailed.verified).toBe(false)
    expect(ciFailed.blockers.some((b) => b.code === 'ci_checks_failed')).toBe(true)

    scenario = 'superseded'
    const superseded = await verifier.verifyCommitEligibility(
      { repository: 'proompteng/lab', sourceCommit: COMMIT_A, targetBranch: 'main' },
      AbortSignal.timeout(5_000),
    )
    expect(superseded.verified).toBe(false)
    expect(superseded.superseded).toBe(true)
    expect(superseded.blockers.some((b) => b.code === 'superseded_revision')).toBe(true)

    scenario = 'outage'
    const outage = await verifier.verifyCommitEligibility(
      { repository: 'proompteng/lab', sourceCommit: COMMIT_A, targetBranch: 'main' },
      AbortSignal.timeout(5_000),
    )
    expect(outage.verified).toBe(false)
    expect(outage.blockers.some((b) => b.code === 'ci_evidence_unavailable')).toBe(true)
  })
})

describe('Kubernetes Argo/Kargo projection and bounded log sampling', () => {
  it('projects Argo Application, Kargo Stage/Freight/Promotion, redacts Secrets, and builds deterministic retry manifests', () => {
    const argo = projectArgoApplication({
      metadata: {
        name: 'agents',
        namespace: 'argocd',
        uid: '11111111-1111-4111-8111-111111111111',
        annotations: { 'kargo.akuity.io/authorized-stage': 'agents-release:agents' },
      },
      spec: {
        source: {
          repoURL: 'https://github.com/proompteng/lab.git',
          path: 'argocd/applications/agents',
          targetRevision: 'kargo/agents',
        },
        destination: { namespace: 'agents', server: 'https://kubernetes.default.svc' },
        syncPolicy: { syncOptions: ['CreateNamespace=true'] },
      },
      status: {
        reconciledAt: '2026-12-14T06:00:00Z',
        sync: { status: 'OutOfSync', revision: COMMIT_A },
        health: { status: 'Healthy' },
        resources: [
          { group: '', version: 'v1', kind: 'Secret', namespace: 'agents', name: 'agents-db-app', status: 'OutOfSync' },
          {
            group: 'apps',
            version: 'v1',
            kind: 'Deployment',
            namespace: 'agents',
            name: 'agents',
            status: 'Synced',
            health: { status: 'Healthy' },
          },
        ],
      },
    })
    expect(argo.syncPolicy.isManual).toBe(true)
    expect(argo.authorizedKargoStage).toEqual({ namespace: 'agents-release', name: 'agents' })
    expect(argo.forbiddenDiffResources).toHaveLength(1)
    expect(argo.forbiddenDiffResources[0]?.summary).toBe('[REDACTED Secret resource]')

    const stage = projectKargoStage({
      metadata: { name: 'agents', namespace: 'agents-release', uid: '22222222-2222-4222-8222-222222222222' },
      spec: {
        vars: [{ name: 'targetBranch', value: 'kargo/agents' }],
        promotionTemplate: { spec: { steps: [{ as: 'deploy', uses: 'argocd-update' }] } },
      },
      status: {
        phase: 'Steady',
        freightHistory: [{ items: { Warehouse: { name: 'freight-1' } } }],
      },
    })
    expect(stage.currentFreightNames).toEqual(['freight-1'])

    const manifest = buildKargoRetryPromotionManifest({
      stage,
      freightName: 'freight-1',
      failedPromotionName: 'agents.failed.1',
      receiptId: '33333333-3333-4333-8333-333333333333',
      agentRunUid: '44444444-4444-4444-8444-444444444444',
    })
    expect((manifest.spec as Record<string, unknown>).steps).toEqual([{ as: 'deploy', uses: 'argocd-update' }])
    expect((manifest.spec as Record<string, unknown>).vars).toEqual([{ name: 'targetBranch', value: 'kargo/agents' }])

    const freight = projectKargoFreight({
      metadata: { name: 'freight-1', namespace: 'agents-release' },
      images: [
        {
          repoURL: 'registry.ide-newton.ts.net/lab/agents-controller',
          tag: `kargo-sha-${COMMIT_A}-run-12345`,
          digest: 'sha256:abcdef',
          annotations: {
            'org.opencontainers.image.revision': COMMIT_A,
            'ai.proompteng.github-actions-run-id': '12345',
            'ai.proompteng.github-actions-build-conclusion': 'success',
          },
        },
      ],
    })
    expect(freight.images[0]?.githubRunId).toBe('12345')

    const promo = projectKargoPromotion({
      metadata: { name: 'agents.promo.1', namespace: 'agents-release' },
      spec: { stage: 'agents', freight: 'freight-1' },
      status: {
        phase: 'Succeeded',
        state: {
          'step-2': { commits: { './src': COMMIT_A } },
          push: { branch: 'kargo/agents', commit: COMMIT_B },
        },
      },
    })
    expect(promo.sourceCommit).toBe(COMMIT_A)
    expect(promo.generatedCommit).toBe(COMMIT_B)
  })

  it('redacts secrets in sampled Pod logs and detects mid-read container restarts', async () => {
    let containerIdReads = 0
    let containerRestart = false
    const backend = createKubernetesDeliveryBackend({
      fleetRead: async (path, _signal, format) => {
        if (path.endsWith('/pods/saigak-0')) {
          containerIdReads += 1
          const cid = containerRestart && containerIdReads > 1 ? 'containerd://restarted' : 'containerd://initial'
          return {
            metadata: { name: 'saigak-0', namespace: 'saigak', uid: '11111111-1111-4111-8111-111111111111' },
            status: { containerStatuses: [{ name: 'proxy', containerID: cid }] },
          }
        }
        if (format === 'text' && path.includes('/pods/saigak-0/log')) {
          return '2026-12-14T06:00:00Z started with Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig123456789000\n'
        }
        throw new Error(`unexpected path ${path}`)
      },
    })

    const sample = await backend.samplePodLogs(
      {
        namespace: 'saigak',
        pod: 'saigak-0',
        podUid: '11111111-1111-4111-8111-111111111111',
        container: 'proxy',
        tailLines: 10,
      },
      AbortSignal.timeout(5_000),
    )
    expect(sample.lines[0]).not.toContain('eyJhbGci')
    expect(sample.lines[0]).toContain('[REDACTED]')

    containerIdReads = 0
    containerRestart = true
    await expect(
      backend.samplePodLogs(
        {
          namespace: 'saigak',
          pod: 'saigak-0',
          podUid: '11111111-1111-4111-8111-111111111111',
          container: 'proxy',
          tailLines: 10,
        },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toMatchObject({ code: 'container_changed' })
  })
})
