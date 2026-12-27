import { describe, expect, it } from 'bun:test'

import { checkApplicationYamlForNamespaces, findForbiddenApplicationNamespaces } from '../argocd-invariants'
import { repoRoot } from '../cli'

describe('ArgoCD application manifest invariants', () => {
  it('forbids standalone Namespace resources across argocd/applications/**', () => {
    expect(findForbiddenApplicationNamespaces(repoRoot)).toEqual([])
  }, 15_000)

  it('rejects a standalone Namespace manifest and accepts a $patch: delete manifest', () => {
    const forbidden = checkApplicationYamlForNamespaces(
      'argocd/applications/example/namespace.yaml',
      'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: example\n',
    )
    expect(forbidden).toHaveLength(1)
    expect(forbidden[0]?.reason).toContain('standalone kind: Namespace is forbidden')

    const allowedDelete = checkApplicationYamlForNamespaces(
      'argocd/applications/example/namespace-delete.yaml',
      '$patch: delete\napiVersion: v1\nkind: Namespace\nmetadata:\n  name: example\n',
    )
    expect(allowedDelete).toEqual([])
  })

  it('rejects kustomization patches that mutate a Namespace without deleting it', () => {
    const mutated = checkApplicationYamlForNamespaces(
      'argocd/applications/example/kustomization.yaml',
      [
        'apiVersion: kustomize.config.k8s.io/v1beta1',
        'kind: Kustomization',
        'patches:',
        '  - target:',
        '      kind: Namespace',
        '      name: upstream',
        '    patch: |',
        '      apiVersion: v1',
        '      kind: Namespace',
        '      metadata:',
        '        name: upstream',
      ].join('\n'),
    )
    expect(mutated).toHaveLength(1)

    const deleted = checkApplicationYamlForNamespaces(
      'argocd/applications/example/kustomization.yaml',
      [
        'apiVersion: kustomize.config.k8s.io/v1beta1',
        'kind: Kustomization',
        'patches:',
        '  - target:',
        '      kind: Namespace',
        '      name: upstream',
        '    patch: |',
        '      $patch: delete',
        '      apiVersion: v1',
        '      kind: Namespace',
        '      metadata:',
        '        name: upstream',
      ].join('\n'),
    )
    expect(deleted).toEqual([])
  })
})
