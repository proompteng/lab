import { writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { compilerDependencyBytes } from '@/tools/jev/jev-compiler-dependencies'
import { deriveIncumbentSetupBuilderIdentity, localSourceDependencyBytes } from '@/tools/jev/setup-builder-source'
import { Result } from 'effect'
import { canonicalHashV1Result } from '@/src/hash'
import { compiledReplayStrategyManifest } from '@/src/intraday-replay/native-policy'
import {
  committedIncumbentSetupBuilderRevisions,
  incumbentSetupBuilderIdentityHash,
} from '@/src/jev/setups/builder-identity'
import type { IncumbentSetupId } from '@/src/jev/setups/incumbent-metadata'
import { loadActiveStrategyProtocol } from '@/src/strategy'
import { makeResearchStrategyBinding, ResearchStrategyEngine } from '@/src/system-assessment/strategy-binding'

const [outputFlag, output, sourceFlag, sourceRevision, ...args] = process.argv.slice(2)
if (
  outputFlag !== '--output' ||
  output === undefined ||
  sourceFlag !== '--source' ||
  sourceRevision === undefined ||
  !/^[a-f0-9]{40}$/.test(sourceRevision) ||
  Bun.version !== '1.4.2'
)
  throw Error('Use pinned Bun: --output <backtest.js> --source <revision> [--define name=value]')
const define: Record<string, string> = {}
for (let i = 0; i < args.length; i += 2) {
  const value = args[i + 1],
    separator = value?.indexOf('=') ?? -1
  if (args[i] !== '--define' || value === undefined || separator < 1) throw Error('Invalid build definition')
  define[value.slice(0, separator)] = value.slice(separator + 1)
}
const dependencies = compilerDependencyBytes(null)
const localSource = localSourceDependencyBytes(process.cwd())
const result = await Bun.build({
  entrypoints: [resolve('services/bayn/src/backtest-command.ts')],
  target: 'node',
  external: ['tigerbeetle-node', '@platformatic/kafka'],
  define,
  plugins: [dependencies.plugin, localSource.plugin],
})
if (!result.success || result.outputs.length !== 1 || result.outputs[0] === undefined)
  throw Error(JSON.stringify(result.logs))
await writeFile(output, new Uint8Array(await result.outputs[0].arrayBuffer()))
const controlDependencies = compilerDependencyBytes(null)
const controls = await Bun.build({
  entrypoints: [resolve('services/bayn/src/control-study-command.ts')],
  target: 'node',
  external: ['tigerbeetle-node', '@platformatic/kafka'],
  define,
  plugins: [controlDependencies.plugin],
})
if (!controls.success || controls.outputs.length !== 1 || controls.outputs[0] === undefined)
  throw Error(JSON.stringify(controls.logs))
await writeFile(
  join(dirname(output), 'control-study-command.js'),
  new Uint8Array(await controls.outputs[0].arrayBuffer()),
)
const compilerDependencies = compilerDependencyBytes(null)
const compiler = await Bun.build({
  entrypoints: [resolve('services/bayn/tools/jev/jev-instruction-variant.ts')],
  target: 'bun',
  plugins: [compilerDependencies.plugin],
  define: { __BAYN_VARIANT_SOURCE_ROOT__: JSON.stringify(process.cwd()) },
})
if (!compiler.success || compiler.outputs.length !== 1) throw Error(JSON.stringify(compiler.logs))
const applicationStrategyBinding = Result.getOrThrow(
  Result.flatMap(loadActiveStrategyProtocol(), (parameters) =>
    makeResearchStrategyBinding({ engine: ResearchStrategyEngine.Jev, parameters }),
  ),
)
const compiledReplayStrategies = Result.getOrThrow(compiledReplayStrategyManifest())
const files = dependencies.files()
const controlFiles = controlDependencies.files()
const compilerFiles = compilerDependencies.files()
if (
  Object.keys(files).length === 0 ||
  Object.keys(controlFiles).length === 0 ||
  Object.keys(compilerFiles).length === 0
) {
  throw Error('Compiler dependency receipt requires non-empty file maps')
}
const rootHash = Result.getOrThrow(canonicalHashV1Result(applicationStrategyBinding))
const compiledHashes = compiledReplayStrategies.map((entry) => Result.getOrThrow(canonicalHashV1Result(entry)))
if (!compiledHashes.includes(rootHash)) {
  throw Error('Compiled replay strategies must include the exact application strategy binding root')
}
if (new Set(compiledHashes).size !== compiledHashes.length) {
  throw Error('Compiled replay strategies contain duplicate canonical binding identities')
}
const protocolHashes = compiledReplayStrategies.map((entry) => entry.protocolHash)
if (new Set(protocolHashes).size !== protocolHashes.length) {
  throw Error('Compiled replay strategies contain duplicate protocolHash identities')
}
const nonJevEngines = compiledReplayStrategies
  .filter((entry) => entry.engine !== ResearchStrategyEngine.Jev)
  .map((entry) => entry.engine)
if (new Set(nonJevEngines).size !== nonJevEngines.length) {
  throw Error('Compiled replay strategies contain duplicate non-Jev engines')
}
const setupBuilderIdentity = deriveIncumbentSetupBuilderIdentity(process.cwd())
localSource.verifyCoversBuilderIdentity(setupBuilderIdentity)
if (setupBuilderIdentity.identityHash !== incumbentSetupBuilderIdentityHash) {
  throw Error('Derived setup builder identityHash differs from committed builder-revisions.json')
}
const parseDefineString = (key: string): string => {
  const raw = define[key]
  if (raw === undefined) throw Error(`Missing required build definition: ${key}`)
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'string') throw Error(`Build definition ${key} must be a JSON string`)
  return parsed
}
if (parseDefineString('__BAYN_BUILD_SETUP_BUILDER_IDENTITY_HASH__') !== setupBuilderIdentity.identityHash) {
  throw Error('Build definition __BAYN_BUILD_SETUP_BUILDER_IDENTITY_HASH__ differs from derived builder identity')
}
const revisionDefineKeys: Readonly<Record<IncumbentSetupId, string>> = {
  'xenon-opening-directional': '__BAYN_BUILD_SETUP_BUILDER_REVISION_OPENING_DIRECTIONAL__',
  'xenon-opening-pair': '__BAYN_BUILD_SETUP_BUILDER_REVISION_OPENING_PAIR__',
  'xenon-rolling': '__BAYN_BUILD_SETUP_BUILDER_REVISION_ROLLING__',
}
for (const [setupId, defineKey] of Object.entries(revisionDefineKeys) as readonly [IncumbentSetupId, string][]) {
  const derivedRevision = setupBuilderIdentity.builders[setupId]?.builderRevision
  if (derivedRevision === undefined || derivedRevision !== committedIncumbentSetupBuilderRevisions[setupId]) {
    throw Error(`Derived setup builder revision for ${setupId} differs from committed builder-revisions.json`)
  }
  if (parseDefineString(defineKey) !== derivedRevision) {
    throw Error(`Build definition ${defineKey} differs from derived ${setupId} builder revision`)
  }
}
await writeFile(
  join(dirname(output), 'jev-compiler-dependencies.json'),
  JSON.stringify({
    schemaVersion: 'bayn.jev-compiler-dependencies.v7',
    sourceRevision,
    bunVersion: '1.4.2',
    files,
    controlFiles,
    compilerFiles,
    applicationStrategyBinding,
    compiledReplayStrategies,
    setupBuilderIdentity,
  }),
)
