import { FINDER_WORKSPACE_PATH } from './finder-model'
import { isCodePath } from './code-editor-model'

export type FileChange = { path: string; diff: string }

function workspacePath(name: string) {
  const path = name.startsWith('/') ? name : FINDER_WORKSPACE_PATH + '/' + name.replace(/^\.\//, '')
  if (
    !isCodePath(path) ||
    !path.startsWith(FINDER_WORKSPACE_PATH + '/') ||
    path.includes('\\') ||
    path
      .slice(1)
      .split('/')
      .some((part) => !part || part === '..' || part === '.')
  )
    return null
  return path
}

// Keep the path alongside an unheaded patch when restoring fileChange items.
// A patch is display data. Reading a file still requires a user selection.
export function structuredChanges(changes: unknown): FileChange[] {
  if (!Array.isArray(changes)) return []
  const result: FileChange[] = []
  for (const change of changes) {
    if (!change || typeof change.path !== 'string' || typeof change.diff !== 'string' || !change.diff) continue
    const path = workspacePath(
      change.kind?.type === 'update' && typeof change.kind.move_path === 'string' ? change.kind.move_path : change.path,
    )
    if (path) result.push({ path, diff: change.diff })
  }
  return result
}

// turn/diff/updated can contain multiple files in a unified patch.
export function unifiedChanges(text: string): FileChange[] {
  const sections = text.split(/^(?=diff --git )/m)
  const result: FileChange[] = []
  for (const section of sections) {
    const headers = /^--- ([^\n\t]+)(?:\t[^\n]*)?\r?\n\+\+\+ ([^\n\t]+)(?:\t[^\n]*)?$/m.exec(section)
    if (!headers) continue
    const src = (headers[2] === '/dev/null' ? headers[1] : headers[2]).replace(/^[ab]\//, '')
    if (src === '/dev/null' || src.startsWith('"')) continue
    const path = workspacePath(src)
    if (path) result.push({ path, diff: section })
  }
  return result
}

export function latestChanges(items: readonly { fileChanges?: FileChange[] }[]) {
  const changes = new Map<string, string>()
  for (const { fileChanges } of items) {
    if (fileChanges) for (const { path, diff } of fileChanges) changes.set(path, diff)
  }
  return changes
}
