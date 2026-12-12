import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { parseAllDocuments } from 'yaml'

export interface NamespaceViolation {
  readonly file: string
  readonly documentIndex: number
  readonly reason: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const checkApplicationYamlForNamespaces = (file: string, content: string): NamespaceViolation[] => {
  const violations: NamespaceViolation[] = []
  const fileBase = basename(file)
  const docs = parseAllDocuments(content)

  for (const [index, doc] of docs.entries()) {
    const value: unknown = doc.toJSON()
    if (!isRecord(value)) continue

    if (value['kind'] === 'Namespace' && value['$patch'] !== 'delete') {
      violations.push({
        file,
        documentIndex: index,
        reason:
          'standalone kind: Namespace is forbidden under argocd/applications/** (use ApplicationSet CreateNamespace=true or $patch: delete)',
      })
    }

    if (fileBase === 'kustomization.yaml' || fileBase === 'kustomization.yml') {
      const patches = value['patches']
      if (!Array.isArray(patches)) continue
      for (const patchEntry of patches) {
        if (!isRecord(patchEntry)) continue
        const target = patchEntry['target']
        if (isRecord(target) && target['kind'] === 'Namespace') {
          const patchBody = patchEntry['patch']
          if (typeof patchBody === 'string' && !patchBody.includes('$patch: delete')) {
            violations.push({
              file,
              documentIndex: index,
              reason: 'kustomization patch targeting kind: Namespace must delete it with $patch: delete',
            })
          }
        }
      }
    }
  }

  return violations
}

export const findForbiddenApplicationNamespaces = (repoRoot: string): NamespaceViolation[] => {
  const violations: NamespaceViolation[] = []
  const files = [...new Glob('argocd/applications/**/*.{yaml,yml}').scanSync(repoRoot)].sort()

  for (const file of files) {
    if (file.includes('/charts/')) continue
    const content = readFileSync(resolve(repoRoot, file), 'utf8')
    violations.push(...checkApplicationYamlForNamespaces(file, content))
  }

  return violations
}
