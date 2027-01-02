import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '@/src/hash'
import { JevResearchPolicy } from '@/src/jev/acceptance'
import { JevCompilerDependencyReceiptV7Schema } from '@/src/jev/instruction-variant'
import {
  SetupBuilderRevisionsSchema,
  committedIncumbentSetupBuilderRevisions,
  incumbentSetupBuilderIdentityHash,
} from '@/src/jev/setups/builder-identity'
import { verifyNixReadsSingleBuilderCommitment } from '@/tools/jev/setup-builder-source'
import { strictParseOptions } from '@/src/schemas'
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

describe('compiler dependency receipt v7 and packaged build contract', () => {
  test('emits real non-empty v7 receipt, verifies packaged build contract, and resolves v61 + v60 sharing Jev engine', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'bayn-receipt-v7-'))
    try {
      const nix = readFileSync(join(repoRoot, 'nix/images/bayn.nix'), 'utf8')
      const sourceRevision = 'a'.repeat(40)
      const imageRepository = 'registry.ide-newton.ts.net/lab/bayn'
      const strategyBehaviorHash = readNixLabel(nix, 'strategyBehaviorHash')
      const strategyParameterHash = readNixLabel(nix, 'strategyParameterHash')
      const strategyName = readNixLabel(nix, 'strategyName')
      const strategyProtocolHash = readNixLabel(nix, 'strategyProtocolHash')
      const executionRiskPolicyHash = readNixLabel(nix, 'executionRiskPolicyHash')
      verifyNixReadsSingleBuilderCommitment(nix)
      const commitmentRaw: unknown = JSON.parse(
        readFileSync(join(repoRoot, 'services/bayn/src/jev/setups/builder-revisions.json'), 'utf8'),
      )
      const commitment = Schema.decodeUnknownSync(SetupBuilderRevisionsSchema, strictParseOptions)(commitmentRaw)
      const setupBuilderIdentityHash = commitment.identityHash
      const setupBuilderRevisionOpeningDirectional = commitment.revisions['xenon-opening-directional']
      const setupBuilderRevisionOpeningPair = commitment.revisions['xenon-opening-pair']
      const setupBuilderRevisionRolling = commitment.revisions['xenon-rolling']

      expect(strategyBehaviorHash).toBe(activeStrategyBehaviorHash)
      expect(strategyParameterHash).toBe(candidateJevProtocolV61Identity.parameterHash)
      expect(strategyProtocolHash).toBe(candidateJevProtocolV61Identity.protocolHash)
      expect(setupBuilderIdentityHash).toBe(incumbentSetupBuilderIdentityHash)
      expect(setupBuilderRevisionOpeningDirectional).toBe(
        committedIncumbentSetupBuilderRevisions['xenon-opening-directional'],
      )
      expect(setupBuilderRevisionOpeningPair).toBe(committedIncumbentSetupBuilderRevisions['xenon-opening-pair'])
      expect(setupBuilderRevisionRolling).toBe(committedIncumbentSetupBuilderRevisions['xenon-rolling'])

      const defines = {
        __BAYN_BUILD_SOURCE_REVISION__: JSON.stringify(sourceRevision),
        __BAYN_BUILD_IMAGE_REPOSITORY__: JSON.stringify(imageRepository),
        __BAYN_BUILD_STRATEGY_BEHAVIOR_HASH__: JSON.stringify(strategyBehaviorHash),
        __BAYN_BUILD_STRATEGY_PARAMETER_HASH__: JSON.stringify(strategyParameterHash),
        __BAYN_BUILD_STRATEGY_NAME__: JSON.stringify(strategyName),
        __BAYN_BUILD_STRATEGY_PROTOCOL_HASH__: JSON.stringify(strategyProtocolHash),
        __BAYN_BUILD_EXECUTION_RISK_POLICY_HASH__: JSON.stringify(executionRiskPolicyHash),
        __BAYN_BUILD_SETUP_BUILDER_IDENTITY_HASH__: JSON.stringify(setupBuilderIdentityHash),
        __BAYN_BUILD_SETUP_BUILDER_REVISION_OPENING_DIRECTIONAL__: JSON.stringify(
          setupBuilderRevisionOpeningDirectional,
        ),
        __BAYN_BUILD_SETUP_BUILDER_REVISION_OPENING_PAIR__: JSON.stringify(setupBuilderRevisionOpeningPair),
        __BAYN_BUILD_SETUP_BUILDER_REVISION_ROLLING__: JSON.stringify(setupBuilderRevisionRolling),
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

      // Tampering setup builder identity or per-setup revision define must fail packaged verification.
      for (const tamperedDefine of [
        { __BAYN_BUILD_SETUP_BUILDER_IDENTITY_HASH__: JSON.stringify('0'.repeat(64)) },
        { __BAYN_BUILD_SETUP_BUILDER_REVISION_ROLLING__: JSON.stringify('1'.repeat(64)) },
      ]) {
        const badBuild = await Bun.build({
          entrypoints: [join(repoRoot, 'services/bayn/src/verify-build-contract.ts')],
          target: 'node',
          external: ['tigerbeetle-node', '@platformatic/kafka'],
          define: { ...defines, ...tamperedDefine },
        })
        expect(badBuild.success).toBe(true)
        const badOut = join(outDir, 'verify-build-contract-bad.js')
        await Bun.write(badOut, new Uint8Array(await badBuild.outputs[0]!.arrayBuffer()))
        expect(() => execFileSync('node', [badOut], { cwd: repoRoot, stdio: 'pipe' })).toThrow()
      }

      // 3. Decode the real emitted v7 receipt and verify non-empty file maps, builder identity, & multi-version Jev bindings.
      const rawReceipt = JSON.parse(readFileSync(join(outDir, 'jev-compiler-dependencies.json'), 'utf8'))
      const receipt = Schema.decodeUnknownSync(JevCompilerDependencyReceiptV7Schema)(rawReceipt)
      expect(receipt.schemaVersion).toBe('bayn.jev-compiler-dependencies.v7')
      expect(receipt.sourceRevision).toBe(sourceRevision)
      expect(Object.keys(receipt.files).length).toBeGreaterThan(0)
      expect(Object.keys(receipt.controlFiles).length).toBeGreaterThan(0)
      expect(Object.keys(receipt.compilerFiles).length).toBeGreaterThan(0)
      expect(receipt.compiledReplayStrategies.length).toBeGreaterThan(6)
      expect(receipt.setupBuilderIdentity.identityHash).toBe(setupBuilderIdentityHash)

      const labels = {
        'proompteng.ai/bayn.strategy-behavior-hash': strategyBehaviorHash,
        'proompteng.ai/bayn.strategy-parameter-hash': strategyParameterHash,
        'proompteng.ai/bayn.strategy-protocol-hash': strategyProtocolHash,
        'proompteng.ai/bayn.setup-builder-identity-hash': setupBuilderIdentityHash,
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
      // Tampering setup builder identity label, file hash, builderRevision, or removing an active setup must fail.
      const { 'proompteng.ai/bayn.setup-builder-identity-hash': _omit, ...labelsWithoutBuilder } = labels
      expect(Result.isFailure(bindReplayImagePolicy(receipt, labelsWithoutBuilder, v61Policy))).toBe(true)
      expect(
        Result.isFailure(
          bindReplayImagePolicy(
            receipt,
            { ...labels, 'proompteng.ai/bayn.setup-builder-identity-hash': '0'.repeat(64) },
            v61Policy,
          ),
        ),
      ).toBe(true)
      const rollingBuilder = receipt.setupBuilderIdentity.builders['xenon-rolling']!
      const [firstRollingFile] = Object.keys(rollingBuilder.files)
      expect(firstRollingFile).toBeDefined()
      expect(
        Result.isFailure(
          bindReplayImagePolicy(
            {
              ...receipt,
              setupBuilderIdentity: {
                ...receipt.setupBuilderIdentity,
                builders: {
                  ...receipt.setupBuilderIdentity.builders,
                  'xenon-rolling': {
                    ...rollingBuilder,
                    files: { ...rollingBuilder.files, [firstRollingFile!]: '2'.repeat(64) },
                  },
                },
              },
            },
            labels,
            v61Policy,
          ),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          bindReplayImagePolicy(
            {
              ...receipt,
              setupBuilderIdentity: {
                ...receipt.setupBuilderIdentity,
                builders: {
                  ...receipt.setupBuilderIdentity.builders,
                  'xenon-rolling': { ...rollingBuilder, builderRevision: '3'.repeat(64) },
                },
              },
            },
            labels,
            v61Policy,
          ),
        ),
      ).toBe(true)
      const { 'xenon-rolling': _droppedRolling, ...incompleteBuilders } = receipt.setupBuilderIdentity.builders
      expect(
        Result.isFailure(
          bindReplayImagePolicy(
            {
              ...receipt,
              setupBuilderIdentity: {
                ...receipt.setupBuilderIdentity,
                builders: incompleteBuilders,
              },
            },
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
