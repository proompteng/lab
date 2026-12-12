#!/usr/bin/env bun

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'

import YAML from 'yaml'

import { fatal, repoRoot } from './cli'

export type EnabledAppClass =
  | 'nix-image'
  | 'workflow-image'
  | 'helm-chart'
  | 'vendor-manifest'
  | 'external-source'
  | 'deferred'

export type EnabledAppInventoryEntry = {
  name: string
  path: string
  repoURL: string
  sourceFile: string
  sourceKind: 'applicationset-element' | 'direct-application'
  class: EnabledAppClass
  enabled: boolean
  hasHelmChart: boolean
  repoImages: string[]
  buildScriptPath?: string
  deployScriptPath?: string
  workflowPaths: string[]
  nixImageAttr?: string
  deferredReason?: string
}

export type EnabledAppInventory = {
  entries: EnabledAppInventoryEntry[]
  applicationSetEntryCount: number
  directApplicationCount: number
}

type JsonRecord = Record<string, unknown>

const labRepoURL = 'https://github.com/proompteng/lab.git'
const labImagePrefix = 'registry.ide-newton.ts.net/lab/'
const labImageRegistry = 'registry.ide-newton.ts.net'
const sha256HexPattern = /^[0-9a-f]{64}$/
const sha256DigestPattern = /^sha256:[0-9a-f]{64}$/
const zeroSha256Hex = '0'.repeat(64)

const earlyNixImageApps = new Set([
  'agents',
  'app',
  'arc',
  'attic',
  'bayn',
  'bumba',
  'docs',
  'froussard',
  'headlamp',
  'jangar',
  'oirat',
  'olden',
  'opencode',
  'proompteng',
  'relay',
  'sag',
  'symphony',
  'symphony-jangar',
  'symphony-torghut',
  'synthesis',
  'torghut',
  'torghut-hyperliquid-feed',
  'torghut-hyperliquid-runtime',
  'torghut-options',
])

const appToNixAttr = new Map<string, string>([
  ['app', 'app-image'],
  ['arc', 'arc-runner-image'],
  ['attic', 'atticd-image'],
  ['bayn', 'bayn-image'],
  ['bumba', 'bumba-image'],
  ['docs', 'docs-image'],
  ['froussard', 'froussard-image'],
  ['headlamp', 'headlamp-image'],
  ['jangar', 'jangar-image'],
  ['oirat', 'oirat-image'],
  ['olden', 'olden-image'],
  ['opencode', 'opencode-image'],
  ['proompteng', 'proompteng-image'],
  ['relay', 'relay-image'],
  ['sag', 'sag-image'],
  ['symphony', 'symphony-image'],
  ['symphony-jangar', 'symphony-image'],
  ['symphony-torghut', 'symphony-image'],
  ['synthesis', 'synthesis-image'],
  ['agents', 'agents-codex-runner-image'],
  ['torghut', 'torghut-image'],
  ['torghut-hyperliquid-feed', 'torghut-hyperliquid-feed-image'],
  ['torghut-hyperliquid-runtime', 'torghut-image'],
  ['torghut-options', 'torghut-image'],
])

const appToBuildScriptPath = new Map<string, string>([
  ['symphony-jangar', 'packages/scripts/src/symphony/build-image.ts'],
  ['symphony-torghut', 'packages/scripts/src/symphony/build-image.ts'],
  ['torghut-hyperliquid-feed', 'packages/scripts/src/torghut/build-hyperliquid-feed-image.ts'],
  ['torghut-hyperliquid-runtime', 'packages/scripts/src/torghut/build-image.ts'],
  ['torghut-options', 'packages/scripts/src/torghut/build-image.ts'],
])

const appToDeployScriptPath = new Map<string, string>([
  ['symphony-jangar', 'packages/scripts/src/symphony/deploy-service.ts'],
  ['symphony-torghut', 'packages/scripts/src/symphony/deploy-service.ts'],
  ['torghut-hyperliquid-feed', 'packages/scripts/src/torghut/update-hyperliquid-feed-manifest.ts'],
  ['torghut-hyperliquid-runtime', 'packages/scripts/src/torghut/update-manifests.ts'],
  ['torghut-options', 'packages/scripts/src/torghut/update-manifests.ts'],
])

const appToWorkflowPaths = new Map<string, string[]>([
  [
    'torghut',
    [
      '.github/workflows/torghut-build-push.yaml',
      '.github/workflows/torghut-ta-build-push.yaml',
      '.github/workflows/torghut-ws-build-push.yaml',
      '.github/workflows/torghut-notebook-build-push.yaml',
      'argocd/applications/kargo',
    ],
  ],
  ['torghut-webull-feed', ['.github/workflows/torghut-webull-feed-build-push.yaml', 'argocd/applications/kargo']],
  ['app', ['.github/workflows/product-nix-images.yml', 'argocd/applications/kargo']],
  ['arc', ['.github/workflows/arc-runner-build-push.yml', 'argocd/applications/kargo']],
  ['ofz', ['.github/workflows/ofz.yaml', 'argocd/applications/kargo']],
  ['devbox', ['.github/workflows/codex-devbox.yml', 'argocd/applications/kargo']],
  ['bayn', ['.github/workflows/bayn-build-push.yml', 'argocd/applications/kargo']],
  ['opencode', ['.github/workflows/opencode-build-push.yml', 'argocd/applications/kargo']],
  ['relay', ['.github/workflows/relay.yml', 'argocd/applications/kargo']],
  ['tengri', ['.github/workflows/tengri-images.yml', 'argocd/applications/kargo']],
  ['symphony-jangar', ['.github/workflows/symphony-build-push.yaml']],
  ['symphony-torghut', ['.github/workflows/symphony-build-push.yaml']],
  ['torghut-hyperliquid-feed', ['.github/workflows/torghut-hyperliquid-feed-build-push.yaml']],
  ['torghut-hyperliquid-runtime', ['.github/workflows/torghut-build-push.yaml']],
  [
    'torghut-options',
    [
      '.github/workflows/torghut-build-push.yaml',
      '.github/workflows/torghut-ta-build-push.yaml',
      '.github/workflows/torghut-ws-build-push.yaml',
    ],
  ],
])

const manifestOnlyRepoImageApps = new Map<string, string>([
  ['analysis', 'repo image is tracked by Kargo, but no local source build/deploy path exists in this repo'],
  ['bilig', 'repo image is produced outside this checkout; this app is GitOps/Kargo managed here'],
  [
    'buzz',
    'relay source lives in the upstream block/buzz repository; lab builds a bounded Ceph RGW compatibility derivative and pins its image digest',
  ],
  [
    'forgejo',
    'Forgejo source lives at code.forgejo.org/forgejo/forgejo; lab mirrors the reviewed upstream image for Kargo and migration rehearsals',
  ],
  [
    'hermes',
    'agent source lives in the upstream NousResearch/hermes-agent repository; lab mirrors a reviewed release and pins its image digest',
  ],
  [
    'tigresse',
    'operator source lives in the private proompteng/tigresse repository; lab only vendors the chart and pins its image digest',
  ],
])

type KargoImageContract = {
  reason: string
  repositories: string[]
  workflowPaths: string[]
} & ({ kind: 'pinned' } | { kind: 'promotion-template'; bootstrapReferences: string[] })

const kargoImageApps = new Map<string, KargoImageContract>([
  [
    'torghut-webull-feed',
    {
      kind: 'promotion-template',
      bootstrapReferences: ['registry.ide-newton.ts.net/lab/torghut-webull-feed:unpublished'],
      reason: 'Native Webull ingestion uses a verified CI image and its dedicated Kargo Stage',
      repositories: ['registry.ide-newton.ts.net/lab/torghut-webull-feed'],
      workflowPaths: ['.github/workflows/torghut-webull-feed-build-push.yaml', 'argocd/applications/kargo'],
    },
  ],
  [
    'ofz',
    {
      kind: 'promotion-template',
      bootstrapReferences: ['registry.ide-newton.ts.net/lab/ofz:unpromoted'],
      reason: 'The Ofz API and audit exporter share one verified CI image promoted by Kargo',
      repositories: ['registry.ide-newton.ts.net/lab/ofz'],
      workflowPaths: ['.github/workflows/ofz.yaml', 'argocd/applications/kargo'],
    },
  ],
  [
    'devbox',
    {
      kind: 'promotion-template',
      bootstrapReferences: ['registry.ide-newton.ts.net/lab/codex-devbox:unpublished'],
      reason: 'The Dragonball development image is built and signed in CI, then promoted by Kargo',
      repositories: ['registry.ide-newton.ts.net/lab/codex-devbox'],
      workflowPaths: ['.github/workflows/codex-devbox.yml', 'argocd/applications/kargo'],
    },
  ],
  [
    'tengri',
    {
      kind: 'pinned',
      reason:
        'Tengri and Nanoagent are built and signed together, then promoted automatically by Kargo after the image workflow succeeds',
      repositories: ['registry.ide-newton.ts.net/lab/nanoagent', 'registry.ide-newton.ts.net/lab/tengri'],
      workflowPaths: ['.github/workflows/tengri-images.yml', 'argocd/applications/kargo'],
    },
  ],
])

const uniqueSorted = (values: Iterable<string>): string[] => [...new Set(values)].sort()

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

const walk = (value: unknown, visit: (record: JsonRecord) => void): void => {
  if (Array.isArray(value)) {
    for (const entry of value) walk(entry, visit)
    return
  }
  if (!isRecord(value)) return

  visit(value)
  for (const child of Object.values(value)) {
    walk(child, visit)
  }
}

const readYamlDocuments = (path: string): unknown[] => {
  const raw = readFileSync(path, 'utf8')
  return YAML.parseAllDocuments(raw)
    .filter((document) => !document.errors.length)
    .map((document) => document.toJSON())
    .filter((document) => document !== null)
}

const listYamlFiles = (dir: string): string[] => {
  if (!existsSync(dir)) return []

  const entries: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const stat = statSync(path)
    if (stat.isDirectory()) {
      entries.push(...listYamlFiles(path))
    } else if (stat.isFile() && /\.(ya?ml)$/.test(name)) {
      entries.push(path)
    }
  }
  return entries.sort()
}

const listApplicationYamlFiles = (dir: string, visited = new Set<string>()): string[] => {
  if (!existsSync(dir) || visited.has(dir)) return []
  visited.add(dir)
  const kustomization = ['kustomization.yaml', 'kustomization.yml', 'Kustomization']
    .map((name) => join(dir, name))
    .find((path) => existsSync(path))
  if (!kustomization) return listYamlFiles(dir)

  const files = new Set(
    readdirSync(dir)
      .map((name) => join(dir, name))
      .filter((path) => statSync(path).isFile() && /\.(ya?ml)$/.test(path)),
  )
  files.add(kustomization)
  for (const document of readYamlDocuments(kustomization)) {
    if (!isRecord(document)) continue
    const paths: unknown[] = [
      ...(['resources', 'bases', 'components', 'patchesStrategicMerge'] as const).flatMap((field) =>
        Array.isArray(document[field]) ? document[field] : [],
      ),
      ...(['patches', 'patchesJson6902'] as const).flatMap((field) =>
        Array.isArray(document[field]) ? document[field].flatMap((entry) => (isRecord(entry) ? [entry.path] : [])) : [],
      ),
      ...(Array.isArray(document.helmCharts)
        ? document.helmCharts.flatMap((chart) =>
            isRecord(chart)
              ? [chart.valuesFile, ...(Array.isArray(chart.additionalValuesFiles) ? chart.additionalValuesFiles : [])]
              : [],
          )
        : []),
    ]
    for (const path of paths) {
      if (typeof path !== 'string' || /^(?:https?:\/\/|git::)/.test(path)) continue
      const absolute = resolve(dir, path)
      if (!existsSync(absolute)) continue
      if (statSync(absolute).isDirectory()) {
        for (const input of listApplicationYamlFiles(absolute, visited)) files.add(input)
      } else if (/\.(ya?ml)$/.test(absolute)) {
        files.add(absolute)
      }
    }
  }
  return [...files].sort()
}

const isEnabledValue = (value: unknown): boolean => {
  const normalized =
    typeof value === 'string'
      ? value.trim().toLowerCase()
      : typeof value === 'boolean' || typeof value === 'number'
        ? String(value).toLowerCase()
        : 'true'
  return normalized !== 'false' && normalized !== '0'
}

const collectApplicationSetElements = (document: unknown, sourceFile: string): EnabledAppInventoryEntry[] => {
  const entries: EnabledAppInventoryEntry[] = []
  walk(document, (record) => {
    const elements = record.elements
    if (!Array.isArray(elements)) return

    for (const element of elements) {
      if (!isRecord(element)) continue

      const name = asString(element.name)
      const path = asString(element.path)
      if (!name || !path || !isEnabledValue(element.enabled)) continue

      entries.push({
        name,
        path,
        repoURL: asString(element.repoURL) ?? labRepoURL,
        sourceFile,
        sourceKind: 'applicationset-element',
        class: 'vendor-manifest',
        enabled: true,
        hasHelmChart: false,
        repoImages: [],
        workflowPaths: [],
      })
    }
  })
  return entries
}

const collectDirectApplications = (document: unknown, sourceFile: string): EnabledAppInventoryEntry[] => {
  if (!isRecord(document) || document.kind !== 'Application') return []
  const metadata = isRecord(document.metadata) ? document.metadata : {}
  const spec = isRecord(document.spec) ? document.spec : {}
  const source = isRecord(spec.source) ? spec.source : {}
  const name = asString(metadata.name)
  const path = asString(source.path)
  if (!name || !path || name === 'root') return []

  return [
    {
      name,
      path,
      repoURL: asString(source.repoURL) ?? labRepoURL,
      sourceFile,
      sourceKind: 'direct-application',
      class: 'vendor-manifest',
      enabled: true,
      hasHelmChart: false,
      repoImages: [],
      workflowPaths: [],
    },
  ]
}

const collectRepoImages = (yamlPath: string, document: unknown): string[] => {
  const images = new Set<string>()
  walk(document, (record) => {
    const image = asString(record.image)
    if (image?.startsWith(labImagePrefix)) images.add(image)

    const registry = asString(record.registry)
    const repository = asString(record.repository)
    const tag = asString(record.tag)
    const digest = asString(record.digest)
    const qualifiedRepository = repository?.startsWith(labImagePrefix)
      ? repository
      : registry === labImageRegistry && repository?.startsWith('lab/')
        ? `${registry}/${repository}`
        : undefined
    if (qualifiedRepository) {
      images.add(imageReferenceWithSiblingDigest(qualifiedRepository, digest, tag))
    }

    if (basename(yamlPath) === 'kustomization.yaml' && Array.isArray(record.images)) {
      for (const entry of record.images) {
        if (!isRecord(entry)) continue
        const value = asString(entry.newName) ?? asString(entry.name)
        if (value?.startsWith(labImagePrefix)) {
          images.add(imageReferenceWithSiblingDigest(value, asString(entry.digest), asString(entry.newTag)))
        }
      }
    }

    if (basename(yamlPath) === 'kustomization.yaml' && Array.isArray(record.configMapGenerator)) {
      for (const generator of record.configMapGenerator) {
        if (!isRecord(generator) || !Array.isArray(generator.literals)) continue
        for (const literal of generator.literals) {
          if (typeof literal !== 'string') continue
          const value = literal.slice(literal.indexOf('=') + 1)
          if (value.startsWith(labImagePrefix)) images.add(value)
        }
      }
    }
  })
  return [...images]
}

const imageReferenceWithSiblingDigest = (
  repository: string,
  digest: string | undefined,
  tag: string | undefined,
): string => {
  if (repository.endsWith('@sha256') && tag && sha256HexPattern.test(tag)) {
    return `${repository}:${tag}`
  }
  if (!repository.includes('@') && digest && sha256DigestPattern.test(digest)) {
    return `${repository}@${digest}`
  }
  return repository
}

const imageRepository = (reference: string): string => {
  const withoutDigest = reference.split('@', 1)[0] ?? reference
  const lastSlash = withoutDigest.lastIndexOf('/')
  const lastColon = withoutDigest.lastIndexOf(':')
  return lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest
}

const normalizeRepoImages = (images: Iterable<string>): string[] => {
  const values = uniqueSorted(images)
  const digestPinnedRepositories = new Set(
    values
      .filter((reference) => /@sha256:[0-9a-f]{64}$/.test(reference))
      .map((reference) => imageRepository(reference)),
  )
  return values.filter(
    (reference) => /@sha256:[0-9a-f]{64}$/.test(reference) || !digestPinnedRepositories.has(imageRepository(reference)),
  )
}

const hasCompleteKargoImageOwnership = (entry: EnabledAppInventoryEntry, contract: KargoImageContract): boolean => {
  const workflowPaths = new Set(entry.workflowPaths)
  return (
    contract.repositories.every((repository) => {
      const referencePrefix = `${repository}@sha256:`
      return entry.repoImages.some((reference) => {
        if (
          contract.kind === 'promotion-template' &&
          imageRepository(reference) === repository &&
          contract.bootstrapReferences.includes(reference)
        )
          return true
        if (!reference.startsWith(referencePrefix)) return false
        const digest = reference.slice(referencePrefix.length)
        return sha256HexPattern.test(digest) && digest !== zeroSha256Hex
      })
    }) && contract.workflowPaths.every((path) => workflowPaths.has(path))
  )
}

const inspectApplicationPath = (root: string, entry: EnabledAppInventoryEntry): EnabledAppInventoryEntry => {
  if (entry.repoURL !== labRepoURL) {
    return entry
  }

  const absolutePath = resolve(root, entry.path)
  const yamlFiles = listApplicationYamlFiles(absolutePath)
  const repoImages = new Set<string>()
  let hasHelmChart = false

  for (const yamlPath of yamlFiles) {
    for (const document of readYamlDocuments(yamlPath)) {
      walk(document, (record) => {
        if (Array.isArray(record.helmCharts) || record.kind === 'HelmRelease') {
          hasHelmChart = true
        }
      })
      for (const image of collectRepoImages(yamlPath, document)) repoImages.add(image)
    }
  }

  const buildScriptPath = appToBuildScriptPath.get(entry.name) ?? `packages/scripts/src/${entry.name}/build-image.ts`
  const deployScriptPath =
    appToDeployScriptPath.get(entry.name) ?? `packages/scripts/src/${entry.name}/deploy-service.ts`
  const detectedWorkflowPaths = listYamlFiles(resolve(root, '.github/workflows')).filter((path) => {
    const workflow = readFileSync(path, 'utf8')
    return (
      workflow.includes(`image_name: ${entry.name}`) ||
      workflow.includes(`registry.ide-newton.ts.net/lab/${entry.name}`)
    )
  })
  const workflowPaths = uniqueSorted([
    ...detectedWorkflowPaths.map((path) => relative(root, path)),
    ...(appToWorkflowPaths.get(entry.name) ?? []).filter((path) => existsSync(resolve(root, path))),
  ])

  return {
    ...entry,
    hasHelmChart,
    repoImages: normalizeRepoImages(repoImages),
    buildScriptPath: existsSync(resolve(root, buildScriptPath)) ? buildScriptPath : undefined,
    deployScriptPath: existsSync(resolve(root, deployScriptPath)) ? deployScriptPath : undefined,
    workflowPaths,
    nixImageAttr: appToNixAttr.get(entry.name),
  }
}

export const classifyEnabledApp = (entry: EnabledAppInventoryEntry): EnabledAppInventoryEntry => {
  if (entry.repoURL !== labRepoURL) {
    return { ...entry, class: 'external-source' }
  }

  const manifestOnlyReason = manifestOnlyRepoImageApps.get(entry.name)
  if (manifestOnlyReason) {
    return { ...entry, class: 'vendor-manifest', deferredReason: manifestOnlyReason }
  }

  const kargoContract = kargoImageApps.get(entry.name)
  if (kargoContract && hasCompleteKargoImageOwnership(entry, kargoContract)) {
    return { ...entry, class: 'workflow-image', deferredReason: kargoContract.reason }
  }

  if (entry.repoImages.length > 0) {
    if (earlyNixImageApps.has(entry.name)) {
      return { ...entry, class: 'nix-image' }
    }
    return {
      ...entry,
      class: 'deferred',
      deferredReason: 'repo image is present but this app is not in the approved early Nix migration wave',
    }
  }

  if (entry.hasHelmChart) {
    return { ...entry, class: 'helm-chart' }
  }

  return { ...entry, class: 'vendor-manifest' }
}

export const loadEnabledAppInventory = (root = repoRoot): EnabledAppInventory => {
  const applicationsetsDir = resolve(root, 'argocd/applicationsets')
  const sourceFiles = listYamlFiles(applicationsetsDir)
  const rawEntries: EnabledAppInventoryEntry[] = []

  for (const path of sourceFiles) {
    const sourceFile = relative(root, path)
    for (const document of readYamlDocuments(path)) {
      rawEntries.push(...collectApplicationSetElements(document, sourceFile))
      rawEntries.push(...collectDirectApplications(document, sourceFile))
    }
  }

  const deduped = new Map<string, EnabledAppInventoryEntry>()
  for (const entry of rawEntries) {
    deduped.set(`${entry.sourceKind}:${entry.name}:${entry.path}:${entry.repoURL}`, entry)
  }

  const entries = [...deduped.values()]
    .map((entry) => classifyEnabledApp(inspectApplicationPath(root, entry)))
    .sort((a, b) => a.name.localeCompare(b.name))

  return {
    entries,
    applicationSetEntryCount: entries.filter((entry) => entry.sourceKind === 'applicationset-element').length,
    directApplicationCount: entries.filter((entry) => entry.sourceKind === 'direct-application').length,
  }
}

export const assertEnabledAppBuildPolicy = (inventory: EnabledAppInventory): void => {
  const invalid = inventory.entries.filter(
    (entry) =>
      (entry.class === 'helm-chart' || entry.class === 'vendor-manifest' || entry.class === 'external-source') &&
      (entry.nixImageAttr || entry.buildScriptPath),
  )

  if (invalid.length > 0) {
    throw new Error(
      `Non-build app(s) have image build state: ${invalid.map((entry) => `${entry.name}:${entry.class}`).join(', ')}`,
    )
  }

  const chartBuilds = inventory.entries.filter((entry) => entry.class === 'helm-chart' && entry.repoImages.length > 0)
  if (chartBuilds.length > 0) {
    throw new Error(
      `Helm-chart app(s) unexpectedly own lab images: ${chartBuilds.map((entry) => entry.name).join(', ')}`,
    )
  }

  const invalidWorkflowImages = inventory.entries.filter((entry) => {
    if (entry.class !== 'workflow-image') return false
    const contract = kargoImageApps.get(entry.name)
    return !contract || !hasCompleteKargoImageOwnership(entry, contract) || entry.nixImageAttr !== undefined
  })
  if (invalidWorkflowImages.length > 0) {
    throw new Error(
      `Workflow image app(s) have incomplete Kargo ownership: ${invalidWorkflowImages.map((entry) => entry.name).join(', ')}`,
    )
  }
}

const printTable = (inventory: EnabledAppInventory): void => {
  for (const entry of inventory.entries) {
    console.log(
      [entry.class, entry.name, entry.path, entry.repoURL, entry.repoImages.join(','), entry.deferredReason ?? ''].join(
        '\t',
      ),
    )
  }
}

const runCli = (): void => {
  const args = process.argv.slice(2)
  const inventory = loadEnabledAppInventory()
  if (args.includes('--assert')) {
    assertEnabledAppBuildPolicy(inventory)
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify(inventory, null, 2))
    return
  }
  printTable(inventory)
}

if (import.meta.main) {
  try {
    runCli()
  } catch (error) {
    fatal('Enabled app inventory check failed', error)
  }
}
