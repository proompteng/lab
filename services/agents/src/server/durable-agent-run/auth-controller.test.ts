import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import * as restate from '@restatedev/restate-sdk'
import { createEndpointHandler } from '@restatedev/restate-sdk/fetch'
import { SignJWT } from 'jose'
import { describe, expect, it, vi } from 'vitest'

import { hashAgentRunImmutableSpec } from '../agents-controller/immutable-spec'
import { AGENT_RUN_SPEC_HASH_ANNOTATION } from '../agents-controller/job-runtime'
import { RESOURCE_MAP } from '../kube-types'
import {
  createRestateJwtVerifier,
  decodeRestatePublicKey,
  extractRestateAuthHeaders,
  parseRestateIdentityKeys,
  RESTATE_EXECUTION_INVOKE_PATH,
  RESTATE_JWT_V1_HEADER,
  RESTATE_SIGNATURE_SCHEME_HEADER,
} from './auth'
import { createExecutionControllerHandler, DURABLE_EXECUTION_RECONCILE_PATH } from './controller-http'
import {
  DISPATCHED_BY,
  DURABLE_CHECKOUT_MOUNT_PATH,
  DURABLE_CHECKOUT_VOLUME,
  RESTATE_INVOCATION,
  WORKSPACE_UID,
} from './launch'
import { createRemoteExecutionReconciler } from './server'
import { DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH, runWorkspaceClaimName } from './workspace'

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

const encodeBase58 = (bytes: Uint8Array): string => {
  let num = BigInt(`0x${Buffer.from(bytes).toString('hex')}`)
  let out = ''
  while (num > 0n) {
    out = BASE58_ALPHABET[Number(num % 58n)] + out
    num /= 58n
  }
  for (const byte of bytes) {
    if (byte === 0) out = `1${out}`
    else break
  }
  return out
}

const generateRestateIdentityKeyPair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const rawPublicKey = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  return {
    publicKeyV1: `publickeyv1_${encodeBase58(rawPublicKey)}`,
    privateKey,
  }
}

const signRestateJwt = async (privateKey: KeyObject, claims: Record<string, unknown> = {}) => {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({
    aud: RESTATE_EXECUTION_INVOKE_PATH,
    nbf: now - 5,
    exp: now + 60,
    ...claims,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
    .sign(privateKey)
}

const makeDurableFixture = () => {
  const uid = '075d9eab-4230-42d1-80f6-6761f0768d50'
  const invocationId = 'inv_1signedreconcile'
  const claimName = runWorkspaceClaimName(uid)
  const baseRun = {
    apiVersion: 'agents.proompteng.ai/v1alpha1',
    kind: 'AgentRun',
    metadata: { name: 'durable-run', namespace: 'agents', uid, resourceVersion: '42' },
    spec: {
      agentRef: { name: 'codex-agent' },
      runtime: { type: 'job', config: { execution: 'restate' } },
      implementation: { inline: { text: 'prompt stays out of restate' } },
    },
  }
  const specHash = hashAgentRunImmutableSpec(baseRun)
  const run = {
    ...baseRun,
    status: {
      phase: 'Running',
      specHash,
      runtimeRef: {
        type: 'job',
        namespace: 'agents',
        name: 'durable-run-job',
        uid: 'job-uid-1',
        restateInvocationId: invocationId,
        workspaceUid: 'pvc-uid-1',
      },
    },
  }
  const job = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: 'durable-run-job',
      namespace: 'agents',
      uid: 'job-uid-1',
      resourceVersion: '10',
      labels: {
        'agents.proompteng.ai/agent-run': 'durable-run',
        'agents.proompteng.ai/run-uid': uid,
      },
      annotations: {
        [AGENT_RUN_SPEC_HASH_ANNOTATION]: specHash,
        [RESTATE_INVOCATION]: invocationId,
        [WORKSPACE_UID]: 'pvc-uid-1',
      },
      ownerReferences: [
        {
          apiVersion: 'agents.proompteng.ai/v1alpha1',
          kind: 'AgentRun',
          name: 'durable-run',
          uid,
        },
      ],
    },
    spec: {
      suspend: true,
      template: {
        spec: {
          volumes: [{ name: DURABLE_CHECKOUT_VOLUME, persistentVolumeClaim: { claimName } }],
          containers: [
            {
              name: 'agent-runner',
              volumeMounts: [
                {
                  name: DURABLE_CHECKOUT_VOLUME,
                  mountPath: DURABLE_CHECKOUT_MOUNT_PATH,
                  subPath: DURABLE_RUN_WORKSPACE_CHECKOUT_SUBPATH,
                },
              ],
            },
          ],
        },
      },
    },
  }
  const pvc = {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: {
      name: claimName,
      namespace: 'agents',
      uid: 'pvc-uid-1',
      labels: {
        'agents.proompteng.ai/agent-run': 'durable-run',
        'agents.proompteng.ai/run-uid': uid,
        'agents.proompteng.ai/workspace-purpose': 'durable-checkout',
      },
      ownerReferences: [
        {
          apiVersion: 'agents.proompteng.ai/v1alpha1',
          kind: 'AgentRun',
          name: 'durable-run',
          uid,
          controller: true,
        },
      ],
    },
    spec: {
      accessModes: ['ReadWriteOncePod'],
      storageClassName: 'rook-ceph-block',
      volumeMode: 'Filesystem',
      resources: { requests: { storage: '16Gi' } },
    },
    status: { phase: 'Pending' },
  }
  return { uid, invocationId, run, job, pvc, claimName }
}

describe('Restate JWT auth and controller-owned execution endpoint', () => {
  it('decodes production publickeyv1_ keys and matches official Restate SDK v1 verification', async () => {
    expect(parseRestateIdentityKeys(' publickeyv1_6PArFXa3x8V1xx69kZVRyB7uP1fUoZ44wes6vAHYF6NL ')).toEqual([
      'publickeyv1_6PArFXa3x8V1xx69kZVRyB7uP1fUoZ44wes6vAHYF6NL',
    ])
    const prodKey = decodeRestatePublicKey('publickeyv1_6PArFXa3x8V1xx69kZVRyB7uP1fUoZ44wes6vAHYF6NL')
    expect(prodKey.asymmetricKeyType).toBe('ed25519')

    const { publicKeyV1, privateKey } = generateRestateIdentityKeyPair()
    const other = generateRestateIdentityKeyPair()
    const verifier = createRestateJwtVerifier([publicKeyV1])

    const validJwt = await signRestateJwt(privateKey)
    const validHeaders = new Headers({
      [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
      [RESTATE_JWT_V1_HEADER]: validJwt,
    })
    expect(await verifier(validHeaders)).toBe(true)

    // Cross-validate the exact same JWT against @restatedev/restate-sdk's WasmIdentityVerifier.
    const sdkHandler = createEndpointHandler({
      services: [restate.workflow({ name: 'AgentRunExecution', handlers: { run: async () => 'ok' } })],
      identityKeys: [publicKeyV1],
    })
    const sdkAccepted = await sdkHandler(
      new Request(`http://localhost:9080${RESTATE_EXECUTION_INVOKE_PATH}`, {
        method: 'POST',
        headers: {
          [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
          [RESTATE_JWT_V1_HEADER]: validJwt,
          'content-type': 'application/vnd.restate.invocation.v5',
        },
        body: new Uint8Array(),
      }),
    )
    expect(sdkAccepted.status).not.toBe(401)

    // Reject wrong scheme, missing JWT, wrong key, wrong audience, expired JWT, and HS256 downgrade.
    const wrongAudJwt = await signRestateJwt(privateKey, { aud: '/discover' })
    const wrongServiceJwt = await signRestateJwt(privateKey, { aud: '/invoke/OtherService/run' })
    const expiredJwt = await signRestateJwt(privateKey, { exp: Math.floor(Date.now() / 1000) - 60 })
    const wrongKeyJwt = await signRestateJwt(other.privateKey)
    const hs256Jwt = await new SignJWT({ aud: RESTATE_EXECUTION_INVOKE_PATH, exp: Math.floor(Date.now() / 1000) + 60 })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .sign(new TextEncoder().encode('forged-hmac-secret'))

    for (const badHeaders of [
      new Headers(),
      new Headers({ [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v2', [RESTATE_JWT_V1_HEADER]: validJwt }),
      new Headers({ [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1', [RESTATE_JWT_V1_HEADER]: wrongAudJwt }),
      new Headers({ [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1', [RESTATE_JWT_V1_HEADER]: wrongServiceJwt }),
      new Headers({ [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1', [RESTATE_JWT_V1_HEADER]: expiredJwt }),
      new Headers({ [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1', [RESTATE_JWT_V1_HEADER]: wrongKeyJwt }),
      new Headers({ [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1', [RESTATE_JWT_V1_HEADER]: hs256Jwt }),
    ]) {
      expect(await verifier(badHeaders)).toBe(false)
    }

    expect(
      extractRestateAuthHeaders(
        new Map<string, string | string[]>([
          ['X-Restate-Signature-Scheme', ['v1']],
          ['X-Restate-Jwt-V1', validJwt],
        ]),
      ),
    ).toEqual({ scheme: 'v1', jwt: validJwt })
    expect(extractRestateAuthHeaders(new Map())).toBeNull()
  })

  it('authenticates Restate JWT on agents-controllers before touching Kubernetes and unsuspends valid Jobs', async () => {
    const { publicKeyV1, privateKey } = generateRestateIdentityKeyPair()
    const fixture = makeDurableFixture()
    const kube = {
      get: vi.fn(async (kind: string) => {
        if (kind === RESOURCE_MAP.AgentRun) return fixture.run
        if (kind === 'job') return fixture.job
        if (kind === RESOURCE_MAP.PersistentVolumeClaim) return fixture.pvc
        return null
      }),
      patch: vi.fn(async () => ({})),
    }

    const controllerHandler = createExecutionControllerHandler({
      kube,
      namespaces: ['agents'],
      verifyAuth: createRestateJwtVerifier([publicKeyV1]),
    })

    // Unsigned request is rejected before Kubernetes is touched.
    const unauth = await controllerHandler(
      new Request(`http://agents-controllers-execution:8093${DURABLE_EXECUTION_RECONCILE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          namespace: 'agents',
          name: 'durable-run',
          uid: fixture.uid,
          invocationId: fixture.invocationId,
        }),
      }),
    )
    expect(unauth.status).toBe(401)
    expect(kube.get).not.toHaveBeenCalled()
    expect(kube.patch).not.toHaveBeenCalled()

    // Method, path, readiness, oversized body, and invalid payload checks.
    expect(
      (await controllerHandler(new Request('http://agents-controllers-execution:8093/health/readiness'))).status,
    ).toBe(200)
    expect((await controllerHandler(new Request('http://agents-controllers-execution:8093/unknown'))).status).toBe(404)
    expect(
      (
        await controllerHandler(
          new Request(`http://agents-controllers-execution:8093${DURABLE_EXECUTION_RECONCILE_PATH}`, { method: 'GET' }),
        )
      ).status,
    ).toBe(405)

    const validJwt = await signRestateJwt(privateKey)
    const tooLarge = await controllerHandler(
      new Request(`http://agents-controllers-execution:8093${DURABLE_EXECUTION_RECONCILE_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [RESTATE_SIGNATURE_SCHEME_HEADER]: 'v1',
          [RESTATE_JWT_V1_HEADER]: validJwt,
        },
        body: 'x'.repeat(5_000),
      }),
    )
    expect(tooLarge.status).toBe(413)

    // Remote reconciler -> controller handler end-to-end signed flow.
    const remoteReconcile = createRemoteExecutionReconciler(
      `http://agents-controllers-execution.agents.svc.cluster.local:8093${DURABLE_EXECUTION_RECONCILE_PATH}`,
      ((input: RequestInfo | URL, init?: RequestInit) => controllerHandler(new Request(input, init))) as typeof fetch,
    )
    const decision = await remoteReconcile(
      { namespace: 'agents', name: 'durable-run', uid: fixture.uid },
      fixture.invocationId,
      { scheme: 'v1', jwt: validJwt },
    )
    expect(decision).toEqual({ outcome: 'wait', delayMs: 5000 })
    expect(kube.patch).toHaveBeenCalledWith('job', 'durable-run-job', 'agents', {
      metadata: {
        uid: 'job-uid-1',
        resourceVersion: '10',
        annotations: { [DISPATCHED_BY]: fixture.invocationId },
      },
      spec: { suspend: false },
    })

    // Missing auth headers fail before calling controller; 400 becomes TerminalError; 401/503 stay retryable.
    await expect(
      remoteReconcile({ namespace: 'agents', name: 'durable-run', uid: fixture.uid }, fixture.invocationId, null),
    ).rejects.toThrow('Missing signed Restate attempt headers')

    const terminalReconcile = createRemoteExecutionReconciler(
      `http://agents-controllers-execution.agents.svc.cluster.local:8093${DURABLE_EXECUTION_RECONCILE_PATH}`,
      (async () => new Response(JSON.stringify({ error: 'bad payload' }), { status: 400 })) as unknown as typeof fetch,
    )
    await expect(
      terminalReconcile({ namespace: 'agents', name: 'durable-run', uid: fixture.uid }, fixture.invocationId, {
        scheme: 'v1',
        jwt: validJwt,
      }),
    ).rejects.toBeInstanceOf(restate.TerminalError)

    const retryableReconcile = createRemoteExecutionReconciler(
      `http://agents-controllers-execution.agents.svc.cluster.local:8093${DURABLE_EXECUTION_RECONCILE_PATH}`,
      (async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch,
    )
    const err = await retryableReconcile(
      { namespace: 'agents', name: 'durable-run', uid: fixture.uid },
      fixture.invocationId,
      { scheme: 'v1', jwt: validJwt },
    ).catch((error) => error)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(restate.TerminalError)
  })
})
