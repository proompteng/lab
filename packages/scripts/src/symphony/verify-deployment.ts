#!/usr/bin/env bun

import { lookup } from 'node:dns/promises'

import { ensureCli, fatal, repoRoot } from '../shared/cli'

export type RetirementMode = 'pruned' | 'retired'

export type CliOptions = {
  mode?: RetirementMode
  expectedRevision?: string
  attempts?: number
  intervalSeconds?: number
  mimirRulerUrl?: string
  ksmMetricsUrl?: string
}

type ResolvedOptions = {
  mode: RetirementMode
  expectedRevision?: string
  attempts: number
  intervalSeconds: number
  mimirRulerUrl: string
  ksmMetricsUrl: string
}

export type CommandResult = {
  stdout: string
  stderr: string
  exitCode: number
}

export type VerifyDependencies = {
  ensureCli?: (binary: string) => void
  runCommand?: (command: string, args: string[], allowFailure?: boolean) => Promise<CommandResult>
  fetchFn?: typeof fetch
  lookupFn?: (hostname: string) => Promise<{ address: string }>
  sleepFn?: (seconds: number) => Promise<unknown>
}

export type ArgoApplicationResource = {
  group?: string
  kind?: string
  name?: string
  namespace?: string
  status?: string
  health?: { status?: string }
}

export type ArgoApplicationObject = {
  metadata?: { name?: string }
  spec?: {
    source?: { targetRevision?: string; path?: string }
  }
  status?: {
    sync?: { status?: string; revision?: string }
    health?: { status?: string }
    resources?: ArgoApplicationResource[]
  }
}

export type KubernetesList = {
  items?: Array<{ kind?: string; metadata?: { name?: string; namespace?: string } }>
}

const defaultMimirRulerUrl =
  'http://observability-mimir-gateway.observability.svc.cluster.local/prometheus/config/v1/rules/lab'
const defaultKsmMetricsUrl = 'http://observability-kube-state-metrics.observability.svc.cluster.local:8080/metrics'
const symphonyServiceHosts = ['symphony.jangar.svc.cluster.local', 'symphony-jangar.jangar.svc.cluster.local'] as const

const defaultSleep = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000))

const defaultRunCommand = async (command: string, args: string[], allowFailure = false): Promise<CommandResult> => {
  const proc = Bun.spawn([command, ...args], {
    cwd: repoRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0 && !allowFailure) {
    throw new Error(`${command} ${args.join(' ')} failed (${exitCode}): ${stderr || stdout}`)
  }
  return { stdout, stderr, exitCode }
}

export const parseArgs = (argv = process.argv.slice(2)): CliOptions => {
  const options: CliOptions = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg) continue
    if (arg === '--help' || arg === '-h') {
      console.log(`Usage: bun run packages/scripts/src/symphony/verify-deployment.ts [options]

Options:
  --mode <pruned|retired>        Verification mode (default: pruned)
  --expected-revision <sha>      Expected ancestor commit SHA for reconciled main Argo apps
  --attempts <n>                 Retry attempts (default: 60)
  --interval-seconds <n>         Retry interval in seconds (default: 10)
  --mimir-ruler-url <url>        Mimir Ruler rules URL
  --ksm-metrics-url <url>        kube-state-metrics /metrics URL
`)
      process.exit(0)
    }
    const [flag, inlineValue] = arg.includes('=') ? arg.split(/=(.*)/s, 2) : [arg, undefined]
    const readValue = () => {
      if (inlineValue !== undefined) return inlineValue
      const next = argv[index + 1]
      if (!next || next.startsWith('-')) {
        throw new Error(`Flag '${flag}' requires a value`)
      }
      index += 1
      return next
    }
    switch (flag) {
      case '--mode': {
        const value = readValue()
        if (value !== 'pruned' && value !== 'retired') {
          throw new Error(`Invalid --mode '${value}', expected 'pruned' or 'retired'`)
        }
        options.mode = value
        break
      }
      case '--expected-revision':
        options.expectedRevision = readValue()
        break
      case '--attempts':
        options.attempts = Number.parseInt(readValue(), 10)
        break
      case '--interval-seconds':
        options.intervalSeconds = Number.parseInt(readValue(), 10)
        break
      case '--mimir-ruler-url':
        options.mimirRulerUrl = readValue()
        break
      case '--ksm-metrics-url':
        options.ksmMetricsUrl = readValue()
        break
      default:
        throw new Error(`Unknown flag '${flag}'`)
    }
  }
  return options
}

const isNotFound = (result: CommandResult): boolean =>
  result.exitCode !== 0 && /NotFound|not found/i.test(result.stderr || result.stdout)

const isRevisionAtLeast = async (
  deployedRevision: string | undefined,
  expectedRevision: string | undefined,
  runCommand: (command: string, args: string[], allowFailure?: boolean) => Promise<CommandResult>,
): Promise<boolean> => {
  if (!expectedRevision) return true
  if (!deployedRevision) return false
  if (deployedRevision === expectedRevision) return true
  const check = await runCommand('git', ['merge-base', '--is-ancestor', expectedRevision, deployedRevision], true)
  return check.exitCode === 0
}

export const assertPrunedPvcOnlyApp = (
  app: ArgoApplicationObject,
  expected: { appName: string; pvcName: string; namespace: string },
): { syncStatus: string; healthStatus: string; targetRevision: string; revision: string; pvcStatus: string } => {
  const syncStatus = app.status?.sync?.status ?? 'Unknown'
  const healthStatus = app.status?.health?.status ?? 'Unknown'
  const targetRevision = app.spec?.source?.targetRevision ?? ''
  const revision = app.status?.sync?.revision ?? ''

  if (targetRevision !== 'main') {
    throw new Error(`Application/${expected.appName} targetRevision is '${targetRevision}', expected 'main'`)
  }
  if (syncStatus !== 'Synced' || healthStatus !== 'Healthy') {
    throw new Error(`Application/${expected.appName} is not Synced/Healthy (${syncStatus}/${healthStatus})`)
  }
  const resources = app.status?.resources ?? []
  if (resources.length !== 1) {
    const summary = resources.map((r) => `${r.kind ?? '?'}/${r.name ?? '?'}`).join(', ')
    throw new Error(
      `Application/${expected.appName} expected exactly 1 managed resource (PVC), found ${resources.length}: ${summary}`,
    )
  }
  const [only] = resources
  if (
    only?.kind !== 'PersistentVolumeClaim' ||
    only.name !== expected.pvcName ||
    only.namespace !== expected.namespace
  ) {
    throw new Error(
      `Application/${expected.appName} unexpected managed resource: ${JSON.stringify(only)} (expected PVC ${expected.namespace}/${expected.pvcName})`,
    )
  }
  if (only.status !== 'Synced' || only.health?.status !== 'Healthy') {
    throw new Error(
      `Retained PVC ${expected.namespace}/${expected.pvcName} is not Synced/Healthy (${only.status}/${only.health?.status})`,
    )
  }
  return {
    syncStatus,
    healthStatus,
    targetRevision,
    revision,
    pvcStatus: `${only.status}/${only.health.status}`,
  }
}

export const assertKargoDeliveryClean = (
  app: ArgoApplicationObject,
): { syncStatus: string; healthStatus: string; revision: string } => {
  const syncStatus = app.status?.sync?.status ?? 'Unknown'
  const healthStatus = app.status?.health?.status ?? 'Unknown'
  const revision = app.status?.sync?.revision ?? ''
  if (syncStatus !== 'Synced' || healthStatus !== 'Healthy') {
    throw new Error(`Application/kargo-delivery is not Synced/Healthy (${syncStatus}/${healthStatus})`)
  }
  const leftovers = (app.status?.resources ?? []).filter((resource) => {
    const hay = `${resource.kind ?? ''}/${resource.namespace ?? ''}/${resource.name ?? ''}`.toLowerCase()
    return hay.includes('symphony') || hay.includes('kargo-http-inactive-smoke')
  })
  if (leftovers.length > 0) {
    throw new Error(`Application/kargo-delivery still manages Symphony resources: ${JSON.stringify(leftovers)}`)
  }
  return { syncStatus, healthStatus, revision }
}

export const findSymphonyKsmMetrics = (metricsText: string, mode: RetirementMode): string[] => {
  const matches: string[] = []
  for (const rawLine of metricsText.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (!/symphony/i.test(line)) continue
    if (mode === 'pruned' && line.startsWith('kube_argocd_application_deployment_history_info{')) {
      continue
    }
    matches.push(line)
  }
  return matches
}

const getArgoApplication = async (
  name: string,
  runCommand: (command: string, args: string[], allowFailure?: boolean) => Promise<CommandResult>,
): Promise<ArgoApplicationObject | null> => {
  const result = await runCommand('kubectl', ['get', 'application', name, '-n', 'argocd', '-o', 'json'], true)
  if (isNotFound(result)) return null
  if (result.exitCode !== 0) {
    throw new Error(`kubectl get application ${name} failed: ${result.stderr || result.stdout}`)
  }
  return JSON.parse(result.stdout) as ArgoApplicationObject
}

const assertNoSymphonyWorkloadsInNamespace = async (
  namespace: string,
  runCommand: (command: string, args: string[], allowFailure?: boolean) => Promise<CommandResult>,
) => {
  const result = await runCommand('kubectl', ['get', 'deployments,replicasets,pods', '-n', namespace, '-o', 'json'])
  const list = JSON.parse(result.stdout) as KubernetesList
  const matches = (list.items ?? []).filter((item) => /symphony/i.test(item.metadata?.name ?? ''))
  if (matches.length > 0) {
    const names = matches.map((item) => `${item.kind ?? 'Object'}/${item.metadata?.name ?? '?'}`).join(', ')
    throw new Error(`Namespace ${namespace} still has Symphony workloads: ${names}`)
  }
}

const assertServiceDnsRemoved = async (
  hostname: string,
  lookupFn: (host: string) => Promise<{ address: string }>,
): Promise<{ hostname: string; resolved: false; code: string }> => {
  try {
    const resolved = await lookupFn(hostname)
    throw new Error(`Service DNS ${hostname} still resolves to ${resolved.address}`)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? ''
    if (code === 'ENOTFOUND' || code === 'EAI_NONAME' || code === 'ENODATA') {
      return { hostname, resolved: false, code }
    }
    throw error
  }
}

const checkOnce = async (options: ResolvedOptions, deps: Required<VerifyDependencies>) => {
  const { runCommand, fetchFn, lookupFn } = deps

  const rootApp = await getArgoApplication('root', runCommand)
  if (!rootApp) throw new Error('Application/root not found in argocd')
  const rootSync = rootApp.status?.sync?.status ?? 'Unknown'
  const rootHealth = rootApp.status?.health?.status ?? 'Unknown'
  const rootRevision = rootApp.status?.sync?.revision ?? ''
  if (rootSync !== 'Synced' || rootHealth !== 'Healthy') {
    throw new Error(`Application/root is not Synced/Healthy (${rootSync}/${rootHealth})`)
  }
  if (!(await isRevisionAtLeast(rootRevision, options.expectedRevision, runCommand))) {
    throw new Error(`Application/root revision ${rootRevision} does not yet contain ${options.expectedRevision}`)
  }

  const kargoApp = await getArgoApplication('kargo-delivery', runCommand)
  if (!kargoApp) throw new Error('Application/kargo-delivery not found in argocd')
  const kargoState = assertKargoDeliveryClean(kargoApp)
  if (!(await isRevisionAtLeast(kargoState.revision, options.expectedRevision, runCommand))) {
    throw new Error(
      `Application/kargo-delivery revision ${kargoState.revision} does not yet contain ${options.expectedRevision}`,
    )
  }

  const obsApp = await getArgoApplication('observability', runCommand)
  if (!obsApp) throw new Error('Application/observability not found in argocd')
  const obsSync = obsApp.status?.sync?.status ?? 'Unknown'
  const obsHealth = obsApp.status?.health?.status ?? 'Unknown'
  const obsRevision = obsApp.status?.sync?.revision ?? ''
  if (obsSync !== 'Synced' || obsHealth !== 'Healthy') {
    throw new Error(`Application/observability is not Synced/Healthy (${obsSync}/${obsHealth})`)
  }
  if (!(await isRevisionAtLeast(obsRevision, options.expectedRevision, runCommand))) {
    throw new Error(
      `Application/observability revision ${obsRevision} does not yet contain ${options.expectedRevision}`,
    )
  }

  const symphonyReleaseNs = await runCommand('kubectl', ['get', 'namespace', 'symphony-release', '-o', 'json'], true)
  if (!isNotFound(symphonyReleaseNs)) {
    throw new Error(
      `Namespace/symphony-release still exists: ${symphonyReleaseNs.stdout.slice(0, 300) || symphonyReleaseNs.stderr}`,
    )
  }

  const symphonyTorghutApp = await getArgoApplication('symphony-torghut', runCommand)
  if (symphonyTorghutApp) {
    throw new Error('Application/symphony-torghut still exists in argocd')
  }

  let symphonyApps: Record<string, unknown>
  if (options.mode === 'pruned') {
    const symApp = await getArgoApplication('symphony', runCommand)
    if (!symApp) throw new Error('Application/symphony not found during pruned phase')
    const symState = assertPrunedPvcOnlyApp(symApp, {
      appName: 'symphony',
      pvcName: 'symphony-workspace',
      namespace: 'jangar',
    })
    if (!(await isRevisionAtLeast(symState.revision, options.expectedRevision, runCommand))) {
      throw new Error(
        `Application/symphony revision ${symState.revision} does not yet contain ${options.expectedRevision}`,
      )
    }

    const symJangarApp = await getArgoApplication('symphony-jangar', runCommand)
    if (!symJangarApp) throw new Error('Application/symphony-jangar not found during pruned phase')
    const symJangarState = assertPrunedPvcOnlyApp(symJangarApp, {
      appName: 'symphony-jangar',
      pvcName: 'symphony-workspace-jangar',
      namespace: 'jangar',
    })
    if (!(await isRevisionAtLeast(symJangarState.revision, options.expectedRevision, runCommand))) {
      throw new Error(
        `Application/symphony-jangar revision ${symJangarState.revision} does not yet contain ${options.expectedRevision}`,
      )
    }
    symphonyApps = { symphony: symState, 'symphony-jangar': symJangarState, 'symphony-torghut': 'NotFound' }
  } else {
    const symApp = await getArgoApplication('symphony', runCommand)
    if (symApp) throw new Error('Application/symphony still exists in argocd')
    const symJangarApp = await getArgoApplication('symphony-jangar', runCommand)
    if (symJangarApp) throw new Error('Application/symphony-jangar still exists in argocd')
    symphonyApps = { symphony: 'NotFound', 'symphony-jangar': 'NotFound', 'symphony-torghut': 'NotFound' }
  }

  await assertNoSymphonyWorkloadsInNamespace('jangar', runCommand)
  await assertNoSymphonyWorkloadsInNamespace('torghut', runCommand)

  const dnsChecks = await Promise.all(symphonyServiceHosts.map((host) => assertServiceDnsRemoved(host, lookupFn)))

  const rulerResp = await fetchFn(options.mimirRulerUrl, {
    headers: { 'X-Scope-OrgID': 'anonymous' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!rulerResp.ok && rulerResp.status !== 404) {
    throw new Error(`Mimir Ruler returned HTTP ${rulerResp.status}`)
  }
  const rulerBody = rulerResp.status === 404 ? '' : await rulerResp.text()
  if (/symphony-fleet\.rules|symphony_deployment_enabled|SymphonyNoLeader/i.test(rulerBody)) {
    throw new Error('Mimir Ruler still contains symphony-fleet.rules')
  }

  const ksmResp = await fetchFn(options.ksmMetricsUrl, { signal: AbortSignal.timeout(15_000) })
  if (!ksmResp.ok) {
    throw new Error(`kube-state-metrics returned HTTP ${ksmResp.status}`)
  }
  const ksmMatches = findSymphonyKsmMetrics(await ksmResp.text(), options.mode)
  if (ksmMatches.length > 0) {
    throw new Error(`kube-state-metrics still reports Symphony objects: ${ksmMatches.slice(0, 10).join(' | ')}`)
  }

  const [jangarApp, torghutApp] = await Promise.all([
    getArgoApplication('jangar', runCommand),
    getArgoApplication('torghut', runCommand),
  ])

  return {
    mode: options.mode,
    expectedRevision: options.expectedRevision ?? null,
    argocd: {
      root: { syncStatus: rootSync, healthStatus: rootHealth, revision: rootRevision },
      'kargo-delivery': kargoState,
      observability: { syncStatus: obsSync, healthStatus: obsHealth, revision: obsRevision },
      ...symphonyApps,
      jangar: jangarApp
        ? {
            syncStatus: jangarApp.status?.sync?.status,
            healthStatus: jangarApp.status?.health?.status,
            revision: jangarApp.status?.sync?.revision,
          }
        : null,
      torghut: torghutApp
        ? {
            syncStatus: torghutApp.status?.sync?.status,
            healthStatus: torghutApp.status?.health?.status,
            revision: torghutApp.status?.sync?.revision,
          }
        : null,
    },
    symphonyReleaseNamespace: 'NotFound',
    workloadsInJangarAndTorghut: 0,
    serviceDnsRemoved: dnsChecks,
    mimirSymphonyFleetRulesPresent: false,
    ksmSymphonySeriesCount: 0,
  }
}

export const verifyRetirement = async (options: CliOptions = {}, dependencies: VerifyDependencies = {}) => {
  const deps: Required<VerifyDependencies> = {
    ensureCli: dependencies.ensureCli ?? ensureCli,
    runCommand: dependencies.runCommand ?? defaultRunCommand,
    fetchFn: dependencies.fetchFn ?? fetch,
    lookupFn: dependencies.lookupFn ?? (async (hostname: string) => await lookup(hostname)),
    sleepFn: dependencies.sleepFn ?? defaultSleep,
  }
  deps.ensureCli('kubectl')

  const resolved: ResolvedOptions = {
    mode: options.mode ?? 'pruned',
    expectedRevision: options.expectedRevision?.trim() || undefined,
    attempts: options.attempts ?? 60,
    intervalSeconds: options.intervalSeconds ?? 10,
    mimirRulerUrl: options.mimirRulerUrl ?? defaultMimirRulerUrl,
    ksmMetricsUrl: options.ksmMetricsUrl ?? defaultKsmMetricsUrl,
  }

  let lastError: Error | undefined
  for (let attempt = 1; attempt <= resolved.attempts; attempt += 1) {
    try {
      const report = await checkOnce(resolved, deps)
      console.log(JSON.stringify(report, null, 2))
      return report
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      if (attempt < resolved.attempts) {
        console.log(`Attempt ${attempt}/${resolved.attempts} pending: ${lastError.message}`)
        await deps.sleepFn(resolved.intervalSeconds)
      }
    }
  }
  throw lastError ?? new Error('Symphony retirement verification failed')
}

if (import.meta.main) {
  verifyRetirement(parseArgs()).catch((error) => fatal('Symphony retirement verification failed', error))
}
