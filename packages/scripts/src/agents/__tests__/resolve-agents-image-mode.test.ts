import { describe, expect, it } from 'bun:test'

import { classifyAgentsImageMode } from '../resolve-agents-image-mode'

describe('classifyAgentsImageMode', () => {
  it('keeps test-only changes on the Ubuntu unit tier', () => {
    expect(
      classifyAgentsImageMode([
        'services/agents/src/server/health.test.ts',
        'packages/scripts/src/agents/__tests__/smoke-agents.test.ts',
      ]),
    ).toEqual({
      tier: 'unit',
      mode: 'reuse-published-image',
      needsLocalAgentsImage: false,
      runUnit: true,
      runStatic: false,
      runIntegration: false,
      imageTargets: [],
      verifyDependencyClosure: false,
      matchedPaths: [],
    })
  })

  it('uses published images for chart and smoke-harness changes', () => {
    expect(
      classifyAgentsImageMode([
        'charts/agents/templates/deployment.yaml',
        'packages/scripts/src/agents/smoke-agents.ts',
      ]),
    ).toEqual({
      tier: 'published-smoke',
      mode: 'reuse-published-image',
      needsLocalAgentsImage: false,
      runUnit: true,
      runStatic: true,
      runIntegration: true,
      imageTargets: [],
      verifyDependencyClosure: false,
      matchedPaths: [],
    })
  })

  it.each([
    '.github/workflows/agents-ci.yml',
    'packages/scripts/src/agents/resolve-published-agents-images.ts',
    'packages/scripts/src/agents/resolve-smoke-runner-image.ts',
  ])('runs the published smoke tier when %s changes', (path) => {
    expect(classifyAgentsImageMode([path])).toEqual({
      tier: 'published-smoke',
      mode: 'reuse-published-image',
      needsLocalAgentsImage: false,
      runUnit: true,
      runStatic: true,
      runIntegration: true,
      imageTargets: [],
      verifyDependencyClosure: false,
      matchedPaths: [],
    })
  })

  it.each(['scripts/agents/validate-agents.sh', 'scripts/download_crd_schema.py'])(
    'runs chart and CRD checks without Kind for verifier-only changes to %s',
    (path) => {
      expect(classifyAgentsImageMode([path])).toMatchObject({
        tier: 'static',
        runUnit: false,
        runStatic: true,
        runIntegration: false,
        imageTargets: [],
      })
      expect(classifyAgentsImageMode([path, 'scripts/agents/values-ci.yaml'])).toMatchObject({
        tier: 'published-smoke',
        runStatic: true,
        runIntegration: true,
      })
    },
  )

  it('builds only the runner image for runner implementation changes', () => {
    const result = classifyAgentsImageMode(['services/agents/scripts/codex/agent-runner.ts'])

    expect(result.tier).toBe('local-smoke')
    expect(result.imageTargets).toEqual(['runner'])
    expect(result.matchedPaths).toEqual(['services/agents/scripts/codex/agent-runner.ts'])
  })

  it.each([
    'docs/agents/ontology/agents-knowledge.json',
    'packages/scripts/src/agents/ontology-bundle-sql.ts',
    'packages/scripts/src/agents/sync-auto-ontology-bundle.ts',
    'packages/scripts/src/agents/sync-auto-ontology-bundle-core.ts',
  ])('checks the packaged catalog sync in the controller image when %s changes', (path) => {
    expect(classifyAgentsImageMode([path])).toMatchObject({
      tier: 'local-smoke',
      imageTargets: ['controller'],
      matchedPaths: [path],
    })
  })

  it.each(['nix/images/openresearch-cli.nix', 'nix/images/openresearch.json'])(
    'exercises shared agent images when %s changes',
    (path) => {
      expect(classifyAgentsImageMode([path])).toMatchObject({
        tier: 'local-smoke',
        imageTargets: ['control-plane', 'controller', 'runner', 'agents-shell'],
      })
    },
  )

  it('rebuilds the runner when its toolchain or acceptance command changes', () => {
    for (const path of [
      'nix/images/agentrun-tools.nix',
      'nix/images/agentrun-bayn-uv.sh',
      'services/bayn/research/pyproject.toml',
      'services/bayn/research/uv.lock',
      'nix/images/antigravity-cli.nix',
      'services/agents/scripts/runner-acceptance.sh',
    ]) {
      expect(classifyAgentsImageMode([path]).imageTargets).toEqual(['runner'])
    }
  })

  it('rebuilds every image that embeds shared runner sources', () => {
    for (const path of [
      'services/agents/src/agy-model.ts',
      'services/agents/src/colab-mcp/bridge.ts',
      'services/agents/src/colab-mcp/config.ts',
      'services/agents/src/deployment-mcp/bridge.ts',
      'services/agents/src/deployment-mcp/config.ts',
      'services/agents/src/linear-mcp/bridge-auth.ts',
      'services/agents/src/linear-mcp/config.ts',
      'services/agents/src/linear-mcp/contract.ts',
      'services/agents/src/server/projected-mcp-bridge.ts',
    ]) {
      expect(classifyAgentsImageMode([path]).imageTargets).toEqual(['control-plane', 'controller', 'runner'])
    }
  })

  it('builds every image that embeds the Codex workspace package', () => {
    expect(classifyAgentsImageMode(['packages/codex/src/app-server.ts']).imageTargets).toEqual([
      'control-plane',
      'controller',
      'runner',
      'agents-shell',
    ])
  })

  it('rebuilds all images that embed the shared patch helper', () => {
    expect(classifyAgentsImageMode(['services/agents/scripts/apply_patch.py']).imageTargets).toEqual([
      'control-plane',
      'controller',
      'runner',
      'agents-shell',
    ])
  })

  it('builds the service pair for control-plane dependencies', () => {
    const result = classifyAgentsImageMode([
      'packages/agent-contracts/src/control-plane-status.ts',
      'packages/otel/src/api.ts',
      'packages/temporal-bun-sdk/src/index.ts',
    ])

    expect(result.imageTargets).toEqual(['control-plane', 'controller'])
    expect(result.needsLocalAgentsImage).toBe(true)
    expect(result.runIntegration).toBe(true)
  })

  it('builds the service pair for Agents server source changes', () => {
    const result = classifyAgentsImageMode(['services/agents/src/server/agents-controller/runtime-config.ts'])

    expect(result.imageTargets).toEqual(['control-plane', 'controller'])
    expect(result.tier).toBe('local-smoke')
  })

  it('builds all runtime images for the shared Agents package manifest', () => {
    expect(classifyAgentsImageMode(['services/agents/package.json']).imageTargets).toEqual([
      'control-plane',
      'controller',
      'runner',
      'agents-shell',
    ])
  })

  it('does not turn docs or Dockerfile-only changes into image builds', () => {
    const result = classifyAgentsImageMode([
      'services/agents/README.md',
      'packages/codex/docs/worker.mdx',
      'services/agents/Dockerfile',
    ])

    expect(result.tier).toBe('unit')
    expect(result.imageTargets).toEqual([])
    expect(result.runIntegration).toBe(false)
  })

  it('merges mixed image impact in stable component order', () => {
    const result = classifyAgentsImageMode([
      'services/agents/scripts/codex/agent-runner.ts',
      'services/agents/src/server/start-runtime.ts',
      'services/agents/src/server/start-runtime.ts',
    ])

    expect(result.imageTargets).toEqual(['control-plane', 'controller', 'runner'])
    expect(result.matchedPaths).toEqual([
      'services/agents/scripts/codex/agent-runner.ts',
      'services/agents/src/server/start-runtime.ts',
    ])
  })

  it('verifies the installed Effect patch without coupling builds to unrelated patches', () => {
    const installed = classifyAgentsImageMode(['patches/effect@4.1.4.patch'])
    expect(installed.tier).toBe('local-smoke')
    expect(installed.imageTargets).toEqual(['control-plane', 'controller', 'runner', 'agents-shell'])
    expect(installed.verifyDependencyClosure).toBe(true)
    for (const path of ['patches/@effect%2Fsql-pg@4.1.4.patch', 'patches/@platformatic%2Fkafka@2.12.1.patch']) {
      const result = classifyAgentsImageMode([path])
      expect(result.runIntegration).toBe(false)
      expect(result.verifyDependencyClosure).toBe(false)
    }
  })

  it('checks cold dependency output only for selected dependency inputs', () => {
    for (const path of [
      'nix/images/agents.nix',
      'nix/images/bun-workspace-service.nix',
      'nix/images/relativize-bun-cache.sh',
      'nix/packages.nix',
      'flake.lock',
      'flake.nix',
      'services/agents/package.json',
      'packages/codex/package.json',
      'packages/otel/package.json',
    ]) {
      const result = classifyAgentsImageMode([path])
      expect(result.verifyDependencyClosure).toBe(true)
      expect(result.needsLocalAgentsImage).toBe(true)
    }
    for (const path of [
      'services/agents/src/server/health.ts',
      'services/agents/src/server/health.test.ts',
      'services/agents/README.md',
      'charts/agents/templates/deployment.yaml',
      'package.json',
      'bun.lock',
    ]) {
      expect(classifyAgentsImageMode([path]).verifyDependencyClosure).toBe(false)
    }
  })

  it('keeps shared JavaScript workspace inputs out of Agents runtime CI', () => {
    const result = classifyAgentsImageMode(['bun.lock', 'tsconfig.base.json'])

    expect(result).toMatchObject({
      tier: 'unit',
      runUnit: false,
      runStatic: false,
      runIntegration: false,
      imageTargets: [],
    })
  })

  it('builds all Agents images for shared Nix image inputs', () => {
    for (const path of [
      'flake.lock',
      'flake.nix',
      'nix/packages.nix',
      'packages/scripts/src/shared/nix-oci-deploy.ts',
    ]) {
      const result = classifyAgentsImageMode([path])
      expect(result).toMatchObject({
        tier: 'local-smoke',
        mode: 'build-local-image',
        needsLocalAgentsImage: true,
        runIntegration: true,
        imageTargets: ['control-plane', 'controller', 'runner', 'agents-shell'],
        matchedPaths: [path],
      })
    }
  })
})
