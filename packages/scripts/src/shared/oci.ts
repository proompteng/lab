#!/usr/bin/env bun

import { appendFileSync } from 'node:fs'

import { ensureCli, fatal, repoRoot } from './cli'

export type OciPlatformDigest = {
  platform: string
  digest: string
}

export type OciArchTag = {
  platform: string
  tag: string
}

export type CreateOciIndexOptions = {
  image: string
  tag: string
  archTags: OciArchTag[]
  annotations?: Record<string, string>
  latest?: boolean
  kargoTag?: string
  deferKargoTag?: boolean
}

export type CreateOciIndexResult = {
  image: string
  tag: string
  reference: string
  digest: string
  platformDigests: OciPlatformDigest[]
}

export type PublishOciKargoTagOptions = {
  image: string
  reference: string
  kargoTag: string
}

export type PublishOciKargoTagResult = {
  image: string
  tag: string
  reference: string
  digest: string
  platformDigests: OciPlatformDigest[]
}

type SpawnSync = typeof Bun.spawnSync
type SpawnAsync = (cmd: string[], options?: { cwd?: string }) => Promise<ProbeResult>
type SleepSync = typeof Bun.sleepSync
type SleepAsync = (ms: number) => Promise<void>

const defaultSpawnAsync: SpawnAsync = async (cmd, options) => {
  const proc = Bun.spawn(cmd, {
    cwd: options?.cwd ?? repoRoot,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() }
}

const defaultSleepAsync: SleepAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let spawnSyncImpl: SpawnSync = Bun.spawnSync
let spawnAsyncImpl: SpawnAsync = defaultSpawnAsync
let sleepSyncImpl: SleepSync = Bun.sleepSync
let sleepAsyncImpl: SleepAsync = defaultSleepAsync

const labRegistryPrefix = 'registry.ide-newton.ts.net/lab/'
const writeFreezeDelaysMs = [15_000, 30_000, 45_000, 60_000, 60_000, 60_000, 60_000] as const

const readProcessOutput = (value: unknown): string => {
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString()
  }
  if (typeof value === 'string') {
    return value
  }
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return ''
  }
}

const isLabRegistryWriteFreeze = (command: string, output: string): boolean =>
  output.includes('<html><body><h1>405 Method Not Allowed</h1>') &&
  (command === 'regctl'
    ? /failed to put manifest registry\.ide-newton\.ts\.net\/lab\//i.test(output) &&
      /Method Not Allowed \[http 405\]/i.test(output)
    : command === 'crane' &&
      /(?:POST|PUT|PATCH) https?:\/\/registry\.ide-newton\.ts\.net\/v2\/lab\/[^\n]*unexpected status code 405 Method Not Allowed:/i.test(
        output,
      ))

const runRequired = (command: string, args: string[], retryLabWriteImage?: string): string => {
  ensureCli(command)
  const maxAttempts = retryLabWriteImage?.startsWith(labRegistryPrefix) ? writeFreezeDelaysMs.length + 1 : 1
  for (let attempt = 1; ; attempt += 1) {
    const result = spawnSyncImpl([command, ...args], { cwd: repoRoot })
    const stdout = readProcessOutput(result.stdout).trim()
    if (result.exitCode === 0) {
      return stdout
    }
    const output = [stdout, readProcessOutput(result.stderr).trim()].filter(Boolean).join('\n')
    const delayMs = writeFreezeDelaysMs[attempt - 1]
    if (
      attempt >= maxAttempts ||
      delayMs === undefined ||
      result.exitCode !== 1 ||
      !isLabRegistryWriteFreeze(command, output)
    ) {
      throw new Error(`${command} ${args.join(' ')} failed${output ? `:\n${output}` : ''}`)
    }
    console.error(
      `Lab registry write gate active (HTTP 405) during ${command} ${args[0] ?? 'write'} on ${retryLabWriteImage} (attempt ${attempt}/${maxAttempts}); retrying in ${delayMs / 1000}s.`,
    )
    sleepSyncImpl(delayMs)
  }
}

const runOptional = (command: string, args: string[]): string | undefined => {
  if (!Bun.which(command)) {
    return undefined
  }

  const result = spawnSyncImpl([command, ...args], { cwd: repoRoot })
  if (result.exitCode !== 0) {
    return undefined
  }

  const stdout = readProcessOutput(result.stdout).trim()
  return stdout.length > 0 ? stdout : undefined
}

type ProbeResult = {
  exitCode: number
  stdout: string
  stderr: string
}

const runProbe = (command: string, args: string[]): ProbeResult => {
  ensureCli(command)
  const result = spawnSyncImpl([command, ...args], { cwd: repoRoot })
  return {
    exitCode: result.exitCode,
    stdout: readProcessOutput(result.stdout).trim(),
    stderr: readProcessOutput(result.stderr).trim(),
  }
}

const isVerifiedManifestNotFound = (diagnostic: string): boolean =>
  /manifest[\s_-]+(?:unknown|not[\s_-]+found)|(?:manifest|tag)[^\n]*\b404\b/i.test(diagnostic)

const probeDigest = (reference: string): string | undefined => {
  const result = runProbe('crane', ['digest', reference])
  if (result.exitCode === 0) {
    if (!/^sha256:[0-9a-f]{64}$/.test(result.stdout)) {
      throw new Error(`Registry returned an invalid digest for ${reference}: ${result.stdout || '<empty>'}`)
    }
    return result.stdout
  }

  const diagnostic = [result.stdout, result.stderr].filter(Boolean).join('\n')
  if (isVerifiedManifestNotFound(diagnostic)) {
    return undefined
  }

  throw new Error(`Unable to inspect immutable OCI tag ${reference}: ${diagnostic || `exit ${result.exitCode}`}`)
}

const imageReference = (image: string, tag: string): string => `${image}:${tag}`

const normalizeAnnotations = (annotations: Record<string, string> | undefined): Array<[string, string]> => {
  const entries = Object.entries(annotations ?? {}).sort(([left], [right]) => left.localeCompare(right))
  for (const [key, value] of entries) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(key)) {
      throw new Error(`OCI annotation key is invalid: ${key || '<empty>'}`)
    }
    if (!value || value.includes('\0') || value.includes('\n') || value.includes('\r')) {
      throw new Error(`OCI annotation ${key} must be a nonempty single-line value`)
    }
  }
  return entries
}

const validateKargoReceipt = (kargoTag: string | undefined, annotations: Array<[string, string]>): void => {
  const annotationMap = new Map(annotations)
  const kargoTagMatch = kargoTag?.match(/^kargo-sha-([0-9a-f]{40})(?:-run-([1-9][0-9]*))?$/)
  if (kargoTag && !kargoTagMatch) {
    throw new Error('Kargo tag must match kargo-sha-<40 lowercase hex>[-run-<positive integer>]: ' + kargoTag)
  }

  const tagRunId = kargoTagMatch?.[2]
  const receiptRunId = annotationMap.get('ai.proompteng.github-actions-run-id')
  const receiptConclusion = annotationMap.get('ai.proompteng.github-actions-build-conclusion')
  const hasReceiptMetadata = receiptRunId !== undefined || receiptConclusion !== undefined
  if (hasReceiptMetadata) {
    if (!receiptRunId || !receiptConclusion) {
      throw new Error('OCI build receipt annotations must include both run ID and build conclusion')
    }
    if (!/^[1-9][0-9]*$/.test(receiptRunId)) {
      throw new Error(`OCI build receipt run ID must be a positive integer: ${receiptRunId}`)
    }
    if (receiptConclusion !== 'success') {
      throw new Error(`OCI build receipt conclusion must be success: ${receiptConclusion}`)
    }
    if (!tagRunId) {
      throw new Error('OCI build receipt annotations require a run-qualified immutable Kargo tag')
    }
    if (tagRunId !== receiptRunId) {
      throw new Error(`Kargo tag run ID ${tagRunId} does not match OCI build receipt run ID ${receiptRunId}`)
    }
  } else if (tagRunId) {
    throw new Error('A run-qualified immutable Kargo tag requires OCI build receipt annotations')
  }

  const sourceRevision = annotationMap.get('org.opencontainers.image.revision')
  if (sourceRevision && kargoTagMatch && sourceRevision !== kargoTagMatch[1]) {
    throw new Error(`Kargo tag source revision ${kargoTagMatch[1]} does not match OCI annotation ${sourceRevision}`)
  }
}

const publishImmutableKargoTag = (image: string, reference: string, digest: string, kargoTag: string): void => {
  const kargoReference = imageReference(image, kargoTag)
  const existingDigest = probeDigest(kargoReference)
  if (existingDigest && existingDigest !== digest) {
    throw new Error(
      `Refusing to move immutable Kargo tag ${kargoReference}: existing digest ${existingDigest} differs from ${digest}`,
    )
  }
  if (!existingDigest) {
    runRequired('crane', ['tag', reference, kargoTag], image)
  }
  const observedKargoDigest = probeDigest(kargoReference)
  if (!observedKargoDigest) {
    throw new Error(`Kargo tag ${kargoReference} was not found after creation`)
  }
  if (observedKargoDigest !== digest) {
    throw new Error(`Kargo tag ${kargoReference} resolved to ${observedKargoDigest}, expected ${digest}`)
  }
}

const stripTagOrDigest = (reference: string): string => {
  const digestIndex = reference.indexOf('@')
  const withoutDigest = digestIndex >= 0 ? reference.slice(0, digestIndex) : reference
  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')

  if (lastColon > lastSlash) {
    return withoutDigest.slice(0, lastColon)
  }

  return withoutDigest
}

const isFullReference = (value: string): boolean => {
  if (value.includes('@')) {
    return true
  }

  const lastSlash = value.lastIndexOf('/')
  const lastColon = value.lastIndexOf(':')
  return lastSlash >= 0 && lastColon > lastSlash
}

const resolveArchReference = (image: string, archTag: OciArchTag): string => {
  if (isFullReference(archTag.tag)) {
    return archTag.tag
  }

  return imageReference(image, archTag.tag)
}

const resolveDigestReference = (reference: string): string => {
  if (reference.includes('@sha256:')) {
    return reference
  }

  const digest = runRequired('crane', ['digest', reference])
  return `${stripTagOrDigest(reference)}@${digest}`
}

const formatPlatform = (platform: { os?: string; architecture?: string; variant?: string } | undefined): string => {
  if (!platform?.os || !platform.architecture) {
    return ''
  }
  if (platform.os === 'unknown' || platform.architecture === 'unknown') {
    return ''
  }
  if (platform.variant) {
    return `${platform.os}/${platform.architecture}/${platform.variant}`
  }
  return `${platform.os}/${platform.architecture}`
}

const parseManifestPlatforms = (manifestBody: string): OciPlatformDigest[] => {
  const parsed = JSON.parse(manifestBody) as {
    manifests?: Array<{
      digest?: string
      platform?: { os?: string; architecture?: string; variant?: string }
    }>
  }

  return (
    parsed.manifests
      ?.map((entry) => {
        const platform = formatPlatform(entry.platform)
        const digest = entry.digest?.trim()
        if (!platform || !digest) {
          return undefined
        }
        return { platform, digest }
      })
      .filter((entry): entry is OciPlatformDigest => Boolean(entry)) ?? []
  )
}

const parseConfigPlatform = (configBody: string, digest: string): OciPlatformDigest[] => {
  const parsed = JSON.parse(configBody) as { os?: string; architecture?: string; variant?: string }
  const platform = formatPlatform(parsed)
  return platform && digest ? [{ platform, digest }] : []
}

export const inspectOciPlatforms = (imageRef: string): OciPlatformDigest[] => {
  const manifestBody =
    runOptional('crane', ['manifest', imageRef]) ??
    runRequired('regctl', ['manifest', 'get', imageRef, '--format', 'raw-body'])

  const indexPlatforms = parseManifestPlatforms(manifestBody)
  if (indexPlatforms.length > 0) {
    return indexPlatforms
  }

  const digest = runOptional('crane', ['digest', imageRef]) ?? runOptional('regctl', ['image', 'digest', imageRef])
  const configBody = runOptional('crane', ['config', imageRef]) ?? runOptional('regctl', ['image', 'inspect', imageRef])
  return digest && configBody ? parseConfigPlatform(configBody, digest) : []
}

export const assertOciPlatforms = (imageRef: string, requiredPlatforms: string[]): OciPlatformDigest[] => {
  const observedPlatforms = inspectOciPlatforms(imageRef)
  const observed = new Set(observedPlatforms.map((entry) => entry.platform))
  const missing = requiredPlatforms
    .map((platform) => platform.trim())
    .filter(Boolean)
    .filter((platform) => !observed.has(platform))

  if (missing.length > 0) {
    const observedText = [...observed].sort().join(', ') || 'none'
    throw new Error(
      `Image ${imageRef} is missing required platform(s): ${missing.join(', ')}; observed: ${observedText}`,
    )
  }

  return observedPlatforms
}

export const createOciIndex = (options: CreateOciIndexOptions): CreateOciIndexResult => {
  if (options.archTags.length === 0) {
    throw new Error('createOciIndex requires at least one architecture tag')
  }

  const reference = imageReference(options.image, options.tag)
  const annotations = normalizeAnnotations(options.annotations)
  const kargoTag = options.kargoTag
  validateKargoReceipt(kargoTag, annotations)
  if (options.deferKargoTag && !kargoTag) {
    throw new Error('createOciIndex deferKargoTag requires kargoTag')
  }
  const args = ['index', 'create', reference]

  for (const archTag of options.archTags) {
    const archReference = resolveArchReference(options.image, archTag)
    const digestReference = resolveDigestReference(archReference)
    args.push('--digest', digestReference.slice(digestReference.lastIndexOf('@') + 1))
  }

  for (const [key, value] of annotations) {
    args.push('--annotation', `${key}=${value}`)
  }
  runRequired('regctl', args, options.image)

  if (annotations.length > 0) {
    const manifest = JSON.parse(runRequired('crane', ['manifest', reference])) as {
      annotations?: Record<string, string>
    }
    for (const [key, value] of annotations) {
      if (manifest.annotations?.[key] !== value) {
        throw new Error(`OCI index ${reference} is missing required annotation ${key}`)
      }
    }
  }

  if (options.latest) {
    runRequired('crane', ['tag', reference, 'latest'], options.image)
  }

  const digest = runRequired('crane', ['digest', reference])
  const platformDigests = kargoTag
    ? assertOciPlatforms(reference, ['linux/amd64', 'linux/arm64'])
    : inspectOciPlatforms(reference)
  if (kargoTag && !options.deferKargoTag) {
    publishImmutableKargoTag(options.image, reference, digest, kargoTag)
  }

  return {
    image: options.image,
    tag: options.tag,
    reference: `${options.image}@${digest}`,
    digest,
    platformDigests,
  }
}

const runRequiredAsync = async (command: string, args: string[], retryLabWriteImage?: string): Promise<string> => {
  ensureCli(command)
  const maxAttempts = retryLabWriteImage?.startsWith(labRegistryPrefix) ? writeFreezeDelaysMs.length + 1 : 1
  for (let attempt = 1; ; attempt += 1) {
    const result = await spawnAsyncImpl([command, ...args], { cwd: repoRoot })
    if (result.exitCode === 0) {
      return result.stdout.trim()
    }
    const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n')
    const delayMs = writeFreezeDelaysMs[attempt - 1]
    if (
      attempt >= maxAttempts ||
      delayMs === undefined ||
      result.exitCode !== 1 ||
      !isLabRegistryWriteFreeze(command, output)
    ) {
      throw new Error(`${command} ${args.join(' ')} failed${output ? `:\n${output}` : ''}`)
    }
    console.error(
      `Lab registry write gate active (HTTP 405) during ${command} ${args[0] ?? 'write'} on ${retryLabWriteImage} (attempt ${attempt}/${maxAttempts}); retrying in ${delayMs / 1000}s.`,
    )
    await sleepAsyncImpl(delayMs)
  }
}

const runOptionalAsync = async (command: string, args: string[]): Promise<string | undefined> => {
  if (!Bun.which(command)) {
    return undefined
  }
  const result = await spawnAsyncImpl([command, ...args], { cwd: repoRoot })
  if (result.exitCode !== 0) {
    return undefined
  }
  const stdout = result.stdout.trim()
  return stdout.length > 0 ? stdout : undefined
}

const runProbeAsync = async (command: string, args: string[]): Promise<ProbeResult> => {
  ensureCli(command)
  const result = await spawnAsyncImpl([command, ...args], { cwd: repoRoot })
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
  }
}

const probeDigestAsync = async (reference: string): Promise<string | undefined> => {
  const result = await runProbeAsync('crane', ['digest', reference])
  if (result.exitCode === 0) {
    if (!/^sha256:[0-9a-f]{64}$/.test(result.stdout)) {
      throw new Error(`Registry returned an invalid digest for ${reference}: ${result.stdout || '<empty>'}`)
    }
    return result.stdout
  }
  const diagnostic = [result.stdout, result.stderr].filter(Boolean).join('\n')
  if (isVerifiedManifestNotFound(diagnostic)) {
    return undefined
  }
  throw new Error(`Unable to inspect immutable OCI tag ${reference}: ${diagnostic || `exit ${result.exitCode}`}`)
}

const resolveDigestReferenceAsync = async (reference: string): Promise<string> => {
  if (reference.includes('@sha256:')) {
    return reference
  }
  const digest = await runRequiredAsync('crane', ['digest', reference])
  return `${stripTagOrDigest(reference)}@${digest}`
}

const inspectOciPlatformsAsync = async (imageRef: string): Promise<OciPlatformDigest[]> => {
  const manifestBody =
    (await runOptionalAsync('crane', ['manifest', imageRef])) ??
    (await runRequiredAsync('regctl', ['manifest', 'get', imageRef, '--format', 'raw-body']))

  const indexPlatforms = parseManifestPlatforms(manifestBody)
  if (indexPlatforms.length > 0) {
    return indexPlatforms
  }

  const digest =
    (await runOptionalAsync('crane', ['digest', imageRef])) ??
    (await runOptionalAsync('regctl', ['image', 'digest', imageRef]))
  const configBody =
    (await runOptionalAsync('crane', ['config', imageRef])) ??
    (await runOptionalAsync('regctl', ['image', 'inspect', imageRef]))
  return digest && configBody ? parseConfigPlatform(configBody, digest) : []
}

const assertOciPlatformsAsync = async (imageRef: string, requiredPlatforms: string[]): Promise<OciPlatformDigest[]> => {
  const observedPlatforms = await inspectOciPlatformsAsync(imageRef)
  const observed = new Set(observedPlatforms.map((entry) => entry.platform))
  const missing = requiredPlatforms
    .map((platform) => platform.trim())
    .filter(Boolean)
    .filter((platform) => !observed.has(platform))

  if (missing.length > 0) {
    const observedText = [...observed].sort().join(', ') || 'none'
    throw new Error(
      `Image ${imageRef} is missing required platform(s): ${missing.join(', ')}; observed: ${observedText}`,
    )
  }

  return observedPlatforms
}

const publishImmutableKargoTagAsync = async (
  image: string,
  reference: string,
  digest: string,
  kargoTag: string,
): Promise<void> => {
  const kargoReference = imageReference(image, kargoTag)
  const existingDigest = await probeDigestAsync(kargoReference)
  if (existingDigest && existingDigest !== digest) {
    throw new Error(
      `Refusing to move immutable Kargo tag ${kargoReference}: existing digest ${existingDigest} differs from ${digest}`,
    )
  }
  if (!existingDigest) {
    await runRequiredAsync('crane', ['tag', reference, kargoTag], image)
  }
  const observedKargoDigest = await probeDigestAsync(kargoReference)
  if (!observedKargoDigest) {
    throw new Error(`Kargo tag ${kargoReference} was not found after creation`)
  }
  if (observedKargoDigest !== digest) {
    throw new Error(`Kargo tag ${kargoReference} resolved to ${observedKargoDigest}, expected ${digest}`)
  }
}

export const createOciIndexAsync = async (options: CreateOciIndexOptions): Promise<CreateOciIndexResult> => {
  if (options.archTags.length === 0) {
    throw new Error('createOciIndex requires at least one architecture tag')
  }

  const reference = imageReference(options.image, options.tag)
  const annotations = normalizeAnnotations(options.annotations)
  const kargoTag = options.kargoTag
  validateKargoReceipt(kargoTag, annotations)
  if (options.deferKargoTag && !kargoTag) {
    throw new Error('createOciIndex deferKargoTag requires kargoTag')
  }
  const args = ['index', 'create', reference]

  for (const archTag of options.archTags) {
    const archReference = resolveArchReference(options.image, archTag)
    const digestReference = await resolveDigestReferenceAsync(archReference)
    args.push('--digest', digestReference.slice(digestReference.lastIndexOf('@') + 1))
  }

  for (const [key, value] of annotations) {
    args.push('--annotation', `${key}=${value}`)
  }
  await runRequiredAsync('regctl', args, options.image)

  if (annotations.length > 0) {
    const manifest = JSON.parse(await runRequiredAsync('crane', ['manifest', reference])) as {
      annotations?: Record<string, string>
    }
    for (const [key, value] of annotations) {
      if (manifest.annotations?.[key] !== value) {
        throw new Error(`OCI index ${reference} is missing required annotation ${key}`)
      }
    }
  }

  if (options.latest) {
    await runRequiredAsync('crane', ['tag', reference, 'latest'], options.image)
  }

  const digest = await runRequiredAsync('crane', ['digest', reference])
  const platformDigests = kargoTag
    ? await assertOciPlatformsAsync(reference, ['linux/amd64', 'linux/arm64'])
    : await inspectOciPlatformsAsync(reference)
  if (kargoTag && !options.deferKargoTag) {
    await publishImmutableKargoTagAsync(options.image, reference, digest, kargoTag)
  }

  return {
    image: options.image,
    tag: options.tag,
    reference: `${options.image}@${digest}`,
    digest,
    platformDigests,
  }
}

export const publishOciKargoTag = (options: PublishOciKargoTagOptions): PublishOciKargoTagResult => {
  const digestMatch = options.reference.match(/@(?<digest>sha256:[0-9a-f]{64})$/)
  const expectedDigest = digestMatch?.groups?.digest
  if (!expectedDigest || stripTagOrDigest(options.reference) !== options.image) {
    throw new Error(`publishOciKargoTag reference must be an exact digest in ${options.image}: ${options.reference}`)
  }

  const digest = runRequired('crane', ['digest', options.reference])
  if (digest !== expectedDigest) {
    throw new Error(`OCI reference ${options.reference} resolved to ${digest}, expected ${expectedDigest}`)
  }

  const manifest = JSON.parse(runRequired('crane', ['manifest', options.reference])) as {
    annotations?: Record<string, string>
  }
  const annotations = normalizeAnnotations(manifest.annotations)
  const annotationMap = new Map(annotations)
  validateKargoReceipt(options.kargoTag, annotations)
  if (!annotationMap.get('org.opencontainers.image.source')) {
    throw new Error(`OCI receipt ${options.reference} is missing org.opencontainers.image.source`)
  }
  if (!annotationMap.get('org.opencontainers.image.revision')) {
    throw new Error(`OCI receipt ${options.reference} is missing org.opencontainers.image.revision`)
  }
  const platformDigests = assertOciPlatforms(options.reference, ['linux/amd64', 'linux/arm64'])
  publishImmutableKargoTag(options.image, options.reference, digest, options.kargoTag)

  return {
    image: options.image,
    tag: options.kargoTag,
    reference: `${options.image}@${digest}`,
    digest,
    platformDigests,
  }
}

const writeGithubOutput = (result: CreateOciIndexResult): void => {
  const outputPath = process.env.GITHUB_OUTPUT
  if (!outputPath) {
    return
  }

  const lines = [
    `image=${result.image}`,
    `tag=${result.tag}`,
    `digest=${result.digest}`,
    `reference=${result.reference}`,
    ...result.platformDigests.map((entry) => {
      const suffix = entry.platform.replace(/^linux\//, '').replaceAll('/', '_')
      return `platform_digest_${suffix}=${entry.digest}`
    }),
  ]

  appendFileSync(outputPath, `${lines.join('\n')}\n`)
}

const printPlatforms = (platforms: OciPlatformDigest[]): void => {
  for (const entry of platforms) {
    console.log(`${entry.platform}\t${entry.digest}`)
  }
}

const takeValue = (args: string[], index: number, flag: string): string => {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`)
  }
  return value
}

const parseArchTag = (value: string): OciArchTag => {
  const equalsIndex = value.indexOf('=')
  if (equalsIndex <= 0 || equalsIndex === value.length - 1) {
    throw new Error(`--arch-tag must use platform=tag, got ${value}`)
  }

  return {
    platform: value.slice(0, equalsIndex),
    tag: value.slice(equalsIndex + 1),
  }
}

const parseAnnotation = (value: string): [string, string] => {
  const equalsIndex = value.indexOf('=')
  if (equalsIndex <= 0 || equalsIndex === value.length - 1) {
    throw new Error(`--annotation must use key=value, got ${value}`)
  }
  return [value.slice(0, equalsIndex), value.slice(equalsIndex + 1)]
}

const runCreateIndexCli = (args: string[]): void => {
  let image = ''
  let tag = ''
  let latest = false
  let kargoTag = ''
  let deferKargoTag = false
  const archTags: OciArchTag[] = []
  const annotations: Record<string, string> = {}

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--image') {
      image = takeValue(args, index, arg)
      index += 1
    } else if (arg === '--tag') {
      tag = takeValue(args, index, arg)
      index += 1
    } else if (arg === '--arch-tag') {
      archTags.push(parseArchTag(takeValue(args, index, arg)))
      index += 1
    } else if (arg === '--latest') {
      latest = true
    } else if (arg === '--kargo-tag') {
      kargoTag = takeValue(args, index, arg)
      index += 1
    } else if (arg === '--defer-kargo-tag') {
      deferKargoTag = true
    } else if (arg === '--annotation') {
      const [key, value] = parseAnnotation(takeValue(args, index, arg))
      if (Object.hasOwn(annotations, key)) {
        throw new Error(`create-index received duplicate annotation key: ${key}`)
      }
      annotations[key] = value
      index += 1
    } else {
      throw new Error(`Unknown create-index argument: ${arg}`)
    }
  }

  if (!image) {
    throw new Error('create-index requires --image')
  }
  if (!tag) {
    throw new Error('create-index requires --tag')
  }

  const result = createOciIndex({
    image,
    tag,
    archTags,
    annotations: Object.keys(annotations).length > 0 ? annotations : undefined,
    latest,
    kargoTag: kargoTag || undefined,
    deferKargoTag,
  })
  writeGithubOutput(result)
  console.log(JSON.stringify(result, null, 2))
}

const runPublishKargoTagCli = (args: string[]): void => {
  let image = ''
  let reference = ''
  let kargoTag = ''

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--image') {
      image = takeValue(args, index, arg)
      index += 1
    } else if (arg === '--reference') {
      reference = takeValue(args, index, arg)
      index += 1
    } else if (arg === '--kargo-tag') {
      kargoTag = takeValue(args, index, arg)
      index += 1
    } else {
      throw new Error(`Unknown publish-kargo-tag argument: ${arg}`)
    }
  }

  if (!image) {
    throw new Error('publish-kargo-tag requires --image')
  }
  if (!reference) {
    throw new Error('publish-kargo-tag requires --reference')
  }
  if (!kargoTag) {
    throw new Error('publish-kargo-tag requires --kargo-tag')
  }

  console.log(JSON.stringify(publishOciKargoTag({ image, reference, kargoTag }), null, 2))
}

const runInspectCli = (args: string[]): void => {
  const [imageRef] = args
  if (!imageRef) {
    throw new Error('inspect requires an image reference')
  }

  printPlatforms(inspectOciPlatforms(imageRef))
}

const runAssertCli = (args: string[]): void => {
  const [imageRef, ...rest] = args
  if (!imageRef) {
    throw new Error('assert requires an image reference')
  }

  const platforms: string[] = []
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    if (arg === '--platform') {
      platforms.push(takeValue(rest, index, arg))
      index += 1
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown assert argument: ${arg}`)
    } else {
      platforms.push(arg)
    }
  }

  const requiredPlatforms = platforms.length > 0 ? platforms : ['linux/amd64', 'linux/arm64']
  printPlatforms(assertOciPlatforms(imageRef, requiredPlatforms))
}

if (import.meta.main) {
  const [command, ...args] = Bun.argv.slice(2)

  try {
    if (command === 'create-index') {
      runCreateIndexCli(args)
    } else if (command === 'publish-kargo-tag') {
      runPublishKargoTagCli(args)
    } else if (command === 'inspect') {
      runInspectCli(args)
    } else if (command === 'assert') {
      runAssertCli(args)
    } else {
      throw new Error('Usage: oci.ts <create-index|publish-kargo-tag|inspect|assert> [options]')
    }
  } catch (error) {
    fatal(error instanceof Error ? error.message : String(error))
  }
}

export const __private = {
  parseManifestPlatforms,
  resolveDigestReference,
  setSpawnSync: (impl: SpawnSync = Bun.spawnSync) => {
    spawnSyncImpl = impl
  },
  setSpawnAsync: (impl: SpawnAsync = defaultSpawnAsync) => {
    spawnAsyncImpl = impl
  },
  setSleepSync: (impl: SleepSync = Bun.sleepSync) => {
    sleepSyncImpl = impl
  },
  setSleepAsync: (impl: SleepAsync = defaultSleepAsync) => {
    sleepAsyncImpl = impl
  },
}
