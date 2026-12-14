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

  it('reserves agents-swarm and agents-provider-admission identities and denies RestateDeployment from claiming them', () => {
    for (const sa of ['agents-swarm', 'agents-provider-admission']) {
      const restateClaim = {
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
            spec: { serviceAccountName: sa },
          },
        },
      }
      expect(
        evaluateValidations(
          restateClaim,
          'replicasets',
          'system:serviceaccount:restate-operator:restate-operator',
        ).some((entry) => !entry.allowed),
      ).toBe(true)

      const deployment = {
        metadata: { name: sa },
        spec: {
          template: {
            metadata: { labels: { 'app.kubernetes.io/name': sa } },
            spec: { serviceAccountName: sa },
          },
        },
      }
      expect(
        evaluateValidations(
          deployment,
          'deployments',
          'system:serviceaccount:argocd:argocd-application-controller',
        ).every((entry) => entry.allowed),
      ).toBe(true)

      const replicaSet = {
        metadata: {
          name: `${sa}-a1b2c3d4`,
          ownerReferences: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: sa, controller: true }],
        },
        spec: {
          template: {
            metadata: { labels: { 'app.kubernetes.io/name': sa } },
            spec: { serviceAccountName: sa },
          },
        },
      }
      expect(
        evaluateValidations(replicaSet, 'replicasets', 'system:serviceaccount:kube-system:deployment-controller').every(
          (entry) => entry.allowed,
        ),
      ).toBe(true)

      const pod = {
        metadata: {
          name: `${sa}-a1b2c3d4-xyz12`,
          labels: { 'app.kubernetes.io/name': sa },
          ownerReferences: [{ apiVersion: 'apps/v1', kind: 'ReplicaSet', name: `${sa}-a1b2c3d4`, controller: true }],
        },
        spec: { serviceAccountName: sa },
      }
      expect(
        evaluateValidations(pod, 'pods', 'system:serviceaccount:kube-system:replicaset-controller').every(
          (entry) => entry.allowed,
        ),
      ).toBe(true)
    }
  })

  it('allows arbitrary-named and Swarm Ultra Jobs and Pods with read-only session mount and Ofz launch receipt, and denies unverified or writable workloads', () => {
    const validJob = (name: string, runName: string) => ({
      metadata: {
        name,
        annotations: { 'agents.proompteng.ai/provider-auth-receipt': 'receipt-123' },
        ownerReferences: [
          {
            apiVersion: 'agents.proompteng.ai/v1alpha1',
            kind: 'AgentRun',
            name: runName,
            uid: 'run-uid-1',
            controller: true,
          },
        ],
      },
      spec: {
        template: {
          metadata: {
            labels: {
              'agents.proompteng.ai/agent-run': runName,
              'agents.proompteng.ai/agent': 'agy-ultra',
              'agents.proompteng.ai/provider': 'agy-ultra',
            },
          },
          spec: {
            serviceAccountName: 'agy-ultra',
            volumes: [
              {
                name: 'agy-session',
                persistentVolumeClaim: { claimName: 'agy-ultra-shared-session', readOnly: true },
              },
            ],
          },
        },
      },
    })

    expect(
      evaluateValidations(
        validJob('custom-research-job-1', 'custom-research-run'),
        'jobs',
        'system:serviceaccount:agents:agents-sa',
      ).every((entry) => entry.allowed),
    ).toBe(true)
    expect(
      evaluateValidations(
        validJob('swarm-alpha-worker-1', 'swarm-alpha-worker-1'),
        'jobs',
        'system:serviceaccount:agents:agents-sa',
      ).every((entry) => entry.allowed),
    ).toBe(true)

    const missingReceipt = validJob('swarm-alpha-worker-2', 'swarm-alpha-worker-2')
    missingReceipt.metadata.annotations = {} as never
    expect(
      evaluateValidations(missingReceipt, 'jobs', 'system:serviceaccount:agents:agents-sa').some(
        (entry) => !entry.allowed,
      ),
    ).toBe(true)

    const writableMount = validJob('custom-research-rw', 'custom-research-rw')
    writableMount.spec.template.spec.volumes[0]!.persistentVolumeClaim.readOnly = false
    expect(
      evaluateValidations(writableMount, 'jobs', 'system:serviceaccount:agents:agents-sa').some(
        (entry) => !entry.allowed,
      ),
    ).toBe(true)

    const validPod = {
      metadata: {
        name: 'swarm-alpha-worker-1-abcde',
        labels: {
          'agents.proompteng.ai/agent-run': 'swarm-alpha-worker-1',
          'agents.proompteng.ai/agent': 'agy-ultra',
          'agents.proompteng.ai/provider': 'agy-ultra',
        },
        ownerReferences: [
          {
            apiVersion: 'batch/v1',
            kind: 'Job',
            name: 'swarm-alpha-worker-1',
            uid: 'job-uid-1',
            controller: true,
          },
        ],
      },
      spec: {
        serviceAccountName: 'agy-ultra',
        volumes: [
          {
            name: 'agy-session',
            persistentVolumeClaim: { claimName: 'agy-ultra-shared-session', readOnly: true },
          },
        ],
      },
    }
    expect(
      evaluateValidations(validPod, 'pods', 'system:serviceaccount:kube-system:job-controller').every(
        (entry) => entry.allowed,
      ),
    ).toBe(true)

    const writablePod = structuredClone(validPod)
    writablePod.spec.volumes[0]!.persistentVolumeClaim.readOnly = false
    expect(
      evaluateValidations(writablePod, 'pods', 'system:serviceaccount:kube-system:job-controller').some(
        (entry) => !entry.allowed,
      ),
    ).toBe(true)

    const deploymentWithSession = {
      metadata: { name: 'sneaky-deploy' },
      spec: {
        template: {
          metadata: { labels: {} },
          spec: {
            serviceAccountName: 'agy-ultra',
            volumes: [
              {
                name: 'agy-session',
                persistentVolumeClaim: { claimName: 'agy-ultra-shared-session', readOnly: true },
              },
            ],
          },
        },
      },
    }
    expect(evaluateValidations(deploymentWithSession, 'deployments', 'oidc:greg').some((entry) => !entry.allowed)).toBe(
      true,
    )
  })
})

describe('agents-agy-ultra-configuration, pod-access, and session-copy policies', () => {
  const documents = parseAllDocuments(readFileSync(new URL(shared, import.meta.url), 'utf8')).map((document) =>
    document.toJS(),
  )
  const policyByName = (name: string) =>
    documents.find((document) => document.kind === 'ValidatingAdmissionPolicy' && document.metadata.name === name)

  const evaluatePolicy = (
    name: string,
    params: {
      operation: string
      resource: string
      username: string
      requestName?: string
      object?: Record<string, unknown> | null
      oldObject?: Record<string, unknown> | null
    },
  ) => {
    const policy = policyByName(name)
    const request = {
      operation: params.operation,
      name: params.requestName ?? '',
      resource: { resource: params.resource },
      userInfo: { username: params.username },
    }
    const variables: Record<string, unknown> = {}
    for (const variable of (policy.spec.variables ?? []) as Array<{ name: string; expression: string }>) {
      variables[variable.name] = runCel(variable.expression, {
        object: (params.object ?? null) as CelInput,
        oldObject: (params.oldObject ?? null) as CelInput,
        request: request as CelInput,
        variables: variables as CelInput,
      })
    }
    return (policy.spec.validations as Array<{ expression: string; message: string }>).map((validation) => ({
      allowed: Boolean(
        runCel(validation.expression, {
          object: (params.object ?? null) as CelInput,
          oldObject: (params.oldObject ?? null) as CelInput,
          request: request as CelInput,
          variables: variables as CelInput,
        }),
      ),
      message: validation.message,
    }))
  }

  it('enforces configuration isolation without naming-based auth or blanket Swarm exclusion', () => {
    const standaloneRun = {
      metadata: { name: 'arbitrary-research-run' },
      spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
    }
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'CREATE',
        resource: 'agentruns',
        username: 'oidc:greg',
        object: standaloneRun,
      }).every((entry) => entry.allowed),
    ).toBe(true)

    const workflowRun = {
      metadata: { name: 'arbitrary-workflow-run' },
      spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'workflow' } },
    }
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'CREATE',
        resource: 'agentruns',
        username: 'oidc:greg',
        object: workflowRun,
      }).some((entry) => !entry.allowed),
    ).toBe(true)

    // Controller cannot create standalone Ultra runs (even with fake lease annotation).
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'CREATE',
        resource: 'agentruns',
        username: 'system:serviceaccount:agents:agents-sa',
        object: {
          metadata: {
            name: 'forged-standalone',
            annotations: { 'agents.proompteng.ai/provider-auth-lease': 'lease-1' },
          },
          spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
        },
      }).some((entry) => !entry.allowed),
    ).toBe(true)

    // Controller cannot create Swarm-owned Ultra run without lease annotation.
    const swarmRunWithoutLease = {
      metadata: {
        name: 'swarm-alpha-worker-1',
        ownerReferences: [
          {
            apiVersion: 'swarm.proompteng.ai/v1alpha1',
            kind: 'Swarm',
            name: 'alpha',
            uid: 'swarm-uid-1',
            controller: true,
          },
        ],
      },
      spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
    }
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'CREATE',
        resource: 'agentruns',
        username: 'system:serviceaccount:agents:agents-sa',
        object: swarmRunWithoutLease,
      }).some((entry) => !entry.allowed),
    ).toBe(true)

    // Controller can create Swarm-owned Ultra run when Swarm ownerRef + Ofz lease annotation are present.
    const swarmRunWithLease = {
      ...swarmRunWithoutLease,
      metadata: {
        ...swarmRunWithoutLease.metadata,
        annotations: { 'agents.proompteng.ai/provider-auth-lease': 'lease-1' },
      },
    }
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'CREATE',
        resource: 'agentruns',
        username: 'system:serviceaccount:agents:agents-sa',
        object: swarmRunWithLease,
      }).every((entry) => entry.allowed),
    ).toBe(true)

    // Controller can delete terminal standalone runs and Swarm-owned runs, but not active standalone runs.
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'DELETE',
        resource: 'agentruns',
        username: 'system:serviceaccount:agents:agents-sa',
        oldObject: { ...standaloneRun, status: { phase: 'Running' } },
      }).some((entry) => !entry.allowed),
    ).toBe(true)
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'DELETE',
        resource: 'agentruns',
        username: 'system:serviceaccount:agents:agents-sa',
        oldObject: { ...standaloneRun, status: { phase: 'Succeeded' } },
      }).every((entry) => entry.allowed),
    ).toBe(true)
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'DELETE',
        resource: 'agentruns',
        username: 'system:serviceaccount:agents:agents-sa',
        oldObject: { ...swarmRunWithLease, status: { phase: 'Running' } },
      }).every((entry) => entry.allowed),
    ).toBe(true)

    // Spec immutability on UPDATE blocks mutating codex -> agy-ultra or editing Ultra spec.
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'UPDATE',
        resource: 'agentruns',
        username: 'oidc:greg',
        oldObject: {
          metadata: { name: 'codex-run' },
          spec: { agentRef: { name: 'codex-agent' }, runtime: { type: 'job' } },
        },
        object: {
          metadata: { name: 'codex-run' },
          spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
        },
      }).some((entry) => !entry.allowed),
    ).toBe(true)

    // Anti-downgrade invariant blocks removing spec.authorization.mode=ofz from AgentProvider/agy-ultra.
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'UPDATE',
        resource: 'agentproviders',
        username: 'system:serviceaccount:argocd:argocd-application-controller',
        oldObject: {
          metadata: { name: 'agy-ultra' },
          spec: { authorization: { mode: 'ofz', account: 'personal-google-ai' } },
        },
        object: { metadata: { name: 'agy-ultra' }, spec: { authorization: { mode: 'none' } } },
      }).some((entry) => !entry.allowed),
    ).toBe(true)
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'UPDATE',
        resource: 'agentproviders',
        username: 'system:serviceaccount:argocd:argocd-application-controller',
        oldObject: { metadata: { name: 'agy-ultra' }, spec: {} },
        object: {
          metadata: { name: 'agy-ultra' },
          spec: { authorization: { mode: 'ofz', account: 'personal-google-ai' } },
        },
      }).every((entry) => entry.allowed),
    ).toBe(true)

    // Unaffected providers (codex, anypi) remain unrestricted for agents-sa.
    expect(
      evaluatePolicy('agents-agy-ultra-configuration', {
        operation: 'CREATE',
        resource: 'agentruns',
        username: 'system:serviceaccount:agents:agents-sa',
        object: {
          metadata: { name: 'codex-run-1' },
          spec: { agentRef: { name: 'codex-agent' }, runtime: { type: 'workflow' } },
        },
      }).every((entry) => entry.allowed),
    ).toBe(true)
  })

  it('blocks service-account interactive pod access and credential volume copies/snapshots', () => {
    for (const target of [
      'agy-ultra-12345-abcde',
      'agents-a1b2c3d4-abcde',
      'agents-controllers-a1b2c3d4-abcde',
      'agents-swarm-a1b2c3d4-abcde',
      'agents-provider-admission-a1b2c3d4-abcde',
      'https:agents-provider-admission-a1b2c3d4-abcde:8443',
    ]) {
      expect(
        evaluatePolicy('agents-agy-ultra-pod-access', {
          operation: 'CONNECT',
          resource: 'pods/exec',
          requestName: target,
          username: 'system:serviceaccount:agents:agents-sa',
        }).some((entry) => !entry.allowed),
      ).toBe(true)
    }

    expect(
      evaluatePolicy('agents-agy-ultra-session-copy', {
        operation: 'CREATE',
        resource: 'persistentvolumeclaims',
        username: 'system:serviceaccount:agents:agents-sa',
        object: { spec: { dataSource: { kind: 'PersistentVolumeClaim', name: 'agy-ultra-shared-session' } } },
      }).some((entry) => !entry.allowed),
    ).toBe(true)
    expect(
      evaluatePolicy('agents-agy-ultra-session-copy', {
        operation: 'CREATE',
        resource: 'volumesnapshots',
        username: 'system:serviceaccount:agents:agents-sa',
        object: { spec: { source: { persistentVolumeClaimName: 'agy-ultra-shared-session' } } },
      }).some((entry) => !entry.allowed),
    ).toBe(true)
    expect(
      evaluatePolicy('agents-agy-ultra-session-copy', {
        operation: 'CREATE',
        resource: 'persistentvolumeclaims',
        username: 'system:serviceaccount:agents:agents-sa',
        object: { spec: { dataSource: { kind: 'PersistentVolumeClaim', name: 'codex-workspace' } } },
      }).every((entry) => entry.allowed),
    ).toBe(true)
  })
})
