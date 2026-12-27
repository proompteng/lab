import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'bun:test'
import YAML from 'yaml'

const root = new URL('../../../../../', import.meta.url)
const read = (path: string): Record<string, any>[] =>
  YAML.parseAllDocuments(readFileSync(new URL(path, root), 'utf8')).map((doc) => doc.toJSON())
const templates = read('argocd/applications/kargo/smoke-verification.yaml')
const stages = read('argocd/applications/kargo/stages.yaml')
const credentials = read('argocd/applications/kargo/git-credentials.yaml')
const access = [
  ...read('argocd/applications/kargo/smoke-access.yaml'),
  ...read('argocd/applications/aranzal/network-policy.yaml'),
]

describe('Kargo release smoke verification', () => {
  it('restricts the IEX relay to the Aranzal observer and preserves the existing probe ports', () => {
    const ws = (file: string) => read(`argocd/applications/torghut/ws/${file}.yaml`)
    const iex = ws('deployment')[0]!.spec.template.spec.containers[0]
    const service = ws('service')[0]!.spec
    const observer = { 'app.kubernetes.io/name': 'aranzal' }
    const upstream = { app: 'torghut-ws' }
    const peer = (namespace: string, matchLabels: Record<string, string>) => ({
      namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': namespace } },
      podSelector: { matchLabels },
    })
    const ports = [{ port: 8098, protocol: 'TCP' }]
    const relay = { name: 'ARANZAL_IEX_RELAY', value: 'true' }
    expect(iex.env).toContainEqual(relay)
    expect(ws('sip-deployment')[0]!.spec.template.spec.containers[0].env).not.toContainEqual(relay)
    expect(iex.ports).toContainEqual({ name: 'iex-relay', containerPort: 8098 })
    expect(service.type ?? 'ClusterIP').toBe('ClusterIP')
    expect(service.selector).toEqual(upstream)
    expect(service.ports).toContainEqual({ name: 'iex-relay', port: 8098, targetPort: 'iex-relay' })
    const ingress = ws('networkpolicy').find((policy) => policy.metadata.name === 'torghut-ws-iex-relay')!
    expect(ingress.metadata.namespace).toBe('bayn')
    expect(ingress.spec).toEqual({
      podSelector: { matchLabels: upstream },
      policyTypes: ['Ingress'],
      ingress: [
        {
          ports: [
            { port: 8080, protocol: 'TCP' },
            { port: 9090, protocol: 'TCP' },
          ],
        },
        { from: [peer('aranzal', observer)], ports },
      ],
    })
    const egress = read('argocd/applications/aranzal/egress.yaml')[0]!.spec
    expect(egress.podSelector).toEqual({ matchLabels: observer })
    expect(egress.egress).toContainEqual({ to: [peer('bayn', upstream)], ports })
  })

  it('checks the single Aranzal capture writer and its paper-only Secret', () => {
    const app = (name: string) => read(`argocd/applications/aranzal/${name}.yaml`)[0]!
    const deployment = app('deployment').spec
    expect(deployment.replicas).toBe(1)
    expect(deployment.strategy.type).toBe('Recreate')
    const pod = deployment.template.spec
    expect(pod.automountServiceAccountToken).toBe(false)
    expect(pod.containers).toHaveLength(1)
    const observer = pod.containers[0]
    expect(observer.envFrom).toBeUndefined()
    expect(observer.env).toEqual([
      { name: 'ARANZAL_STATE_DIR', value: '/var/lib/aranzal' },
      ...['APCA_API_KEY_ID', 'APCA_API_SECRET_KEY'].map((key) => ({
        name: key,
        valueFrom: { secretKeyRef: { name: 'aranzal-alpaca-paper', key } },
      })),
    ])
    const sealed = app('alpaca-paper-sealedsecret')
    expect(sealed.kind).toBe('SealedSecret')
    expect(sealed.metadata.namespace).toBe('aranzal')
    expect(sealed.metadata.name).toBe('aranzal-alpaca-paper')
    expect(Object.keys(sealed.spec.encryptedData).sort()).toEqual(['APCA_API_KEY_ID', 'APCA_API_SECRET_KEY'])
    expect(app('kustomization').resources).toContain('alpaca-paper-sealedsecret.yaml')
    const claim = app('capture-pvc')
    expect(claim.spec.accessModes).toEqual(['ReadWriteOncePod'])
    expect(pod.volumes[0].persistentVolumeClaim.claimName).toBe(claim.metadata.name)
    expect(observer.volumeMounts).toContainEqual({ name: pod.volumes[0].name, mountPath: '/var/lib/aranzal' })
    const service = app('service')
    const stage = stages.find((s) => s.metadata.name === 'aranzal')!
    expect(service.spec.type).toBe('ClusterIP')
    expect(service.spec.ports[0].targetPort).toBe(observer.readinessProbe.httpGet.port)
    expect(stage.spec.verification.args).toContainEqual({
      name: 'url',
      value: `http://${service.metadata.name}.aranzal.svc.cluster.local:${service.spec.ports[0].port}${observer.readinessProbe.httpGet.path}`,
    })
  })

  it('resolves every Stage verification and isolates credentials by Project', () => {
    const projectNames = new Set(read('argocd/applications/kargo/project.yaml').map((p) => p.metadata.name))
    expect(projectNames.size).toBe(25)
    expect(projectNames.has('symphony-release')).toBe(false)
    expect(templates.some((t) => t.metadata.name === 'kargo-http-inactive-smoke')).toBe(false)
    expect(credentials).toHaveLength(projectNames.size)
    expect(new Set(credentials.map((credential) => credential.metadata.namespace))).toEqual(projectNames)
    for (const credential of credentials) {
      expect(projectNames.has(credential.metadata.namespace)).toBe(true)
      expect(credential.spec.template.metadata.namespace).toBe(credential.metadata.namespace)
      expect(credential.spec.encryptedData).toHaveProperty('sshPrivateKey')
    }
    for (const stage of stages) {
      const verification = stage.spec.verification
      const template = templates.find((t) => t.metadata.name === verification.analysisTemplates[0].name)
      expect(template, stage.metadata.name).toBeDefined()
      expect(verification.analysisTemplates[0].kind).toBe('ClusterAnalysisTemplate')
      for (const arg of verification.args) expect(arg.value, `${stage.metadata.name}/${arg.name}`).not.toBe('')
      expect(verification.args.map((a: any) => a.name).sort()).toEqual(
        template!.spec.args.map((a: any) => a.name).sort(),
      )
      expect(projectNames.has(stage.metadata.namespace)).toBe(true)
      for (const request of stage.spec.requestedFreight) {
        for (const upstream of request.sources.stages ?? []) {
          expect(stages.find((s) => s.metadata.name === upstream)?.metadata.namespace).toBe(stage.metadata.namespace)
        }
      }
    }
  })

  it('opens each protected endpoint only to its matching release smoke Pods', () => {
    for (const policy of access.filter((p) => p.kind === 'NetworkPolicy')) {
      expect(policy.spec.policyTypes).toEqual(['Ingress'])
      expect(policy.spec.ingress).toHaveLength(1)
      const rule = policy.spec.ingress[0]
      const stage = stages.find((s) => policy.metadata.name === `kargo-smoke-${s.metadata.name}`)!
      expect(rule.from).toEqual([
        {
          namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': stage.metadata.namespace } },
          podSelector: { matchLabels: { 'app.kubernetes.io/name': 'kargo-smoke' } },
        },
      ])
      expect(rule.ports).toHaveLength(1)
      expect(rule.ports[0].protocol).toBe('TCP')
    }
  })

  it('waits for connectivity, rejects bad HTTP responses, and accepts a valid empty 204', async () => {
    const container = templates.find((t) => t.metadata.name === 'kargo-http-smoke')!.spec.metrics[0].provider.job.spec
      .template.spec.containers[0]
    let failedRequests = 0
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        switch (new URL(request.url).pathname) {
          case '/ready':
            return new Response('ready')
          case '/wrong':
            return new Response('not initialized')
          case '/empty':
            return new Response(null, { status: 204 })
          case '/failed':
            // Prove curl retries a transient error, then end the retry window with a terminal error.
            return new Response('ready', { status: ++failedRequests === 1 ? 503 : 404 })
          default:
            return new Response('not found', { status: 404 })
        }
      },
    })
    try {
      const run = async (path: string, pattern: string) => {
        const child = Bun.spawn(container.command, {
          env: { ...process.env, SMOKE_URL: new URL(path, server.url).href, SMOKE_PATTERN: pattern },
          stdout: 'ignore',
          stderr: 'ignore',
        })
        return await child.exited
      }
      expect(await run('/ready', '^ready$')).toBe(0)
      expect(await run('/wrong', '^ready$')).not.toBe(0)
      expect(await run('/failed', '^ready$')).not.toBe(0)
      expect(failedRequests).toBe(2)
      expect(await run('/empty', 'HTTP_STATUS_ONLY')).toBe(0)
      expect(await run('/empty', '^ready$')).not.toBe(0)
      const reservation = Bun.serve({ port: 0, fetch: () => new Response('ready') })
      const delayedPort = reservation.port
      reservation.stop(true)
      let delayed: ReturnType<typeof Bun.serve> | undefined
      const timer = setTimeout(() => {
        delayed = Bun.serve({ port: delayedPort, fetch: () => new Response('ready') })
      }, 250)
      try {
        const child = Bun.spawn(container.command, {
          env: { ...process.env, SMOKE_URL: `http://127.0.0.1:${delayedPort}/`, SMOKE_PATTERN: '^ready$' },
          stdout: 'ignore',
          stderr: 'ignore',
        })
        expect(await child.exited).toBe(0)
      } finally {
        clearTimeout(timer)
        delayed?.stop(true)
      }
    } finally {
      server.stop(true)
    }
  }, 30_000)
})
