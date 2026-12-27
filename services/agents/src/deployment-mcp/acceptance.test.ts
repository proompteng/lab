import { describe, expect, it } from 'vitest'

import { runDeploymentMcpAcceptance } from '../../scripts/verify-deployment-mcp-acceptance'

describe('Deployment MCP isolated end-to-end acceptance (Saigak #17223 & Agents #17232)', () => {
  it('passes all allowed and denied scenarios over real stdio bridge + HTTP gateway + bounded checks', async () => {
    const report = await runDeploymentMcpAcceptance()
    expect(report.ok).toBe(true)
    expect(report.scenarios.length).toBeGreaterThanOrEqual(8)
    for (const scenario of report.scenarios) {
      expect(scenario.passed, `${scenario.id}: ${scenario.detail}`).toBe(true)
    }
  })
})
