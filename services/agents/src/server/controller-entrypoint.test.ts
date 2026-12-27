import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const runEntrypoint = (entrypoint: string, overrides: Record<string, string> = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'agents-entrypoint-'))
  const preload = join(directory, 'preload.ts')
  const modules = [
    ['../runner-artifacts.ts', '{ MAX_RUNNER_ARTIFACT_BYTES: 1024 }'],
    ['./control-plane.ts', '{ startAgentsControllerServer: async () => console.log("controllers") }'],
    ['./durable-agent-run/controller-http.ts', '{ startExecutionControllerServer: () => console.log("execution") }'],
    ['./v1/steering.ts', '{ handleRunnerSteering: () => new Response() }'],
    ['../swarm/server.ts', '{ startSwarmServer: () => console.log("swarm") }'],
    ['./provider-auth/admission-webhook.ts', '{ startProviderAdmissionServer: () => console.log("admission") }'],
  ]
  try {
    writeFileSync(
      preload,
      `import { mock } from 'bun:test';\n${modules
        .map(
          ([path, exports]) =>
            `mock.module(${JSON.stringify(fileURLToPath(new URL(path!, import.meta.url)))}, () => (${exports}));`,
        )
        .join('\n')}`,
    )
    return execFileSync('bun', ['--preload', preload, fileURLToPath(new URL(entrypoint, import.meta.url))], {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        AGENTS_PROVIDER_ADMISSION_PORT: 'tcp://10.0.0.1:443',
        AGENTS_SWARM_RUNNER_PORT: '',
        AGENTS_STEERING_RUNNER_PORT: '',
        AGENTS_EXECUTION_CONTROLLER_PORT: '',
        ...overrides,
      },
    }).trim()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('controller runtime entrypoints', () => {
  it('starts controllers when Kubernetes injects the admission Service port', () => {
    expect(runEntrypoint('./controller-entrypoint.ts')).toBe('controllers')
  })

  it('starts swarm coordination with the same injected Service port', () => {
    expect(runEntrypoint('./controller-entrypoint.ts', { AGENTS_SWARM_RUNNER_PORT: '3010' })).toBe('swarm')
  })

  it('starts admission only through its dedicated entrypoint', () => {
    expect(runEntrypoint('./provider-auth/admission-entrypoint.ts', { AGENTS_PROVIDER_ADMISSION_PORT: '8443' })).toBe(
      'admission',
    )
  })
})
