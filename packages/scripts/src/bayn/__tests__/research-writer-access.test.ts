import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { expect, test } from 'bun:test'
import YAML from 'yaml'

const repoRoot = resolve(import.meta.dir, '../../../../..')
const readRepoFile = (path: string) => readFileSync(resolve(repoRoot, path), 'utf8')
const readManifest = (path: string) => YAML.parse(readRepoFile(path))

test('Bayn research writer ingress stays primary-only for the exact memory gateway without bayn-db-ca RBAC', () => {
  const kustomization = readManifest('argocd/applications/bayn/kustomization.yaml')
  const writerPolicy = readManifest('argocd/applications/bayn/research-writer-networkpolicy.yaml')
  const autoOntologyPolicy = readManifest('argocd/applications/bayn/auto-ontology-networkpolicy.yaml')

  expect(kustomization.resources).toContain('research-writer-networkpolicy.yaml')
  expect(kustomization.resources).not.toContain('research-writer-public-ca.yaml')
  expect(existsSync(resolve(repoRoot, 'argocd/applications/bayn/research-writer-public-ca.yaml'))).toBe(false)

  expect(writerPolicy).toMatchObject({
    kind: 'NetworkPolicy',
    metadata: { name: 'bayn-db-research-writer-ingress' },
    spec: {
      podSelector: {
        matchLabels: {
          'cnpg.io/cluster': 'bayn-db',
          'cnpg.io/instanceRole': 'primary',
        },
      },
      policyTypes: ['Ingress'],
      ingress: [
        {
          from: [
            {
              namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'agents' } },
              podSelector: {
                matchLabels: {
                  'app.kubernetes.io/name': 'agents-memory-mcp-gateway',
                  'app.kubernetes.io/instance': 'agents',
                },
              },
            },
          ],
          ports: [{ port: 5432, protocol: 'TCP' }],
        },
      ],
    },
  })

  // Auto Ontology keeps read-only standby ingress only.
  expect(autoOntologyPolicy.spec.podSelector.matchLabels).toEqual({
    'cnpg.io/cluster': 'bayn-db',
    'cnpg.io/instanceRole': 'replica',
  })
})
