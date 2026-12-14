import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vitest'

import { PSTACK_SKILLS_PATH } from './pstack'
import { AGENT_RUNNER_SCHEMA_VERSION } from './spec'

const image = () => readFileSync(new URL('../../../../nix/images/agents.nix', import.meta.url), 'utf8')
const tools = () => readFileSync(new URL('../../../../nix/images/agentrun-tools.nix', import.meta.url), 'utf8')
const acceptance = () => readFileSync(new URL('../../scripts/runner-acceptance.sh', import.meta.url), 'utf8')
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const execFileAsync = promisify(execFile)

describe('Agents Codex runner image layout', () => {
  it('builds the production runner with the complete Nix toolchain', () => {
    const content = image()
    expect(content).toContain('runnerTools.contents ++ [')
    expect(content).toContain('antigravityCli = import ./antigravity-cli.nix')
    expect(content).toContain('AGY_CLI_DISABLE_AUTO_UPDATE=true')
    expect(content).toContain('agentsShellInterpreterCompat')
    expect(content).toContain('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1')
    expect(content).toContain('runner-acceptance.sh')
    expect(tools()).toContain('rustc cargo rustfmt clippy')
    expect(tools()).toContain('autoPatchelfHook')
    expect(tools()).toContain('doInstallCheck = true')
  })

  it('packages the memory bridge under the controller-projected executable path', () => {
    const content = image()
    expect(content).toContain('bun build services/agents/scripts/codex/memory-mcp-bridge.ts --target bun')
    expect(content).toContain('$out/usr/local/bin/agents-memory-mcp-bridge')
    expect(content).toContain('/app/services/agents/scripts/codex/memory-mcp-bridge.js')
  })

  it('packages the deployment MCP bridge under the controller-projected executable path and bundles cleanly', async () => {
    const content = image()
    expect(content).toContain('"services/agents/src/deployment-mcp/bridge.ts"')
    expect(content).toContain('"services/agents/src/deployment-mcp/config.ts"')
    expect(content).toContain('bun build services/agents/scripts/codex/deployment-mcp-bridge.ts --target bun')
    expect(content).toContain('$out/usr/local/bin/deployment-mcp-bridge')
    expect(content).toContain('/app/services/agents/scripts/codex/deployment-mcp-bridge.js')

    const outDir = await mkdtemp(join(tmpdir(), 'agents-deployment-bridge-bundle-'))
    const outfile = join(outDir, 'deployment-mcp-bridge.js')
    try {
      await execFileAsync(
        'bun',
        ['build', 'services/agents/scripts/codex/deployment-mcp-bridge.ts', '--target', 'bun', '--outfile', outfile],
        { cwd: repoRoot },
      )
      const bundle = await readFile(outfile, 'utf8')
      expect(bundle).toContain('agents-deployment-mcp-bridge')
      expect(bundle).not.toMatch(/from ["']\.\.\/\.\.\/src\/deployment-mcp\//)
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('provides Python wheel runtime libraries and the standard tool PATH in the Codex OCI config', () => {
    const content = image()
    expect(content).toContain('runtimePathPrefix = [ "/usr/local/bin" ];')
    expect(content).toContain('runnerInterpreterCompat')
    expect(content).toContain('pkgs.stdenv.cc.bintools.dynamicLinker')
    expect(content).toContain('LD_LIBRARY_PATH=${lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib pkgs.zlib ]}')
    expect(acceptance()).toContain('python3 uv ruff git gh jq rg')
    expect(acceptance()).toContain("CDLL('libstdc++.so.6')")
    expect(acceptance()).toContain("CDLL('libz.so.1')")
    expect(tools()).toContain('ripgrep ruff buf')
  })

  it('dispatches default Bayn research uv invocations to the baked Nix environment without network sync', async () => {
    const { stdout } = await execFileAsync('bash', [join(repoRoot, 'nix/images/agentrun-bayn-uv.test.sh')], {
      cwd: repoRoot,
    })
    expect(stdout).toContain('PASS: agentrun-bayn-uv wrapper dispatch and fallback contract')
  })

  it('includes the pinned pstack bundle in the runner outside the mounted Codex home', () => {
    const content = image()
    const runnerContents = content.match(/runnerRuntimeContents\s*=\s*runnerTools\.contents\s*\+\+\s*\[([^\]]*)\]/)?.[1]
    const provider = readFileSync(
      new URL('../../../../argocd/applications/agents/codex-agentprovider.yaml', import.meta.url),
      'utf8',
    )

    expect(runnerContents?.trim().split(/\s+/)).toContain('pstackBundle')
    expect(runnerContents?.trim().split(/\s+/)).toContain('kubectl')
    expect(acceptance()).toContain('kubectl version --client')
    expect(content).toContain('extraContents = runnerRuntimeContents')
    expect(content).toContain(`$out${PSTACK_SKILLS_PATH}/poteto-mode/SKILL.md`)
    expect(provider).toContain("AGENTS_RUNNER_PSTACK_ENABLED: 'true'")
  })

  it('keeps the browser aligned with the landing Playwright dependency', () => {
    const landing = readFileSync(new URL('../../../../apps/landing/package.json', import.meta.url), 'utf8')
    const version = /"@playwright\/test":\s*"([^"]+)"/.exec(landing)?.[1]
    expect(version).toBeTruthy()
    expect(tools()).toContain(`playwrightVersion = "${version}"`)
    expect(tools()).toContain('chromium_headless_shell-1217')
    expect(tools()).toContain('147.0.7727.15')
  })

  it('uses the same SpiceDB version as production fixtures', () => {
    const deployment = readFileSync(
      new URL('../../../../argocd/applications/ofz/spicedb-cluster.yaml', import.meta.url),
      'utf8',
    )
    const version = /spicedb:v([^@]+)@/.exec(deployment)?.[1]
    expect(version).toBeTruthy()
    expect(tools()).toContain(`version = "${version}"`)
  })

  it('bundles a runnable CLI without runtime-resolving Effect or source TS modules', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'agents-runner-bundle-'))
    const outfile = join(outDir, 'agent-runner.js')

    try {
      const { stdout, stderr } = await execFileAsync(
        'bun',
        ['build', 'services/agents/scripts/codex/agent-runner.ts', '--target', 'bun', '--outfile', outfile],
        {
          cwd: repoRoot,
          maxBuffer: 10 * 1024 * 1024,
        },
      )

      expect(`${stderr}\n${stdout}`).toContain('agent-runner.js')

      const bundle = await readFile(outfile, 'utf8')
      expect(bundle).toContain('// services/agents/src/runner/codex-app-server.ts')
      expect(bundle).toContain('// services/agents/src/runner/pstack.ts')
      expect(bundle).toContain('// services/agents/src/runner/agy-cli.ts')
      expect(bundle).not.toMatch(/from ["']effect["']/)
      expect(bundle).not.toMatch(/require\(["']effect["']\)/)
      expect(bundle).not.toMatch(/import\(["']effect["']\)/)
      expect(bundle).not.toMatch(/from ["']\.\.\/\.\.\/src\/runner\/codex-app-server["']/)

      const specPath = join(outDir, 'spec.json')
      const options = { cwd: outDir, env: { PATH: process.env.PATH, AGENTS_RUNNER_PSTACK_ENABLED: 'invalid' } }
      await writeFile(
        specPath,
        JSON.stringify({
          schemaVersion: AGENT_RUNNER_SCHEMA_VERSION,
          provider: 'exec-smoke',
          adapter: { type: 'exec', exec: { binary: process.execPath, argsTemplate: ['-e', 'process.exit(7)'] } },
        }),
      )
      await expect(execFileAsync('bun', [outfile, specPath], options)).rejects.toMatchObject({ code: 7 })

      await writeFile(specPath, '{')
      await expect(execFileAsync('bun', [outfile, specPath], options)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('Failed to parse agent-runner spec'),
      })

      // Only the Codex adapter must validate pstack before starting.
      await writeFile(
        specPath,
        JSON.stringify({
          schemaVersion: AGENT_RUNNER_SCHEMA_VERSION,
          provider: 'pstack-smoke',
          adapter: { type: 'codex-app-server', codex: {} },
        }),
      )
      await expect(execFileAsync('bun', [outfile, specPath], options)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('AGENTS_RUNNER_PSTACK_ENABLED must be true or false'),
      })
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })
})

describe('Agents lifecycle smoke runner image', () => {
  it('runs the two bundles without workspace dependencies or a toolchain on PATH', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'agents-smoke-runner-'))
    try {
      await execFileAsync(
        'bun',
        [
          'build',
          '--target',
          'bun',
          '--outdir',
          outDir,
          'services/agents/scripts/codex/agent-runner.ts',
          'services/agents/scripts/codex/fake-app-server.ts',
        ],
        { cwd: repoRoot },
      )
      const { stdout } = await execFileAsync('bun', ['-p', 'process.execPath'])
      const bun = stdout.trim()
      const fakeServer = join(outDir, 'agents-fake-codex-app-server')
      await writeFile(fakeServer, `#!/bin/sh\nexec "${bun}" "${join(outDir, 'fake-app-server.js')}" "$@"\n`, {
        mode: 0o755,
      })

      const runPath = join(outDir, 'run.json')
      const specPath = join(outDir, 'agent-runner.json')
      const statusPath = join(outDir, 'status.json')
      const logPath = join(outDir, 'runner.log')
      const artifactPath = join(outDir, 'result.md')
      const prompt = `Write \`${artifactPath}\` and respond OK.`
      await writeFile(runPath, JSON.stringify({ implementation: { text: prompt } }))
      await writeFile(
        specPath,
        JSON.stringify({
          schemaVersion: AGENT_RUNNER_SCHEMA_VERSION,
          provider: 'smoke-runner',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath, logPath },
          providerSpec: { outputArtifacts: [{ name: 'smoke-result', path: artifactPath }] },
          adapter: {
            type: 'codex-app-server',
            codex: {
              binaryPath: fakeServer,
              model: 'agents-fake-codex-app-server',
              effort: 'low',
              sandbox: 'danger-full-access',
              approval: 'never',
              prompt,
            },
          },
        }),
      )

      await execFileAsync(bun, [join(outDir, 'agent-runner.js'), specPath], {
        cwd: outDir,
        env: { PATH: '', HOME: outDir },
        timeout: 10_000,
      })
      expect(JSON.parse(await readFile(statusPath, 'utf8'))).toMatchObject({
        status: 'succeeded',
        turnStatus: 'completed',
        artifacts: { outputArtifacts: [{ name: 'smoke-result', path: artifactPath }] },
      })
      expect(await readFile(logPath, 'utf8')).toContain('"delta":"OK\\n"')
      expect(await readFile(artifactPath, 'utf8')).toContain('startup status: ok')
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  }, 15_000)
})
