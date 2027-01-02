import { describe, expect, test } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Result } from 'effect'

import { candidateJevProtocolV61Identity } from '@/src/jev/protocol'
import {
  SetupBuilderCommitmentSchema,
  SetupBuilderRevisionsSchema,
  verifySetupBuilderIdentityManifest,
} from '@/src/jev/setups/builder-identity'
import { openingDirectionalSetup, openingPairSetup, rollingSetup } from '@/src/jev/setups/incumbent'
import { openingRangeBreakoutSetup } from '@/src/jev/setups/opening-range-breakout/registration'
import { strictParseOptions } from '@/src/schemas'
import {
  ALL_SETUP_BUILDER_TARGETS,
  OPENING_RANGE_BREAKOUT_COMMITMENT_PATH,
  OPENING_RANGE_BREAKOUT_SETUP_ID_KEY,
  RESEARCH_SETUP_BUILDER_TARGETS,
  SETUP_BUILDER_COMMITMENT_PATH,
  SETUP_BUILDER_NIX_PATH,
  deriveIncumbentSetupBuilderIdentity,
  deriveSetupBuilderIdentityForTarget,
  formatIncumbentSetupBuilderRevisionsJson,
  formatSetupBuilderRevisionsJson,
  verifyAllSetupBuilderCommitments,
  verifyIncumbentSetupBuilderCommitments,
  writeIncumbentSetupBuilderCommitments,
  writeSetupBuilderCommitments,
} from '@/tools/jev/setup-builder-source'
import { Schema } from 'effect'

const repoRoot = resolve(import.meta.dir, '../../../..')

const copyRelFile = (sourceRoot: string, destRoot: string, relPath: string): void => {
  const dest = join(destRoot, relPath)
  mkdirSync(dirname(dest), { recursive: true })
  cpSync(join(sourceRoot, relPath), dest)
}

const makeIsolatedRepoCopy = (filePaths: readonly string[]): string => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'bayn-builder-integrity-'))
  for (const relPath of filePaths) {
    copyRelFile(repoRoot, tempRoot, relPath)
  }
  for (const target of ALL_SETUP_BUILDER_TARGETS) {
    copyRelFile(repoRoot, tempRoot, target.commitmentPath)
  }
  copyRelFile(repoRoot, tempRoot, SETUP_BUILDER_NIX_PATH)
  return tempRoot
}

const collectAllClosureFiles = (): readonly string[] => {
  const closureFiles = new Set<string>()
  for (const target of ALL_SETUP_BUILDER_TARGETS) {
    const manifest = deriveSetupBuilderIdentityForTarget(repoRoot, target)
    for (const builder of Object.values(manifest.builders)) {
      for (const file of Object.keys(builder.files)) closureFiles.add(file)
    }
  }
  return [...closureFiles]
}

describe('setup builder source integrity', () => {
  test('commits exact derived source identities for active incumbent setups without altering v61 policy hashes', () => {
    const { manifest, revisions } = verifyIncumbentSetupBuilderCommitments(repoRoot)
    const directional = manifest.builders['xenon-opening-directional']!
    const pair = manifest.builders['xenon-opening-pair']!
    const rolling = manifest.builders['xenon-rolling']!

    expect(new Set([directional.builderRevision, pair.builderRevision, rolling.builderRevision]).size).toBe(3)
    expect(revisions.revisions).toEqual({
      'xenon-opening-directional': directional.builderRevision,
      'xenon-opening-pair': pair.builderRevision,
      'xenon-rolling': rolling.builderRevision,
    })

    // Builder revisions must reflect actual source code, never the retained static policy-contract markers.
    expect(directional.builderRevision).not.toBe(openingDirectionalSetup.ref.behaviorHash)
    expect(pair.builderRevision).not.toBe(openingPairSetup.ref.behaviorHash)
    expect(rolling.builderRevision).not.toBe(rollingSetup.ref.behaviorHash)

    // Active v61 sealed identity stays unchanged.
    expect(candidateJevProtocolV61Identity.behaviorHash).toBe(
      '5391a8924c304f3efe9f8dde23cc434519dca848239d11a416bb18c86bbade43',
    )
    expect(candidateJevProtocolV61Identity.parameterHash).toBe(
      '737305a19b3943ef6e19dbebeadd474fa17f64855dc2beaf33eedace449da5a3',
    )
    expect(candidateJevProtocolV61Identity.protocolHash).toBe(
      '24e173bff0adce949b41a4603b266055395c6685fc8a60548d2aa53c538d366e',
    )

    // Inactive research setups and unrelated runtime modules must stay outside incumbent builder closures.
    for (const builder of [directional, pair, rolling]) {
      const files = Object.keys(builder.files)
      expect(files.some((file) => file.includes('opening-range-breakout'))).toBe(false)
      expect(files.includes('services/bayn/src/http.ts')).toBe(false)
      expect(files.includes('services/bayn/src/system-assessment/strategy-binding.ts')).toBe(false)
      expect(files.includes(SETUP_BUILDER_COMMITMENT_PATH)).toBe(false)
    }
  })

  test('detects builder source changes without identity update and scopes opening-only changes away from rolling', () => {
    const baseline = deriveIncumbentSetupBuilderIdentity(repoRoot)
    const closureFiles = new Set<string>()
    for (const builder of Object.values(baseline.builders)) {
      for (const file of Object.keys(builder.files)) closureFiles.add(file)
    }
    const tempRoot = makeIsolatedRepoCopy([...closureFiles])
    try {
      expect(verifyIncumbentSetupBuilderCommitments(tempRoot).manifest.identityHash).toBe(baseline.identityHash)

      // Opening-only builder edit invalidates opening setups but leaves rolling untouched.
      const openingPrecommitPath = join(tempRoot, 'services/bayn/src/jev/opening-precommit.ts')
      const originalOpeningPrecommit = readFileSync(openingPrecommitPath, 'utf8')
      writeFileSync(openingPrecommitPath, `${originalOpeningPrecommit}\n// builder change probe\n`)
      const afterOpeningEdit = deriveIncumbentSetupBuilderIdentity(tempRoot)
      expect(afterOpeningEdit.builders['xenon-opening-directional']!.builderRevision).not.toBe(
        baseline.builders['xenon-opening-directional']!.builderRevision,
      )
      expect(afterOpeningEdit.builders['xenon-opening-pair']!.builderRevision).not.toBe(
        baseline.builders['xenon-opening-pair']!.builderRevision,
      )
      expect(afterOpeningEdit.builders['xenon-rolling']!.builderRevision).toBe(
        baseline.builders['xenon-rolling']!.builderRevision,
      )
      expect(() => verifyIncumbentSetupBuilderCommitments(tempRoot)).toThrow()

      // Restore opening-precommit and edit shared builder files one by one.
      writeFileSync(openingPrecommitPath, originalOpeningPrecommit)
      for (const relTarget of [
        'services/bayn/src/jev/xenon-signals.ts',
        'services/bayn/src/jev/setup-binding.ts',
        'services/bayn/src/jev/setups/incumbent-policy.ts',
      ]) {
        const targetPath = join(tempRoot, relTarget)
        const original = readFileSync(targetPath, 'utf8')
        writeFileSync(targetPath, `${original}\n// shared builder change probe\n`)
        expect(() => verifyIncumbentSetupBuilderCommitments(tempRoot)).toThrow()
        const drifted = deriveIncumbentSetupBuilderIdentity(tempRoot)
        expect(drifted.identityHash).not.toBe(baseline.identityHash)
        writeFileSync(targetPath, original)
      }
      expect(verifyIncumbentSetupBuilderCommitments(tempRoot).manifest.identityHash).toBe(baseline.identityHash)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('ignores unrelated source edits and inactive opening-range-breakout setup edits', () => {
    const baseline = deriveIncumbentSetupBuilderIdentity(repoRoot)
    const closureFiles = new Set<string>()
    for (const builder of Object.values(baseline.builders)) {
      for (const file of Object.keys(builder.files)) closureFiles.add(file)
    }
    const unrelatedFiles = [
      'services/bayn/src/http.ts',
      'services/bayn/README.md',
      'services/bayn/src/jev/serving-policy.test.ts',
      'services/bayn/src/system-assessment/strategy-binding.ts',
      'services/bayn/src/jev/setups/opening-range-breakout/breakout.ts',
      'services/bayn/src/jev/setups/opening-range-breakout/jev-rules.ts',
      'services/bayn/src/jev/setups/opening-range-breakout/registration.ts',
    ]
    const tempRoot = makeIsolatedRepoCopy([...closureFiles, ...unrelatedFiles])
    try {
      for (const relPath of unrelatedFiles) {
        const fullPath = join(tempRoot, relPath)
        writeFileSync(fullPath, `${readFileSync(fullPath, 'utf8')}\n// unrelated edit probe\n`)
      }
      const afterUnrelated = verifyIncumbentSetupBuilderCommitments(tempRoot)
      expect(afterUnrelated.manifest.identityHash).toBe(baseline.identityHash)
      expect(afterUnrelated.manifest.builders['xenon-opening-directional']!.builderRevision).toBe(
        baseline.builders['xenon-opening-directional']!.builderRevision,
      )
      expect(afterUnrelated.manifest.builders['xenon-opening-pair']!.builderRevision).toBe(
        baseline.builders['xenon-opening-pair']!.builderRevision,
      )
      expect(afterUnrelated.manifest.builders['xenon-rolling']!.builderRevision).toBe(
        baseline.builders['xenon-rolling']!.builderRevision,
      )
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('rejects label-only forgery in builder-revisions.json, nix/images/bayn.nix, or manifest', () => {
    const baseline = deriveIncumbentSetupBuilderIdentity(repoRoot)
    const closureFiles = new Set<string>()
    for (const builder of Object.values(baseline.builders)) {
      for (const file of Object.keys(builder.files)) closureFiles.add(file)
    }
    const tempRoot = makeIsolatedRepoCopy([...closureFiles])
    try {
      // Forge only builder-revisions.json revisions.
      const revisionsPath = join(tempRoot, SETUP_BUILDER_COMMITMENT_PATH)
      const originalRevisions = readFileSync(revisionsPath, 'utf8')
      const forgedJson = formatIncumbentSetupBuilderRevisionsJson({
        ...baseline,
        builders: {
          ...baseline.builders,
          'xenon-rolling': {
            ...baseline.builders['xenon-rolling']!,
            builderRevision: 'f'.repeat(64),
          },
        },
      })
      writeFileSync(revisionsPath, forgedJson)
      expect(() => verifyIncumbentSetupBuilderCommitments(tempRoot)).toThrow()

      // Forge only identityHash inside builder-revisions.json (must fail schema check).
      const parsedRevisions = JSON.parse(originalRevisions) as Record<string, unknown>
      expect(() =>
        Schema.decodeUnknownSync(
          SetupBuilderRevisionsSchema,
          strictParseOptions,
        )({
          ...parsedRevisions,
          identityHash: 'e'.repeat(64),
        }),
      ).toThrow()
      writeFileSync(revisionsPath, originalRevisions)

      // Replacing Nix single-source read with a hardcoded 64-hex pin must fail closed.
      const nixPath = join(tempRoot, SETUP_BUILDER_NIX_PATH)
      const originalNix = readFileSync(nixPath, 'utf8')
      writeFileSync(
        nixPath,
        originalNix.replace(
          'setupBuilderIdentityHash = setupBuilderCommitment.identityHash;',
          `setupBuilderIdentityHash = "${baseline.identityHash}";`,
        ),
      )
      expect(() => verifyIncumbentSetupBuilderCommitments(tempRoot)).toThrow()
      writeFileSync(nixPath, originalNix)

      // Forge builderRevision / identityHash inside a manifest without matching file hashes.
      expect(
        Result.isFailure(
          verifySetupBuilderIdentityManifest({
            ...baseline,
            identityHash: 'd'.repeat(64),
          }),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          verifySetupBuilderIdentityManifest({
            ...baseline,
            builders: {
              ...baseline.builders,
              'xenon-rolling': {
                ...baseline.builders['xenon-rolling']!,
                builderRevision: 'c'.repeat(64),
              },
            },
          }),
        ),
      ).toBe(true)
      expect(
        Result.isFailure(
          verifySetupBuilderIdentityManifest(
            {
              ...baseline,
              builders: {
                'xenon-rolling': baseline.builders['xenon-rolling']!,
              },
            },
            ['xenon-opening-directional', 'xenon-opening-pair', 'xenon-rolling'],
          ),
        ),
      ).toBe(true)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('writeIncumbentSetupBuilderCommitments updates only the single JSON commitment deterministically', () => {
    const baseline = deriveIncumbentSetupBuilderIdentity(repoRoot)
    const closureFiles = new Set<string>()
    for (const builder of Object.values(baseline.builders)) {
      for (const file of Object.keys(builder.files)) closureFiles.add(file)
    }
    const tempRoot = makeIsolatedRepoCopy([...closureFiles])
    try {
      const nixPath = join(tempRoot, SETUP_BUILDER_NIX_PATH)
      const revisionsPath = join(tempRoot, SETUP_BUILDER_COMMITMENT_PATH)
      const originalNix = readFileSync(nixPath, 'utf8')
      const targetPath = join(tempRoot, 'services/bayn/src/jev/xenon-signals.ts')
      writeFileSync(targetPath, `${readFileSync(targetPath, 'utf8')}\n// deterministic regeneration probe\n`)

      expect(() => verifyIncumbentSetupBuilderCommitments(tempRoot)).toThrow()
      const first = writeIncumbentSetupBuilderCommitments(tempRoot)
      const firstJson = readFileSync(revisionsPath, 'utf8')
      const second = writeIncumbentSetupBuilderCommitments(tempRoot)
      const secondJson = readFileSync(revisionsPath, 'utf8')

      expect(first.manifest.identityHash).not.toBe(baseline.identityHash)
      expect(second.manifest.identityHash).toBe(first.manifest.identityHash)
      expect(secondJson).toBe(firstJson)
      expect(readFileSync(nixPath, 'utf8')).toBe(originalNix)
      expect(verifyIncumbentSetupBuilderCommitments(tempRoot).manifest.identityHash).toBe(first.manifest.identityHash)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('verifies ORB research setup commitment separately and isolates research edits from incumbent identity', () => {
    const allBaseline = verifyAllSetupBuilderCommitments(repoRoot)
    const orbEntry = allBaseline.research.find(
      (entry) => entry.target.commitmentPath === OPENING_RANGE_BREAKOUT_COMMITMENT_PATH,
    )!
    const orbRevision = orbEntry.revisions.revisions[OPENING_RANGE_BREAKOUT_SETUP_ID_KEY]!
    const incumbentRevisions = Object.values(allBaseline.incumbent.revisions.revisions)
    expect(incumbentRevisions).not.toContain(orbRevision)
    expect(orbRevision).not.toBe(openingRangeBreakoutSetup.ref.behaviorHash)

    const tempRoot = makeIsolatedRepoCopy(collectAllClosureFiles())
    try {
      const incumbentCommitmentPath = join(tempRoot, SETUP_BUILDER_COMMITMENT_PATH)
      const orbCommitmentPath = join(tempRoot, OPENING_RANGE_BREAKOUT_COMMITMENT_PATH)
      const nixPath = join(tempRoot, SETUP_BUILDER_NIX_PATH)
      const originalIncumbentJson = readFileSync(incumbentCommitmentPath, 'utf8')
      const originalOrbJson = readFileSync(orbCommitmentPath, 'utf8')
      const originalNix = readFileSync(nixPath, 'utf8')

      // Research-only edits leave incumbent commitment & Nix untouched, while rotating ORB revision.
      for (const relTarget of [
        'services/bayn/src/jev/setups/opening-range-breakout/breakout.ts',
        'services/bayn/src/jev/setups/opening-range-breakout/jev-rules.ts',
        'services/bayn/src/jev/setups/opening-range-breakout/registration.ts',
      ]) {
        const targetPath = join(tempRoot, relTarget)
        const original = readFileSync(targetPath, 'utf8')
        writeFileSync(targetPath, `${original}\n// orb research change probe\n`)
        expect(verifyIncumbentSetupBuilderCommitments(tempRoot).manifest.identityHash).toBe(
          allBaseline.incumbent.manifest.identityHash,
        )
        expect(() => verifyAllSetupBuilderCommitments(tempRoot)).toThrow()
        const derivedOrb = deriveSetupBuilderIdentityForTarget(tempRoot, RESEARCH_SETUP_BUILDER_TARGETS[0]!)
        expect(derivedOrb.builders[OPENING_RANGE_BREAKOUT_SETUP_ID_KEY]!.builderRevision).not.toBe(orbRevision)
        writeFileSync(targetPath, original)
      }

      // Regenerating after a research-only edit updates ONLY ORB's commitment file deterministically.
      const orbProbePath = join(tempRoot, 'services/bayn/src/jev/setups/opening-range-breakout/registration.ts')
      const originalOrbProbe = readFileSync(orbProbePath, 'utf8')
      writeFileSync(orbProbePath, `${originalOrbProbe}\n// orb write probe\n`)
      const regenerated = writeSetupBuilderCommitments(tempRoot)
      expect(readFileSync(incumbentCommitmentPath, 'utf8')).toBe(originalIncumbentJson)
      expect(readFileSync(nixPath, 'utf8')).toBe(originalNix)
      expect(regenerated.research[0]!.revisions.revisions[OPENING_RANGE_BREAKOUT_SETUP_ID_KEY]!).not.toBe(orbRevision)
      writeFileSync(orbProbePath, originalOrbProbe)
      writeSetupBuilderCommitments(tempRoot)
      expect(readFileSync(orbCommitmentPath, 'utf8')).toBe(originalOrbJson)

      // Shared builder edits rotate BOTH incumbent and ORB commitments deterministically.
      const sharedTargetPath = join(tempRoot, 'services/bayn/src/jev/setup-binding.ts')
      const originalShared = readFileSync(sharedTargetPath, 'utf8')
      writeFileSync(sharedTargetPath, `${originalShared}\n// shared builder probe\n`)
      expect(() => verifyIncumbentSetupBuilderCommitments(tempRoot)).toThrow()
      expect(() => verifyAllSetupBuilderCommitments(tempRoot)).toThrow()
      const sharedFirst = writeSetupBuilderCommitments(tempRoot)
      const sharedFirstIncumbentJson = readFileSync(incumbentCommitmentPath, 'utf8')
      const sharedFirstOrbJson = readFileSync(orbCommitmentPath, 'utf8')
      const sharedSecond = writeSetupBuilderCommitments(tempRoot)
      expect(sharedFirst.incumbent.manifest.identityHash).not.toBe(allBaseline.incumbent.manifest.identityHash)
      expect(sharedFirst.research[0]!.manifest.identityHash).not.toBe(orbEntry.manifest.identityHash)
      expect(sharedSecond.incumbent.manifest.identityHash).toBe(sharedFirst.incumbent.manifest.identityHash)
      expect(sharedSecond.research[0]!.manifest.identityHash).toBe(sharedFirst.research[0]!.manifest.identityHash)
      expect(readFileSync(incumbentCommitmentPath, 'utf8')).toBe(sharedFirstIncumbentJson)
      expect(readFileSync(orbCommitmentPath, 'utf8')).toBe(sharedFirstOrbJson)
      writeFileSync(sharedTargetPath, originalShared)
      writeSetupBuilderCommitments(tempRoot)

      // Forging opening-range-breakout/builder-revision.json fails schema or verification.
      const forgedManifest = deriveSetupBuilderIdentityForTarget(tempRoot, RESEARCH_SETUP_BUILDER_TARGETS[0]!)
      writeFileSync(
        orbCommitmentPath,
        formatSetupBuilderRevisionsJson({
          ...forgedManifest,
          builders: {
            [OPENING_RANGE_BREAKOUT_SETUP_ID_KEY]: {
              ...forgedManifest.builders[OPENING_RANGE_BREAKOUT_SETUP_ID_KEY]!,
              builderRevision: 'a'.repeat(64),
            },
          },
        }),
      )
      expect(() => verifyAllSetupBuilderCommitments(tempRoot)).toThrow()
      const parsedOrb = JSON.parse(originalOrbJson) as Record<string, unknown>
      expect(() =>
        Schema.decodeUnknownSync(
          SetupBuilderCommitmentSchema,
          strictParseOptions,
        )({ ...parsedOrb, identityHash: 'b'.repeat(64) }),
      ).toThrow()
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  }, 30_000)
})
