import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import type { RunnerTelemetry } from '../runner-telemetry'
import { redactInspectionText } from '../runner-redact'

const exec = promisify(execFile)
const MAX_FILES = 24

export const createWorkspaceDiffReader = async (cwd: string | null, signal?: AbortSignal) => {
  if (!cwd) return undefined
  const git = async (args: string[], signal?: AbortSignal) =>
    (await exec('git', args, { cwd, signal, timeout: 1_500, maxBuffer: 512 * 1024 })).stdout
  const revision = await git(['rev-parse', '--verify', 'HEAD'], signal).then(
    (value) => value.trim(),
    () => '',
  )
  if (!/^[a-f0-9]{40,64}$/.test(revision)) return undefined

  return async (signal?: AbortSignal): Promise<RunnerTelemetry['diff']> => {
    try {
      const [tracked, untracked] = await Promise.all([
        git(['diff', '--name-status', '--no-renames', '--no-ext-diff', '-z', revision, '--'], signal),
        git(['ls-files', '--others', '--exclude-standard', '-z', '--'], signal),
      ])
      const fields = tracked.split('\0').slice(0, -1)
      const untrackedPaths = untracked.split('\0').slice(0, -1)
      const files = []
      const file = (path: string, change: string) => ({ path: redactInspectionText(path).slice(0, 200), change })
      for (let i = 0; i + 1 < fields.length && files.length < MAX_FILES; i += 2) {
        files.push(file(fields[i + 1]!, fields[i]!))
      }
      for (const path of untrackedPaths.slice(0, MAX_FILES - files.length)) files.push(file(path, '?'))
      return {
        at: new Date().toISOString(),
        files,
        truncated: fields.length / 2 + untrackedPaths.length > files.length,
      }
    } catch {
      return null
    }
  }
}
