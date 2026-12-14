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
  health?: { status?: string; message?: string }
}

export type ArgoApplicationCondition = {
  type?: string
  message?: string
  lastTransitionTime?: string
}

export type ArgoApplicationObject = {
  metadata?: {
    name?: string
    annotations?: Record<string, string>
  }
  spec?: {
    source?: { targetRevision?: string; path?: string }
    syncPolicy?: {
      automated?: {
        enabled?: boolean
        prune?: boolean
        selfHeal?: boolean
      } | null
      syncOptions?: string[]
    }
  }
  status?: {
    sync?: { status?: string; revision?: string }
    health?: { status?: string; message?: string }
    reconciledAt?: string
    history?: Array<{
      id?: number
      revision?: string
      deployedAt?: string
      deployStartedAt?: string
      initiatedBy?: { username?: string; automated?: boolean }
    }>
    operationState?: {
      phase?: string
      message?: string
      startedAt?: string
      finishedAt?: string
    }
    conditions?: ArgoApplicationCondition[]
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

const summarizeAnnotations = (annotations: Record<string, string> | undefined): Record<string, string> => {
  if (!annotations) return {}
  const kept: Record<string, string> = {}
  for (const [key, value] of Object.entries(annotations)) {
    if (key.startsWith('argocd.argoproj.io/') || key.startsWith('kargo.akuity.io/')) {
      kept[key] = value
    }
  }
  return kept
}

const summarizeApplication = (
  app: ArgoApplicationObject | null,
  options: { includeAllResources?: boolean; matchResourceSubstring?: string } = {},
) => {
  if (!app) return 'NotFound'
  const resources = app.status?.resources ?? []
  const nonSyncedResources = resources
    .filter(
      (resource) => resource.status !== 'Synced' || (resource.health?.status && resource.health.status !== 'Healthy'),
    )
    .map((resource) => ({
      kind: resource.kind,
      namespace: resource.namespace,
      name: resource.name,
      status: resource.status,
      health: resource.health?.status,
      healthMessage: resource.health?.message,
    }))
  const matchedResources = options.matchResourceSubstring
    ? resources
        .filter((resource) =>
          `${resource.kind ?? ''}/${resource.namespace ?? ''}/${resource.name ?? ''}`
            .toLowerCase()
            .includes(options.matchResourceSubstring!.toLowerCase()),
        )
        .map((resource) => ({
          kind: resource.kind,
          namespace: resource.namespace,
          name: resource.name,
          status: resource.status,
          health: resource.health?.status,
        }))
    : undefined

  return {
    targetRevision: app.spec?.source?.targetRevision ?? null,
    path: app.spec?.source?.path ?? null,
    syncPolicy: app.spec?.syncPolicy ?? null,
    annotations: summarizeAnnotations(app.metadata?.annotations),
    sync: {
      status: app.status?.sync?.status ?? null,
      revision: app.status?.sync?.revision ?? null,
    },
    health: app.status?.health ?? null,
    reconciledAt: app.status?.reconciledAt ?? null,
    recentHistory: (app.status?.history ?? []).slice(-3),
    operationState: app.status?.operationState
      ? {
          phase: app.status.operationState.phase,
          message: app.status.operationState.message,
          startedAt: app.status.operationState.startedAt,
          finishedAt: app.status.operationState.finishedAt,
        }
      : null,
    conditions: (app.status?.conditions ?? []).map((condition) => ({
      type: condition.type,
      message: condition.message,
      lastTransitionTime: condition.lastTransitionTime,
    })),
    resourceCount: resources.length,
    nonSyncedResources: nonSyncedResources.slice(0, 20),
    ...(options.includeAllResources
      ? {
          resources: resources.map((resource) => ({
            kind: resource.kind,
            namespace: resource.namespace,
            name: resource.name,
            status: resource.status,
            health: resource.health?.status,
          })),
        }
      : {}),
    ...(matchedResources ? { matchedResources } : {}),
  }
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
  --attempts <n>                 Retry attempts (default: 45)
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
  let check = await runCommand('git', ['merge-base', '--is-ancestor', expectedRevision, deployedRevision], true)
  if (check.exitCode === 0) return true
  const hasDeployed = await runCommand('git', ['cat-file', '-e', `${deployedRevision}^{commit}`], true)
  if (hasDeployed.exitCode !== 0) {
    await runCommand('git', ['fetch', '--no-tags', 'origin', 'main'], true)
    check = await runCommand('git', ['merge-base', '--is-ancestor', expectedRevision, deployedRevision], true)
  }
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

  if (targetRevision !== 'main' && targetRevision !== 'kargo/symphony') {
    throw new Error(
      `Application/${expected.appName} targetRevision is '${targetRevision}', expected 'main' or 'kargo/symphony'`,
    )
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

export const findSymphonyKsmMetrics = (metricsText: string, allowArgoHistory: boolean): string[] => {
  const matches: string[] = []
  for (const rawLine of metricsText.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (!/symphony/i.test(line)) continue
    if (allowArgoHistory && line.startsWith('kube_argocd_application_deployment_history_info{')) {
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

const collectDiagnosticSnapshot = async (options: ResolvedOptions, deps: Required<VerifyDependencies>) => {
  const { runCommand, fetchFn, lookupFn } = deps
  const safeApp = async (
    name: string,
    summaryOpts?: { includeAllResources?: boolean; matchResourceSubstring?: string },
  ) => {
    try {
      const app = await getArgoApplication(name, runCommand)
      return summarizeApplication(app, summaryOpts)
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  const [
    root,
    kargoDelivery,
    observability,
    symphony,
    symphonyJangar,
    symphonyTorghut,
    jangar,
    torghut,
    symphonyReleaseNs,
    jangarWorkloads,
    torghutWorkloads,
  ] = await Promise.all([
    safeApp('root'),
    safeApp('kargo-delivery', { matchResourceSubstring: 'symphony' }),
    safeApp('observability'),
    safeApp('symphony', { includeAllResources: true }),
    safeApp('symphony-jangar', { includeAllResources: true }),
    safeApp('symphony-torghut', { includeAllResources: true }),
    safeApp('jangar'),
    safeApp('torghut'),
    runCommand('kubectl', ['get', 'namespace', 'symphony-release', '-o', 'json'], true),
    runCommand('kubectl', ['get', 'deployments,replicasets,pods', '-n', 'jangar', '-o', 'json'], true),
    runCommand('kubectl', ['get', 'deployments,replicasets,pods', '-n', 'torghut', '-o', 'json'], true),
  ])

  const extractSymphonyWorkloads = (result: CommandResult) => {
    if (result.exitCode !== 0) return { error: result.stderr || result.stdout }
    try {
      const list = JSON.parse(result.stdout) as KubernetesList
      return (list.items ?? [])
        .filter((item) => /symphony/i.test(item.metadata?.name ?? ''))
        .map((item) => `${item.kind ?? 'Object'}/${item.metadata?.name ?? '?'}`)
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }

  let nsSummary: unknown = 'NotFound'
  if (!isNotFound(symphonyReleaseNs)) {
    if (symphonyReleaseNs.exitCode !== 0) {
      nsSummary = { error: symphonyReleaseNs.stderr || symphonyReleaseNs.stdout }
    } else {
      try {
        const parsed = JSON.parse(symphonyReleaseNs.stdout) as {
          metadata?: { deletionTimestamp?: string }
          status?: { phase?: string }
        }
        nsSummary = {
          phase: parsed.status?.phase ?? null,
          deletionTimestamp: parsed.metadata?.deletionTimestamp ?? null,
        }
      } catch {
        nsSummary = symphonyReleaseNs.stdout.slice(0, 200)
      }
    }
  }

  const dns = await Promise.all(
    symphonyServiceHosts.map(async (hostname) => {
      try {
        const resolved = await lookupFn(hostname)
        return { hostname, resolved: true, address: resolved.address }
      } catch (error) {
        return { hostname, resolved: false, code: (error as NodeJS.ErrnoException)?.code ?? String(error) }
      }
    }),
  )

  let mimir: unknown
  try {
    const resp = await fetchFn(options.mimirRulerUrl, {
      headers: { 'X-Scope-OrgID': 'anonymous' },
      signal: AbortSignal.timeout(15_000),
    })
    const body = resp.ok ? await resp.text() : ''
    mimir = {
      status: resp.status,
      hasSymphonyRules: /symphony-fleet\.rules|symphony_deployment_enabled|SymphonyNoLeader/i.test(body),
    }
  } catch (error) {
    mimir = { error: error instanceof Error ? error.message : String(error) }
  }

  let ksm: unknown
  try {
    const resp = await fetchFn(options.ksmMetricsUrl, { signal: AbortSignal.timeout(15_000) })
    const body = resp.ok ? await resp.text() : ''
    const matches = resp.ok ? findSymphonyKsmMetrics(body, true) : []
    ksm = { status: resp.status, matchCount: matches.length, sample: matches.slice(0, 10) }
  } catch (error) {
    ksm = { error: error instanceof Error ? error.message : String(error) }
  }

  return {
    timestamp: new Date().toISOString(),
    mode: options.mode,
    expectedRevision: options.expectedRevision ?? null,
    argocd: {
      root,
      'kargo-delivery': kargoDelivery,
      observability,
      symphony,
      'symphony-jangar': symphonyJangar,
      'symphony-torghut': symphonyTorghut,
      jangar,
      torghut,
    },
    symphonyReleaseNamespace: nsSummary,
    symphonyWorkloads: {
      jangar: extractSymphonyWorkloads(jangarWorkloads),
      torghut: extractSymphonyWorkloads(torghutWorkloads),
    },
    dns,
    mimir,
    ksm,
  }
}

const checkOnce = async (options: ResolvedOptions, deps: Required<VerifyDependencies>) => {
  const { runCommand, fetchFn, lookupFn } = deps

  const rootApp = await getArgoApplication('root', runCommand)
  const rootSummary = rootApp
    ? {
        syncStatus: rootApp.status?.sync?.status ?? 'Unknown',
        healthStatus: rootApp.status?.health?.status ?? 'Unknown',
        revision: rootApp.status?.sync?.revision ?? '',
        automatedSync: Boolean(rootApp.spec?.syncPolicy?.automated),
      }
    : null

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

  let kargoState: unknown = null
  let symphonyReleaseNamespace: string = 'NotCheckedInPrunedMode'
  if (options.mode === 'retired') {
    const kargoApp = await getArgoApplication('kargo-delivery', runCommand)
    if (!kargoApp) throw new Error('Application/kargo-delivery not found in argocd')
    const cleanKargo = assertKargoDeliveryClean(kargoApp)
    if (!(await isRevisionAtLeast(cleanKargo.revision, options.expectedRevision, runCommand))) {
      throw new Error(
        `Application/kargo-delivery revision ${cleanKargo.revision} does not yet contain ${options.expectedRevision}`,
      )
    }
    kargoState = cleanKargo

    const symphonyReleaseNs = await runCommand('kubectl', ['get', 'namespace', 'symphony-release', '-o', 'json'], true)
    if (!isNotFound(symphonyReleaseNs)) {
      throw new Error(
        `Namespace/symphony-release still exists: ${symphonyReleaseNs.stdout.slice(0, 300) || symphonyReleaseNs.stderr}`,
      )
    }
    symphonyReleaseNamespace = 'NotFound'
  } else {
    const kargoApp = await getArgoApplication('kargo-delivery', runCommand)
    kargoState = kargoApp
      ? {
          syncStatus: kargoApp.status?.sync?.status ?? 'Unknown',
          healthStatus: kargoApp.status?.health?.status ?? 'Unknown',
          revision: kargoApp.status?.sync?.revision ?? '',
        }
      : 'NotFound'
  }

  const symphonyTorghutApp = await getArgoApplication('symphony-torghut', runCommand)
  if (symphonyTorghutApp) {
    throw new Error('Application/symphony-torghut still exists in argocd')
  }

  const symApp = await getArgoApplication('symphony', runCommand)
  const symJangarApp = await getArgoApplication('symphony-jangar', runCommand)
  let symphonyApps: Record<string, unknown>
  let pendingManualRootSync = false

  if (options.mode === 'pruned') {
    if (!symApp) throw new Error('Application/symphony not found during pruned phase')
    const symState = assertPrunedPvcOnlyApp(symApp, {
      appName: 'symphony',
      pvcName: 'symphony-workspace',
      namespace: 'jangar',
    })
    if (!symJangarApp) throw new Error('Application/symphony-jangar not found during pruned phase')
    const symJangarState = assertPrunedPvcOnlyApp(symJangarApp, {
      appName: 'symphony-jangar',
      pvcName: 'symphony-workspace-jangar',
      namespace: 'jangar',
    })
    symphonyApps = { symphony: symState, 'symphony-jangar': symJangarState, 'symphony-torghut': 'NotFound' }
  } else {
    const symResult = symApp
      ? assertPrunedPvcOnlyApp(symApp, {
          appName: 'symphony',
          pvcName: 'symphony-workspace',
          namespace: 'jangar',
        })
      : 'NotFound'
    const symJangarResult = symJangarApp
      ? assertPrunedPvcOnlyApp(symJangarApp, {
          appName: 'symphony-jangar',
          pvcName: 'symphony-workspace-jangar',
          namespace: 'jangar',
        })
      : 'NotFound'
    pendingManualRootSync = Boolean(symApp || symJangarApp)
    symphonyApps = { symphony: symResult, 'symphony-jangar': symJangarResult, 'symphony-torghut': 'NotFound' }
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
  const allowArgoHistory = options.mode === 'pruned' || pendingManualRootSync
  const ksmMatches = findSymphonyKsmMetrics(await ksmResp.text(), allowArgoHistory)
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
    pendingManualRootSync,
    argocd: {
      root: rootSummary,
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
    symphonyReleaseNamespace,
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
    attempts: options.attempts ?? 45,
    intervalSeconds: options.intervalSeconds ?? 10,
    mimirRulerUrl: options.mimirRulerUrl ?? defaultMimirRulerUrl,
    ksmMetricsUrl: options.ksmMetricsUrl ?? defaultKsmMetricsUrl,
  }

  let lastError: Error | undefined
  let lastSnapshotReason: string | undefined
  for (let attempt = 1; attempt <= resolved.attempts; attempt += 1) {
    try {
      const report = await checkOnce(resolved, deps)
      console.log(JSON.stringify(report, null, 2))
      return report
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      const shouldDumpSnapshot =
        attempt === 1 || attempt === resolved.attempts || lastError.message !== lastSnapshotReason
      if (shouldDumpSnapshot) {
        lastSnapshotReason = lastError.message
        const snapshot = await collectDiagnosticSnapshot(resolved, deps)
        console.log(
          `Diagnostic snapshot (attempt ${attempt}/${resolved.attempts}):\n${JSON.stringify(snapshot, null, 2)}`,
        )
      }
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
