import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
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

  it('wraps PID 1 runner invocations in init for reaping and signal forwarding while bypassing it outside PID 1', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'agents-runner-launcher-'))
    const template = await readFile(join(repoRoot, 'services/agents/scripts/codex/agent-runner.sh'), 'utf8')
    const renderLauncher = async (name: string, values: Record<string, string>) => {
      let rendered = template
      for (const [token, value] of Object.entries(values)) {
        expect(rendered).toContain(token)
        rendered = rendered.replaceAll(token, value)
      }
      const target = join(outDir, name)
      await writeFile(target, rendered, { mode: 0o755 })
      return target
    }

    try {
      const outfile = join(outDir, 'agent-runner.js')
      await execFileAsync(
        'bun',
        ['build', 'services/agents/scripts/codex/agent-runner.ts', '--target', 'bun', '--outfile', outfile],
        { cwd: repoRoot, maxBuffer: 10 * 1024 * 1024 },
      )
      const bun = (await execFileAsync('bun', ['-p', 'process.execPath'])).stdout.trim()
      const bash = (await execFileAsync('bash', ['-c', 'command -v bash'])).stdout.trim()

      // Outside PID 1, the launcher execs bun directly even with an empty PATH and never calls tini.
      const sentinelTini = join(outDir, 'sentinel-tini')
      await writeFile(sentinelTini, `#!${bash}\necho unexpected-tini >&2\nexit 99\n`, { mode: 0o755 })
      const directLauncher = await renderLauncher('agent-runner-direct', {
        '#!/usr/bin/env bash': `#!${bash}`,
        '@tini@': sentinelTini,
        '@bun@': bun,
        '@entrypoint@': outfile,
      })
      const directSpec = join(outDir, 'direct.json')
      await writeFile(
        directSpec,
        JSON.stringify({
          schemaVersion: AGENT_RUNNER_SCHEMA_VERSION,
          provider: 'direct-launcher',
          adapter: { type: 'exec', exec: { binary: bun, argsTemplate: ['-e', 'process.exit(7)'] } },
        }),
      )
      await expect(
        execFileAsync(directLauncher, [directSpec], { cwd: outDir, env: { PATH: '' } }),
      ).rejects.toMatchObject({ code: 7, stderr: '' })

      // At PID 1, the launcher passes -- before bun, the entrypoint, and arbitrary caller arguments.
      const argvPath = join(outDir, 'tini-argv.json')
      const argvTini = join(outDir, 'argv-tini')
      await writeFile(
        argvTini,
        `#!/usr/bin/env python3\nimport json, pathlib, sys\npathlib.Path(${JSON.stringify(argvPath)}).write_text(json.dumps(sys.argv[1:]))\n`,
        { mode: 0o755 },
      )
      const argvLauncher = await renderLauncher('agent-runner-argv', {
        '#!/usr/bin/env bash': `#!${bash}`,
        '@tini@': argvTini,
        '@bun@': bun,
        '@entrypoint@': outfile,
      })
      await execFileAsync(
        'bash',
        ['-c', 'source "$1" && agent_runner_exec 1 --flag "arg with spaces" ""', '_', argvLauncher],
        { cwd: outDir },
      )
      expect(JSON.parse(await readFile(argvPath, 'utf8'))).toEqual([
        '--',
        bun,
        outfile,
        '--flag',
        'arg with spaces',
        '',
      ])

      if (process.platform !== 'linux') return

      // On Linux, prove real kernel orphan reparenting, zombie reaping, exit-code preservation, and SIGTERM forwarding.
      const subreaperInit = join(outDir, 'subreaper-init')
      const systemTini = await execFileAsync('bash', ['-c', 'command -v tini || true']).then((r) => r.stdout.trim())
      if (systemTini) {
        await writeFile(subreaperInit, `#!/usr/bin/env bash\nexec ${JSON.stringify(systemTini)} -s "$@"\n`, {
          mode: 0o755,
        })
      } else {
        await writeFile(
          subreaperInit,
          `#!/usr/bin/env python3
import ctypes, os, signal, subprocess, sys
ctypes.CDLL('libc.so.6').prctl(36, 1, 0, 0, 0)
args = sys.argv[1:]
if args and args[0] == '--':
    args = args[1:]
child = subprocess.Popen(args)
def forward(sig, _frame):
    try:
        os.kill(child.pid, sig)
    except ProcessLookupError:
        pass
for sig in (signal.SIGTERM, signal.SIGINT):
    signal.signal(sig, forward)
child_status = None
while child_status is None:
    try:
        pid, status = os.waitpid(-1, 0)
    except InterruptedError:
        continue
    if pid == child.pid:
        child_status = status
while True:
    try:
        pid, _ = os.waitpid(-1, os.WNOHANG)
        if pid == 0:
            break
    except ChildProcessError:
        break
sys.exit(os.WEXITSTATUS(child_status) if os.WIFEXITED(child_status) else 128 + os.WTERMSIG(child_status))
`,
          { mode: 0o755 },
        )
      }

      const initLauncher = await renderLauncher('agent-runner-init', {
        '#!/usr/bin/env bash': `#!${bash}`,
        '@tini@': subreaperInit,
        '@bun@': bun,
        '@entrypoint@': outfile,
      })
      const orphanInfo = join(outDir, 'orphan.json')
      const grandchildScript = join(outDir, 'orphan-grandchild.mjs')
      const midScript = join(outDir, 'orphan-mid.mjs')
      const childScript = join(outDir, 'orphan-child.mjs')
      await writeFile(
        grandchildScript,
        `import { renameSync, writeFileSync } from 'node:fs'
const midPid = Number(process.argv[2])
const infoPath = process.argv[3]
for (const end = Date.now() + 2000; process.ppid === midPid && Date.now() < end; ) Bun.sleepSync(10)
writeFileSync(infoPath + '.tmp', JSON.stringify({ pid: process.pid, ppid: process.ppid }))
renameSync(infoPath + '.tmp', infoPath)
`,
      )
      await writeFile(
        midScript,
        `import { spawn } from 'node:child_process'
const child = spawn(process.argv[2], [process.argv[3], String(process.pid), process.argv[4]], { stdio: 'ignore' })
if (!child.pid) process.exit(2)
child.unref()
process.exit(0)
`,
      )
      await writeFile(
        childScript,
        `import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
const [bunPath, midPath, grandPath, infoPath] = process.argv.slice(2)
const expected = Number(process.env.EXPECTED_REAPER_PID)
const mid = spawnSync(bunPath, [midPath, bunPath, grandPath, infoPath], { stdio: 'ignore' })
if (mid.status !== 0) process.exit(3)
const wait = (pred, msg) => {
  for (const end = Date.now() + 3000; Date.now() < end; ) {
    if (pred()) return
    Bun.sleepSync(15)
  }
  throw new Error(msg)
}
wait(() => existsSync(infoPath), 'orphan metadata missing')
const data = JSON.parse(readFileSync(infoPath, 'utf8'))
if (data.ppid !== expected) throw new Error('expected orphan ppid ' + expected + ', got ' + JSON.stringify(data))
wait(() => !existsSync('/proc/' + data.pid), 'orphan zombie not reaped: ' + data.pid)
process.exit(7)
`,
      )
      const reapSpec = join(outDir, 'reap.json')
      await writeFile(
        reapSpec,
        JSON.stringify({
          schemaVersion: AGENT_RUNNER_SCHEMA_VERSION,
          provider: 'reap-launcher',
          adapter: {
            type: 'exec',
            exec: { binary: bun, argsTemplate: [childScript, bun, midScript, grandchildScript, orphanInfo] },
          },
        }),
      )
      await expect(
        execFileAsync(
          'bash',
          ['-c', 'export EXPECTED_REAPER_PID=$$; source "$1" && agent_runner_exec 1 "$2"', '_', initLauncher, reapSpec],
          { cwd: outDir, timeout: 10_000 },
        ),
      ).rejects.toMatchObject({ code: 7 })

      // Forward SIGTERM through init to agy-cli runner, clean up child process, persist cancelled status, and exit 143.
      const runPath = join(outDir, 'agy-run.json')
      const statusPath = join(outDir, 'agy-status.json')
      const pidPath = join(outDir, 'agy.pid')
      const fakeAgy = join(outDir, 'fake-agy')
      await writeFile(runPath, '{}')
      await writeFile(
        fakeAgy,
        `#!${bun}
import { writeFileSync } from 'node:fs'
process.on('SIGTERM', () => {})
writeFileSync(${JSON.stringify(pidPath)}, String(process.pid))
process.stdout.write('{"event":"init","conversation_id":"agy-init-signal"}\\n')
setInterval(() => {}, 1000)
`,
        { mode: 0o755 },
      )
      const agySpec = join(outDir, 'agy-spec.json')
      await writeFile(
        agySpec,
        JSON.stringify({
          schemaVersion: AGENT_RUNNER_SCHEMA_VERSION,
          provider: 'google',
          payloads: { eventFilePath: runPath },
          artifacts: { statusPath },
          adapter: { type: 'agy-cli', agy: { binaryPath: fakeAgy, prompt: 'wait for termination' } },
        }),
      )
      const initProc = spawn('bash', ['-c', 'source "$1" && agent_runner_exec 1 "$2"', '_', initLauncher, agySpec], {
        cwd: outDir,
        env: { HOME: outDir, PATH: process.env.PATH },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const closed = once(initProc, 'close')
      const started = Promise.withResolvers<void>()
      let stdout = ''
      let stderr = ''
      initProc.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString()
        if (stdout.includes('"phase":"first_turn_started"')) started.resolve()
      })
      initProc.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString()
      })
      try {
        await Promise.race([started.promise, closed, delay(4_000, undefined, { ref: false })])
        expect(stdout, stderr).toContain('"phase":"first_turn_started"')
        const agyPid = Number(await readFile(pidPath, 'utf8'))
        expect(initProc.kill('SIGTERM')).toBe(true)
        expect(await closed).toEqual([143, null])
        expect(JSON.parse(await readFile(statusPath, 'utf8'))).toMatchObject({
          adapter: 'agy-cli',
          status: 'cancelled',
          exitCode: 130,
          signal: 'SIGKILL',
        })
        expect(existsSync(`/proc/${agyPid}`)).toBe(false)
      } finally {
        if (initProc.exitCode === null && initProc.signalCode === null) initProc.kill('SIGKILL')
        await closed
      }
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  }, 20_000)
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
