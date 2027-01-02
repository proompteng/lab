import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Result, Schema } from 'effect'

import { compareCodePoint } from '@/src/compare'
import { sha256 } from '@/src/hash'
import {
  SETUP_BUILDER_IDENTITY_SCHEMA_VERSION,
  SETUP_BUILDER_REVISIONS_SCHEMA_VERSION,
  SETUP_BUILDER_SOURCE_SCHEMA_VERSION,
  SetupBuilderCommitmentSchema,
  SetupBuilderRevisionsSchema,
  hashSetupBuilderIdentity,
  hashSetupBuilderSource,
  verifySetupBuilderIdentityManifest,
  type SetupBuilderCommitment,
  type SetupBuilderIdentityManifest,
  type SetupBuilderRevisions,
  type SetupBuilderSourceSnapshot,
} from '@/src/jev/setups/builder-identity'
import { INCUMBENT_SETUP_IDS, type IncumbentSetupId } from '@/src/jev/setups/incumbent-metadata'
import { strictParseOptions } from '@/src/schemas'

export const SETUP_BUILDER_COMMITMENT_PATH = 'services/bayn/src/jev/setups/builder-revisions.json' as const
export const OPENING_RANGE_BREAKOUT_SETUP_ID_KEY = 'opening-range-breakout' as const
export const OPENING_RANGE_BREAKOUT_COMMITMENT_PATH =
  'services/bayn/src/jev/setups/opening-range-breakout/builder-revision.json' as const
export const SETUP_BUILDER_NIX_PATH = 'nix/images/bayn.nix' as const

export interface SetupBuilderCommitmentTarget {
  readonly scope: 'incumbent' | 'research'
  readonly commitmentPath: string
  readonly entrypointsBySetupId: Readonly<Record<string, readonly string[]>>
}

export const SHARED_INCUMBENT_BUILDER_ENTRYPOINTS: readonly string[] = Object.freeze([
  'services/bayn/src/jev/setups/incumbent.ts',
  'services/bayn/src/jev/setup-binding.ts',
  'services/bayn/src/jev/serving-policy.ts',
  'services/bayn/src/jev/xenon-signals.ts',
  'services/bayn/src/jev/xenon-orders.ts',
  'services/bayn/src/jev/xenon-basket.ts',
  'services/bayn/src/jev/trading-signals.ts',
  'services/bayn/src/jev/batch.ts',
  'services/bayn/src/jev/decision.ts',
])

export const INCUMBENT_SETUP_BUILDER_ENTRYPOINTS: Readonly<Record<IncumbentSetupId, readonly string[]>> = Object.freeze(
  {
    [INCUMBENT_SETUP_IDS.openingDirectional]: Object.freeze([
      ...SHARED_INCUMBENT_BUILDER_ENTRYPOINTS,
      'services/bayn/src/strategy/xenon-intraday-core/opening-pair-economics.ts',
      'services/bayn/src/jev/opening-precommit.ts',
    ]),
    [INCUMBENT_SETUP_IDS.openingPair]: Object.freeze([
      ...SHARED_INCUMBENT_BUILDER_ENTRYPOINTS,
      'services/bayn/src/strategy/xenon-intraday-core/f3-pair-economics.ts',
      'services/bayn/src/jev/opening-precommit.ts',
    ]),
    [INCUMBENT_SETUP_IDS.rolling]: Object.freeze([
      ...SHARED_INCUMBENT_BUILDER_ENTRYPOINTS,
      'services/bayn/src/strategy/xenon-intraday-core/observed-ranking.ts',
    ]),
  },
)

export const SHARED_WORKFLOW_SETUP_BUILDER_ENTRYPOINTS: readonly string[] = Object.freeze([
  'services/bayn/src/jev/setup-binding.ts',
  'services/bayn/src/jev/setup-candidate.ts',
  'services/bayn/src/jev/trading-signals.ts',
  'services/bayn/src/jev/batch.ts',
  'services/bayn/src/jev/decision.ts',
  'services/bayn/src/jev/evaluation.ts',
  'services/bayn/src/jev/exit-consultation.ts',
  'services/bayn/src/jev/exit.ts',
  'services/bayn/src/jev/xenon-orders.ts',
])

export const INCUMBENT_BUILDER_COMMITMENT_TARGET: SetupBuilderCommitmentTarget = Object.freeze({
  scope: 'incumbent',
  commitmentPath: SETUP_BUILDER_COMMITMENT_PATH,
  entrypointsBySetupId: INCUMBENT_SETUP_BUILDER_ENTRYPOINTS,
})

export const RESEARCH_SETUP_BUILDER_TARGETS: readonly SetupBuilderCommitmentTarget[] = Object.freeze([
  Object.freeze({
    scope: 'research',
    commitmentPath: OPENING_RANGE_BREAKOUT_COMMITMENT_PATH,
    entrypointsBySetupId: Object.freeze({
      [OPENING_RANGE_BREAKOUT_SETUP_ID_KEY]: Object.freeze([
        ...SHARED_WORKFLOW_SETUP_BUILDER_ENTRYPOINTS,
        'services/bayn/src/jev/setups/opening-range-breakout/registration.ts',
      ]),
    }),
  }),
])

export const ALL_SETUP_BUILDER_TARGETS: readonly SetupBuilderCommitmentTarget[] = Object.freeze([
  INCUMBENT_BUILDER_COMMITMENT_TARGET,
  ...RESEARCH_SETUP_BUILDER_TARGETS,
])

const ALL_SETUP_BUILDER_COMMITMENT_PATHS: ReadonlySet<string> = new Set(
  ALL_SETUP_BUILDER_TARGETS.map((target) => target.commitmentPath),
)

const tsTranspiler = new Bun.Transpiler({ loader: 'ts' })
const tsxTranspiler = new Bun.Transpiler({ loader: 'tsx' })

const normalizeRelPath = (repoRoot: string, absolutePath: string): string => {
  const rel = relative(repoRoot, absolutePath)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Setup builder source escaped repository root: ${absolutePath}`)
  }
  return rel.split(sep).join('/')
}

const isForbiddenBuilderFile = (relPath: string): boolean =>
  relPath.endsWith('.test.ts') || relPath.endsWith('.test-support.ts') || relPath.endsWith('.fixture.ts')

const isExternalBareSpecifier = (specifier: string): boolean =>
  !specifier.startsWith('.') && !specifier.startsWith('@/') && !specifier.startsWith('/')

const resolveLocalSpecifier = (repoRoot: string, fromFile: string, specifier: string): string => {
  let baseCandidate: string
  if (specifier.startsWith('@/')) {
    baseCandidate = resolve(repoRoot, 'services/bayn', specifier.slice(2))
  } else if (specifier.startsWith('.')) {
    baseCandidate = resolve(dirname(fromFile), specifier)
  } else {
    throw new Error(`Unsupported absolute local specifier in setup builder source (${fromFile}): ${specifier}`)
  }

  const candidates = [baseCandidate]
  if (baseCandidate.endsWith('.js')) {
    candidates.push(`${baseCandidate.slice(0, -3)}.ts`)
  }
  candidates.push(`${baseCandidate}.ts`, `${baseCandidate}.tsx`, join(baseCandidate, 'index.ts'))

  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      const normalized = normalizeRelPath(repoRoot, candidate)
      if (isForbiddenBuilderFile(normalized)) {
        throw new Error(`Setup builder source must not depend on test or fixture file: ${normalized}`)
      }
      return candidate
    }
  }
  throw new Error(`Unable to resolve local setup builder import "${specifier}" from ${fromFile}`)
}

export const deriveSetupBuilderSource = (
  repoRootInput: string,
  setupId: string,
  entrypointsInput: readonly string[],
): SetupBuilderSourceSnapshot => {
  const repoRoot = resolve(repoRootInput)
  if (entrypointsInput.length === 0) {
    throw new Error(`Setup builder ${setupId} requires at least one entrypoint`)
  }
  const entrypoints = [...entrypointsInput].toSorted(compareCodePoint)
  const uniqueEntrypoints = new Set(entrypoints)
  if (uniqueEntrypoints.size !== entrypoints.length) {
    throw new Error(`Setup builder ${setupId} contains duplicate entrypoints`)
  }

  const fileHashes = new Map<string, string>()
  const queue: string[] = []
  const visited = new Set<string>()

  for (const relEntrypoint of entrypoints) {
    const absEntrypoint = resolve(repoRoot, relEntrypoint)
    const normalized = normalizeRelPath(repoRoot, absEntrypoint)
    if (!existsSync(absEntrypoint) || !statSync(absEntrypoint).isFile()) {
      throw new Error(`Setup builder ${setupId} entrypoint does not exist: ${normalized}`)
    }
    if (isForbiddenBuilderFile(normalized)) {
      throw new Error(`Setup builder ${setupId} entrypoint must not be a test or fixture file: ${normalized}`)
    }
    queue.push(absEntrypoint)
  }

  while (queue.length > 0) {
    const absPath = queue.pop()!
    if (visited.has(absPath)) continue
    visited.add(absPath)

    const relPath = normalizeRelPath(repoRoot, absPath)
    if (ALL_SETUP_BUILDER_COMMITMENT_PATHS.has(relPath)) {
      continue
    }

    const bytes = readFileSync(absPath)
    fileHashes.set(relPath, sha256(bytes))

    if (!relPath.endsWith('.ts') && !relPath.endsWith('.tsx')) {
      continue
    }

    const transpiler = relPath.endsWith('.tsx') ? tsxTranspiler : tsTranspiler
    const imports = transpiler.scanImports(bytes.toString('utf8'))
    for (const imp of imports) {
      if (imp.kind !== 'import-statement' && imp.kind !== 'dynamic-import' && imp.kind !== 'require-call') {
        continue
      }
      if (isExternalBareSpecifier(imp.path)) {
        continue
      }
      if (imp.path.startsWith('.') || imp.path.startsWith('@/')) {
        const candidate = imp.path.startsWith('@/')
          ? resolve(repoRoot, 'services/bayn', imp.path.slice(2))
          : resolve(dirname(absPath), imp.path)
        if (ALL_SETUP_BUILDER_COMMITMENT_PATHS.has(relative(repoRoot, candidate).split(sep).join('/'))) {
          continue
        }
      }
      const target = resolveLocalSpecifier(repoRoot, absPath, imp.path)
      if (!visited.has(target)) {
        queue.push(target)
      }
    }
  }

  const files = Object.fromEntries(
    [...fileHashes.entries()].toSorted(([left], [right]) => compareCodePoint(left, right)),
  )
  const builderRevision = Result.getOrThrow(hashSetupBuilderSource({ setupId, entrypoints, files }))

  return Object.freeze({
    schemaVersion: SETUP_BUILDER_SOURCE_SCHEMA_VERSION,
    setupId,
    entrypoints: Object.freeze(entrypoints),
    files: Object.freeze(files),
    builderRevision,
  })
}

export const deriveSetupBuilderIdentityForTarget = (
  repoRootInput: string,
  target: SetupBuilderCommitmentTarget,
): SetupBuilderIdentityManifest => {
  const repoRoot = resolve(repoRootInput)
  const setupIds = Object.keys(target.entrypointsBySetupId).toSorted(compareCodePoint)
  const builders: Record<string, SetupBuilderSourceSnapshot> = {}
  const revisions: Record<string, string> = {}

  for (const setupId of setupIds) {
    const entrypoints = target.entrypointsBySetupId[setupId]!
    const snapshot = deriveSetupBuilderSource(repoRoot, setupId, entrypoints)
    builders[setupId] = snapshot
    revisions[setupId] = snapshot.builderRevision
  }

  const identityHash = Result.getOrThrow(hashSetupBuilderIdentity(revisions))
  const manifest: SetupBuilderIdentityManifest = Object.freeze({
    schemaVersion: SETUP_BUILDER_IDENTITY_SCHEMA_VERSION,
    identityHash,
    builders: Object.freeze(builders),
  })
  return Result.getOrThrow(verifySetupBuilderIdentityManifest(manifest, setupIds))
}

export const deriveIncumbentSetupBuilderIdentity = (repoRootInput: string): SetupBuilderIdentityManifest => {
  const manifest = deriveSetupBuilderIdentityForTarget(repoRootInput, INCUMBENT_BUILDER_COMMITMENT_TARGET)
  for (const [setupId, builder] of Object.entries(manifest.builders)) {
    for (const relPath of Object.keys(builder.files)) {
      if (relPath.startsWith('services/bayn/src/jev/setups/opening-range-breakout/')) {
        throw new Error(`Active incumbent setup builder ${setupId} must not depend on research-only file: ${relPath}`)
      }
    }
  }
  return manifest
}

const isInsideRepo = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

export const localSourceDependencyBytes = (repoRootInput: string) => {
  const repoRoot = resolve(repoRootInput)
  const realRepoRoot = existsSync(repoRoot) ? realpathSync(repoRoot) : repoRoot
  const files = new Map<string, string>()

  const plugin: Bun.BunPlugin = {
    name: 'bayn-local-builder-source-bytes',
    setup(build) {
      build.onLoad({ filter: /.*/ }, (args) => {
        if (args.path.includes(`${sep}node_modules${sep}`) || args.path.includes('/node_modules/')) {
          return undefined
        }
        let resolvedPath = resolve(args.path)
        let activeRoot = repoRoot
        if (!isInsideRepo(repoRoot, resolvedPath)) {
          if (!existsSync(resolvedPath)) return undefined
          const realCandidate = realpathSync(resolvedPath)
          if (!isInsideRepo(realRepoRoot, realCandidate)) return undefined
          resolvedPath = realCandidate
          activeRoot = realRepoRoot
        }
        if (!existsSync(resolvedPath) || !statSync(resolvedPath).isFile()) {
          return undefined
        }
        const relPath = normalizeRelPath(activeRoot, resolvedPath)
        const digest = sha256(readFileSync(resolvedPath))
        const previous = files.get(relPath)
        if (previous !== undefined && previous !== digest) {
          throw new Error(`Local builder source bytes changed during build: ${relPath}`)
        }
        files.set(relPath, digest)
        return undefined
      })
    },
  }

  return {
    plugin,
    files: () => Object.fromEntries([...files.entries()].toSorted(([left], [right]) => compareCodePoint(left, right))),
    verifyCoversBuilderIdentity: (manifest: SetupBuilderIdentityManifest): void => {
      for (const [setupId, builder] of Object.entries(manifest.builders)) {
        for (const [relPath, expectedDigest] of Object.entries(builder.files)) {
          const actualDigest = files.get(relPath)
          if (actualDigest === undefined) {
            throw new Error(`Setup builder ${setupId} source file was not compiled into the bundle: ${relPath}`)
          }
          if (actualDigest !== expectedDigest) {
            throw new Error(`Setup builder ${setupId} compiled bytes differ from derived source hash: ${relPath}`)
          }
        }
      }
    },
  }
}

const HARDCODED_SETUP_BUILDER_PIN_PATTERN =
  /^\s*setupBuilder(?:IdentityHash|RevisionOpeningDirectional|RevisionOpeningPair|RevisionRolling)\s*=\s*"[a-f0-9]{64}"\s*;/m

export const verifyNixReadsSingleBuilderCommitment = (nixSource: string): void => {
  if (
    !nixSource.includes('builtins.fromJSON') ||
    !nixSource.includes(`builtins.readFile (repoRoot + "/${SETUP_BUILDER_COMMITMENT_PATH}")`)
  ) {
    throw new Error(`${SETUP_BUILDER_NIX_PATH} must read ${SETUP_BUILDER_COMMITMENT_PATH} via builtins.fromJSON`)
  }
  if (HARDCODED_SETUP_BUILDER_PIN_PATTERN.test(nixSource)) {
    throw new Error(
      `${SETUP_BUILDER_NIX_PATH} must not duplicate hardcoded setup builder hashes; read ${SETUP_BUILDER_COMMITMENT_PATH} instead`,
    )
  }
}

const verifyTargetCommitment = (
  repoRoot: string,
  target: SetupBuilderCommitmentTarget,
  manifest: SetupBuilderIdentityManifest,
): SetupBuilderCommitment => {
  const commitmentPath = join(repoRoot, target.commitmentPath)
  const rawRevisions: unknown = JSON.parse(readFileSync(commitmentPath, 'utf8'))
  const revisions = Schema.decodeUnknownSync(SetupBuilderCommitmentSchema, strictParseOptions)(rawRevisions)
  const setupIds = Object.keys(target.entrypointsBySetupId).toSorted(compareCodePoint)
  const committedIds = Object.keys(revisions.revisions).toSorted(compareCodePoint)
  if (committedIds.length !== setupIds.length || committedIds.some((id, index) => id !== setupIds[index])) {
    throw new Error(
      `Committed ${target.commitmentPath} setup IDs do not match target definition: expected ${setupIds.join(', ')}, found ${committedIds.join(', ')}`,
    )
  }
  if (revisions.identityHash !== manifest.identityHash) {
    throw new Error(
      `Committed ${target.commitmentPath} identityHash does not match derived source: expected ${manifest.identityHash}, found ${revisions.identityHash}`,
    )
  }
  for (const setupId of setupIds) {
    const expected = manifest.builders[setupId]?.builderRevision
    if (expected === undefined) {
      throw new Error(`Derived setup builder identity is missing ${setupId}`)
    }
    if (revisions.revisions[setupId] !== expected) {
      throw new Error(
        `Committed ${target.commitmentPath} revision for ${setupId} does not match derived source: expected ${expected}, found ${revisions.revisions[setupId]}`,
      )
    }
  }
  return revisions
}

export const verifyIncumbentSetupBuilderCommitments = (
  repoRootInput: string,
): {
  readonly manifest: SetupBuilderIdentityManifest
  readonly revisions: SetupBuilderRevisions
} => {
  const repoRoot = resolve(repoRootInput)
  const manifest = deriveIncumbentSetupBuilderIdentity(repoRoot)
  const committed = verifyTargetCommitment(repoRoot, INCUMBENT_BUILDER_COMMITMENT_TARGET, manifest)
  const revisions = Schema.decodeUnknownSync(SetupBuilderRevisionsSchema, strictParseOptions)(committed)

  const nixSource = readFileSync(join(repoRoot, SETUP_BUILDER_NIX_PATH), 'utf8')
  verifyNixReadsSingleBuilderCommitment(nixSource)

  return { manifest, revisions }
}

export interface VerifiedSetupBuilderCommitmentResult {
  readonly target: SetupBuilderCommitmentTarget
  readonly manifest: SetupBuilderIdentityManifest
  readonly revisions: SetupBuilderCommitment
}

export const verifyAllSetupBuilderCommitments = (
  repoRootInput: string,
): {
  readonly incumbent: {
    readonly manifest: SetupBuilderIdentityManifest
    readonly revisions: SetupBuilderRevisions
  }
  readonly research: readonly VerifiedSetupBuilderCommitmentResult[]
} => {
  const repoRoot = resolve(repoRootInput)
  const incumbent = verifyIncumbentSetupBuilderCommitments(repoRoot)
  const research = RESEARCH_SETUP_BUILDER_TARGETS.map((target) => {
    const manifest = deriveSetupBuilderIdentityForTarget(repoRoot, target)
    const revisions = verifyTargetCommitment(repoRoot, target, manifest)
    return { target, manifest, revisions }
  })
  return { incumbent, research }
}

export const formatSetupBuilderRevisionsJson = (manifest: SetupBuilderIdentityManifest): string => {
  const sortedRevisions = Object.fromEntries(
    Object.keys(manifest.builders)
      .toSorted(compareCodePoint)
      .map((setupId) => [setupId, manifest.builders[setupId]!.builderRevision]),
  )
  return `${JSON.stringify(
    {
      schemaVersion: SETUP_BUILDER_REVISIONS_SCHEMA_VERSION,
      identityHash: manifest.identityHash,
      revisions: sortedRevisions,
    },
    null,
    2,
  )}\n`
}

export const formatIncumbentSetupBuilderRevisionsJson = (manifest: SetupBuilderIdentityManifest): string =>
  formatSetupBuilderRevisionsJson(manifest)

export const writeSetupBuilderCommitments = (repoRootInput: string) => {
  const repoRoot = resolve(repoRootInput)
  for (const target of ALL_SETUP_BUILDER_TARGETS) {
    const manifest =
      target.scope === 'incumbent'
        ? deriveIncumbentSetupBuilderIdentity(repoRoot)
        : deriveSetupBuilderIdentityForTarget(repoRoot, target)
    writeFileSync(join(repoRoot, target.commitmentPath), formatSetupBuilderRevisionsJson(manifest))
  }
  return verifyAllSetupBuilderCommitments(repoRoot)
}

export const writeIncumbentSetupBuilderCommitments = (
  repoRootInput: string,
): {
  readonly manifest: SetupBuilderIdentityManifest
  readonly revisions: SetupBuilderRevisions
} => {
  const repoRoot = resolve(repoRootInput)
  const manifest = deriveIncumbentSetupBuilderIdentity(repoRoot)
  writeFileSync(join(repoRoot, SETUP_BUILDER_COMMITMENT_PATH), formatSetupBuilderRevisionsJson(manifest))
  return verifyIncumbentSetupBuilderCommitments(repoRoot)
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, '../../../..')
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--print') {
    const output = ALL_SETUP_BUILDER_TARGETS.map((target) => {
      const manifest =
        target.scope === 'incumbent'
          ? deriveIncumbentSetupBuilderIdentity(repoRoot)
          : deriveSetupBuilderIdentityForTarget(repoRoot, target)
      return {
        scope: target.scope,
        commitmentPath: target.commitmentPath,
        commitment: JSON.parse(formatSetupBuilderRevisionsJson(manifest)) as unknown,
      }
    })
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
  } else if (args.length === 1 && args[0] === '--write') {
    const { incumbent, research } = writeSetupBuilderCommitments(repoRoot)
    const researchSummary = research
      .map((entry) => `${entry.target.commitmentPath}=${entry.manifest.identityHash}`)
      .join(', ')
    process.stdout.write(
      `Updated and verified setup builder identities: incumbent=${incumbent.manifest.identityHash}${researchSummary.length > 0 ? `, ${researchSummary}` : ''}\n`,
    )
  } else if (args.length === 0 || (args.length === 1 && args[0] === '--check')) {
    const { incumbent, research } = verifyAllSetupBuilderCommitments(repoRoot)
    const researchSummary = research
      .map((entry) => `${entry.target.commitmentPath}=${entry.manifest.identityHash}`)
      .join(', ')
    process.stdout.write(
      `Verified setup builder identities: incumbent=${incumbent.manifest.identityHash}${researchSummary.length > 0 ? `, ${researchSummary}` : ''}\n`,
    )
  } else {
    throw new Error('Usage: bun services/bayn/tools/jev/setup-builder-source.ts [--check | --write | --print]')
  }
}
