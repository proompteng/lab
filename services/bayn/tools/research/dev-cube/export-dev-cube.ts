import { parseArgs } from 'node:util'
import { NodeRuntime } from '@effect/platform-node'
import { Console, Effect, Result } from 'effect'
import { loadDevSplitFromDirectory, loadDevSplitFromS3 } from '@/tools/research/dev-cube/archive'
import {
  CubeExportErrorReason,
  CubeFormat,
  DevCubeExportError,
  decodeFormat,
  exportError,
  validateDevCutoff,
} from '@/tools/research/dev-cube/schema'
import { exportDevCube } from '@/tools/research/dev-cube/write'

const repoRoot = new URL('../../../../../', import.meta.url)

const resolveSourceCommit = (explicit?: string) =>
  Effect.try({
    try: () => {
      if (explicit !== undefined && explicit.trim().length > 0) return explicit.trim()
      const run = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: repoRoot.pathname, stderr: 'pipe' })
      if (run.exitCode !== 0) {
        throw exportError(
          CubeExportErrorReason.GitRevisionFailed,
          `Unable to resolve git HEAD: ${run.stderr.toString().trim()}`,
        )
      }
      return run.stdout.toString().trim()
    },
    catch: (cause) =>
      cause instanceof DevCubeExportError
        ? cause
        : exportError(CubeExportErrorReason.GitRevisionFailed, 'Failed to resolve source commit SHA', { cause }),
  })

interface CliArgs {
  readonly outDir: string
  readonly devCutoff?: string
  readonly format: CubeFormat
  readonly mirrorDir?: string
  readonly includeIntraday: boolean
  readonly requireBaselines: boolean
  readonly sourceCommit?: string
}

export const parseCliArgs = (argv: readonly string[]): Result.Result<CliArgs, DevCubeExportError> => {
  const parsed = Result.try({
    try: () =>
      parseArgs({
        args: [...argv],
        options: {
          'out-dir': { type: 'string' },
          'dev-cutoff': { type: 'string' },
          format: { type: 'string' },
          'mirror-dir': { type: 'string' },
          'include-intraday': { type: 'boolean', default: false },
          'require-baselines': { type: 'boolean', default: false },
          'source-commit': { type: 'string' },
        },
        strict: true,
      }),
    catch: (cause) =>
      exportError(
        CubeExportErrorReason.InvalidCliArgs,
        'Usage: bun tools/research/dev-cube/export-dev-cube.ts --out-dir <dir> [--dev-cutoff YYYY-MM-DD] [--format jsonl.gz|csv.gz] [--mirror-dir <dir>] [--include-intraday] [--require-baselines] [--source-commit <sha>]',
        { cause },
      ),
  })
  if (Result.isFailure(parsed)) return Result.fail(parsed.failure)
  const values = parsed.success.values
  const outDir = values['out-dir']
  if (outDir === undefined || outDir.trim().length === 0) {
    return Result.fail(exportError(CubeExportErrorReason.InvalidCliArgs, 'Missing required --out-dir argument'))
  }
  const formatRaw = values.format ?? CubeFormat.JsonlGz
  const formatResult = decodeFormat(formatRaw)
  if (Result.isFailure(formatResult)) {
    return Result.fail(
      exportError(CubeExportErrorReason.InvalidCliArgs, `Unsupported --format: ${formatRaw} (use jsonl.gz or csv.gz)`, {
        cause: formatResult.failure,
      }),
    )
  }
  const cutoffResult = validateDevCutoff(values['dev-cutoff'])
  if (Result.isFailure(cutoffResult)) return Result.fail(cutoffResult.failure)

  return Result.succeed({
    outDir,
    devCutoff: cutoffResult.success,
    format: formatResult.success,
    ...(values['mirror-dir'] === undefined ? {} : { mirrorDir: values['mirror-dir'] }),
    includeIntraday: values['include-intraday'] === true,
    requireBaselines: values['require-baselines'] === true,
    ...(values['source-commit'] === undefined ? {} : { sourceCommit: values['source-commit'] }),
  })
}

const main = Effect.gen(function* () {
  const cli = yield* Effect.fromResult(parseCliArgs(Bun.argv.slice(2)))
  const sourceCommit = yield* resolveSourceCommit(cli.sourceCommit)
  const loadOptions = {
    ...(cli.devCutoff === undefined ? {} : { devCutoff: cli.devCutoff }),
    includeIntraday: cli.includeIntraday,
  }
  const dataset =
    cli.mirrorDir !== undefined
      ? yield* loadDevSplitFromDirectory(cli.mirrorDir, loadOptions)
      : yield* loadDevSplitFromS3(loadOptions)
  const manifest = yield* exportDevCube(dataset, {
    outDir: cli.outDir,
    ...(cli.devCutoff === undefined ? {} : { devCutoff: cli.devCutoff }),
    format: cli.format,
    sourceCommit,
    requireBaselines: cli.requireBaselines,
  })
  yield* Console.log(
    JSON.stringify({
      schemaVersion: manifest.schemaVersion,
      outDir: cli.outDir,
      devCutoff: manifest.devCutoff,
      excludedHoldoutStart: manifest.excludedHoldoutStart,
      hasBaselines: manifest.hasBaselines,
      baselineSeries: manifest.baselineSeries,
      rowCount: manifest.rowCount,
      files: manifest.files.length,
    }),
  )
})
if (import.meta.main) NodeRuntime.runMain(main)
