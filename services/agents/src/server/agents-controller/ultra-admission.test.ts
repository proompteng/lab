import { readFileSync } from 'node:fs'

import { run as runCel, type CelInput } from '@bufbuild/cel'
import { describe, expect, it } from 'vitest'
import { parseAllDocuments } from 'yaml'

const gc = 'system:serviceaccount:kube-system:generic-garbage-collector'
const resource = {
  metadata: {
    name: 'agy-ultra',
    deletionTimestamp: '2026-12-07T09:04:29Z',
    finalizers: ['foregroundDeletion', 'example.com/independent'],
  },
  spec: { serviceAccountName: 'agy-ultra' },
}
const finalized = {
  ...resource,
  metadata: { ...resource.metadata, finalizers: ['example.com/independent'] },
}

const conditionFor = (path: string, name: string): string => {
  const manifest = readFileSync(new URL(path, import.meta.url), 'utf8')
  const policy = parseAllDocuments(manifest)
    .map((document) => document.toJS())
    .find((document) => document.kind === 'ValidatingAdmissionPolicy' && document.metadata.name === name)
  return policy.spec.matchConditions.find(
    (condition: { name: string }) => condition.name === 'require-policy-for-workload-changes',
  ).expression
}

const shared = '../../../../../argocd/applications/agents/agy-ultra-admission.yaml'
const archived = '../../../../../argocd/applications/agents-ultra/admission.yaml'

describe.each([
  [shared, 'agents-agy-ultra-configuration'],
  [shared, 'agents-agy-ultra-workload'],
  [archived, 'agents-ultra-owner'],
])('%s / %s', (path, policy) => {
  const evaluate = (
    object: CelInput = finalized,
    oldObject: CelInput = resource,
    username = gc,
    operation = 'UPDATE',
  ) =>
    runCel(conditionFor(path, policy), {
      object,
      oldObject,
      request: { operation, userInfo: { username } },
    })

  it('lets Kubernetes remove the foreground finalizer after deletion starts', () => {
    expect(evaluate()).toBe(false)
    expect(
      evaluate(
        { ...finalized, metadata: { ...finalized.metadata, finalizers: [] } },
        {
          ...resource,
          metadata: { ...resource.metadata, finalizers: ['foregroundDeletion'] },
        },
      ),
    ).toBe(false)
  })

  it('keeps the admission policy active for spec changes, other actors, and live objects', () => {
    expect(evaluate({ ...finalized, spec: { serviceAccountName: 'agents-sa' } })).toBe(true)
    expect(evaluate(finalized, resource, 'system:serviceaccount:agents:agents-sa')).toBe(true)
    expect(evaluate(finalized, resource, gc, 'CREATE')).toBe(true)
    expect(
      evaluate(finalized, { ...resource, metadata: { name: 'agy-ultra', finalizers: ['foregroundDeletion'] } }),
    ).toBe(true)
  })

  it('keeps the admission policy active when ownership metadata or other finalizers change', () => {
    expect(evaluate({ ...finalized, metadata: { ...finalized.metadata, finalizers: [] } })).toBe(true)
    const withLabel = { ...finalized, metadata: { ...finalized.metadata, labels: { owner: 'changed' } } }
    expect(evaluate(withLabel)).toBe(true)
  })
})
