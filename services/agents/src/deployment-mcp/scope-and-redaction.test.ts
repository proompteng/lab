import { describe, expect, it } from 'vitest'

import {
  DEPLOYMENT_SCOPE_ANNOTATION,
  deploymentMcpUrl,
  resolveDeploymentBridgeConfig,
  resolveDeploymentGatewayConfig,
} from './config'
import { redactSensitiveText, redactStructuredValue, sanitizeLogLines } from './redact'
import { assertScopeAllowsOperation, DeploymentScopeError, parseAgentRunDeploymentScope } from './scope'

const makeRun = (
  scope?: Record<string, unknown> | string | null,
  parameters: Record<string, string> = {},
): Record<string, unknown> => ({
  apiVersion: 'agents.proompteng.ai/v1alpha1',
  kind: 'AgentRun',
  metadata: {
    name: 'agy-ultra-test1',
    namespace: 'agents',
    uid: '11111111-1111-4111-8111-111111111111',
    annotations:
      scope === undefined || scope === null
        ? {}
        : {
            [DEPLOYMENT_SCOPE_ANNOTATION]: typeof scope === 'string' ? scope : JSON.stringify(scope),
          },
  },
  spec: {
    agentRef: { name: 'agy-ultra' },
    parameters,
  },
})

describe('Deployment MCP config', () => {
  it('defaults to fail-closed read-only mutations unless both policy and env opt in', () => {
    const defaultCfg = resolveDeploymentGatewayConfig({})
    expect(defaultCfg.policy.enableMutations).toBe(false)

    const policyOnly = resolveDeploymentGatewayConfig({
      DEPLOYMENT_MCP_POLICY_JSON: JSON.stringify({ enableMutations: true, applications: [] }),
    })
    expect(policyOnly.policy.enableMutations).toBe(false)

    const envOnly = resolveDeploymentGatewayConfig({
      DEPLOYMENT_MCP_ENABLE_MUTATIONS: 'true',
    })
    expect(envOnly.policy.enableMutations).toBe(false)

    const both = resolveDeploymentGatewayConfig({
      DEPLOYMENT_MCP_ENABLE_MUTATIONS: 'true',
      DEPLOYMENT_MCP_POLICY_JSON: JSON.stringify({ enableMutations: true, applications: [] }),
    })
    expect(both.policy.enableMutations).toBe(true)
  })

  it('rejects unsafe gateway or bridge URLs', () => {
    expect(() => deploymentMcpUrl('http://evil.example.com/mcp')).toThrow()
    expect(() => deploymentMcpUrl('https://user:pass@agents.agents.svc.cluster.local/mcp')).toThrow()
    expect(() => deploymentMcpUrl('http://agents-deployment-mcp-gateway.agents.svc.cluster.local:8080/other')).toThrow()
    expect(deploymentMcpUrl('http://agents-deployment-mcp-gateway.agents.svc.cluster.local:8080/mcp').pathname).toBe(
      '/mcp',
    )
    expect(() =>
      resolveDeploymentBridgeConfig({
        AGENTS_DEPLOYMENT_MCP_TOKEN_PATH: '../secret',
      }),
    ).toThrow()
  })
})

describe('Deployment scope enforcement', () => {
  const validScope = {
    version: 1,
    approvedBy: 'oidc:greg',
    environment: 'production',
    repository: 'proompteng/lab',
    operations: ['inspect', 'sync_argo', 'app_check'],
    applications: [{ name: 'saigak', targetNamespace: 'saigak', targetRevision: 'main' }],
    sourceCommit: 'fd0af94f8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d',
    prNumber: 17223,
    expiresAt: '2026-12-14T12:00:00Z',
  }

  it('parses a valid owner-approved deployment scope and checks allowed operations', () => {
    const now = () => Date.parse('2026-12-14T06:00:00Z')
    const parsed = parseAgentRunDeploymentScope(makeRun(validScope), { now, requirePresent: true })
    expect(parsed?.approvedBy).toBe('oidc:greg')
    expect(assertScopeAllowsOperation(parsed!, 'sync_argo', 'saigak').name).toBe('saigak')
    expect(() => assertScopeAllowsOperation(parsed!, 'retry_kargo_promotion', 'saigak')).toThrow(DeploymentScopeError)
    expect(() => assertScopeAllowsOperation(parsed!, 'inspect', 'agents')).toThrow(DeploymentScopeError)
  })

  it('rejects self-granted authority attempts in AgentRun spec.parameters', () => {
    const run = makeRun(validScope, { allowArgoSync: 'true' })
    expect(() =>
      parseAgentRunDeploymentScope(run, { now: () => Date.parse('2026-12-14T06:00:00Z'), requirePresent: true }),
    ).toThrow(/may not grant or expand deployment authority/)

    const runWithParamScope = makeRun(null, { deploymentScope: JSON.stringify(validScope) })
    expect(() =>
      parseAgentRunDeploymentScope(runWithParamScope, {
        now: () => Date.parse('2026-12-14T06:00:00Z'),
        requirePresent: true,
      }),
    ).toThrow(/may not grant or expand deployment authority/)
  })

  it('fails closed on missing, malformed, service-account approved, or expired scopes', () => {
    const now = () => Date.parse('2026-12-14T13:00:00Z')
    expect(() => parseAgentRunDeploymentScope(makeRun(null), { now, requirePresent: true })).toThrow(/scope annotation/)
    expect(() => parseAgentRunDeploymentScope(makeRun('{bad json'), { now, requirePresent: true })).toThrow(
      /valid JSON/,
    )
    expect(() =>
      parseAgentRunDeploymentScope(makeRun({ ...validScope, approvedBy: 'system:serviceaccount:agents:agents-sa' }), {
        now: () => Date.parse('2026-12-14T06:00:00Z'),
      }),
    ).toThrow(/schema validation/)
    expect(() => parseAgentRunDeploymentScope(makeRun(validScope), { now, requirePresent: true })).toThrow(/expired/)
  })
})

describe('Secret and prompt redaction', () => {
  it('scrubs tokens, credentials, URLs with passwords, and PEM keys from text and logs', () => {
    const sensitive = [
      'Authorization: Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJhIn0.sig1234567890',
      'token=ghp_1234567890abcdefghijklmnop',
      'postgres://agents:supersecretpassword@agents-db.agents.svc:5432/agents',
      'key=auto_ontology_secretvalue12345678',
      '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0\n-----END PRIVATE KEY-----',
    ].join('\n')

    const redacted = redactSensitiveText(sensitive, 2000)
    expect(redacted).not.toContain('eyJhbGci')
    expect(redacted).not.toContain('ghp_123456')
    expect(redacted).not.toContain('supersecretpassword')
    expect(redacted).not.toContain('auto_ontology_secretvalue')
    expect(redacted).not.toContain('MIIBVQIBADAN')

    const lines = sanitizeLogLines(sensitive, 5, 200)
    expect(lines.join('\n')).not.toContain('supersecretpassword')
    expect(lines.join('\n')).not.toContain('ghp_123456')
  })

  it('redacts Kubernetes Secret payloads and sensitive object keys', () => {
    const scrubbed = redactStructuredValue({
      kind: 'Secret',
      metadata: { name: 'github-token', namespace: 'agents' },
      data: { token: 'c2VjcmV0' },
      stringData: { raw: 'ghp_1234567890abcdefghijklmnop' },
    }) as Record<string, unknown>
    expect(scrubbed.data).toBe('[REDACTED]')
    expect(JSON.stringify(scrubbed)).not.toContain('c2VjcmV0')
    expect(JSON.stringify(scrubbed)).not.toContain('ghp_123456')

    const nested = redactStructuredValue({
      prompt: 'raw private user prompt text',
      api_key: 'sk-12345678901234567890',
      safeField: 'healthy',
    }) as Record<string, unknown>
    expect(nested.prompt).toBe('[REDACTED]')
    expect(nested.api_key).toBe('[REDACTED]')
    expect(nested.safeField).toBe('healthy')
  })
})
