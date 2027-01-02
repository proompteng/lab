import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import { JevResearchPolicy } from '@/src/jev/acceptance'
import { JevCompilerDependencyReceiptV6Schema } from '@/src/jev/instruction-variant'
import {
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV60OrderFlowIdentity,
  candidateJevProtocolV61Document,
  candidateJevProtocolV61Identity,
} from '@/src/jev/protocol'
import {
  activeStrategyBehaviorHash,
  isServingEligibleJevProtocolHash,
  loadActiveStrategyProtocol,
  loadSharedJevProtocol,
} from '@/src/strategy'
import { bindReplayImagePolicy } from '@/src/system-assessment/replay-image'
import { makeResearchStrategyBinding, ResearchStrategyEngine } from '@/src/system-assessment/strategy-binding'

const repoRoot = resolve(import.meta.dir, '../../../..')

const readNixLabel = (nix: string, name: string): string => {
  const matches = [...nix.matchAll(new RegExp(`^  ${name} = "([^"]+)";`, 'gm'))]
  if (matches.length !== 1 || matches[0]?.[1] === undefined) {
    throw new Error(`Expected unique ${name} in nix/images/bayn.nix`)
  }
  return matches[0][1]
}

describe('compiler dependency receipt v6 and packaged build contract', () => {
  test('emits real non-empty v6 receipt, verifies packaged build contract, and resolves v61 + v60 sharing Jev engine', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'bayn-receipt-v6-'))
    try {
      const nix = readFileSync(join(repoRoot, 'nix/images/bayn.nix'), 'utf8')
      const sourceRevision = 'a'.repeat(40)
      const imageRepository = 'registry.ide-newton.ts.net/lab/bayn'
      const strategyBehaviorHash = readNixLabel(nix, 'strategyBehaviorHash')
      const strategyParameterHash = readNixLabel(nix, 'strategyParameterHash')
      const strategyName = readNixLabel(nix, 'strategyName')
      const strategyProtocolHash = readNixLabel(nix, 'strategyProtocolHash')
      const executionRiskPolicyHash = readNixLabel(nix, 'executionRiskPolicyHash')

      expect(strategyBehaviorHash).toBe(activeStrategyBehaviorHash)
      expect(strategyParameterHash).toBe(candidateJevProtocolV61Identity.parameterHash)
      expect(strategyProtocolHash).toBe(candidateJevProtocolV61Identity.protocolHash)

      const defines = {
        __BAYN_BUILD_SOURCE_REVISION__: JSON.stringify(sourceRevision),
        __BAYN_BUILD_IMAGE_REPOSITORY__: JSON.stringify(imageRepository),
        __BAYN_BUILD_STRATEGY_BEHAVIOR_HASH__: JSON.stringify(strategyBehaviorHash),
        __BAYN_BUILD_STRATEGY_PARAMETER_HASH__: JSON.stringify(strategyParameterHash),
        __BAYN_BUILD_STRATEGY_NAME__: JSON.stringify(strategyName),
        __BAYN_BUILD_STRATEGY_PROTOCOL_HASH__: JSON.stringify(strategyProtocolHash),
        __BAYN_BUILD_EXECUTION_RISK_POLICY_HASH__: JSON.stringify(executionRiskPolicyHash),
      }
      const defineArgs = Object.entries(defines).flatMap(([key, value]) => ['--define', `${key}=${value}`])

      // 1. Run actual compiler receipt generator into temp directory outside repo.
      const backtestOut = join(outDir, 'backtest-command.js')
      execFileSync(
        process.execPath,
        [
          join(repoRoot, 'services/bayn/tools/jev/record-jev-compiler-dependencies.ts'),
          '--output',
          backtestOut,
          '--source',
          sourceRevision,
          ...defineArgs,
        ],
        { cwd: repoRoot, stdio: 'pipe' },
      )

      // 2. Build and execute the packaged verify-build-contract binary under node with exact nix defines.
      const verifierBuild = await Bun.build({
        entrypoints: [join(repoRoot, 'services/bayn/src/verify-build-contract.ts')],
        target: 'node',
        external: ['tigerbeetle-node', '@platformatic/kafka'],
        define: defines,
      })
      expect(verifierBuild.success).toBe(true)
      const verifierOut = join(outDir, 'verify-build-contract.js')
      await Bun.write(verifierOut, new Uint8Array(await verifierBuild.outputs[0]!.arrayBuffer()))
      execFileSync('node', [verifierOut], { cwd: repoRoot, stdio: 'pipe' })

      // 3. Decode the real emitted v6 receipt and verify non-empty file maps & multi-version Jev bindings.
      const rawReceipt = JSON.parse(readFileSync(join(outDir, 'jev-compiler-dependencies.json'), 'utf8'))
      const receipt = Schema.decodeUnknownSync(JevCompilerDependencyReceiptV6Schema)(rawReceipt)
      expect(receipt.schemaVersion).toBe('bayn.jev-compiler-dependencies.v6')
      expect(receipt.sourceRevision).toBe(sourceRevision)
      expect(Object.keys(receipt.files).length).toBeGreaterThan(0)
      expect(Object.keys(receipt.controlFiles).length).toBeGreaterThan(0)
      expect(Object.keys(receipt.compilerFiles).length).toBeGreaterThan(0)
      expect(receipt.compiledReplayStrategies.length).toBeGreaterThan(6)

      const labels = {
        'proompteng.ai/bayn.strategy-behavior-hash': strategyBehaviorHash,
        'proompteng.ai/bayn.strategy-parameter-hash': strategyParameterHash,
        'proompteng.ai/bayn.strategy-protocol-hash': strategyProtocolHash,
      }

      const v61Binding = Result.getOrThrow(
        makeResearchStrategyBinding({
          engine: ResearchStrategyEngine.Jev,
          parameters: Result.getOrThrow(loadActiveStrategyProtocol()),
        }),
      )
      const v60Binding = Result.getOrThrow(
        makeResearchStrategyBinding({
          engine: ResearchStrategyEngine.Jev,
          parameters: candidateJevProtocolV60OrderFlowDocument,
        }),
      )
      const v50Binding = Result.getOrThrow(
        makeResearchStrategyBinding({
          engine: ResearchStrategyEngine.Jev,
          parameters: Result.getOrThrow(loadSharedJevProtocol()),
        }),
      )
      expect(Result.getOrThrow(canonicalHashV1Result(receipt.applicationStrategyBinding))).toBe(
        Result.getOrThrow(canonicalHashV1Result(v61Binding)),
      )

      // Both v61 and v60 order-flow (and v50) resolve cleanly sharing ResearchStrategyEngine.Jev,
      // while only v61 is eligible for serving.
      for (const binding of [v61Binding, v60Binding, v50Binding]) {
        const bound = bindReplayImagePolicy(receipt, labels, {
          policy: JevResearchPolicy.Candidate,
          sourceRevision,
          imageDigest: `sha256:${'b'.repeat(64)}`,
          strategyHash: binding.strategy.behaviorHash,
          parametersHash: binding.strategy.parameterHash,
          protocolHash: binding.protocolHash,
          strategyBinding: binding,
        })
        expect(Result.isSuccess(bound)).toBe(true)
      }
      expect(isServingEligibleJevProtocolHash(v61Binding.protocolHash)).toBe(true)
      expect(isServingEligibleJevProtocolHash(v60Binding.protocolHash)).toBe(false)
      expect(v60Binding.protocolHash).toBe(candidateJevProtocolV60OrderFlowIdentity.protocolHash)
      expect(v61Binding.protocolHash).toBe(candidateJevProtocolV61Identity.protocolHash)
      expect(v61Binding.parameters.schemaVersion).toBe(candidateJevProtocolV61Document.schemaVersion)

      // Tamper checks: empty file maps, duplicate identities, wrong labels, or missing root must fail.
      const v61Policy = {
        policy: JevResearchPolicy.Candidate as const,
        sourceRevision,
        imageDigest: `sha256:${'b'.repeat(64)}`,
        strategyHash: v61Binding.strategy.behaviorHash,
        parametersHash: v61Binding.strategy.parameterHash,
        protocolHash: v61Binding.protocolHash,
        strategyBinding: v61Binding,
      }
      expect(Result.isFailure(bindReplayImagePolicy({ ...receipt, files: {} }, labels, v61Policy))).toBe(true)
      expect(
        Result.isFailure(
          bindReplayImagePolicy(
            { ...receipt, compiledReplayStrategies: [...receipt.compiledReplayStrategies, v60Binding] },
            labels,
            v61Policy,
          ),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          bindReplayImagePolicy(
            receipt,
            { ...labels, 'proompteng.ai/bayn.strategy-protocol-hash': v60Binding.protocolHash },
            v61Policy,
          ),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          bindReplayImagePolicy(
            { ...receipt, compiledReplayStrategies: receipt.compiledReplayStrategies.slice(1) },
            labels,
            v61Policy,
          ),
        ),
      ).toBe(true)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  }, 60_000)
})
