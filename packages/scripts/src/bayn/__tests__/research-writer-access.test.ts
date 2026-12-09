import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { expect, test } from 'bun:test'
import YAML from 'yaml'

const repoRoot = resolve(import.meta.dir, '../../../../..')
const readRepoFile = (path: string) => readFileSync(resolve(repoRoot, path), 'utf8')
const readManifest = (path: string) => YAML.parse(readRepoFile(path))

test('Bayn research writer ingress stays primary-only for the exact memory gateway and publishes only ca.crt', () => {
  const kustomization = readManifest('argocd/applications/bayn/kustomization.yaml')
  const writerPolicy = readManifest('argocd/applications/bayn/research-writer-networkpolicy.yaml')
  const autoOntologyPolicy = readManifest('argocd/applications/bayn/auto-ontology-networkpolicy.yaml')
  const caManifests = YAML.parseAllDocuments(
    readRepoFile('argocd/applications/bayn/research-writer-public-ca.yaml'),
  ).map((document) => document.toJSON())

  expect(kustomization.resources).toEqual(
    expect.arrayContaining(['research-writer-networkpolicy.yaml', 'research-writer-public-ca.yaml']),
  )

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

  const sa = caManifests.find((doc) => doc.kind === 'ServiceAccount')
  const role = caManifests.find((doc) => doc.kind === 'Role')
  const store = caManifests.find((doc) => doc.kind === 'SecretStore')
  const externalSecret = caManifests.find((doc) => doc.kind === 'ExternalSecret')

  expect(sa).toMatchObject({
    metadata: { name: 'bayn-research-writer-ca-publisher', namespace: 'bayn' },
    automountServiceAccountToken: false,
  })
  expect(role).toMatchObject({
    metadata: { name: 'bayn-research-writer-ca-publisher', namespace: 'bayn' },
    rules: [{ apiGroups: [''], resources: ['secrets'], resourceNames: ['bayn-db-ca'], verbs: ['get'] }],
  })
  expect(store?.spec?.provider?.kubernetes).toMatchObject({
    remoteNamespace: 'bayn',
    auth: { serviceAccount: { name: 'bayn-research-writer-ca-publisher' } },
  })
  expect(externalSecret).toMatchObject({
    metadata: { name: 'bayn-research-writer-ca', namespace: 'bayn' },
    spec: {
      secretStoreRef: { kind: 'SecretStore', name: 'bayn-research-writer-ca-source' },
      target: {
        name: 'bayn-research-writer-ca',
        template: {
          metadata: {
            annotations: {
              'reflector.v1.k8s.emberstack.com/reflection-allowed': 'true',
              'reflector.v1.k8s.emberstack.com/reflection-allowed-namespaces': 'agents',
              'reflector.v1.k8s.emberstack.com/reflection-auto-enabled': 'true',
              'reflector.v1.k8s.emberstack.com/reflection-auto-namespaces': 'agents',
            },
          },
          data: { 'ca.crt': '{{ index . "ca.crt" }}' },
        },
      },
      data: [{ secretKey: 'ca.crt', remoteRef: { key: 'bayn-db-ca', property: 'ca.crt' } }],
    },
  })
  expect(JSON.stringify(caManifests)).not.toContain('ca.key')
})
