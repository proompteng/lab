#!/usr/bin/env bun

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

import { type ArgoApplicationStatus, parseArgoApplicationStatus } from '../shared/argo'
import { ensureCli, fatal, repoRoot } from '../shared/cli'

type CliOptions = {
  namespace?: string
  deployment?: string
  containerName?: string
  kustomizationPath?: string
  imageName?: string
  argoNamespace?: string
  argoApplication?: string
  rolloutTimeout?: string
  healthAttempts?: number
  healthIntervalSeconds?: number
  expectedRevision?: string
  expectedRevisionMode?: 'exact' | 'ancestor'
  requireSynced?: boolean
  serviceBaseUrl?: string
}

export type CommandResult = {
  stdout: string
  stderr: string
  exitCode: number
}

export type KubernetesPodList = {
  items?: Array<{
    metadata?: { name?: string }
    spec?: {
      containers?: Array<{ name?: string; image?: string }>
    }
    status?: {
      containerStatuses?: Array<{ name?: string; imageID?: string; ready?: boolean }>
    }
  }>
}

export type KubernetesDeployment = {
  metadata?: {
    name?: string
    namespace?: string
    generation?: number
  }
  spec?: {
    replicas?: number
    template?: {
      spec?: {
        containers?: Array<{ name?: string; image?: string }>
        volumes?: Array<{ name?: string; persistentVolumeClaim?: { claimName?: string } }>
      }
    }
  }
  status?: {
    observedGeneration?: number
    replicas?: number
    readyReplicas?: number
    availableReplicas?: number
    updatedReplicas?: number
  }
}

export type ArgoApplicationResource = {
  kind?: string
  namespace?: string
  name?: string
  status?: string
  health?: {
    status?: string
  }
}

export type ArgoApplicationObject = {
  status?: {
    resources?: ArgoApplicationResource[]
  }
}

export type ExpectedDeploymentState = {
  digest: string
  deploymentName: string
  replicas: number
  workspacePvcName: string
}

export type DisabledDeploymentSummary = {
  name: string
  specReplicas: 0
  statusReplicas: 0
  readyReplicas: 0
  availableReplicas: 0
  updatedReplicas: 0
  image: string
  workspacePvcName: string
}

export type InactiveServiceSummary = {
  url: string
  inactive: true
  reason: string
}

export type VerifyDeploymentDependencies = {
  ensureCli?: (binary: string) => void
  runCommand?: (command: string, args: string[], allowFailure?: boolean) => Promise<CommandResult>
  fetchFn?: typeof fetch
  sleepFn?: (seconds: number) => Promise<unknown>
}

type ResolvedOptions = {
  namespace: string
  deployment: string
  containerName: string
  kustomizationPath: string
  imageName: string
  argoNamespace: string
  argoApplication: string
  rolloutTimeout: string
  healthAttempts: number
  healthIntervalSeconds: number
  expectedRevision?: string
  expectedRevisionMode: 'exact' | 'ancestor'
  requireSynced: boolean
  serviceBaseUrl: string
}

type JsonRecord = Record<string, unknown>

const defaultNamespace = 'jangar'
const defaultDeployment = 'symphony'
const defaultContainerName = 'symphony'
const defaultKustomizationPath = 'argocd/applications/symphony/kustomization.yaml'
const defaultImageName = 'registry.ide-newton.ts.net/lab/symphony'
const defaultArgoNamespace = 'argocd'
const defaultArgoApplication = 'symphony'
const defaultRolloutTimeout = '10m'
const defaultHealthAttempts = 60
const defaultHealthIntervalSeconds = 10
const defaultServiceBaseUrl = 'http://symphony.jangar.svc.cluster.local:8080'
const shaPattern = /^[0-9a-f]{40}$/i
const supportedRevisionModes = ['exact', 'ancestor'] as const

const resolvePath = (value: string) => resolve(repoRoot, value)

const stripYamlValueQuotes = (value: string): string => value.replace(/^['"]|['"]$/g, '')

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

const parseYamlDocuments = (source: string): unknown[] => {
  const parsed: unknown = Bun.YAML.parse(source)
  if (parsed === null || parsed === undefined) return []
  return Array.isArray(parsed) ? parsed : [parsed]
}

const findKustomizationFile = (dirPath: string): string => {
  for (const filename of ['kustomization.yaml', 'kustomization.yml', 'Kustomization']) {
    const candidate = join(dirPath, filename)
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`Unable to find kustomization file in ${dirPath}`)
}

const extractWorkspaceClaimName = (document: JsonRecord): string | undefined => {
  const spec = isRecord(document.spec) ? document.spec : undefined
  const template = isRecord(spec?.template) ? spec.template : undefined
  const podSpec = isRecord(template?.spec) ? template.spec : undefined
  const volumes = Array.isArray(podSpec?.volumes) ? podSpec.volumes : []
  for (const volume of volumes) {
    if (!isRecord(volume) || volume.name !== 'workspace') continue
    const pvc = isRecord(volume.persistentVolumeClaim) ? volume.persistentVolumeClaim : undefined
    const claimName = asString(pvc?.claimName)?.trim()
    if (claimName) return claimName
  }
  return undefined
}

type OverlayResolution = {
  deploymentName?: string
  replicas?: number
  workspacePvcName?: string
  pvcExplicitlyPatched: boolean
  pvcNames: Set<string>
}

const resolveKustomizationOverlay = (kustomizationPath: string, visited = new Set<string>()): OverlayResolution => {
  const absolutePath = resolve(kustomizationPath)
  if (visited.has(absolutePath)) {
    throw new Error(`Detected cyclic kustomization reference at ${absolutePath}`)
  }
  visited.add(absolutePath)

  const dir = dirname(absolutePath)
  const [rawDoc] = parseYamlDocuments(readFileSync(absolutePath, 'utf8'))
  if (!isRecord(rawDoc)) {
    throw new Error(`Invalid kustomization YAML at ${absolutePath}`)
  }

  let deploymentName: string | undefined
  let replicas: number | undefined
  let workspacePvcName: string | undefined
  let pvcExplicitlyPatched = false
  const pvcNames = new Set<string>()

  const resourceEntries = [
    ...(Array.isArray(rawDoc.resources) ? rawDoc.resources : []),
    ...(Array.isArray(rawDoc.bases) ? rawDoc.bases : []),
  ]

  for (const entry of resourceEntries) {
    if (typeof entry !== 'string' || /^(?:https?:\/\/|git::)/.test(entry)) continue
    const targetPath = resolve(dir, entry)
    if (!existsSync(targetPath)) {
      throw new Error(`Kustomization resource '${entry}' referenced from ${absolutePath} does not exist`)
    }
    if (statSync(targetPath).isDirectory()) {
      const child = resolveKustomizationOverlay(findKustomizationFile(targetPath), visited)
      if (child.deploymentName !== undefined) {
        deploymentName = child.deploymentName
        replicas = child.replicas
        workspacePvcName = child.workspacePvcName
        pvcExplicitlyPatched = child.pvcExplicitlyPatched
      }
      for (const name of child.pvcNames) pvcNames.add(name)
      continue
    }

    for (const doc of parseYamlDocuments(readFileSync(targetPath, 'utf8'))) {
      if (!isRecord(doc)) continue
      const metadata = isRecord(doc.metadata) ? doc.metadata : undefined
      const name = asString(metadata?.name)?.trim()
      if (doc.kind === 'PersistentVolumeClaim' && name) {
        pvcNames.add(name)
      }
      if (doc.kind === 'Deployment' && name) {
        const spec = isRecord(doc.spec) ? doc.spec : undefined
        deploymentName = name
        replicas = typeof spec?.replicas === 'number' ? spec.replicas : 1
        workspacePvcName = extractWorkspaceClaimName(doc)
        pvcExplicitlyPatched = false
      }
    }
  }

  const baseDeploymentName = deploymentName

  const applyStrategicPatch = (doc: unknown, targetKind?: string, targetName?: string) => {
    if (!isRecord(doc)) return
    const kind = asString(doc.kind) ?? targetKind
    if (kind !== 'Deployment') return
    const metadata = isRecord(doc.metadata) ? doc.metadata : undefined
    const patchName = asString(metadata?.name)?.trim() ?? targetName
    if (patchName && deploymentName && patchName !== deploymentName && patchName !== baseDeploymentName) return

    const spec = isRecord(doc.spec) ? doc.spec : undefined
    if (typeof spec?.replicas === 'number') {
      replicas = spec.replicas
    }
    const patchedClaim = extractWorkspaceClaimName(doc)
    if (patchedClaim) {
      workspacePvcName = patchedClaim
      pvcExplicitlyPatched = true
    }
  }

  const applyJsonPatch = (operations: unknown[], targetKind?: string, targetName?: string) => {
    if (targetKind !== 'Deployment') return
    if (targetName && deploymentName && targetName !== deploymentName && targetName !== baseDeploymentName) return
    for (const op of operations) {
      if (!isRecord(op)) continue
      const action = asString(op.op)
      if ((action === 'replace' || action === 'add') && op.path === '/spec/replicas' && typeof op.value === 'number') {
        replicas = op.value
      }
    }
  }

  const patchEntries = [
    ...(Array.isArray(rawDoc.patchesStrategicMerge) ? rawDoc.patchesStrategicMerge.map((path) => ({ path })) : []),
    ...(Array.isArray(rawDoc.patches) ? rawDoc.patches : []),
  ]

  for (const patchEntry of patchEntries) {
    if (!isRecord(patchEntry)) continue
    const target = isRecord(patchEntry.target) ? patchEntry.target : undefined
    const targetKind = asString(target?.kind)
    const targetName = asString(target?.name)
    const patchPath = asString(patchEntry.path)
    const inlinePatch = asString(patchEntry.patch)

    const patchSource = patchPath
      ? readFileSync(resolve(dir, patchPath), 'utf8')
      : inlinePatch
        ? inlinePatch
        : undefined
    if (!patchSource) continue

    const parsed: unknown = Bun.YAML.parse(patchSource)
    if (Array.isArray(parsed) && parsed.every((item) => isRecord(item) && typeof item.op === 'string')) {
      applyJsonPatch(parsed, targetKind, targetName)
      continue
    }
    for (const doc of parseYamlDocuments(patchSource)) {
      applyStrategicPatch(doc, targetKind, targetName)
    }
  }

  const namePrefix = asString(rawDoc.namePrefix) ?? ''
  const nameSuffix = asString(rawDoc.nameSuffix) ?? ''
  const transformedPvcs = new Set<string>()
  for (const name of pvcNames) {
    transformedPvcs.add(`${namePrefix}${name}${nameSuffix}`)
  }

  if (deploymentName) {
    deploymentName = `${namePrefix}${deploymentName}${nameSuffix}`
  }
  if (workspacePvcName && !pvcExplicitlyPatched && pvcNames.has(workspacePvcName)) {
    workspacePvcName = `${namePrefix}${workspacePvcName}${nameSuffix}`
  }

  if (Array.isArray(rawDoc.replicas)) {
    for (const replicaOverride of rawDoc.replicas) {
      if (!isRecord(replicaOverride)) continue
      const name = asString(replicaOverride.name)?.trim()
      if ((name === baseDeploymentName || name === deploymentName) && typeof replicaOverride.count === 'number') {
        replicas = replicaOverride.count
      }
    }
  }

  return {
    deploymentName,
    replicas,
    workspacePvcName,
    pvcExplicitlyPatched,
    pvcNames: transformedPvcs,
  }
}

export const extractExpectedDigest = (kustomizationSource: string, imageName: string): string => {
  const lines = kustomizationSource.split(/\r?\n/)
  let inImageBlock = false

  for (const line of lines) {
    const trimmed = line.trim()
    const nameMatch = trimmed.match(/^-?\s*name:\s*(.+)$/)
    if (nameMatch) {
      inImageBlock = stripYamlValueQuotes(nameMatch[1].trim()) === imageName
      continue
    }
    if (!inImageBlock) {
      continue
    }

    const digestMatch = trimmed.match(/^digest:\s*(.+)$/)
    if (digestMatch) {
      const digest = stripYamlValueQuotes(digestMatch[1].trim())
      return digest.includes('@') ? digest.slice(digest.lastIndexOf('@') + 1) : digest
    }
  }

  throw new Error(`Unable to find digest for image '${imageName}' in kustomization`)
}

export const extractExpectedDeploymentState = (
  kustomizationPath: string,
  imageName: string,
): ExpectedDeploymentState => {
  const absolutePath = resolve(kustomizationPath)
  const digest = extractExpectedDigest(readFileSync(absolutePath, 'utf8'), imageName)
  const resolved = resolveKustomizationOverlay(absolutePath)

  if (!resolved.deploymentName) {
    throw new Error(`Unable to resolve Deployment manifest from ${absolutePath}`)
  }
  if (resolved.replicas === undefined || !Number.isInteger(resolved.replicas) || resolved.replicas < 0) {
    throw new Error(
      `Invalid desired replica count (${String(resolved.replicas)}) for Deployment ${resolved.deploymentName} in ${absolutePath}`,
    )
  }
  if (!resolved.workspacePvcName) {
    throw new Error(
      `Unable to resolve workspace PVC claimName for Deployment ${resolved.deploymentName} in ${absolutePath}`,
    )
  }

  return {
    digest,
    deploymentName: resolved.deploymentName,
    replicas: resolved.replicas,
    workspacePvcName: resolved.workspacePvcName,
  }
}

const defaultRunCommand = async (command: string, args: string[], allowFailure = false): Promise<CommandResult> => {
  const subprocess = Bun.spawn([command, ...args], { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exitCode] = await Promise.all([
    subprocess.stdout ? new Response(subprocess.stdout).text() : Promise.resolve(''),
    subprocess.stderr ? new Response(subprocess.stderr).text() : Promise.resolve(''),
    subprocess.exited,
  ])

  if (exitCode !== 0 && !allowFailure) {
    throw new Error(`Command failed (${exitCode}): ${command} ${args.join(' ')}\n${stderr || stdout}`.trim())
  }

  return { stdout, stderr, exitCode }
}

const validateExpectedRevisionMode = (mode: string | undefined): 'exact' | 'ancestor' => {
  if (!mode) return 'exact'
  if (!supportedRevisionModes.includes(mode as (typeof supportedRevisionModes)[number])) {
    throw new Error(`Unknown --expected-revision-mode: ${mode}. Expected: ${supportedRevisionModes.join(', ')}`)
  }
  return mode as 'exact' | 'ancestor'
}

const isExpectedRevisionSatisfied = async (
  statusRevision: string,
  expectedRevision: string,
  mode: 'exact' | 'ancestor',
  runCommand: (command: string, args: string[], allowFailure?: boolean) => Promise<CommandResult>,
): Promise<boolean> => {
  if (!shaPattern.test(statusRevision) || !shaPattern.test(expectedRevision)) return false
  if (statusRevision === expectedRevision) return true
  if (mode === 'exact') return false

  const ancestry = await runCommand('git', ['merge-base', '--is-ancestor', expectedRevision, statusRevision], true)
  if (ancestry.exitCode === 0) return true
  if (ancestry.exitCode === 1) return false
  throw new Error(`Unable to validate revision ancestry: ${(ancestry.stderr || ancestry.stdout || '').trim()}`)
}

const parseArgs = (argv: string[]): CliOptions => {
  const options: CliOptions = {}

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      console.log(`Usage: bun run packages/scripts/src/symphony/verify-deployment.ts [options]

Options:
  --namespace <name>
  --deployment <name>
  --container-name <name>
  --kustomization-path <path>
  --image-name <registry/repository>
  --argo-namespace <name>
  --argo-application <name>
  --rollout-timeout <duration>
  --health-attempts <number>
  --health-interval-seconds <number>
  --expected-revision <sha>
  --expected-revision-mode <exact|ancestor>
  --require-synced
  --service-base-url <url>`)
      process.exit(0)
    }

    if (arg === '--require-synced') {
      options.requireSynced = true
      continue
    }

    if (!arg.startsWith('--')) {
      throw new Error(`Unknown argument: ${arg}`)
    }

    const [flag, inlineValue] = arg.includes('=') ? arg.split(/=(.*)/s, 2) : [arg, undefined]
    const value = inlineValue ?? argv[index + 1]
    if (inlineValue === undefined) {
      index += 1
    }
    if (value === undefined) {
      throw new Error(`Missing value for ${flag}`)
    }

    switch (flag) {
      case '--namespace':
        options.namespace = value
        break
      case '--deployment':
        options.deployment = value
        break
      case '--container-name':
        options.containerName = value
        break
      case '--kustomization-path':
        options.kustomizationPath = value
        break
      case '--image-name':
        options.imageName = value
        break
      case '--argo-namespace':
        options.argoNamespace = value
        break
      case '--argo-application':
        options.argoApplication = value
        break
      case '--rollout-timeout':
        options.rolloutTimeout = value
        break
      case '--health-attempts':
        options.healthAttempts = Number.parseInt(value, 10)
        break
      case '--health-interval-seconds':
        options.healthIntervalSeconds = Number.parseInt(value, 10)
        break
      case '--expected-revision':
        options.expectedRevision = value
        break
      case '--expected-revision-mode':
        options.expectedRevisionMode = value as 'exact' | 'ancestor'
        break
      case '--service-base-url':
        options.serviceBaseUrl = value
        break
      default:
        throw new Error(`Unknown option: ${flag}`)
    }
  }

  return options
}

const resolveOptions = (options: CliOptions): ResolvedOptions => ({
  namespace: options.namespace ?? defaultNamespace,
  deployment: options.deployment ?? defaultDeployment,
  containerName: options.containerName ?? defaultContainerName,
  kustomizationPath: resolvePath(options.kustomizationPath ?? defaultKustomizationPath),
  imageName: options.imageName ?? defaultImageName,
  argoNamespace: options.argoNamespace ?? defaultArgoNamespace,
  argoApplication: options.argoApplication ?? defaultArgoApplication,
  rolloutTimeout: options.rolloutTimeout ?? defaultRolloutTimeout,
  healthAttempts: options.healthAttempts ?? defaultHealthAttempts,
  healthIntervalSeconds: options.healthIntervalSeconds ?? defaultHealthIntervalSeconds,
  expectedRevision: options.expectedRevision?.trim() || undefined,
  expectedRevisionMode: validateExpectedRevisionMode(options.expectedRevisionMode),
  requireSynced: options.requireSynced ?? false,
  serviceBaseUrl: options.serviceBaseUrl ?? defaultServiceBaseUrl,
})

const defaultSleep = (seconds: number) => new Promise((resolvePromise) => setTimeout(resolvePromise, seconds * 1000))

type RetryOptions = {
  attempts: number
  intervalSeconds: number
  sleepFn?: (seconds: number) => Promise<unknown>
  onRetry?: (attempt: number, error: Error) => void
}

export const retryOperation = async <T>(operation: () => Promise<T>, options: RetryOptions): Promise<T> => {
  const sleepFn = options.sleepFn ?? defaultSleep
  let lastError: Error | undefined
  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      if (attempt === options.attempts) break
      options.onRetry?.(attempt, lastError)
      await sleepFn(options.intervalSeconds)
    }
  }
  throw lastError ?? new Error('Operation did not run because retry attempts were not positive')
}

export const assertArgoManagedWorkspacePvc = (
  application: ArgoApplicationObject,
  expected: { namespace: string; pvcName: string; applicationName: string },
): ArgoApplicationResource => {
  const resources = application.status?.resources ?? []
  const pvc = resources.find(
    (resource) =>
      resource.kind === 'PersistentVolumeClaim' &&
      resource.namespace === expected.namespace &&
      resource.name === expected.pvcName,
  )
  if (!pvc) {
    throw new Error(
      `Argo application ${expected.applicationName} is missing preserved PersistentVolumeClaim ${expected.namespace}/${expected.pvcName}`,
    )
  }
  if (pvc.status !== 'Synced' || pvc.health?.status !== 'Healthy') {
    throw new Error(
      `Preserved PersistentVolumeClaim ${expected.namespace}/${expected.pvcName} in Argo application ${expected.applicationName} is not Synced/Healthy (status=${pvc.status ?? 'unknown'}, health=${pvc.health?.status ?? 'unknown'})`,
    )
  }
  return pvc
}

const verifyArgoHealth = async (
  options: ResolvedOptions,
  expectedPvcName: string | undefined,
  runCommand: (command: string, args: string[], allowFailure?: boolean) => Promise<CommandResult>,
  sleepFn: (seconds: number) => Promise<unknown>,
): Promise<ArgoApplicationStatus> => {
  for (let attempt = 1; attempt <= options.healthAttempts; attempt += 1) {
    const statusOutput = await runCommand('kubectl', [
      'get',
      'application',
      options.argoApplication,
      '-n',
      options.argoNamespace,
      '-o',
      'json',
    ])
    const status = parseArgoApplicationStatus(statusOutput.stdout)
    const rawApplication = JSON.parse(statusOutput.stdout) as ArgoApplicationObject
    const revisionSatisfied = options.expectedRevision
      ? await isExpectedRevisionSatisfied(
          status.revision,
          options.expectedRevision,
          options.expectedRevisionMode,
          runCommand,
        )
      : true

    const healthy = status.healthStatus === 'Healthy'
    const synced = !options.requireSynced || status.syncStatus === 'Synced'

    let pvcError: Error | undefined
    if (healthy && synced && revisionSatisfied) {
      if (expectedPvcName) {
        try {
          assertArgoManagedWorkspacePvc(rawApplication, {
            namespace: options.namespace,
            pvcName: expectedPvcName,
            applicationName: options.argoApplication,
          })
        } catch (error) {
          pvcError = error instanceof Error ? error : new Error(String(error))
        }
      }
      if (!pvcError) {
        return status
      }
    }

    if (attempt === options.healthAttempts) {
      if (pvcError) {
        throw pvcError
      }
      throw new Error(
        `Argo application ${options.argoApplication} did not become healthy/synced in time (health=${status.healthStatus}, sync=${status.syncStatus}, revision=${status.revision})`,
      )
    }

    const pvcDetail = pvcError ? ` pvcError=${pvcError.message}` : ''
    console.log(
      `Attempt ${attempt}: sync=${status.syncStatus} health=${status.healthStatus} revision=${status.revision} desired=${status.desiredRevision}${pvcDetail}`,
    )
    await sleepFn(options.healthIntervalSeconds)
  }

  throw new Error(`Argo application ${options.argoApplication} verification did not run`)
}

const verifyServiceHealth = async (serviceBaseUrl: string, fetchFn: typeof fetch) => {
  const livezResponse = await fetchFn(new URL('/livez', serviceBaseUrl))
  if (!livezResponse.ok) {
    throw new Error(`/livez returned ${livezResponse.status}`)
  }

  const stateResponse = await fetchFn(new URL('/api/v1/state', serviceBaseUrl))
  if (!stateResponse.ok) {
    throw new Error(`/api/v1/state returned ${stateResponse.status}`)
  }

  const stateBody = (await stateResponse.json()) as { leader?: { isLeader?: boolean }; instance?: { name?: string } }
  if (stateBody.leader?.isLeader !== true) {
    throw new Error('Symphony state endpoint did not report leader.isLeader=true')
  }

  return stateBody
}

const extractErrorCode = (error: unknown): string | undefined => {
  if (!isRecord(error)) return undefined
  const directCode = asString(error.code)
  if (directCode) return directCode
  return isRecord(error.cause) ? asString(error.cause.code) : undefined
}

export const verifyServiceInactive = async (
  serviceBaseUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<InactiveServiceSummary> => {
  const livezUrl = new URL('/livez', serviceBaseUrl)
  try {
    const response = await fetchFn(livezUrl, { signal: AbortSignal.timeout(5_000) })
    throw new Error(
      `Expected disabled Symphony service at ${livezUrl.toString()} to refuse connections, but received HTTP ${response.status}`,
    )
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Expected disabled Symphony service')) {
      throw error
    }
    const code = extractErrorCode(error)
    const name = error instanceof Error ? error.name : undefined
    const message = error instanceof Error ? error.message : String(error)

    if (code === 'ConnectionRefused' || code === 'ECONNREFUSED') {
      return {
        url: livezUrl.toString(),
        inactive: true,
        reason: code,
      }
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      throw new Error(
        `Expected preserved Service DNS identity for disabled Symphony service at ${livezUrl.toString()}, but DNS resolution failed (${code}): ${message}`,
      )
    }
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new Error(
        `Timed out probing disabled Symphony service at ${livezUrl.toString()}; expected active connection refusal from zero-endpoint Service`,
      )
    }
    throw new Error(
      `Unexpected error probing disabled Symphony service at ${livezUrl.toString()} (${code ?? name ?? 'unknown'}): ${message}`,
    )
  }
}

export const imageReferenceMatchesDigest = (imageReference: string, expectedDigest: string): boolean => {
  const normalizedImageReference = imageReference.trim()
  const normalizedDigest = expectedDigest.trim()
  return (
    normalizedImageReference === normalizedDigest ||
    normalizedImageReference.endsWith(`@${normalizedDigest}`) ||
    normalizedImageReference.endsWith(`://${normalizedDigest}`)
  )
}

export const selectReadyContainerImages = (
  podList: KubernetesPodList,
  containerName: string,
): Array<{ pod: string; image: string; imageID: string | null }> =>
  (podList.items ?? []).flatMap((pod) => {
    const image = (pod.spec?.containers ?? []).find((candidate) => candidate.name === containerName)?.image
    if (!image) return []
    return (pod.status?.containerStatuses ?? [])
      .filter((status) => status.name === containerName && status.ready === true)
      .map((status) => ({
        pod: pod.metadata?.name ?? 'unknown',
        image,
        imageID: status.imageID?.trim() || null,
      }))
  })

export const assertDisabledDeploymentState = (
  deployment: KubernetesDeployment,
  expected: {
    deploymentName: string
    containerName: string
    expectedDigest: string
    workspacePvcName: string
  },
): DisabledDeploymentSummary => {
  if (deployment.spec?.replicas !== 0) {
    throw new Error(
      `Expected disabled deployment ${expected.deploymentName} to have spec.replicas=0, got ${String(deployment.spec?.replicas)}`,
    )
  }

  const generation = deployment.metadata?.generation ?? 0
  const observedGeneration = deployment.status?.observedGeneration ?? 0
  if (observedGeneration < generation) {
    throw new Error(
      `Deployment ${expected.deploymentName} status.observedGeneration (${observedGeneration}) lags metadata.generation (${generation})`,
    )
  }

  for (const field of ['replicas', 'readyReplicas', 'availableReplicas', 'updatedReplicas'] as const) {
    const count = deployment.status?.[field] ?? 0
    if (count !== 0) {
      throw new Error(`Expected disabled deployment ${expected.deploymentName} status.${field}=0, got ${count}`)
    }
  }

  const container = (deployment.spec?.template?.spec?.containers ?? []).find(
    (candidate) => candidate.name === expected.containerName,
  )
  if (!container?.image || !imageReferenceMatchesDigest(container.image, expected.expectedDigest)) {
    throw new Error(
      `Disabled deployment ${expected.deploymentName} container '${expected.containerName}' image '${container?.image ?? 'missing'}' does not match expected digest ${expected.expectedDigest}`,
    )
  }

  const workspaceVolume = (deployment.spec?.template?.spec?.volumes ?? []).find((volume) => volume.name === 'workspace')
  const claimName = workspaceVolume?.persistentVolumeClaim?.claimName
  if (claimName !== expected.workspacePvcName) {
    throw new Error(
      `Disabled deployment ${expected.deploymentName} workspace PVC claimName '${claimName ?? 'missing'}' does not match expected '${expected.workspacePvcName}'`,
    )
  }

  return {
    name: deployment.metadata?.name ?? expected.deploymentName,
    specReplicas: 0,
    statusReplicas: 0,
    readyReplicas: 0,
    availableReplicas: 0,
    updatedReplicas: 0,
    image: container.image,
    workspacePvcName: claimName,
  }
}

export const assertNoActivePods = (podList: KubernetesPodList, deploymentName: string): void => {
  const pods = podList.items ?? []
  if (pods.length > 0) {
    const names = pods.map((pod) => pod.metadata?.name ?? 'unknown').join(', ')
    throw new Error(`Expected zero pods for disabled deployment ${deploymentName}, found ${pods.length}: ${names}`)
  }
}

const verifyRunningDigest = async (
  options: ResolvedOptions,
  expectedDigest: string,
  runCommand: (command: string, args: string[], allowFailure?: boolean) => Promise<CommandResult>,
) => {
  const podsResult = await runCommand('kubectl', [
    'get',
    'pods',
    '-n',
    options.namespace,
    '-l',
    `app.kubernetes.io/name=${options.deployment}`,
    '-o',
    'json',
  ])
  const podList = JSON.parse(podsResult.stdout) as KubernetesPodList
  const runningImages = selectReadyContainerImages(podList, options.containerName)
  if (runningImages.length === 0) {
    throw new Error(
      `No ready '${options.containerName}' container image references were found for deployment ${options.deployment}`,
    )
  }
  const mismatches = runningImages.filter((status) => !imageReferenceMatchesDigest(status.image, expectedDigest))
  if (mismatches.length > 0) {
    throw new Error(
      `Running ${options.deployment} image digest does not match ${expectedDigest}: ${JSON.stringify(mismatches)}`,
    )
  }
  return runningImages
}

const verifyDisabledRuntime = async (
  options: ResolvedOptions,
  expectedState: ExpectedDeploymentState,
  runCommand: (command: string, args: string[], allowFailure?: boolean) => Promise<CommandResult>,
  fetchFn: typeof fetch,
) => {
  const deploymentResult = await runCommand('kubectl', [
    'get',
    'deployment',
    options.deployment,
    '-n',
    options.namespace,
    '-o',
    'json',
  ])
  const deployment = JSON.parse(deploymentResult.stdout) as KubernetesDeployment
  const deploymentState = assertDisabledDeploymentState(deployment, {
    deploymentName: options.deployment,
    containerName: options.containerName,
    expectedDigest: expectedState.digest,
    workspacePvcName: expectedState.workspacePvcName,
  })

  const podsResult = await runCommand('kubectl', [
    'get',
    'pods',
    '-n',
    options.namespace,
    '-l',
    `app.kubernetes.io/name=${options.deployment}`,
    '-o',
    'json',
  ])
  const podList = JSON.parse(podsResult.stdout) as KubernetesPodList
  assertNoActivePods(podList, options.deployment)

  const serviceInactive = await verifyServiceInactive(options.serviceBaseUrl, fetchFn)
  return { deploymentState, serviceInactive }
}

export const verifyDeployment = async (options: CliOptions = {}, dependencies: VerifyDeploymentDependencies = {}) => {
  const checkCli = dependencies.ensureCli ?? ensureCli
  const runCommand = dependencies.runCommand ?? defaultRunCommand
  const fetchFn = dependencies.fetchFn ?? fetch
  const sleepFn = dependencies.sleepFn ?? defaultSleep

  checkCli('kubectl')
  const resolved = resolveOptions(options)
  const expectedState = extractExpectedDeploymentState(resolved.kustomizationPath, resolved.imageName)
  if (expectedState.deploymentName !== resolved.deployment) {
    throw new Error(
      `Kustomization ${resolved.kustomizationPath} defines deployment '${expectedState.deploymentName}', expected '${resolved.deployment}'`,
    )
  }

  await runCommand('kubectl', [
    'rollout',
    'status',
    `deployment/${resolved.deployment}`,
    '-n',
    resolved.namespace,
    `--timeout=${resolved.rolloutTimeout}`,
  ])

  const argoStatus = await verifyArgoHealth(
    resolved,
    expectedState.replicas === 0 ? expectedState.workspacePvcName : undefined,
    runCommand,
    sleepFn,
  )

  if (expectedState.replicas === 0) {
    const { deploymentState, serviceInactive } = await retryOperation(
      async () => await verifyDisabledRuntime(resolved, expectedState, runCommand, fetchFn),
      {
        attempts: resolved.healthAttempts,
        intervalSeconds: resolved.healthIntervalSeconds,
        sleepFn,
        onRetry: (attempt, error) => {
          console.log(
            `Disabled-state convergence attempt ${attempt} failed for ${resolved.deployment}: ${error.message}`,
          )
        },
      },
    )

    console.log(
      JSON.stringify(
        {
          mode: 'disabled',
          namespace: resolved.namespace,
          deployment: resolved.deployment,
          containerName: resolved.containerName,
          expectedReplicas: 0,
          workspacePvcName: expectedState.workspacePvcName,
          argo: argoStatus,
          expectedDigest: expectedState.digest,
          deploymentState,
          runningImages: [],
          serviceInactive,
        },
        null,
        2,
      ),
    )
    return
  }

  const { runningImages, stateBody } = await retryOperation(
    async () => ({
      runningImages: await verifyRunningDigest(resolved, expectedState.digest, runCommand),
      stateBody: await verifyServiceHealth(resolved.serviceBaseUrl, fetchFn),
    }),
    {
      attempts: resolved.healthAttempts,
      intervalSeconds: resolved.healthIntervalSeconds,
      sleepFn,
      onRetry: (attempt, error) => {
        console.log(`Runtime convergence attempt ${attempt} failed for ${resolved.deployment}: ${error.message}`)
      },
    },
  )

  console.log(
    JSON.stringify(
      {
        mode: 'enabled',
        namespace: resolved.namespace,
        deployment: resolved.deployment,
        containerName: resolved.containerName,
        expectedReplicas: expectedState.replicas,
        argo: argoStatus,
        expectedDigest: expectedState.digest,
        runningImages,
        instance: stateBody.instance?.name ?? null,
      },
      null,
      2,
    ),
  )
}

export const main = async () => {
  await verifyDeployment(parseArgs(process.argv.slice(2)))
}

if (import.meta.main) {
  main().catch((error) => fatal('Failed to verify Symphony deployment', error))
}
