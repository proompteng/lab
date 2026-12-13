import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { repoRoot } from '../shared/cli'
import {
  type CommandResult,
  assertArgoManagedWorkspacePvc,
  assertDisabledDeploymentState,
  assertNoActivePods,
  extractExpectedDeploymentState,
  imageReferenceMatchesDigest,
  retryOperation,
  selectReadyContainerImages,
  verifyDeployment,
  verifyServiceInactive,
} from './verify-deployment'

describe('Symphony deployment image verification', () => {
  const digest = `sha256:${'a'.repeat(64)}`
  const revision = '1234567890abcdef1234567890abcdef12345678'

  it('accepts Kubernetes image references pinned to the expected digest', () => {
    expect(imageReferenceMatchesDigest(`registry.example/symphony@${digest}`, digest)).toBe(true)
    expect(imageReferenceMatchesDigest(`docker-pullable://registry.example/symphony@${digest}`, digest)).toBe(true)
  })

  it('verifies the pinned pod spec when the runtime reports a platform-specific image ID', () => {
    const runningImages = selectReadyContainerImages(
      {
        items: [
          {
            metadata: { name: 'symphony-jangar-abc' },
            spec: {
              containers: [{ name: 'symphony', image: `registry.example/symphony:main@${digest}` }],
            },
            status: {
              containerStatuses: [
                {
                  name: 'symphony',
                  imageID: `containerd://sha256:${'b'.repeat(64)}`,
                  ready: true,
                },
              ],
            },
          },
        ],
      },
      'symphony',
    )

    expect(runningImages).toEqual([
      {
        pod: 'symphony-jangar-abc',
        image: `registry.example/symphony:main@${digest}`,
        imageID: `containerd://sha256:${'b'.repeat(64)}`,
      },
    ])
    expect(runningImages.every((status) => imageReferenceMatchesDigest(status.image, digest))).toBe(true)
  })

  it('retries runtime convergence until a lagging deployment reaches the expected digest', async () => {
    let attempts = 0
    const sleeps: number[] = []

    const result = await retryOperation(
      async () => {
        attempts += 1
        if (attempts < 3) throw new Error('old digest still running')
        return 'converged'
      },
      {
        attempts: 3,
        intervalSeconds: 10,
        sleepFn: async (seconds) => {
          sleeps.push(seconds)
        },
      },
    )

    expect(result).toBe('converged')
    expect(attempts).toBe(3)
    expect(sleeps).toEqual([10, 10])
  })

  it('fails after the bounded runtime convergence attempts are exhausted', async () => {
    let attempts = 0

    const error = await retryOperation(
      async () => {
        attempts += 1
        throw new Error('old digest still running')
      },
      { attempts: 2, intervalSeconds: 0, sleepFn: async () => undefined },
    ).then(
      () => undefined,
      (failure: unknown) => failure,
    )

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('old digest still running')
    expect(attempts).toBe(2)
  })

  it('resolves zero desired replicas and preserved PVC identities from both production overlays', () => {
    const symphony = extractExpectedDeploymentState(
      join(repoRoot, 'argocd/applications/symphony/kustomization.yaml'),
      'registry.ide-newton.ts.net/lab/symphony',
    )
    expect(symphony).toEqual({
      digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      deploymentName: 'symphony',
      replicas: 0,
      workspacePvcName: 'symphony-workspace',
    })

    const symphonyJangar = extractExpectedDeploymentState(
      join(repoRoot, 'argocd/applications/symphony-jangar/kustomization.yaml'),
      'registry.ide-newton.ts.net/lab/symphony',
    )
    expect(symphonyJangar).toEqual({
      digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      deploymentName: 'symphony-jangar',
      replicas: 0,
      workspacePvcName: 'symphony-workspace-jangar',
    })
  })

  it('resolves enabled desired replicas when an overlay restores active scheduling', () => {
    const dir = mkdtempSync(join(tmpdir(), 'symphony-enabled-overlay-'))
    try {
      writeFileSync(
        join(dir, 'kustomization.yaml'),
        [
          'apiVersion: kustomize.config.k8s.io/v1beta1',
          'kind: Kustomization',
          'namespace: jangar',
          'resources:',
          `  - ${join(repoRoot, 'argocd/applications/symphony-base')}`,
          'images:',
          '  - name: registry.ide-newton.ts.net/lab/symphony',
          `    digest: ${digest}`,
        ].join('\n'),
      )

      expect(
        extractExpectedDeploymentState(join(dir, 'kustomization.yaml'), 'registry.ide-newton.ts.net/lab/symphony'),
      ).toEqual({
        digest,
        deploymentName: 'symphony',
        replicas: 1,
        workspacePvcName: 'symphony-workspace',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('verifies disabled deployment replicas, generation convergence, pinned digest, PVC claim, and zero pods', () => {
    const healthyDisabled = {
      metadata: { name: 'symphony-jangar', generation: 4 },
      spec: {
        replicas: 0,
        template: {
          spec: {
            containers: [{ name: 'symphony', image: `registry.ide-newton.ts.net/lab/symphony@${digest}` }],
            volumes: [{ name: 'workspace', persistentVolumeClaim: { claimName: 'symphony-workspace-jangar' } }],
          },
        },
      },
      status: {
        observedGeneration: 4,
        replicas: 0,
        readyReplicas: 0,
        availableReplicas: 0,
        updatedReplicas: 0,
      },
    }

    expect(
      assertDisabledDeploymentState(healthyDisabled, {
        deploymentName: 'symphony-jangar',
        containerName: 'symphony',
        expectedDigest: digest,
        workspacePvcName: 'symphony-workspace-jangar',
      }),
    ).toEqual({
      name: 'symphony-jangar',
      specReplicas: 0,
      statusReplicas: 0,
      readyReplicas: 0,
      availableReplicas: 0,
      updatedReplicas: 0,
      image: `registry.ide-newton.ts.net/lab/symphony@${digest}`,
      workspacePvcName: 'symphony-workspace-jangar',
    })

    expect(() =>
      assertDisabledDeploymentState(
        { ...healthyDisabled, spec: { ...healthyDisabled.spec, replicas: 1 } },
        {
          deploymentName: 'symphony-jangar',
          containerName: 'symphony',
          expectedDigest: digest,
          workspacePvcName: 'symphony-workspace-jangar',
        },
      ),
    ).toThrow('spec.replicas=0')

    expect(() =>
      assertDisabledDeploymentState(
        { ...healthyDisabled, status: { ...healthyDisabled.status, observedGeneration: 3 } },
        {
          deploymentName: 'symphony-jangar',
          containerName: 'symphony',
          expectedDigest: digest,
          workspacePvcName: 'symphony-workspace-jangar',
        },
      ),
    ).toThrow('observedGeneration')

    expect(() =>
      assertDisabledDeploymentState(
        { ...healthyDisabled, status: { ...healthyDisabled.status, readyReplicas: 1 } },
        {
          deploymentName: 'symphony-jangar',
          containerName: 'symphony',
          expectedDigest: digest,
          workspacePvcName: 'symphony-workspace-jangar',
        },
      ),
    ).toThrow('status.readyReplicas=0')

    expect(() =>
      assertDisabledDeploymentState(
        {
          ...healthyDisabled,
          spec: {
            ...healthyDisabled.spec,
            template: {
              spec: {
                ...healthyDisabled.spec.template.spec,
                containers: [
                  { name: 'symphony', image: `registry.ide-newton.ts.net/lab/symphony@sha256:${'b'.repeat(64)}` },
                ],
              },
            },
          },
        },
        {
          deploymentName: 'symphony-jangar',
          containerName: 'symphony',
          expectedDigest: digest,
          workspacePvcName: 'symphony-workspace-jangar',
        },
      ),
    ).toThrow('does not match expected digest')

    expect(() =>
      assertDisabledDeploymentState(
        {
          ...healthyDisabled,
          spec: {
            ...healthyDisabled.spec,
            template: {
              spec: {
                ...healthyDisabled.spec.template.spec,
                volumes: [{ name: 'workspace', persistentVolumeClaim: { claimName: 'wrong-pvc' } }],
              },
            },
          },
        },
        {
          deploymentName: 'symphony-jangar',
          containerName: 'symphony',
          expectedDigest: digest,
          workspacePvcName: 'symphony-workspace-jangar',
        },
      ),
    ).toThrow('workspace PVC claimName')

    expect(() => assertNoActivePods({ items: [] }, 'symphony-jangar')).not.toThrow()
    expect(() =>
      assertNoActivePods({ items: [{ metadata: { name: 'symphony-jangar-0' } }] }, 'symphony-jangar'),
    ).toThrow('Expected zero pods')
  })

  it('requires preserved workspace PVCs to remain Synced and Healthy in Argo Application status', () => {
    const application = {
      status: {
        resources: [
          {
            kind: 'PersistentVolumeClaim',
            namespace: 'jangar',
            name: 'symphony-workspace',
            status: 'Synced',
            health: { status: 'Healthy' },
          },
        ],
      },
    }

    expect(
      assertArgoManagedWorkspacePvc(application, {
        namespace: 'jangar',
        pvcName: 'symphony-workspace',
        applicationName: 'symphony',
      }),
    ).toMatchObject({ name: 'symphony-workspace', status: 'Synced' })

    expect(() =>
      assertArgoManagedWorkspacePvc(
        { status: { resources: [] } },
        { namespace: 'jangar', pvcName: 'symphony-workspace', applicationName: 'symphony' },
      ),
    ).toThrow('missing preserved PersistentVolumeClaim')

    expect(() =>
      assertArgoManagedWorkspacePvc(
        {
          status: {
            resources: [
              {
                kind: 'PersistentVolumeClaim',
                namespace: 'jangar',
                name: 'symphony-workspace',
                status: 'OutOfSync',
                health: { status: 'Degraded' },
              },
            ],
          },
        },
        { namespace: 'jangar', pvcName: 'symphony-workspace', applicationName: 'symphony' },
      ),
    ).toThrow('not Synced/Healthy')
  })

  it('confirms inactive services actively refuse connections and rejects live, missing-DNS, or timed-out endpoints', async () => {
    const captureError = async (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (error: unknown) => error,
      )

    const reservation = Bun.serve({ port: 0, fetch: () => new Response('ok') })
    const closedPort = reservation.port
    await reservation.stop(true)

    const inactive = await verifyServiceInactive(`http://127.0.0.1:${closedPort}`)
    expect(inactive).toMatchObject({
      url: `http://127.0.0.1:${closedPort}/livez`,
      inactive: true,
    })

    const liveServer = Bun.serve({ port: 0, fetch: () => new Response('ok', { status: 200 }) })
    try {
      const liveError = await captureError(verifyServiceInactive(liveServer.url.href))
      expect(liveError).toBeInstanceOf(Error)
      expect((liveError as Error).message).toContain('received HTTP 200')
    } finally {
      await liveServer.stop(true)
    }

    const dnsError = await captureError(
      verifyServiceInactive('http://symphony.jangar.svc.cluster.local:8080', (async () => {
        const error = Object.assign(new TypeError('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
        throw error
      }) as unknown as typeof fetch),
    )
    expect(dnsError).toBeInstanceOf(Error)
    expect((dnsError as Error).message).toContain('DNS resolution failed')

    const timeoutError = await captureError(
      verifyServiceInactive('http://symphony.jangar.svc.cluster.local:8080', (async () => {
        const error = new DOMException('timed out', 'TimeoutError')
        throw error
      }) as unknown as typeof fetch),
    )
    expect(timeoutError).toBeInstanceOf(Error)
    expect((timeoutError as Error).message).toContain('Timed out probing disabled Symphony service')
  })

  it('proves disabled-state convergence end to end for both production overlays', async () => {
    for (const target of [
      {
        deployment: 'symphony',
        kustomizationPath: 'argocd/applications/symphony/kustomization.yaml',
        pvcName: 'symphony-workspace',
      },
      {
        deployment: 'symphony-jangar',
        kustomizationPath: 'argocd/applications/symphony-jangar/kustomization.yaml',
        pvcName: 'symphony-workspace-jangar',
      },
    ]) {
      const expected = extractExpectedDeploymentState(
        join(repoRoot, target.kustomizationPath),
        'registry.ide-newton.ts.net/lab/symphony',
      )
      let podChecks = 0
      const commands: string[] = []

      const runCommand = async (command: string, args: string[]): Promise<CommandResult> => {
        commands.push(`${command} ${args.join(' ')}`)
        if (args[0] === 'rollout') {
          return { stdout: `deployment "${target.deployment}" successfully rolled out\n`, stderr: '', exitCode: 0 }
        }
        if (args[0] === 'get' && args[1] === 'application') {
          return {
            stdout: JSON.stringify({
              status: {
                sync: { status: 'Synced', revision },
                health: { status: 'Healthy' },
                resources: [
                  {
                    kind: 'PersistentVolumeClaim',
                    namespace: 'jangar',
                    name: target.pvcName,
                    status: 'Synced',
                    health: { status: 'Healthy' },
                  },
                ],
              },
            }),
            stderr: '',
            exitCode: 0,
          }
        }
        if (args[0] === 'get' && args[1] === 'deployment') {
          return {
            stdout: JSON.stringify({
              metadata: { name: target.deployment, generation: 2 },
              spec: {
                replicas: 0,
                template: {
                  spec: {
                    containers: [
                      { name: 'symphony', image: `registry.ide-newton.ts.net/lab/symphony@${expected.digest}` },
                    ],
                    volumes: [{ name: 'workspace', persistentVolumeClaim: { claimName: target.pvcName } }],
                  },
                },
              },
              status: {
                observedGeneration: 2,
                replicas: 0,
                readyReplicas: 0,
                availableReplicas: 0,
                updatedReplicas: 0,
              },
            }),
            stderr: '',
            exitCode: 0,
          }
        }
        if (args[0] === 'get' && args[1] === 'pods') {
          podChecks += 1
          return {
            stdout: JSON.stringify({
              items: podChecks === 1 ? [{ metadata: { name: `${target.deployment}-draining` } }] : [],
            }),
            stderr: '',
            exitCode: 0,
          }
        }
        throw new Error(`Unexpected command: ${command} ${args.join(' ')}`)
      }

      const fetchFn = (async () => {
        throw Object.assign(new TypeError('Unable to connect'), { code: 'ConnectionRefused' })
      }) as unknown as typeof fetch

      await verifyDeployment(
        {
          namespace: 'jangar',
          deployment: target.deployment,
          kustomizationPath: target.kustomizationPath,
          argoApplication: target.deployment,
          expectedRevision: revision,
          requireSynced: true,
          healthAttempts: 3,
          healthIntervalSeconds: 0,
          serviceBaseUrl: `http://${target.deployment}.jangar.svc.cluster.local:8080`,
        },
        {
          ensureCli: () => undefined,
          runCommand,
          fetchFn,
          sleepFn: async () => undefined,
        },
      )

      expect(podChecks).toBe(2)
      expect(commands.some((cmd) => cmd.includes(`get deployment ${target.deployment}`))).toBe(true)
    }
  })

  it('preserves full live health and leader verification when an overlay is enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'symphony-enabled-verify-'))
    try {
      writeFileSync(
        join(dir, 'kustomization.yaml'),
        [
          'apiVersion: kustomize.config.k8s.io/v1beta1',
          'kind: Kustomization',
          'namespace: jangar',
          'resources:',
          `  - ${join(repoRoot, 'argocd/applications/symphony-base')}`,
          'images:',
          '  - name: registry.ide-newton.ts.net/lab/symphony',
          `    digest: ${digest}`,
        ].join('\n'),
      )

      const fetchedPaths: string[] = []
      const runCommand = async (_command: string, args: string[]): Promise<CommandResult> => {
        if (args[0] === 'rollout') return { stdout: 'ok', stderr: '', exitCode: 0 }
        if (args[0] === 'get' && args[1] === 'application') {
          return {
            stdout: JSON.stringify({
              status: { sync: { status: 'Synced', revision }, health: { status: 'Healthy' } },
            }),
            stderr: '',
            exitCode: 0,
          }
        }
        if (args[0] === 'get' && args[1] === 'pods') {
          return {
            stdout: JSON.stringify({
              items: [
                {
                  metadata: { name: 'symphony-live-0' },
                  spec: {
                    containers: [{ name: 'symphony', image: `registry.ide-newton.ts.net/lab/symphony@${digest}` }],
                  },
                  status: {
                    containerStatuses: [{ name: 'symphony', imageID: `containerd://${digest}`, ready: true }],
                  },
                },
              ],
            }),
            stderr: '',
            exitCode: 0,
          }
        }
        throw new Error(`Unexpected kubectl args: ${args.join(' ')}`)
      }

      const fetchFn = (async (input: string | URL) => {
        const url = new URL(String(input))
        fetchedPaths.push(url.pathname)
        if (url.pathname === '/livez') return new Response('ok', { status: 200 })
        if (url.pathname === '/api/v1/state') {
          return Response.json({ leader: { isLeader: true }, instance: { name: 'symphony' } })
        }
        return new Response('not found', { status: 404 })
      }) as unknown as typeof fetch

      await verifyDeployment(
        {
          namespace: 'jangar',
          deployment: 'symphony',
          kustomizationPath: join(dir, 'kustomization.yaml'),
          argoApplication: 'symphony',
          expectedRevision: revision,
          requireSynced: true,
          healthAttempts: 2,
          healthIntervalSeconds: 0,
          serviceBaseUrl: 'http://symphony.jangar.svc.cluster.local:8080',
        },
        {
          ensureCli: () => undefined,
          runCommand,
          fetchFn,
          sleepFn: async () => undefined,
        },
      )

      expect(fetchedPaths).toEqual(['/livez', '/api/v1/state'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
