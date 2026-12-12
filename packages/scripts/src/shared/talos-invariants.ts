import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parseAllDocuments } from 'yaml'

export interface DuplicateTalosFilePath {
  readonly machine: string
  readonly path: string
  readonly sources: readonly string[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const extractFilePathsFromPatchYaml = (yamlText: string): string[] => {
  const paths: string[] = []
  for (const doc of parseAllDocuments(yamlText)) {
    const value: unknown = doc.toJSON()
    if (!isRecord(value)) continue
    const machine = value['machine']
    if (!isRecord(machine)) continue
    const files = machine['files']
    if (!Array.isArray(files)) continue
    for (const entry of files) {
      if (isRecord(entry) && typeof entry['path'] === 'string' && entry['path'].length > 0) {
        paths.push(entry['path'])
      }
    }
  }
  return paths
}

const extractPatchFileEntries = (
  doc: Record<string, unknown>,
  docLabel: string,
  readPatchFile: (relativePath: string) => string | null,
): Array<{ path: string; source: string }> => {
  const patches = doc['patches']
  if (!Array.isArray(patches)) return []
  const entries: Array<{ path: string; source: string }> = []

  for (const [index, patch] of patches.entries()) {
    if (!isRecord(patch)) continue
    const patchId = typeof patch['idOverride'] === 'string' ? patch['idOverride'] : `patch[${index}]`

    if (typeof patch['inline'] === 'string') {
      for (const filePath of extractFilePathsFromPatchYaml(patch['inline'])) {
        entries.push({ path: filePath, source: `${docLabel}:${patchId}` })
      }
    } else if (isRecord(patch['inline'])) {
      const machine = patch['inline']['machine']
      if (isRecord(machine) && Array.isArray(machine['files'])) {
        for (const item of machine['files']) {
          if (isRecord(item) && typeof item['path'] === 'string' && item['path'].length > 0) {
            entries.push({ path: item['path'], source: `${docLabel}:${patchId}` })
          }
        }
      }
    }

    if (typeof patch['file'] === 'string') {
      const text = readPatchFile(patch['file'])
      if (text !== null) {
        for (const filePath of extractFilePathsFromPatchYaml(text)) {
          entries.push({ path: filePath, source: `${docLabel}:${patch['file']}` })
        }
      }
    }
  }

  return entries
}

export const findDuplicateTalosMachineFilePaths = (
  clusterTemplateYaml: string,
  readPatchFile: (relativePath: string) => string | null,
): DuplicateTalosFilePath[] => {
  const docs = parseAllDocuments(clusterTemplateYaml)
    .map((doc) => doc.toJSON() as unknown)
    .filter(isRecord)

  const clusterEntries: Array<{ path: string; source: string }> = []
  const machineSetEntries: Array<{ path: string; source: string }> = []
  const machineDocs: Array<{ name: string; entries: Array<{ path: string; source: string }> }> = []

  for (const doc of docs) {
    const kind = typeof doc['kind'] === 'string' ? doc['kind'] : 'Unknown'
    const name = typeof doc['name'] === 'string' ? doc['name'] : kind
    const entries = extractPatchFileEntries(doc, `${kind}/${name}`, readPatchFile)

    if (kind === 'Cluster') {
      clusterEntries.push(...entries)
    } else if (kind === 'ControlPlane' || kind === 'Workers' || kind === 'MachineSet') {
      machineSetEntries.push(...entries)
    } else if (kind === 'Machine') {
      machineDocs.push({ name, entries })
    }
  }

  const scopes =
    machineDocs.length > 0
      ? machineDocs.map((m) => ({ machine: m.name, entries: [...clusterEntries, ...machineSetEntries, ...m.entries] }))
      : [{ machine: 'Cluster', entries: [...clusterEntries, ...machineSetEntries] }]

  const duplicates: DuplicateTalosFilePath[] = []
  for (const scope of scopes) {
    const seen = new Map<string, string[]>()
    for (const entry of scope.entries) {
      const list = seen.get(entry.path) ?? []
      list.push(entry.source)
      seen.set(entry.path, list)
    }
    for (const [path, sources] of seen.entries()) {
      if (sources.length > 1) {
        duplicates.push({ machine: scope.machine, path, sources })
      }
    }
  }

  return duplicates
}

export const validateTalosClusterTemplateFile = (templatePath: string): DuplicateTalosFilePath[] => {
  const baseDir = dirname(templatePath)
  const content = readFileSync(templatePath, 'utf8')
  return findDuplicateTalosMachineFilePaths(content, (relativePath) => {
    const full = resolve(baseDir, relativePath)
    return existsSync(full) ? readFileSync(full, 'utf8') : null
  })
}
