import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it, vi } from 'vitest'
import { Effect } from 'effect'
import { parseAllDocuments } from 'yaml'

import { STEERING_AUDIENCE } from '../../steering/schema'
import { SWARM_API_VERSION, SWARM_LABEL, SWARM_MEMBER, SWARM_RUN_CONFIG, swarmMemberLabel } from '../../swarm/schema'
import { createWorkflowReconciler } from '../agents-controller/workflow-reconciler'
import { RESOURCE_MAP, type KubernetesClient } from '../kube-types'
import { readNested } from '../primitives'
import { agentRunSubmitStatus } from '../v1/agent-run-errors'
import { authorizeWorkloadIsolatedSubmissionRequest, submitAgentRunEffect } from '../v1/agent-run-submit'
import {
  createProviderAdmissionHttpHandler,
  createProviderAdmissionShutdownController,
  evaluateProviderAdmissionReview,
  parseShutdownDrainMs,
  type AdmissionReview,
  type AdmissionWebhookDeps,
} from './admission-webhook'
import {
  AGENTS_CONTROLLER_SA,
  ARGOCD_CONTROLLER_SA,
  KUBE_GC_SA,
  PROVIDER_AUTH_LEASE_ANNOTATION,
  PROVIDER_AUTH_MODEL_ANNOTATION,
  PROVIDER_AUTH_RECEIPT_ANNOTATION,
  ProviderAuthorizationError,
  extractPodNameFromSubresource,
  parseProviderAuthorization,
  parseProviderWorkloadIsolation,
  resolveEffectiveProviderModel,
} from './contract'
import {
  assertControlPlaneManifestYamlAllowed,
  assertControlPlaneResourceMutationAllowed,
  assertProviderAllowedForControlPlaneSubmission,
} from './control-plane-guard'
import {
  AgentProviderStage,
  type AgentProviderAuthorizer,
  type AuthorizeAgentProviderInput,
  type AuthorizeAgentProviderResult,
  type RevokeAgentProviderGrantInput,
} from './ofz-client'

const agyUltraManifests = parseAllDocuments(
  readFileSync(new URL('../../../../../argocd/applications/agents/agy-ultra-agent.yaml', import.meta.url), 'utf8'),
).map((doc) => doc.toJS() as Record<string, unknown>)

const agyUltraManifestProvider: Record<string, unknown> = {
  ...agyUltraManifests.find((doc) => doc.kind === 'AgentProvider')!,
  metadata: {
    ...(agyUltraManifests.find((doc) => doc.kind === 'AgentProvider')!.metadata as Record<string, unknown>),
    namespace: 'agents',
  },
}
const agyUltraProvider: Record<string, unknown> = {
  ...agyUltraManifestProvider,
  spec: {
    ...(agyUltraManifestProvider.spec as Record<string, unknown>),
    authorization: {
      mode: 'ofz',
      resourceId: 'agents/agy-ultra',
      account: 'personal-google-ai',
      allowSwarmDelegation: true,
      requireJobRuntime: true,
      protectedVolumes: ['agy-ultra-shared-session'],
    },
  },
}
const agyUltraAgent = {
  ...agyUltraManifests.find((doc) => doc.kind === 'Agent')!,
  metadata: {
    ...(agyUltraManifests.find((doc) => doc.kind === 'Agent')!.metadata as Record<string, unknown>),
    namespace: 'agents',
  },
}

const codexProvider = {
  apiVersion: 'agents.proompteng.ai/v1alpha1',
  kind: 'AgentProvider',
  metadata: { name: 'codex', namespace: 'agents' },
  spec: {
    binary: '/usr/local/bin/agent-runner',
    adapter: { type: 'codex-app-server', codex: { model: 'gpt-6.2-sol' } },
  },
}
const codexAgent = {
  apiVersion: 'agents.proompteng.ai/v1alpha1',
  kind: 'Agent',
  metadata: { name: 'codex-agent', namespace: 'agents' },
  spec: { providerRef: { name: 'codex' } },
}

const anypiProvider = {
  apiVersion: 'agents.proompteng.ai/v1alpha1',
  kind: 'AgentProvider',
  metadata: { name: 'anypi', namespace: 'agents' },
  spec: {
    binary: '/usr/local/bin/agent-runner',
    authorization: { mode: 'none' },
    envTemplate: { ANYPI_MODEL: 'qwen38-flamingo' },
  },
}
const anypiAgent = {
  apiVersion: 'agents.proompteng.ai/v1alpha1',
  kind: 'Agent',
  metadata: { name: 'anypi-agent', namespace: 'agents' },
  spec: { providerRef: { name: 'anypi' } },
}

type FakeGrant = {
  grantId: string
  subjectKind: 'agent_run' | 'swarm'
  namespace: string
  resourceUid: string
  issuerHumanId: string
  revoked: boolean
}

type FakeLease = {
  leaseId: string
  leaseKind: 'swarm_member' | 'launch_receipt'
  grantId: string
  namespace: string
  swarmUid: string
  memberName: string
  runUid: string
  runNonce: string
  agentRef: string
  providerResourceId: string
  providerAccount: string
  model: string
  revoked: boolean
}

const createStatefulFakeOfz = () => {
  const bindings = new Map<string, string>([
    ['kubernetes:oidc:greg', 'human-greg'],
    ['kubernetes:admin', 'human-greg'],
    ['kubernetes:oidc:viewer', 'human-viewer'],
    ['kubernetes:oidc:user-only', 'human-user'],
    ['kubernetes:oidc:swarm-min', 'human-swarm-min'],
    ['kubernetes:oidc:mallory', 'human-mallory'],
  ])
  const permissions = new Map<string, Set<string>>([
    ['human-greg', new Set(['use', 'delegate', 'interactive', 'administer'])],
    ['human-viewer', new Set(['interactive'])],
    ['human-user', new Set(['use'])],
    ['human-swarm-min', new Set(['use', 'delegate'])],
    ['human-mallory', new Set()],
  ])
  const grants = new Map<string, FakeGrant>()
  const leases = new Map<string, FakeLease>()
  let seq = 0
  let unavailable = false
  const calls: AuthorizeAgentProviderInput[] = []
  const revokes: RevokeAgentProviderGrantInput[] = []

  const deny = (reason: string): AuthorizeAgentProviderResult => ({
    allowed: false,
    auditReceiptId: `audit-deny-${++seq}`,
    revision: String(seq),
    recoveryGeneration: 1,
    grantId: '',
    leaseId: '',
    issuerHumanId: '',
    expiresAtUnixMs: 0,
    reason,
  })

  const allow = (issuerHumanId: string, grantId = '', leaseId = ''): AuthorizeAgentProviderResult => ({
    allowed: true,
    auditReceiptId: `audit-allow-${++seq}`,
    revision: String(seq),
    recoveryGeneration: 1,
    grantId,
    leaseId,
    issuerHumanId,
    expiresAtUnixMs: Date.now() + 120_000,
    reason: '',
  })

  const authorizer: AgentProviderAuthorizer = {
    async authorize(req) {
      calls.push(structuredClone(req))
      if (unavailable) {
        throw new ProviderAuthorizationError(503, 'Ofz unavailable', 'ProviderAuthUnavailable')
      }
      const resolveHuman = () => {
        if (!req.principal) return null
        return bindings.get(`${req.principal.issuerNamespace}:${req.principal.principal}`) ?? null
      }
      const hasPerm = (humanId: string, perm: string) => permissions.get(humanId)?.has(perm) ?? false

      if (req.stage === AgentProviderStage.RUN_ADMISSION) {
        if (req.action === 'delete') {
          const humanId = resolveHuman()
          if (!humanId) return deny('principal not bound')
          if (hasPerm(humanId, 'administer')) return allow(humanId)
          const targetKind = req.swarmUid ? 'swarm' : 'agent_run'
          const targetUid = req.swarmUid || (req.resourceUid ?? '')
          const matching = [...grants.values()].filter(
            (g) => g.subjectKind === targetKind && g.namespace === req.namespace && g.resourceUid === targetUid,
          )
          if (matching.length > 0 && matching.every((g) => g.issuerHumanId === humanId)) {
            return allow(humanId)
          }
          return deny('only the originating AgentRun owner or a provider administrator may delete this AgentRun')
        }
        if (req.leaseId) {
          const lease = leases.get(req.leaseId)
          if (!lease || lease.leaseKind !== 'swarm_member' || lease.revoked) {
            return deny('invalid or revoked swarm member lease')
          }
          const grant = grants.get(lease.grantId)
          if (!grant || grant.revoked) return deny('swarm grant revoked')
          if (!hasPerm(grant.issuerHumanId, 'use') || !hasPerm(grant.issuerHumanId, 'delegate')) {
            return deny('swarm issuer lost provider authority')
          }
          if (
            lease.namespace !== req.namespace ||
            lease.swarmUid !== (req.swarmUid ?? '') ||
            lease.memberName !== (req.memberName ?? '') ||
            lease.runNonce !== (req.runNonce ?? '') ||
            lease.agentRef !== (req.agentRef ?? '') ||
            lease.providerResourceId !== (req.providerResourceId ?? '') ||
            lease.providerAccount !== (req.providerAccount ?? '') ||
            lease.model !== (req.model ?? '')
          ) {
            return deny('swarm member lease scope mismatch')
          }
          if (lease.runUid && lease.runUid !== (req.resourceUid ?? '')) {
            return deny('swarm member lease already bound to another AgentRun')
          }
          lease.runUid = req.resourceUid ?? ''
          return allow(grant.issuerHumanId, grant.grantId, lease.leaseId)
        }

        const humanId = resolveHuman()
        if (!humanId) return deny('principal not bound')
        if (!hasPerm(humanId, 'use')) return deny('principal lacks agents_provider#use')
        const grantId = `grant-run-${++seq}`
        grants.set(grantId, {
          grantId,
          subjectKind: 'agent_run',
          namespace: req.namespace,
          resourceUid: req.resourceUid ?? '',
          issuerHumanId: humanId,
          revoked: false,
        })
        return allow(humanId, grantId)
      }

      if (req.stage === AgentProviderStage.SWARM_ADMISSION) {
        if (req.action === 'delete') {
          const humanId = resolveHuman()
          if (!humanId) return deny('principal not bound')
          if (hasPerm(humanId, 'administer')) return allow(humanId)
          const matching = [...grants.values()].filter(
            (g) =>
              g.subjectKind === 'swarm' && g.namespace === req.namespace && g.resourceUid === (req.resourceUid ?? ''),
          )
          if (matching.length > 0 && matching.every((g) => g.issuerHumanId === humanId)) {
            return allow(humanId)
          }
          return deny('only the originating Swarm owner or a provider administrator may delete this Swarm')
        }
        const humanId = resolveHuman()
        if (!humanId) return deny('principal not bound')
        if (!hasPerm(humanId, 'use') || !hasPerm(humanId, 'delegate')) {
          return deny('principal lacks use and delegate permissions')
        }
        const grantId = `grant-swarm-${++seq}`
        grants.set(grantId, {
          grantId,
          subjectKind: 'swarm',
          namespace: req.namespace,
          resourceUid: req.resourceUid ?? '',
          issuerHumanId: humanId,
          revoked: false,
        })
        return allow(humanId, grantId)
      }

      if (req.stage === AgentProviderStage.JOB_ADMISSION) {
        const receipt = leases.get(req.leaseId ?? '')
        if (!receipt || receipt.leaseKind !== 'launch_receipt' || receipt.revoked) {
          return deny('missing or revoked launch receipt')
        }
        const grant = grants.get(receipt.grantId)
        if (!grant || grant.revoked) return deny('grant revoked')
        if (!hasPerm(grant.issuerHumanId, 'use')) return deny('issuer lost use permission')
        if (
          receipt.namespace !== req.namespace ||
          receipt.runUid !== (req.runUid ?? '') ||
          receipt.agentRef !== (req.agentRef ?? '') ||
          receipt.providerResourceId !== (req.providerResourceId ?? '') ||
          receipt.providerAccount !== (req.providerAccount ?? '') ||
          receipt.model !== (req.model ?? '')
        ) {
          return deny('launch receipt scope mismatch')
        }
        return allow(grant.issuerHumanId, grant.grantId, receipt.leaseId)
      }

      if (req.stage === AgentProviderStage.INTERACTIVE_ACCESS) {
        const humanId = resolveHuman()
        if (!humanId || !hasPerm(humanId, 'interactive')) return deny('principal lacks interactive permission')
        return allow(humanId)
      }

      if (req.stage === AgentProviderStage.PROVIDER_ADMIN) {
        const humanId = resolveHuman()
        if (!humanId || !hasPerm(humanId, 'administer')) return deny('principal lacks administer permission')
        return allow(humanId)
      }

      return deny(`unsupported stage ${req.stage}`)
    },

    async revoke(req) {
      revokes.push(req)
      let revokedGrants = 0
      let revokedLeases = 0
      for (const grant of grants.values()) {
        if (
          (req.grantId && grant.grantId === req.grantId) ||
          (req.resourceUid && grant.resourceUid === req.resourceUid)
        ) {
          if (!grant.revoked) {
            grant.revoked = true
            revokedGrants++
          }
          for (const lease of leases.values()) {
            if (lease.grantId === grant.grantId && !lease.revoked) {
              lease.revoked = true
              revokedLeases++
            }
          }
        }
      }
      return { allowed: true, auditReceiptId: `audit-revoke-${++seq}`, revokedGrants, revokedLeases }
    },
  }

  return {
    authorizer,
    calls,
    revokes,
    setUnavailable: (value: boolean) => {
      unavailable = value
    },
    revokeHumanPermission: (humanId: string, perm: string) => {
      permissions.get(humanId)?.delete(perm)
    },
    seedSwarmGrant: (swarmUid: string, issuerHumanId = 'human-greg') => {
      const grantId = `grant-swarm-${++seq}`
      grants.set(grantId, {
        grantId,
        subjectKind: 'swarm',
        namespace: 'agents',
        resourceUid: swarmUid,
        issuerHumanId,
        revoked: false,
      })
      return grantId
    },
    issueLease: (lease: Omit<FakeLease, 'leaseId' | 'revoked'>) => {
      const leaseId = `lease-${++seq}`
      leases.set(leaseId, { ...lease, leaseId, revoked: false })
      return leaseId
    },
    revokeGrant: (grantId: string) => {
      const grant = grants.get(grantId)
      if (grant) grant.revoked = true
      for (const lease of leases.values()) {
        if (lease.grantId === grantId) lease.revoked = true
      }
    },
  }
}

const createFixtureKube = () => {
  const store = new Map<string, Record<string, unknown>>()
  const put = (kind: string, resource: Record<string, unknown>) => {
    const name = String(readNested(resource, ['metadata', 'name']) ?? '')
    const ns = String(readNested(resource, ['metadata', 'namespace']) ?? 'agents')
    store.set(`${kind}/${ns}/${name}`, structuredClone(resource))
  }
  put(RESOURCE_MAP.AgentProvider, agyUltraProvider)
  put(RESOURCE_MAP.Agent, agyUltraAgent)
  put(RESOURCE_MAP.AgentProvider, codexProvider)
  put(RESOURCE_MAP.Agent, codexAgent)
  put(RESOURCE_MAP.AgentProvider, anypiProvider)
  put(RESOURCE_MAP.Agent, anypiAgent)

  const kube: Pick<KubernetesClient, 'get' | 'list'> = {
    async get(kind, name, namespace) {
      return structuredClone(store.get(`${kind}/${namespace}/${name}`) ?? null)
    },
    async list(kind, namespace) {
      const prefix = `${kind}/${namespace}/`
      return {
        items: [...store.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([, value]) => structuredClone(value)),
      }
    },
  }
  return { kube, put }
}

const review = (req: NonNullable<AdmissionReview['request']>): AdmissionReview => ({
  apiVersion: 'admission.k8s.io/v1',
  kind: 'AdmissionReview',
  request: req,
})

describe('provider-auth contract and bundled proto parity', () => {
  it('keeps bundled provider-auth proto files byte-for-byte identical to canonical repository protos', () => {
    const testDir = dirname(fileURLToPath(import.meta.url))
    const repoRoot = resolve(testDir, '../../../../..')
    const bundledRoot = resolve(testDir, 'proto')
    const pairs: [string, string][] = [
      ['proto/proompteng/authz/v1/authz.proto', 'proompteng/authz/v1/authz.proto'],
      ['proto/proompteng/authz/v1/platform.proto', 'proompteng/authz/v1/platform.proto'],
      ['services/tengri/proto/spiffe/workloadapi.proto', 'spiffe/workloadapi.proto'],
    ]
    for (const [canonicalRel, bundledRel] of pairs) {
      const canonical = readFileSync(resolve(repoRoot, canonicalRel), 'utf8')
      const bundled = readFileSync(resolve(bundledRoot, bundledRel), 'utf8')
      expect(bundled).toBe(canonical)
    }
  })

  it('enables ValidatingWebhookConfiguration while configuring agy-ultra GitOps manifest with mode: none and workload isolation', () => {
    expect(parseProviderAuthorization(agyUltraManifestProvider)).toBeNull()
    expect(parseProviderWorkloadIsolation(agyUltraManifestProvider)).toEqual({
      providerName: 'agy-ultra',
      namespace: 'agents',
      protectedVolumes: ['agy-ultra-shared-session'],
      protectedServiceAccount: 'agy-ultra',
    })
    expect(parseProviderWorkloadIsolation(codexProvider)).toBeNull()
    expect(parseProviderWorkloadIsolation(anypiProvider)).toBeNull()
    expect(parseProviderAuthorization(agyUltraProvider)).toEqual({
      mode: 'ofz',
      providerName: 'agy-ultra',
      namespace: 'agents',
      resourceId: 'agents/agy-ultra',
      account: 'personal-google-ai',
      allowSwarmDelegation: true,
      requireJobRuntime: true,
      protectedVolumes: ['agy-ultra-shared-session'],
      protectedServiceAccount: 'agy-ultra',
    })
    const values = parseAllDocuments(
      readFileSync(new URL('../../../../../argocd/applications/agents/values.yaml', import.meta.url), 'utf8'),
    )[0]?.toJS() as Record<string, unknown>
    expect(readNested(values, ['providerAuthorization', 'enabled'])).toBe(true)
    expect(readNested(values, ['providerAuthorization', 'webhook', 'enabled'])).toBe(true)
    expect(readNested(values, ['providerAuthorization', 'webhook', 'registerValidatingWebhook'])).toBe(true)
  })

  it('parses provider authorization neutrally and fails closed on invalid configs', () => {
    expect(parseProviderAuthorization(codexProvider)).toBeNull()
    expect(parseProviderAuthorization(anypiProvider)).toBeNull()
    expect(parseProviderAuthorization(agyUltraProvider)).toEqual({
      mode: 'ofz',
      providerName: 'agy-ultra',
      namespace: 'agents',
      resourceId: 'agents/agy-ultra',
      account: 'personal-google-ai',
      allowSwarmDelegation: true,
      requireJobRuntime: true,
      protectedVolumes: ['agy-ultra-shared-session'],
      protectedServiceAccount: 'agy-ultra',
    })
    expect(resolveEffectiveProviderModel(agyUltraProvider)).toBe('gemini-pro-orchestrator-neon')
    expect(resolveEffectiveProviderModel(agyUltraProvider, 'gemini-4-pro')).toBe('gemini-4-pro')
    expect(resolveEffectiveProviderModel(agyUltraProvider, 'Orchestrator (Neon)')).toBe('gemini-pro-orchestrator-neon')
    expect(
      resolveEffectiveProviderModel({
        metadata: { name: 'agy-default', namespace: 'agents' },
        spec: { adapter: { type: 'agy-cli', agy: { adcAuth: false } } },
      }),
    ).toBe('gemini-pro-orchestrator-neon')
    expect(
      resolveEffectiveProviderModel({
        metadata: { name: 'agy-adc', namespace: 'agents' },
        spec: { adapter: { type: 'agy-cli', agy: { adcAuth: true } } },
      }),
    ).toBe('gemini-4-neon')
    expect(extractPodNameFromSubresource('proxy', 'https:my-ultra-pod-1:8080')).toBe('my-ultra-pod-1')
    expect(extractPodNameFromSubresource('exec', 'invalid pod name')).toBeNull()

    expect(() =>
      parseProviderAuthorization({
        metadata: { name: 'broken', namespace: 'agents' },
        spec: { authorization: { mode: 'ofz' } },
      }),
    ).toThrow(ProviderAuthorizationError)
    expect(() =>
      parseProviderAuthorization({
        metadata: { name: 'broken', namespace: 'agents' },
        spec: { authorization: { mode: 'unknown' } },
      }),
    ).toThrow(ProviderAuthorizationError)
  })
})

describe('fail-closed Kubernetes ValidatingAdmissionWebhook for provider authorization', () => {
  it('authorizes standalone owner AgentRun, Job, and Pod with arbitrary names and denies unauthorized, spoofed, and controller standalone runs', async () => {
    const { kube, put } = createFixtureKube()
    const ofz = createStatefulFakeOfz()
    const deps: AdmissionWebhookDeps = { kube, authorizer: ofz.authorizer }

    // Authorized standalone owner with arbitrary non-agy-ultra- name
    const runObj = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: { name: 'research-eval-42', namespace: 'agents', uid: 'run-uid-42' },
      spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
    }
    const allowedRun = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-1',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'research-eval-42',
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        userInfo: { username: 'oidc:greg' },
        object: runObj,
      }),
      deps,
    )
    expect(allowedRun.response?.allowed).toBe(true)
    expect(ofz.calls.at(-1)).toMatchObject({
      stage: AgentProviderStage.RUN_ADMISSION,
      resourceUid: 'run-uid-42',
      providerResourceId: 'agents/agy-ultra',
      providerAccount: 'personal-google-ai',
      model: 'gemini-pro-orchestrator-neon',
      principal: { issuerNamespace: 'kubernetes', principal: 'oidc:greg' },
    })

    // Unauthorized human denied
    const deniedUser = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-2',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'agy-ultra-spoofed-name',
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        userInfo: { username: 'oidc:mallory' },
        object: {
          ...runObj,
          metadata: { name: 'agy-ultra-spoofed-name', namespace: 'agents', uid: 'run-uid-mallory' },
        },
      }),
      deps,
    )
    expect(deniedUser.response?.allowed).toBe(false)

    // Direct user spoofing Swarm labels or lease annotation denied
    const spoofedSwarm = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-3',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'spoofed-swarm',
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        userInfo: { username: 'oidc:greg' },
        object: {
          ...runObj,
          metadata: {
            ...runObj.metadata,
            annotations: { [PROVIDER_AUTH_LEASE_ANNOTATION]: 'fake-lease' },
          },
        },
      }),
      deps,
    )
    expect(spoofedSwarm.response?.allowed).toBe(false)

    // Shared controller denied standalone Ultra AgentRun
    const controllerStandalone = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-4',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'controller-standalone',
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        userInfo: { username: AGENTS_CONTROLLER_SA },
        object: runObj,
      }),
      deps,
    )
    expect(controllerStandalone.response?.allowed).toBe(false)

    // Job admission requires verified AgentRun + fresh Ofz launch receipt + read-only session mount
    put(RESOURCE_MAP.AgentRun, runObj)
    const standaloneGrantId = ofz.seedSwarmGrant('run-uid-42', 'human-greg')
    const receiptId = ofz.issueLease({
      leaseKind: 'launch_receipt',
      grantId: standaloneGrantId,
      namespace: 'agents',
      swarmUid: '',
      memberName: '',
      runUid: 'run-uid-42',
      runNonce: '',
      agentRef: 'agy-ultra',
      providerResourceId: 'agents/agy-ultra',
      providerAccount: 'personal-google-ai',
      model: 'gemini-pro-orchestrator-neon',
    })
    const jobObj = {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: 'research-eval-42-job',
        namespace: 'agents',
        uid: 'job-uid-42',
        annotations: { [PROVIDER_AUTH_RECEIPT_ANNOTATION]: receiptId },
        ownerReferences: [
          {
            apiVersion: 'agents.proompteng.ai/v1alpha1',
            kind: 'AgentRun',
            name: 'research-eval-42',
            uid: 'run-uid-42',
            controller: true,
          },
        ],
      },
      spec: {
        template: {
          metadata: {
            labels: {
              'agents.proompteng.ai/agent-run': 'research-eval-42',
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
    }
    const allowedJob = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-5',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'research-eval-42-job',
        resource: { group: 'batch', version: 'v1', resource: 'jobs' },
        userInfo: { username: AGENTS_CONTROLLER_SA },
        object: jobObj,
      }),
      deps,
    )
    expect(allowedJob.response?.allowed).toBe(true)

    // Writable session mount denied on Job
    const writableJob = structuredClone(jobObj)
    writableJob.spec.template.spec.volumes[0]!.persistentVolumeClaim.readOnly = false
    const deniedWritableJob = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-6',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'research-eval-42-rw',
        resource: { group: 'batch', version: 'v1', resource: 'jobs' },
        userInfo: { username: AGENTS_CONTROLLER_SA },
        object: writableJob,
      }),
      deps,
    )
    expect(deniedWritableJob.response?.allowed).toBe(false)

    // Pod admission owned by verified Job allowed for job-controller
    put('job', jobObj)
    const podObj = {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: 'research-eval-42-job-abcde',
        namespace: 'agents',
        uid: 'pod-uid-42',
        ownerReferences: [
          {
            apiVersion: 'batch/v1',
            kind: 'Job',
            name: 'research-eval-42-job',
            uid: 'job-uid-42',
            controller: true,
          },
        ],
      },
      spec: jobObj.spec.template.spec,
    }
    const allowedPod = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-7',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'research-eval-42-job-abcde',
        resource: { group: '', version: 'v1', resource: 'pods' },
        userInfo: { username: 'system:serviceaccount:kube-system:job-controller' },
        object: podObj,
      }),
      deps,
    )
    expect(allowedPod.response?.allowed).toBe(true)

    // Revoked grant immediately denies new Job admission with previously issued receipt
    ofz.revokeGrant(standaloneGrantId)
    const deniedRevokedJob = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-8',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'research-eval-42-job-2',
        resource: { group: 'batch', version: 'v1', resource: 'jobs' },
        userInfo: { username: AGENTS_CONTROLLER_SA },
        object: jobObj,
      }),
      deps,
    )
    expect(deniedRevokedJob.response?.allowed).toBe(false)
  })

  it('authorizes owner-delegated Swarm admission and single-assignment member leases while denying stale, mismatched, or revoked leases', async () => {
    const { kube, put } = createFixtureKube()
    const ofz = createStatefulFakeOfz()
    const deps: AdmissionWebhookDeps = { kube, authorizer: ofz.authorizer }

    const swarmObj = {
      apiVersion: SWARM_API_VERSION,
      kind: 'Swarm',
      metadata: { name: 'ultra-swarm', namespace: 'agents', uid: 'swarm-uid-1' },
      spec: {
        owner: { id: 'greg' },
        coordination: {
          brief: 'Coordinate research',
          coordinator: { provider: 'agy-ultra', model: 'gemini-4-neon' },
          workers: [{ name: 'worker-1', provider: 'agy-ultra', model: 'gemini-4-neon', brief: 'Analyze' }],
          providers: [
            { name: 'agy-ultra', agentRef: 'agy-ultra', models: ['gemini-4-neon'] },
            { name: 'codex', agentRef: 'codex-agent', models: ['gpt-6.2-sol'] },
          ],
        },
      },
    }

    // Owner Swarm CREATE authorized
    const allowedSwarm = await evaluateProviderAdmissionReview(
      review({
        uid: 'sw-1',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'ultra-swarm',
        resource: { group: 'swarm.proompteng.ai', version: 'v1alpha1', resource: 'swarms' },
        userInfo: { username: 'oidc:greg' },
        object: swarmObj,
      }),
      deps,
    )
    expect(allowedSwarm.response?.allowed).toBe(true)
    expect(ofz.calls.at(-1)).toMatchObject({
      stage: AgentProviderStage.SWARM_ADMISSION,
      resourceUid: 'swarm-uid-1',
      swarmScopes: [
        {
          providerResourceId: 'agents/agy-ultra',
          providerAccount: 'personal-google-ai',
          allowedAgents: ['agy-ultra'],
          allowedModels: ['gemini-4-neon'],
        },
      ],
    })

    // Non-delegator (#use only) denied Swarm CREATE
    const deniedNoDelegate = await evaluateProviderAdmissionReview(
      review({
        uid: 'sw-2',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'ultra-swarm-denied',
        resource: { group: 'swarm.proompteng.ai', version: 'v1alpha1', resource: 'swarms' },
        userInfo: { username: 'oidc:user-only' },
        object: swarmObj,
      }),
      deps,
    )
    expect(deniedNoDelegate.response?.allowed).toBe(false)

    put(RESOURCE_MAP.Swarm, swarmObj)
    const swarmGrantId = ofz.seedSwarmGrant('swarm-uid-1', 'human-greg')
    const memberLeaseId = ofz.issueLease({
      leaseKind: 'swarm_member',
      grantId: swarmGrantId,
      namespace: 'agents',
      swarmUid: 'swarm-uid-1',
      memberName: 'worker-1',
      runUid: '',
      runNonce: 'nonce-1',
      agentRef: 'agy-ultra',
      providerResourceId: 'agents/agy-ultra',
      providerAccount: 'personal-google-ai',
      model: 'gemini-4-neon',
    })

    const memberRun = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: {
        name: 'swarm-ultra-worker-1-1',
        namespace: 'agents',
        uid: 'member-run-uid-1',
        labels: {
          [SWARM_LABEL]: 'swarm-uid-1',
          [SWARM_MEMBER]: swarmMemberLabel('worker-1'),
        },
        annotations: {
          [SWARM_RUN_CONFIG]: 'nonce-1',
          [PROVIDER_AUTH_LEASE_ANNOTATION]: memberLeaseId,
          [PROVIDER_AUTH_MODEL_ANNOTATION]: 'gemini-4-neon',
        },
        ownerReferences: [
          {
            apiVersion: SWARM_API_VERSION,
            kind: 'Swarm',
            name: 'ultra-swarm',
            uid: 'swarm-uid-1',
            controller: true,
          },
        ],
      },
      spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
    }

    // Valid Swarm member AgentRun admitted by agents-sa
    const admittedMember = await evaluateProviderAdmissionReview(
      review({
        uid: 'sw-3',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'swarm-ultra-worker-1-1',
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        userInfo: { username: AGENTS_CONTROLLER_SA },
        object: memberRun,
      }),
      deps,
    )
    expect(admittedMember.response?.allowed).toBe(true)
    expect(ofz.calls.at(-1)).toMatchObject({
      stage: AgentProviderStage.RUN_ADMISSION,
      swarmUid: 'swarm-uid-1',
      memberName: 'worker-1',
      runNonce: 'nonce-1',
      leaseId: memberLeaseId,
      resourceUid: 'member-run-uid-1',
    })

    // Reusing the same single-assignment lease for a second AgentRun UID is denied
    const reusedLease = await evaluateProviderAdmissionReview(
      review({
        uid: 'sw-4',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'swarm-ultra-worker-1-replay',
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        userInfo: { username: AGENTS_CONTROLLER_SA },
        object: {
          ...memberRun,
          metadata: { ...memberRun.metadata, name: 'swarm-ultra-worker-1-replay', uid: 'member-run-uid-2' },
        },
      }),
      deps,
    )
    expect(reusedLease.response?.allowed).toBe(false)

    // Mismatched Swarm UID denied before even trusting annotations
    const mismatchedSwarm = await evaluateProviderAdmissionReview(
      review({
        uid: 'sw-5',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'swarm-ultra-mismatched',
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        userInfo: { username: AGENTS_CONTROLLER_SA },
        object: {
          ...memberRun,
          metadata: {
            ...memberRun.metadata,
            ownerReferences: [
              {
                apiVersion: SWARM_API_VERSION,
                kind: 'Swarm',
                name: 'ultra-swarm',
                uid: 'forged-swarm-uid',
                controller: true,
              },
            ],
          },
        },
      }),
      deps,
    )
    expect(mismatchedSwarm.response?.allowed).toBe(false)
  })

  it('protects interactive pod access regardless of Pod name, protects control-plane Pods and credential copies, permits cleanup, fails closed on Ofz outage, and keeps codex/anypi unaffected', async () => {
    const { kube, put } = createFixtureKube()
    const ofz = createStatefulFakeOfz()
    const deps: AdmissionWebhookDeps = { kube, authorizer: ofz.authorizer }

    // Arbitrary-named Ultra Pod (NOT starting with agy-ultra-)
    put('pod', {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: 'swarm-research-worker-1-abcde', namespace: 'agents' },
      spec: {
        serviceAccountName: 'agy-ultra',
        volumes: [
          { name: 'agy-session', persistentVolumeClaim: { claimName: 'agy-ultra-shared-session', readOnly: true } },
        ],
      },
    })
    put('pod', {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: 'agents-controllers-a1b2c3d4-xyz12', namespace: 'agents' },
      spec: { serviceAccountName: 'agents-sa' },
    })

    // Interactive exec/proxy on Swarm Ultra Pod: allowed for #interactive, denied for non-interactive & SA
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'int-1',
            operation: 'CONNECT',
            namespace: 'agents',
            name: 'https:swarm-research-worker-1-abcde:8080',
            resource: { group: '', version: 'v1', resource: 'pods' },
            subResource: 'proxy',
            userInfo: { username: 'oidc:greg' },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'int-2',
            operation: 'CONNECT',
            namespace: 'agents',
            name: 'swarm-research-worker-1-abcde',
            resource: { group: '', version: 'v1', resource: 'pods' },
            subResource: 'exec',
            userInfo: { username: 'oidc:user-only' },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'int-3',
            operation: 'CONNECT',
            namespace: 'agents',
            name: 'swarm-research-worker-1-abcde',
            resource: { group: '', version: 'v1', resource: 'pods' },
            subResource: 'exec',
            userInfo: { username: AGENTS_CONTROLLER_SA },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)

    // Control-plane Pod exec requires #administer (denies #interactive-only viewer)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'int-4',
            operation: 'CONNECT',
            namespace: 'agents',
            name: 'agents-controllers-a1b2c3d4-xyz12',
            resource: { group: '', version: 'v1', resource: 'pods' },
            subResource: 'exec',
            userInfo: { username: 'oidc:viewer' },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'int-5',
            operation: 'CONNECT',
            namespace: 'agents',
            name: 'agents-controllers-a1b2c3d4-xyz12',
            resource: { group: '', version: 'v1', resource: 'pods' },
            subResource: 'exec',
            userInfo: { username: 'oidc:greg' },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)

    // Direct admin maintenance Pod mounting session PVC RW allowed ONLY for #administer
    const adminSeedPod = {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: 'session-refresh', namespace: 'agents' },
      spec: {
        serviceAccountName: 'agy-ultra',
        volumes: [
          { name: 'agy-session', persistentVolumeClaim: { claimName: 'agy-ultra-shared-session', readOnly: false } },
        ],
      },
    }
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'seed-1',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'session-refresh',
            resource: { group: '', version: 'v1', resource: 'pods' },
            userInfo: { username: 'oidc:greg' },
            object: adminSeedPod,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'seed-2',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'session-refresh',
            resource: { group: '', version: 'v1', resource: 'pods' },
            userInfo: { username: 'oidc:user-only' },
            object: adminSeedPod,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)

    // PVC copy & VolumeSnapshot denied for non-admin, allowed for #administer
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'copy-1',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'stolen-pvc',
            resource: { group: '', version: 'v1', resource: 'persistentvolumeclaims' },
            userInfo: { username: 'oidc:user-only' },
            object: { spec: { dataSource: { kind: 'PersistentVolumeClaim', name: 'agy-ultra-shared-session' } } },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'copy-2',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'admin-snapshot',
            resource: { group: 'snapshot.storage.k8s.io', version: 'v1', resource: 'volumesnapshots' },
            userInfo: { username: 'oidc:greg' },
            object: { spec: { source: { persistentVolumeClaimName: 'agy-ultra-shared-session' } } },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)

    // Normal cleanup: foregroundDeletion GC + terminal AgentRun delete by controller
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'gc-1',
            operation: 'UPDATE',
            namespace: 'agents',
            name: 'old-ultra',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
            userInfo: { username: KUBE_GC_SA },
            oldObject: {
              metadata: {
                name: 'old-ultra',
                deletionTimestamp: '2026-12-13T00:00:00Z',
                finalizers: ['foregroundDeletion'],
              },
              spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
            },
            object: {
              metadata: {
                name: 'old-ultra',
                deletionTimestamp: '2026-12-13T00:00:00Z',
                finalizers: [],
              },
              spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
            },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'del-1',
            operation: 'DELETE',
            namespace: 'agents',
            name: 'old-ultra',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
            userInfo: { username: AGENTS_CONTROLLER_SA },
            oldObject: {
              metadata: { name: 'old-ultra', namespace: 'agents' },
              spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
              status: { phase: 'Succeeded' },
            },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'del-2',
            operation: 'DELETE',
            namespace: 'agents',
            name: 'active-ultra',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
            userInfo: { username: AGENTS_CONTROLLER_SA },
            oldObject: {
              metadata: { name: 'active-ultra', namespace: 'agents' },
              spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
              status: { phase: 'Running' },
            },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)

    // Argo CD GitOps allowed to update AgentProvider/agy-ultra
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'gitops-1',
            operation: 'UPDATE',
            namespace: 'agents',
            name: 'agy-ultra',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentproviders' },
            userInfo: { username: ARGOCD_CONTROLLER_SA },
            oldObject: agyUltraProvider,
            object: agyUltraProvider,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)

    // Ofz outage fails closed (503) on protected providers while codex and anypi stay unaffected
    ofz.setUnavailable(true)
    const outageUltra = await evaluateProviderAdmissionReview(
      review({
        uid: 'outage-1',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'outage-ultra',
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        userInfo: { username: 'oidc:greg' },
        object: {
          metadata: { name: 'outage-ultra', namespace: 'agents', uid: 'uid-outage' },
          spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
        },
      }),
      deps,
    )
    expect(outageUltra.response?.allowed).toBe(false)
    expect(outageUltra.response?.status?.code).toBe(503)

    for (const openAgent of ['codex-agent', 'anypi-agent']) {
      const openRun = await evaluateProviderAdmissionReview(
        review({
          uid: `open-${openAgent}`,
          operation: 'CREATE',
          namespace: 'agents',
          name: `${openAgent}-run`,
          resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
          userInfo: { username: AGENTS_CONTROLLER_SA },
          object: {
            metadata: { name: `${openAgent}-run`, namespace: 'agents', uid: `uid-${openAgent}` },
            spec: { agentRef: { name: openAgent }, runtime: { type: 'workflow' } },
          },
        }),
        deps,
      )
      expect(openRun.response?.allowed).toBe(true)
    }

    // HTTP handler health checks and AdmissionReview framing
    const handler = createProviderAdmissionHttpHandler(deps)
    expect((await handler(new Request('https://webhook.local/healthz'))).status).toBe(200)
    expect((await handler(new Request('https://webhook.local/readyz'))).status).toBe(200)
    expect((await handler(new Request('https://webhook.local/validate', { method: 'POST', body: '{}' }))).status).toBe(
      400,
    )
    const httpResp = await handler(
      new Request('https://webhook.local/validate', {
        method: 'POST',
        body: JSON.stringify(
          review({
            uid: 'http-1',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'codex-http-run',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
            userInfo: { username: AGENTS_CONTROLLER_SA },
            object: {
              metadata: { name: 'codex-http-run', namespace: 'agents', uid: 'uid-http' },
              spec: { agentRef: { name: 'codex-agent' }, runtime: { type: 'job' } },
            },
          }),
        ),
      }),
    )
    expect(httpResp.status).toBe(200)
    expect(((await httpResp.json()) as AdmissionReview).response?.allowed).toBe(true)

    // Restore Ofz availability before testing /readyz, dryRun, and Swarm DELETE authorization
    ofz.setUnavailable(false)

    // /readyz enforces live readiness checks while /healthz stays liveness-only
    const notReadyHandler = createProviderAdmissionHttpHandler({
      kube,
      authorizer: ofz.authorizer,
      checkReady: async () => {
        throw new Error('SPIFFE workload identity is unavailable')
      },
    })
    expect((await notReadyHandler(new Request('https://webhook.local/healthz'))).status).toBe(200)
    expect((await notReadyHandler(new Request('https://webhook.local/readyz'))).status).toBe(503)

    const readyHandler = createProviderAdmissionHttpHandler({
      kube,
      authorizer: ofz.authorizer,
      checkReady: async () => {},
    })
    expect((await readyHandler(new Request('https://webhook.local/readyz'))).status).toBe(200)

    // dryRun=true forwards dryRun to Ofz without mutating/revoking grants on DELETE
    const dryRunCreate = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-dry-create',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'dry-run-ultra',
        dryRun: true,
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        userInfo: { username: 'oidc:greg' },
        object: {
          apiVersion: 'agents.proompteng.ai/v1alpha1',
          kind: 'AgentRun',
          metadata: { name: 'dry-run-ultra', namespace: 'agents', uid: 'run-uid-dry' },
          spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
        },
      }),
      deps,
    )
    expect(dryRunCreate.response?.allowed).toBe(true)
    expect(ofz.calls.at(-1)?.dryRun).toBe(true)

    // Swarm DELETE denies unauthorized caller without revoking, and allows owner
    const swarmObj = {
      apiVersion: SWARM_API_VERSION,
      kind: 'Swarm',
      metadata: { name: 'protected-swarm', namespace: 'agents', uid: 'swarm-uid-del' },
      spec: {
        coordination: {
          providers: [{ name: 'agy-ultra', agentRef: 'agy-ultra', models: ['gemini-4-neon'] }],
        },
      },
    }
    const revokesBefore = ofz.revokes.length
    const deniedSwarmDel = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-swarm-del-deny',
        operation: 'DELETE',
        namespace: 'agents',
        name: 'protected-swarm',
        resource: { group: 'swarm.proompteng.ai', version: 'v1alpha1', resource: 'swarms' },
        userInfo: { username: 'oidc:mallory' },
        oldObject: swarmObj,
      }),
      deps,
    )
    expect(deniedSwarmDel.response?.allowed).toBe(false)
    expect(ofz.revokes.length).toBe(revokesBefore)

    const drySwarmDel = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-swarm-del-dry',
        operation: 'DELETE',
        namespace: 'agents',
        name: 'protected-swarm',
        dryRun: true,
        resource: { group: 'swarm.proompteng.ai', version: 'v1alpha1', resource: 'swarms' },
        userInfo: { username: 'oidc:greg' },
        oldObject: swarmObj,
      }),
      deps,
    )
    expect(drySwarmDel.response?.allowed).toBe(true)
    expect(ofz.revokes.length).toBe(revokesBefore)
    expect(ofz.calls.at(-1)?.dryRun).toBe(true)

    const realSwarmDel = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-swarm-del-allow',
        operation: 'DELETE',
        namespace: 'agents',
        name: 'protected-swarm',
        resource: { group: 'swarm.proompteng.ai', version: 'v1alpha1', resource: 'swarms' },
        userInfo: { username: 'oidc:greg' },
        oldObject: swarmObj,
      }),
      deps,
    )
    expect(realSwarmDel.response?.allowed).toBe(true)
    expect(ofz.revokes.length).toBe(revokesBefore + 1)

    // Least-privilege owner (only use + delegate, no interactive/administer) can create and delete their own Swarm
    // and standalone AgentRun, while non-owner users (even with interactive_user or use) are denied deletion.
    const minSwarmObj = {
      apiVersion: SWARM_API_VERSION,
      kind: 'Swarm',
      metadata: { name: 'min-priv-swarm', namespace: 'agents', uid: 'swarm-uid-min-priv' },
      spec: {
        coordination: {
          providers: [{ name: 'agy-ultra', agentRef: 'agy-ultra', models: ['gemini-4-neon'] }],
        },
      },
    }
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'rev-min-swarm-create',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'min-priv-swarm',
            resource: { group: 'swarm.proompteng.ai', version: 'v1alpha1', resource: 'swarms' },
            userInfo: { username: 'oidc:swarm-min' },
            object: minSwarmObj,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'rev-min-swarm-del-viewer',
            operation: 'DELETE',
            namespace: 'agents',
            name: 'min-priv-swarm',
            resource: { group: 'swarm.proompteng.ai', version: 'v1alpha1', resource: 'swarms' },
            userInfo: { username: 'oidc:viewer' },
            oldObject: minSwarmObj,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'rev-min-swarm-del-owner',
            operation: 'DELETE',
            namespace: 'agents',
            name: 'min-priv-swarm',
            resource: { group: 'swarm.proompteng.ai', version: 'v1alpha1', resource: 'swarms' },
            userInfo: { username: 'oidc:swarm-min' },
            oldObject: minSwarmObj,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)

    const minRunObj = {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: { name: 'min-priv-run', namespace: 'agents', uid: 'run-uid-min-priv' },
      spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
    }
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'rev-min-run-create',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'min-priv-run',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
            userInfo: { username: 'oidc:user-only' },
            object: minRunObj,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'rev-min-run-del-other',
            operation: 'DELETE',
            namespace: 'agents',
            name: 'min-priv-run',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
            userInfo: { username: 'oidc:swarm-min' },
            oldObject: minRunObj,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'rev-min-run-del-owner',
            operation: 'DELETE',
            namespace: 'agents',
            name: 'min-priv-run',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
            userInfo: { username: 'oidc:user-only' },
            oldObject: minRunObj,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)

    for (const nonPersonal of [ARGOCD_CONTROLLER_SA, 'admin', 'Admin']) {
      expect(
        (
          await evaluateProviderAdmissionReview(
            review({
              uid: `rev-non-personal-swarm-${nonPersonal}`,
              operation: 'CREATE',
              namespace: 'agents',
              name: 'non-personal-swarm',
              resource: { group: 'swarm.proompteng.ai', version: 'v1alpha1', resource: 'swarms' },
              userInfo: { username: nonPersonal },
              object: minSwarmObj,
            }),
            deps,
          )
        ).response?.allowed,
      ).toBe(false)
      expect(
        (
          await evaluateProviderAdmissionReview(
            review({
              uid: `rev-non-personal-run-${nonPersonal}`,
              operation: 'CREATE',
              namespace: 'agents',
              name: 'non-personal-run',
              resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
              userInfo: { username: nonPersonal },
              object: minRunObj,
            }),
            deps,
          )
        ).response?.allowed,
      ).toBe(false)
      expect(
        (
          await evaluateProviderAdmissionReview(
            review({
              uid: `rev-non-personal-exec-${nonPersonal}`,
              operation: 'CONNECT',
              namespace: 'agents',
              name: 'ultra-runner-pod',
              resource: { group: '', version: 'v1', resource: 'pods' },
              subResource: 'exec',
              userInfo: { username: nonPersonal },
            }),
            deps,
          )
        ).response?.allowed,
      ).toBe(false)
    }
  })
})

describe('shared control-plane guards and workflow runtime isolation', () => {
  it('blocks shared agents-sa control-plane submissions and mutations for Ofz-protected providers while keeping codex and anypi working', async () => {
    const { kube } = createFixtureKube()
    await expect(assertProviderAllowedForControlPlaneSubmission(kube, 'agents', 'agy-ultra')).rejects.toThrow(
      ProviderAuthorizationError,
    )
    await expect(assertProviderAllowedForControlPlaneSubmission(kube, 'agents', 'codex-agent')).resolves.toBeUndefined()
    await expect(assertProviderAllowedForControlPlaneSubmission(kube, 'agents', 'anypi-agent')).resolves.toBeUndefined()

    await expect(
      assertControlPlaneResourceMutationAllowed(
        kube,
        {
          kind: 'AgentRun',
          metadata: { name: 'run-1', namespace: 'agents' },
          spec: { agentRef: { name: 'agy-ultra' } },
        },
        'agents',
      ),
    ).rejects.toThrow(ProviderAuthorizationError)

    await expect(
      assertControlPlaneResourceMutationAllowed(
        kube,
        {
          kind: 'Swarm',
          metadata: { name: 'swarm-1', namespace: 'agents' },
          spec: { coordination: { providers: [{ name: 'agy-ultra', agentRef: 'agy-ultra' }] } },
        },
        'agents',
      ),
    ).rejects.toThrow(ProviderAuthorizationError)

    await expect(
      assertControlPlaneManifestYamlAllowed(
        kube,
        `apiVersion: agents.proompteng.ai/v1alpha1
kind: Agent
metadata:
  name: alias-ultra
spec:
  providerRef:
    name: agy-ultra`,
        'agents',
      ),
    ).rejects.toThrow(ProviderAuthorizationError)

    await expect(
      assertControlPlaneManifestYamlAllowed(
        kube,
        `apiVersion: agents.proompteng.ai/v1alpha1
kind: AgentRun
metadata:
  name: codex-ok
spec:
  agentRef:
    name: codex-agent
  runtime:
    type: workflow`,
        'agents',
      ),
    ).resolves.toBeUndefined()
  })

  it('rejects workflow runtime execution for requireJobRuntime Ofz-protected providers in workflow-reconciler', async () => {
    const { kube } = createFixtureKube()
    const fullKube = {
      ...kube,
      apply: vi.fn(),
      applyManifest: vi.fn(),
      applyStatus: vi.fn(),
      createManifest: vi.fn(),
      delete: vi.fn(),
      logs: vi.fn(),
      patch: vi.fn(),
      listEvents: vi.fn(),
    } as unknown as KubernetesClient
    const workflow = createWorkflowReconciler({} as never)
    const ultraWorkflow = await workflow.loadWorkflowDependencies(
      fullKube as never,
      {
        metadata: { name: 'ultra-wf', namespace: 'agents', uid: 'wf-1' },
        spec: {
          agentRef: { name: 'agy-ultra' },
          runtime: { type: 'workflow' },
          implementation: { inline: { text: 'test' } },
          workflow: { steps: [{ name: 'step-1' }] },
        },
      },
      'agents',
      [],
      {},
    )
    expect(ultraWorkflow.ok).toBe(false)
    if (!ultraWorkflow.ok) {
      expect(ultraWorkflow.reason).toBe('ProviderRuntimeNotAllowed')
    }

    const codexWorkflow = await workflow.loadWorkflowDependencies(
      fullKube as never,
      {
        metadata: { name: 'codex-wf', namespace: 'agents', uid: 'wf-2' },
        spec: {
          agentRef: { name: 'codex-agent' },
          runtime: { type: 'workflow' },
          implementation: { inline: { text: 'test' } },
          workflow: { steps: [{ name: 'step-1' }] },
        },
      },
      'agents',
      [],
      {},
    )
    expect(codexWorkflow.ok).toBe(true)
  })

  it('authorizes standalone spec.parameters.model overrides and denies annotation/parameter model mismatches', async () => {
    const { kube } = createFixtureKube()
    const ofz = createStatefulFakeOfz()
    const deps: AdmissionWebhookDeps = { kube, authorizer: ofz.authorizer }

    const paramOverride = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-param-model',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'agy-ultra-param-override',
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        userInfo: { username: 'oidc:greg' },
        object: {
          apiVersion: 'agents.proompteng.ai/v1alpha1',
          kind: 'AgentRun',
          metadata: { name: 'agy-ultra-param-override', namespace: 'agents', uid: 'run-uid-param' },
          spec: {
            agentRef: { name: 'agy-ultra' },
            runtime: { type: 'job' },
            parameters: { model: 'Orchestrator (Neon)' },
          },
        },
      }),
      deps,
    )
    expect(paramOverride.response?.allowed).toBe(true)
    expect(ofz.calls.at(-1)).toMatchObject({
      stage: AgentProviderStage.RUN_ADMISSION,
      model: 'gemini-pro-orchestrator-neon',
    })

    const mismatch = await evaluateProviderAdmissionReview(
      review({
        uid: 'rev-param-mismatch',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'agy-ultra-param-mismatch',
        resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
        userInfo: { username: 'oidc:greg' },
        object: {
          apiVersion: 'agents.proompteng.ai/v1alpha1',
          kind: 'AgentRun',
          metadata: {
            name: 'agy-ultra-param-mismatch',
            namespace: 'agents',
            uid: 'run-uid-mismatch',
            annotations: { [PROVIDER_AUTH_MODEL_ANNOTATION]: 'gemini-pro-orchestrator-neon' },
          },
          spec: {
            agentRef: { name: 'agy-ultra' },
            runtime: { type: 'job' },
            parameters: { model: 'gemini-4-neon' },
          },
        },
      }),
      deps,
    )
    expect(mismatch.response?.allowed).toBe(false)
    expect(mismatch.response?.status?.message).toContain('spec.parameters.model does not match')
  })

  it('preserves name-independent interactive pod and storage-copy isolation for mode: none agy-ultra manifest while allowing control-plane and admin submission', async () => {
    const { kube, put } = createFixtureKube()
    put(RESOURCE_MAP.AgentProvider, agyUltraManifestProvider)
    const ofz = createStatefulFakeOfz()
    const deps: AdmissionWebhookDeps = { kube, authorizer: ofz.authorizer }

    // Unauthenticated shared control-plane submission (orchestration-controller / manifest apply) stays denied for
    // workload-isolated agy-ultra, while direct admin/operator/controller AgentRun CREATE is allowed ONLY with job
    // runtime and pinned runner image (no spec.workload.image override).
    await expect(assertProviderAllowedForControlPlaneSubmission(kube, 'agents', 'agy-ultra')).rejects.toThrow(
      ProviderAuthorizationError,
    )
    await expect(assertControlPlaneResourceMutationAllowed(kube, agyUltraManifestProvider, 'agents')).rejects.toThrow(
      ProviderAuthorizationError,
    )
    for (const submitter of [AGENTS_CONTROLLER_SA, 'admin', 'oidc:greg']) {
      const submitRes = await evaluateProviderAdmissionReview(
        review({
          uid: `manifest-submit-${submitter}`,
          operation: 'CREATE',
          namespace: 'agents',
          name: 'custom-research-run',
          resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
          userInfo: { username: submitter },
          object: {
            apiVersion: 'agents.proompteng.ai/v1alpha1',
            kind: 'AgentRun',
            metadata: { name: 'custom-research-run', namespace: 'agents', uid: 'run-uid-manifest-1' },
            spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
          },
        }),
        deps,
      )
      expect(submitRes.response?.allowed).toBe(true)

      // Custom workload.image overrides and workflow runtimes are rejected on admission for ALL callers.
      const customImageRes = await evaluateProviderAdmissionReview(
        review({
          uid: `manifest-custom-image-${submitter}`,
          operation: 'CREATE',
          namespace: 'agents',
          name: 'custom-image-run',
          resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
          userInfo: { username: submitter },
          object: {
            apiVersion: 'agents.proompteng.ai/v1alpha1',
            kind: 'AgentRun',
            metadata: { name: 'custom-image-run', namespace: 'agents', uid: 'run-uid-img-1' },
            spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' }, workload: { image: 'alpine:3.20' } },
          },
        }),
        deps,
      )
      expect(customImageRes.response?.allowed).toBe(false)

      const workflowRes = await evaluateProviderAdmissionReview(
        review({
          uid: `manifest-workflow-${submitter}`,
          operation: 'CREATE',
          namespace: 'agents',
          name: 'workflow-run',
          resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
          userInfo: { username: submitter },
          object: {
            apiVersion: 'agents.proompteng.ai/v1alpha1',
            kind: 'AgentRun',
            metadata: { name: 'workflow-run', namespace: 'agents', uid: 'run-uid-wf-1' },
            spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'workflow' } },
          },
        }),
        deps,
      )
      expect(workflowRes.response?.allowed).toBe(false)
    }

    // Other service accounts cannot create workload-isolated AgentRuns directly.
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-submit-other-sa-deny',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'other-sa-run',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
            userInfo: { username: 'system:serviceaccount:agents:codex-auto-ontology-runner' },
            object: {
              apiVersion: 'agents.proompteng.ai/v1alpha1',
              kind: 'AgentRun',
              metadata: { name: 'other-sa-run', namespace: 'agents', uid: 'run-uid-other-sa' },
              spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
            },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)

    // Shared /v1/agent-runs API requires Kubernetes TokenReview + SubjectAccessReview (create agentruns) + pinned image
    // for mode: none workload-isolated providers (agy-ultra).
    const fullKube = {
      ...kube,
      apply: vi.fn(),
      applyManifest: vi.fn(),
      applyStatus: vi.fn(),
      createManifest: vi.fn(),
      delete: vi.fn(),
      logs: vi.fn(),
      patch: vi.fn(),
      listEvents: vi.fn(),
    } as unknown as KubernetesClient
    const fakeStore = {
      ready: Promise.resolve(),
      close: async () => {},
      getAgentRunByDeliveryId: async () => null,
      getAgentRunIdempotencyKey: async () => null,
      reserveAgentRunIdempotencyKey: async () => ({
        created: true,
        record: { agentRunName: null, agentRunUid: null, createdAt: new Date() },
      }),
      deleteAgentRunIdempotencyKey: async () => {},
      assignAgentRunIdempotencyKey: async () => {},
      createAgentRun: async () => ({ id: 'id-1' }),
      createAuditEvent: async () => {},
      listAgentRuns: async () => [],
    }
    const fakeAuthenticator = {
      review: async (token: string) => {
        if (token === 'operator-token') {
          return {
            authenticated: true,
            username: 'oidc:greg',
            groups: ['system:authenticated'],
            extra: {},
            audiences: [],
            error: null,
          }
        }
        if (token === 'denied-token') {
          return {
            authenticated: true,
            username: 'oidc:viewer',
            groups: ['system:authenticated'],
            extra: {},
            audiences: [],
            error: null,
          }
        }
        if (token === 'sa-token') {
          return {
            authenticated: true,
            username: 'system:serviceaccount:agents:codex-auto-ontology-runner',
            groups: ['system:serviceaccounts:agents'],
            extra: {},
            audiences: [],
            error: null,
          }
        }
        if (token === 'runner-token') {
          return {
            authenticated: true,
            username: 'oidc:greg',
            groups: [],
            extra: {},
            audiences: [STEERING_AUDIENCE],
            error: null,
          }
        }
        return { authenticated: false, username: null, groups: [], extra: {}, audiences: [], error: 'invalid token' }
      },
      checkResource: async (reviewIdentity: { username: string | null }) => reviewIdentity.username === 'oidc:greg',
    }
    const submitDeps = {
      storeFactory: () => fakeStore as never,
      kubeClient: fullKube,
      validatePolicies: async () => {},
      runtimeConfig: { env: { AGENTS_AGENT_RUNNER_IMAGE: 'registry.ide-newton.ts.net/lab/agents-runner:pinned' } },
      authorizeWorkloadIsolatedSubmission: (
        request: Request,
        input: { namespace: string; providerName: string; kube: Pick<KubernetesClient, 'get'> },
      ) => authorizeWorkloadIsolatedSubmissionRequest(request, { ...input, authenticator: fakeAuthenticator }),
    }
    const submitUltra = (opts: { authorization?: string; workloadImage?: string; runtimeType?: 'job' | 'workflow' }) =>
      Effect.runPromise(
        submitAgentRunEffect(
          new Request('http://localhost/v1/agent-runs?dryRun=true', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': `ultra-${Math.random()}`,
              ...(opts.authorization ? { authorization: opts.authorization } : {}),
            },
            body: JSON.stringify({
              namespace: 'agents',
              agentRef: { name: 'agy-ultra' },
              runtime: { type: opts.runtimeType ?? 'job', config: { serviceAccountName: 'agy-ultra' } },
              implementation: { text: 'run task' },
              ...(opts.runtimeType === 'workflow' ? { workflow: { steps: [{ name: 'step-1' }] } } : {}),
              ...(opts.workloadImage ? { workload: { image: opts.workloadImage } } : {}),
            }),
          }),
          submitDeps,
        ).pipe(Effect.result),
      )

    const unauthSubmit = await submitUltra({})
    expect(unauthSubmit._tag).toBe('Failure')
    if (unauthSubmit._tag === 'Failure') expect(agentRunSubmitStatus(unauthSubmit.failure)).toBe(401)

    for (const badToken of ['Bearer denied-token', 'Bearer sa-token', 'Bearer runner-token']) {
      const deniedSubmit = await submitUltra({ authorization: badToken })
      expect(deniedSubmit._tag).toBe('Failure')
      if (deniedSubmit._tag === 'Failure') expect(agentRunSubmitStatus(deniedSubmit.failure)).toBe(403)
    }

    const badImageSubmit = await submitUltra({ authorization: 'Bearer operator-token', workloadImage: 'alpine:3.20' })
    expect(badImageSubmit._tag).toBe('Failure')
    if (badImageSubmit._tag === 'Failure') expect(agentRunSubmitStatus(badImageSubmit.failure)).toBe(403)

    const badRuntimeSubmit = await submitUltra({ authorization: 'Bearer operator-token', runtimeType: 'workflow' })
    expect(badRuntimeSubmit._tag).toBe('Failure')
    if (badRuntimeSubmit._tag === 'Failure') expect(agentRunSubmitStatus(badRuntimeSubmit.failure)).toBe(403)

    const allowedSubmit = await submitUltra({ authorization: 'Bearer operator-token' })
    expect(allowedSubmit._tag).toBe('Success')
    if (allowedSubmit._tag === 'Success') {
      expect(allowedSubmit.success.status).toBe(200)
      expect(allowedSubmit.success.body.resolvedWorkloadImage).toBe(
        'registry.ide-newton.ts.net/lab/agents-runner:pinned',
      )
    }

    // Arbitrary-named Ultra Pods matched via SA, PVC, or Job->AgentRun ownership chain (no "agy-ultra-" in name).
    put('pod', {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: 'swarm-research-worker-1-abcde', namespace: 'agents' },
      spec: {
        serviceAccountName: 'agy-ultra',
        volumes: [
          { name: 'agy-session', persistentVolumeClaim: { claimName: 'agy-ultra-shared-session', readOnly: true } },
        ],
      },
    })
    put('pod', {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: 'custom-pvc-only-pod-xyz12', namespace: 'agents' },
      spec: {
        serviceAccountName: 'default',
        volumes: [
          { name: 'agy-session', persistentVolumeClaim: { claimName: 'agy-ultra-shared-session', readOnly: true } },
        ],
      },
    })
    put(RESOURCE_MAP.AgentRun, {
      apiVersion: 'agents.proompteng.ai/v1alpha1',
      kind: 'AgentRun',
      metadata: { name: 'custom-owned-run', namespace: 'agents', uid: 'run-uid-owned' },
      spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
    })
    put('job', {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: 'custom-owned-job',
        namespace: 'agents',
        uid: 'job-uid-owned',
        ownerReferences: [
          {
            apiVersion: 'agents.proompteng.ai/v1alpha1',
            kind: 'AgentRun',
            name: 'custom-owned-run',
            uid: 'run-uid-owned',
            controller: true,
          },
        ],
      },
    })
    put('pod', {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: 'custom-owned-job-qwert',
        namespace: 'agents',
        ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name: 'custom-owned-job', controller: true }],
      },
      spec: { serviceAccountName: 'default' },
    })
    put('pod', {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: 'codex-worker-abcde', namespace: 'agents' },
      spec: { serviceAccountName: 'codex-auto-ontology-runner' },
    })
    put('pod', {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: 'agents-controllers-a1b2c3d4-xyz12', namespace: 'agents' },
      spec: { serviceAccountName: 'agents-sa' },
    })

    // With zero Ofz-protected providers in the namespace, control-plane Pods still deny service accounts
    // and anonymous callers while preserving non-system operator exec/port-forward access.
    for (const deniedCaller of [AGENTS_CONTROLLER_SA, 'system:serviceaccount:agents:codex-auto-ontology-runner', '']) {
      for (const subResource of ['exec', 'portforward']) {
        expect(
          (
            await evaluateProviderAdmissionReview(
              review({
                uid: `manifest-cp-deny-${deniedCaller || 'anon'}-${subResource}`,
                operation: 'CONNECT',
                namespace: 'agents',
                name: 'agents-controllers-a1b2c3d4-xyz12',
                resource: { group: '', version: 'v1', resource: 'pods' },
                subResource,
                userInfo: { username: deniedCaller },
              }),
              deps,
            )
          ).response?.allowed,
        ).toBe(false)
      }
    }
    for (const operator of ['oidc:greg', 'admin']) {
      for (const subResource of ['exec', 'portforward']) {
        expect(
          (
            await evaluateProviderAdmissionReview(
              review({
                uid: `manifest-cp-allow-${operator}-${subResource}`,
                operation: 'CONNECT',
                namespace: 'agents',
                name: 'agents-controllers-a1b2c3d4-xyz12',
                resource: { group: '', version: 'v1', resource: 'pods' },
                subResource,
                userInfo: { username: operator },
              }),
              deps,
            )
          ).response?.allowed,
        ).toBe(true)
      }
    }

    // Service accounts and anonymous principals are denied interactive access to ALL Ultra Pods regardless of name.
    for (const target of ['swarm-research-worker-1-abcde', 'custom-pvc-only-pod-xyz12', 'custom-owned-job-qwert']) {
      for (const caller of [AGENTS_CONTROLLER_SA, 'system:serviceaccount:agents:codex-auto-ontology-runner', '']) {
        for (const subResource of ['exec', 'attach', 'portforward', 'proxy', 'ephemeralcontainers']) {
          const res = await evaluateProviderAdmissionReview(
            review({
              uid: `manifest-deny-${target}-${caller || 'anon'}-${subResource}`,
              operation: subResource === 'ephemeralcontainers' ? 'UPDATE' : 'CONNECT',
              namespace: 'agents',
              name: subResource === 'proxy' ? `https:${target}:8080` : target,
              resource: { group: '', version: 'v1', resource: 'pods' },
              subResource,
              userInfo: { username: caller },
            }),
            deps,
          )
          expect(res.response?.allowed).toBe(false)
        }
      }

      // Non-system cluster operators retain interactive access when permitted by Kubernetes RBAC.
      for (const operator of ['oidc:greg', 'admin']) {
        const allowRes = await evaluateProviderAdmissionReview(
          review({
            uid: `manifest-allow-${target}-${operator}`,
            operation: 'CONNECT',
            namespace: 'agents',
            name: target,
            resource: { group: '', version: 'v1', resource: 'pods' },
            subResource: 'exec',
            userInfo: { username: operator },
          }),
          deps,
        )
        expect(allowRes.response?.allowed).toBe(true)
      }
    }

    // Service accounts cannot clone or snapshot the protected session volume even under mode: none.
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-pvc-clone-deny',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'stolen-pvc',
            resource: { group: '', version: 'v1', resource: 'persistentvolumeclaims' },
            userInfo: { username: AGENTS_CONTROLLER_SA },
            object: { spec: { dataSource: { kind: 'PersistentVolumeClaim', name: 'agy-ultra-shared-session' } } },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-snapshot-deny',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'stolen-snapshot',
            resource: { group: 'snapshot.storage.k8s.io', version: 'v1', resource: 'volumesnapshots' },
            userInfo: { username: AGENTS_CONTROLLER_SA },
            object: { spec: { source: { persistentVolumeClaimName: 'agy-ultra-shared-session' } } },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-snapshot-allow-operator',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'operator-snapshot',
            resource: { group: 'snapshot.storage.k8s.io', version: 'v1', resource: 'volumesnapshots' },
            userInfo: { username: 'oidc:greg' },
            object: { spec: { source: { persistentVolumeClaimName: 'agy-ultra-shared-session' } } },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)

    // Non-isolated codex Pods remain unaffected for service accounts.
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-codex-exec-ok',
            operation: 'CONNECT',
            namespace: 'agents',
            name: 'codex-worker-abcde',
            resource: { group: '', version: 'v1', resource: 'pods' },
            subResource: 'exec',
            userInfo: { username: AGENTS_CONTROLLER_SA },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)

    // Jobs for mode: none workload-isolated providers enforce read-only mounts for ALL callers (including operators),
    // immutable Job templates on UPDATE, and verified AgentRun ownership for agents-sa without requiring an Ofz receipt.
    const manifestJob = {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: 'custom-owned-job-2',
        namespace: 'agents',
        uid: 'job-uid-owned-2',
        ownerReferences: [
          {
            apiVersion: 'agents.proompteng.ai/v1alpha1',
            kind: 'AgentRun',
            name: 'custom-owned-run',
            uid: 'run-uid-owned',
            controller: true,
          },
        ],
      },
      spec: {
        template: {
          metadata: {
            labels: {
              'agents.proompteng.ai/agent-run': 'custom-owned-run',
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
    }
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-job-controller-ro-ok',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'custom-owned-job-2',
            resource: { group: 'batch', version: 'v1', resource: 'jobs' },
            userInfo: { username: AGENTS_CONTROLLER_SA },
            object: manifestJob,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)

    // Direct operator Job with read-only mount allowed, writable mount DENIED for both operator and controller.
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-job-operator-ro-ok',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'operator-ro-job',
            resource: { group: 'batch', version: 'v1', resource: 'jobs' },
            userInfo: { username: 'oidc:greg' },
            object: {
              ...manifestJob,
              metadata: { name: 'operator-ro-job', namespace: 'agents', uid: 'job-uid-op-ro' },
            },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)

    const writableManifestJob = structuredClone(manifestJob)
    writableManifestJob.spec.template.spec.volumes[0]!.persistentVolumeClaim.readOnly = false
    for (const caller of ['oidc:greg', 'admin', AGENTS_CONTROLLER_SA]) {
      expect(
        (
          await evaluateProviderAdmissionReview(
            review({
              uid: `manifest-job-rw-deny-${caller}`,
              operation: 'CREATE',
              namespace: 'agents',
              name: 'writable-ultra-job',
              resource: { group: 'batch', version: 'v1', resource: 'jobs' },
              userInfo: { username: caller },
              object: writableManifestJob,
            }),
            deps,
          )
        ).response?.allowed,
      ).toBe(false)
    }

    // Other service accounts and unverified controller Jobs are denied.
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-job-other-sa-deny',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'sneaky-job',
            resource: { group: 'batch', version: 'v1', resource: 'jobs' },
            userInfo: { username: 'system:serviceaccount:agents:codex-auto-ontology-runner' },
            object: manifestJob,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-job-unowned-controller-deny',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'unowned-job',
            resource: { group: 'batch', version: 'v1', resource: 'jobs' },
            userInfo: { username: AGENTS_CONTROLLER_SA },
            object: { ...manifestJob, metadata: { name: 'unowned-job', namespace: 'agents', uid: 'job-uid-unowned' } },
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)

    // Job template mutation on UPDATE denied.
    const mutatedManifestJob = structuredClone(manifestJob)
    mutatedManifestJob.spec.template.spec.serviceAccountName = 'default'
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-job-update-deny',
            operation: 'UPDATE',
            namespace: 'agents',
            name: 'custom-owned-job-2',
            resource: { group: 'batch', version: 'v1', resource: 'jobs' },
            userInfo: { username: 'oidc:greg' },
            oldObject: manifestJob,
            object: mutatedManifestJob,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)

    // Pods created by job-controller require verified owning Job + read-only mount (no Ofz receipt);
    // direct Pods are denied for service accounts while operator session-refresh Pods remain allowed.
    put('job', manifestJob)
    const manifestPod = {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: 'custom-owned-job-2-abcde',
        namespace: 'agents',
        uid: 'pod-uid-owned-2',
        ownerReferences: [
          {
            apiVersion: 'batch/v1',
            kind: 'Job',
            name: 'custom-owned-job-2',
            uid: 'job-uid-owned-2',
            controller: true,
          },
        ],
      },
      spec: manifestJob.spec.template.spec,
    }
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-pod-jobctrl-ro-ok',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'custom-owned-job-2-abcde',
            resource: { group: '', version: 'v1', resource: 'pods' },
            userInfo: { username: 'system:serviceaccount:kube-system:job-controller' },
            object: manifestPod,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)

    const writableManifestPod = structuredClone(manifestPod)
    writableManifestPod.spec.volumes[0]!.persistentVolumeClaim.readOnly = false
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-pod-jobctrl-rw-deny',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'custom-owned-job-2-rw',
            resource: { group: '', version: 'v1', resource: 'pods' },
            userInfo: { username: 'system:serviceaccount:kube-system:job-controller' },
            object: writableManifestPod,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-pod-sa-direct-deny',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'sa-direct-ultra-pod',
            resource: { group: '', version: 'v1', resource: 'pods' },
            userInfo: { username: AGENTS_CONTROLLER_SA },
            object: manifestPod,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-pod-operator-seed-ok',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'operator-session-refresh',
            resource: { group: '', version: 'v1', resource: 'pods' },
            userInfo: { username: 'oidc:greg' },
            object: writableManifestPod,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)

    // Service accounts cannot mutate workload-isolated AgentProvider or Agent config (GitOps & operators allowed).
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-provider-sa-deny',
            operation: 'UPDATE',
            namespace: 'agents',
            name: 'agy-ultra',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentproviders' },
            userInfo: { username: AGENTS_CONTROLLER_SA },
            oldObject: agyUltraManifestProvider,
            object: agyUltraManifestProvider,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(false)
    expect(
      (
        await evaluateProviderAdmissionReview(
          review({
            uid: 'manifest-provider-gitops-ok',
            operation: 'UPDATE',
            namespace: 'agents',
            name: 'agy-ultra',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentproviders' },
            userInfo: { username: ARGOCD_CONTROLLER_SA },
            oldObject: agyUltraManifestProvider,
            object: agyUltraManifestProvider,
          }),
          deps,
        )
      ).response?.allowed,
    ).toBe(true)
    expect(ofz.calls).toHaveLength(0)
  })

  it('allows kube job-controller to remove batch.kubernetes.io/job-tracking on orphaned protected Pods without weakening update checks', async () => {
    const { kube, put } = createFixtureKube()
    put(RESOURCE_MAP.AgentProvider, agyUltraManifestProvider)
    const ofz = createStatefulFakeOfz()
    const deps: AdmissionWebhookDeps = { kube, authorizer: ofz.authorizer }

    const basePod = (
      overrides: {
        deletionTimestamp?: string
        finalizers?: string[]
        omitFinalizers?: boolean
        labels?: Record<string, string>
        annotations?: Record<string, string>
        ownerReferences?: Array<Record<string, unknown>>
        serviceAccountName?: string
      } = {},
    ) => ({
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name: 'agy-bayn5-1228-failedopen-job-gf52m',
        namespace: 'agents',
        ...(overrides.deletionTimestamp ? { deletionTimestamp: overrides.deletionTimestamp } : {}),
        ...(overrides.omitFinalizers
          ? {}
          : { finalizers: overrides.finalizers ?? ['batch.kubernetes.io/job-tracking'] }),
        labels: overrides.labels ?? {
          'agents.proompteng.ai/agent-run': 'agy-bayn5-1228-failedopen',
          'agents.proompteng.ai/agent': 'agy-ultra',
          'agents.proompteng.ai/provider': 'agy-ultra',
          'job-name': 'agy-bayn5-1228-failedopen-job',
        },
        annotations: overrides.annotations ?? {},
        ownerReferences: overrides.ownerReferences ?? [
          {
            apiVersion: 'batch/v1',
            kind: 'Job',
            name: 'agy-bayn5-1228-failedopen-job',
            uid: 'missing-job-uid',
            controller: true,
          },
        ],
      },
      spec: {
        serviceAccountName: overrides.serviceAccountName ?? 'agy-ultra',
        volumes: [
          { name: 'agy-session', persistentVolumeClaim: { claimName: 'agy-ultra-shared-session', readOnly: true } },
        ],
        containers: [
          {
            name: 'agent-runner',
            volumeMounts: [{ name: 'agy-session', mountPath: '/var/run/agy-ultra-session', readOnly: true }],
          },
        ],
      },
    })

    // Owning Job is absent from kube (already deleted via Background propagation).
    // Both job-controller SA and kube-controller-manager can remove batch.kubernetes.io/job-tracking,
    // whether deletionTimestamp is already set or not, and whether finalizers becomes [] or omitted.
    for (const [uid, username, deletionTimestamp, omitFinalizers] of [
      [
        'orphan-job-controller-deleting',
        'system:serviceaccount:kube-system:job-controller',
        '2026-12-28T10:22:49Z',
        true,
      ],
      ['orphan-kcm-pre-delete', 'system:kube-controller-manager', undefined, false],
    ] as const) {
      const res = await evaluateProviderAdmissionReview(
        review({
          uid,
          operation: 'UPDATE',
          namespace: 'agents',
          name: 'agy-bayn5-1228-failedopen-job-gf52m',
          resource: { group: '', version: 'v1', resource: 'pods' },
          userInfo: { username },
          oldObject: basePod({ deletionTimestamp }),
          object: basePod({ deletionTimestamp, finalizers: [], omitFinalizers }),
        }),
        deps,
      )
      expect(res.response?.allowed).toBe(true)
    }

    // Preserving unrelated finalizers while removing only batch.kubernetes.io/job-tracking is allowed.
    const keepOtherFinalizer = await evaluateProviderAdmissionReview(
      review({
        uid: 'orphan-keep-other-finalizer',
        operation: 'UPDATE',
        namespace: 'agents',
        name: 'agy-bayn5-1228-failedopen-job-gf52m',
        resource: { group: '', version: 'v1', resource: 'pods' },
        userInfo: { username: 'system:serviceaccount:kube-system:job-controller' },
        oldObject: basePod({ finalizers: ['batch.kubernetes.io/job-tracking', 'example.com/other'] }),
        object: basePod({ finalizers: ['example.com/other'] }),
      }),
      deps,
    )
    expect(keepOtherFinalizer.response?.allowed).toBe(true)

    // Non-job-controller principals are still denied when removing batch.kubernetes.io/job-tracking.
    const nonControllerDenied = await evaluateProviderAdmissionReview(
      review({
        uid: 'orphan-non-controller-deny',
        operation: 'UPDATE',
        namespace: 'agents',
        name: 'agy-bayn5-1228-failedopen-job-gf52m',
        resource: { group: '', version: 'v1', resource: 'pods' },
        userInfo: { username: AGENTS_CONTROLLER_SA },
        oldObject: basePod({ deletionTimestamp: '2026-12-28T10:22:49Z' }),
        object: basePod({ deletionTimestamp: '2026-12-28T10:22:49Z', finalizers: [] }),
      }),
      deps,
    )
    expect(nonControllerDenied.response?.allowed).toBe(false)

    // Piggybacking a spec, label, annotation, ownerReference, or extra finalizer mutation is still denied.
    for (const [uid, mutated] of [
      ['orphan-mutate-spec', basePod({ finalizers: [], serviceAccountName: 'agents-sa' })],
      ['orphan-mutate-labels', basePod({ finalizers: [], labels: { 'agents.proompteng.ai/provider': 'other' } })],
      ['orphan-mutate-annotations', basePod({ finalizers: [], annotations: { injected: 'true' } })],
      ['orphan-mutate-owners', basePod({ finalizers: [], ownerReferences: [] })],
      ['orphan-strip-other-finalizer', basePod({ finalizers: [] })],
    ] as const) {
      const oldObj =
        uid === 'orphan-strip-other-finalizer'
          ? basePod({ finalizers: ['batch.kubernetes.io/job-tracking', 'example.com/other'] })
          : basePod()
      const res = await evaluateProviderAdmissionReview(
        review({
          uid,
          operation: 'UPDATE',
          namespace: 'agents',
          name: 'agy-bayn5-1228-failedopen-job-gf52m',
          resource: { group: '', version: 'v1', resource: 'pods' },
          userInfo: { username: 'system:serviceaccount:kube-system:job-controller' },
          oldObject: oldObj,
          object: mutated,
        }),
        deps,
      )
      expect(res.response?.allowed).toBe(false)
    }

    // Creating a protected Pod without a verifiable owning Job remains denied.
    const createMissingJob = await evaluateProviderAdmissionReview(
      review({
        uid: 'orphan-create-missing-job',
        operation: 'CREATE',
        namespace: 'agents',
        name: 'agy-bayn5-1228-failedopen-job-gf52m',
        resource: { group: '', version: 'v1', resource: 'pods' },
        userInfo: { username: 'system:serviceaccount:kube-system:job-controller' },
        object: basePod(),
      }),
      deps,
    )
    expect(createMissingJob.response?.allowed).toBe(false)
    expect(createMissingJob.response?.status?.message).toBe(
      'Owning Job for protected provider Pod could not be verified',
    )
  })
})

describe('provider admission graceful shutdown draining', () => {
  it('flips /readyz to 503 during shutdown while /healthz and in-flight /validate complete cleanly', async () => {
    const { kube } = createFixtureKube()
    const ofz = createStatefulFakeOfz()
    let releaseAuth!: () => void
    const authGate = new Promise<void>((resolve) => {
      releaseAuth = resolve
    })
    let authStarted!: () => void
    const authStartedPromise = new Promise<void>((resolve) => {
      authStarted = resolve
    })
    let releaseDrain!: () => void
    const drainGate = new Promise<void>((resolve) => {
      releaseDrain = resolve
    })

    const gatedAuthorizer: AgentProviderAuthorizer = {
      async authorize(request, signal) {
        if (request.resourceName === 'agy-ultra-inflight-allow') {
          authStarted()
          await authGate
        }
        return ofz.authorizer.authorize(request, signal)
      },
      revoke: ofz.authorizer.revoke,
      checkReady: async () => {},
    }

    const stopCalls: Array<boolean | undefined> = []
    const sleepCalls: number[] = []
    let stoppedCount = 0
    const shutdownController = createProviderAdmissionShutdownController({
      drainGraceMs: 2_000,
      sleep: async (ms) => {
        sleepCalls.push(ms)
        await drainGate
      },
      stopServer: async (closeActiveConnections) => {
        stopCalls.push(closeActiveConnections)
      },
      log: () => {},
      onStopped: () => {
        stoppedCount += 1
      },
    })

    const handler = createProviderAdmissionHttpHandler({
      kube,
      authorizer: gatedAuthorizer,
      checkReady: async () => {},
      isShuttingDown: shutdownController.isShuttingDown,
    })

    // Healthy before shutdown
    expect((await handler(new Request('https://webhook.local/healthz'))).status).toBe(200)
    expect((await handler(new Request('https://webhook.local/readyz'))).status).toBe(200)

    // Start an in-flight authorized /validate request
    const inFlightAllowPromise = handler(
      new Request('https://webhook.local/validate', {
        method: 'POST',
        body: JSON.stringify(
          review({
            uid: 'shutdown-allow-1',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'agy-ultra-inflight-allow',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
            userInfo: { username: 'oidc:greg' },
            object: {
              apiVersion: 'agents.proompteng.ai/v1alpha1',
              kind: 'AgentRun',
              metadata: { name: 'agy-ultra-inflight-allow', namespace: 'agents', uid: 'uid-shutdown-allow' },
              spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
            },
          }),
        ),
      }),
    )
    await authStartedPromise

    // Trigger shutdown twice (e.g. SIGTERM followed by SIGINT)
    const firstShutdown = shutdownController.shutdown()
    const secondShutdown = shutdownController.shutdown()
    expect(secondShutdown).toBe(firstShutdown)

    // /readyz immediately returns 503 while /healthz remains 200 and stopServer has not run yet
    const readyDuringDrain = await handler(new Request('https://webhook.local/readyz'))
    expect(readyDuringDrain.status).toBe(503)
    expect(await readyDuringDrain.text()).toBe('shutting down')
    expect((await handler(new Request('https://webhook.local/healthz'))).status).toBe(200)
    expect(stopCalls).toHaveLength(0)

    // Unauthorized request during drain still fails closed with Ofz denial
    const deniedResp = await handler(
      new Request('https://webhook.local/validate', {
        method: 'POST',
        body: JSON.stringify(
          review({
            uid: 'shutdown-deny-1',
            operation: 'CREATE',
            namespace: 'agents',
            name: 'agy-ultra-inflight-deny',
            resource: { group: 'agents.proompteng.ai', version: 'v1alpha1', resource: 'agentruns' },
            userInfo: { username: 'oidc:mallory' },
            object: {
              apiVersion: 'agents.proompteng.ai/v1alpha1',
              kind: 'AgentRun',
              metadata: { name: 'agy-ultra-inflight-deny', namespace: 'agents', uid: 'uid-shutdown-deny' },
              spec: { agentRef: { name: 'agy-ultra' }, runtime: { type: 'job' } },
            },
          }),
        ),
      }),
    )
    expect(deniedResp.status).toBe(200)
    expect(((await deniedResp.json()) as AdmissionReview).response?.allowed).toBe(false)

    // Release in-flight authorized request and drain grace window
    releaseAuth()
    const allowResp = await inFlightAllowPromise
    expect(allowResp.status).toBe(200)
    expect(((await allowResp.json()) as AdmissionReview).response?.allowed).toBe(true)

    releaseDrain()
    await firstShutdown

    expect(sleepCalls).toEqual([2_000])
    expect(stopCalls).toEqual([false])
    expect(stoppedCount).toBe(1)
  })

  it('parses and clamps AGENTS_PROVIDER_ADMISSION_SHUTDOWN_DRAIN_MS safely', () => {
    expect(parseShutdownDrainMs(undefined)).toBe(2_000)
    expect(parseShutdownDrainMs('')).toBe(2_000)
    expect(parseShutdownDrainMs('   ')).toBe(2_000)
    expect(parseShutdownDrainMs('not-a-number')).toBe(2_000)
    expect(parseShutdownDrainMs('-100')).toBe(2_000)
    expect(parseShutdownDrainMs('0')).toBe(0)
    expect(parseShutdownDrainMs('3500.9')).toBe(3_500)
    expect(parseShutdownDrainMs('99999')).toBe(15_000)
  })
})
