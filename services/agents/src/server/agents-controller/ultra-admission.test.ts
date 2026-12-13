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

describe.each([
  [shared, 'agents-agy-ultra-configuration'],
  [shared, 'agents-agy-ultra-workload'],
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

describe('agents-agy-ultra-workload ValidatingAdmissionPolicy', () => {
  const policy = parseAllDocuments(readFileSync(new URL(shared, import.meta.url), 'utf8'))
    .map((document) => document.toJS())
    .find(
      (document) =>
        document.kind === 'ValidatingAdmissionPolicy' && document.metadata.name === 'agents-agy-ultra-workload',
    )

  const evaluateValidations = (object: Record<string, unknown>, resourceName: string, username: string) => {
    const request = {
      operation: 'CREATE',
      resource: { resource: resourceName },
      userInfo: { username },
    }
    const variables: Record<string, unknown> = {}
    for (const variable of policy.spec.variables as Array<{ name: string; expression: string }>) {
      variables[variable.name] = runCel(variable.expression, {
        object: object as CelInput,
        request: request as CelInput,
        variables: variables as CelInput,
      })
    }
    return (policy.spec.validations as Array<{ expression: string; message: string }>).map((validation) => ({
      allowed: Boolean(
        runCel(validation.expression, {
          object: object as CelInput,
          request: request as CelInput,
          variables: variables as CelInput,
        }),
      ),
      message: validation.message,
    }))
  }

  it('denies a RestateDeployment ReplicaSet or Pod that requests agents-sa', () => {
    const restateReplicaSetWithAgentsSa = {
      metadata: {
        name: 'agents-execution-7f8b9c6d5',
        ownerReferences: [
          {
            apiVersion: 'restate.dev/v1beta1',
            kind: 'RestateDeployment',
            name: 'agents-execution',
            controller: true,
          },
        ],
      },
      spec: {
        template: {
          metadata: { labels: { 'app.kubernetes.io/name': 'agents-execution' } },
          spec: { serviceAccountName: 'agents-sa' },
        },
      },
    }

    const results = evaluateValidations(
      restateReplicaSetWithAgentsSa,
      'replicasets',
      'system:serviceaccount:restate-operator:restate-operator',
    )
    expect(results.some((entry) => !entry.allowed)).toBe(true)
  })

  it('allows the unprivileged RestateDeployment ReplicaSet and Pod and keeps Deployment/agents-controllers authorized', () => {
    const unprivilegedReplicaSet = {
      metadata: {
        name: 'agents-execution-7f8b9c6d5',
        ownerReferences: [
          {
            apiVersion: 'restate.dev/v1beta1',
            kind: 'RestateDeployment',
            name: 'agents-execution',
            controller: true,
          },
        ],
      },
      spec: {
        template: {
          metadata: { labels: { 'app.kubernetes.io/name': 'agents-execution' } },
          spec: { automountServiceAccountToken: false, enableServiceLinks: false },
        },
      },
    }
    const unprivilegedPod = {
      metadata: {
        name: 'agents-execution-7f8b9c6d5-abcde',
        labels: { 'app.kubernetes.io/name': 'agents-execution' },
        ownerReferences: [
          {
            apiVersion: 'apps/v1',
            kind: 'ReplicaSet',
            name: 'agents-execution-7f8b9c6d5',
            controller: true,
          },
        ],
      },
      spec: { automountServiceAccountToken: false, enableServiceLinks: false },
    }
    const controllersDeployment = {
      metadata: { name: 'agents-controllers' },
      spec: {
        template: {
          metadata: { labels: { 'app.kubernetes.io/name': 'agents-controllers' } },
          spec: { serviceAccountName: 'agents-sa' },
        },
      },
    }

    expect(
      evaluateValidations(
        unprivilegedReplicaSet,
        'replicasets',
        'system:serviceaccount:restate-operator:restate-operator',
      ).every((entry) => entry.allowed),
    ).toBe(true)
    expect(
      evaluateValidations(unprivilegedPod, 'pods', 'system:serviceaccount:kube-system:replicaset-controller').every(
        (entry) => entry.allowed,
      ),
    ).toBe(true)
    expect(
      evaluateValidations(
        controllersDeployment,
        'deployments',
        'system:serviceaccount:argocd:argocd-application-controller',
      ).every((entry) => entry.allowed),
    ).toBe(true)
  })
})
