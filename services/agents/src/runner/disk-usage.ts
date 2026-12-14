import { runProcessCommand } from './process-command'

export const RUNNER_DISK_SCRATCH_PATHS = ['/workspace', '/opt/bun/install/cache'] as const

export const diskWarnAt75Pct = (used: number | null, limit: number | null) =>
  used !== null && limit !== null && limit > 0 ? used >= limit * 0.75 : null

export const readRunnerDiskUsage = async (configuredPaths: string | undefined, signal?: AbortSignal) => {
  const paths = RUNNER_DISK_SCRATCH_PATHS.filter((path) => configuredPaths?.split(',').includes(path))
  if (paths.length === 0 || signal?.aborted) return null
  // Only scan the controller's disk-backed emptyDirs, never node-wide statfs or the shared host cache.
  const result = await runProcessCommand('du', ['-skx', ...paths], { signal, timeoutMs: 750 })
  if (result.exitCode !== 0) return null
  const kib = result.stdout
    .trim()
    .split('\n')
    .map((line) => Number(/^\d+(?=\s)/.exec(line)?.[0]))
  const bytes = kib.reduce((total, value) => total + value * 1024, 0)
  return kib.length === paths.length && Number.isSafeInteger(bytes) ? bytes : null
}
