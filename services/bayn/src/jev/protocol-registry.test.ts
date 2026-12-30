import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import { recordedJevProtocolIdentityMatches } from '../shadow-decision-contract/jev-verification'

import {
  candidateJevProtocolV57Identity,
  candidateJevProtocolV58Identity,
  candidateJevProtocolV59Document,
  candidateJevProtocolV59Identity,
  candidateJevProtocolV60Document,
  candidateJevProtocolV60Identity,
  candidateJevProtocolV60OrderFlowDocument,
  candidateJevProtocolV60OrderFlowIdentity,
  decodeJevProtocol,
  jevDocumentsByVersion,
  matchesQualifyingJevProtocolIdentity,
  qualifyingJevProtocolHash,
  retainedMorningV59Document,
  retainedRollingV59Document,
  retainedVetoV59Document,
} from './protocol'
import {
  hasBoxChartProtocol,
  hasBreakevenRatchetProtocol,
  hasCompositeEntryProtocol,
  hasEquityShortProtocol,
  hasPostStopCooldownProtocol,
  hasRiskSymmetryProtocol,
  hasShortBidDepthGateProtocol,
  hasVerifiedStopProtocol,
  isJevProtocolV45,
  isJevProtocolV46,
  isJevProtocolV50,
  isJevProtocolV51,
  isJevProtocolV52,
  isJevProtocolV52OrNewer,
  isJevProtocolV53,
  isJevProtocolV53OrNewer,
  isJevProtocolV54,
  isJevProtocolV54OrNewer,
  isJevProtocolV55,
  isJevProtocolV55OrNewer,
  isJevProtocolV56,
  isJevProtocolV56OrNewer,
  isJevProtocolV57,
  isJevProtocolV57OrNewer,
  isJevProtocolV58,
  isJevProtocolV59,
  isJevProtocolV59OrNewer,
  isJevProtocolV60,
  isXenonProtocol,
  supportsXenonTripleRiskSizing,
  usesJev116,
  usesRetainedObstructionNoul,
  usesRollingXenon,
  usesTimedAlphaFilter,
  usesXenonExecutionParityV2,
  usesXenonJevSystemOneFilter,
} from './protocol-features'
import {
  JEV_PROTOCOL_VERSIONS,
  isRegisteredJevProtocolVersion,
  jevProtocolDescriptor,
  jevProtocolExecutionRiskEnvelope,
  jevProtocolRegistry,
  jevProtocolSessionSchedule,
  jevProtocolVersionsWithCapability,
  qualifyingJevProtocolVersions,
} from './protocol-registry'
import {
  compositeQuestionPolicyHash,
  morningV59EquityPolicyHash,
  retainedVerifiedStopQuestionPolicyHash,
  usesReconciledXenonBaskets,
  usesXenonVetoes,
  v58EquityPolicyHash,
  v59EquityPolicyHash,
  v60EquityPolicyHash,
  verifiedStopQuestionPolicyHash,
} from './protocol-schema'
import {
  v47EquityPolicyHash,
  v51EquityPolicyHash,
  v52EquityPolicyHash,
  v53EquityPolicyHash,
  v54EquityPolicyHash,
  v55EquityPolicyHash,
  v56EquityPolicyHash,
  v57EquityPolicyHash,
} from './v47-equity-policy'
import { v59XenonJevCompletePolicyHash, v59XenonJevPolicyHash } from './v59-xenon-jev-questions'

describe('jevProtocolRegistry', () => {
  test('freezes the registry and every descriptor deeply', () => {
    expect(Object.isFrozen(JEV_PROTOCOL_VERSIONS)).toBe(true)
    expect(Object.isFrozen(jevProtocolRegistry)).toBe(true)
    expect(Object.isFrozen(qualifyingJevProtocolVersions)).toBe(true)
    expect(Object.keys(jevProtocolRegistry)).toEqual([...JEV_PROTOCOL_VERSIONS])
    for (const version of JEV_PROTOCOL_VERSIONS) {
      const descriptor = jevProtocolRegistry[version]
      expect(descriptor.schemaVersion).toBe(version)
      expect(Object.isFrozen(descriptor)).toBe(true)
      expect(Object.isFrozen(descriptor.capabilities)).toBe(true)
      expect(Object.isFrozen(descriptor.policyProfiles)).toBe(true)
      expect(isRegisteredJevProtocolVersion(version)).toBe(true)
    }
    expect(isRegisteredJevProtocolVersion('bayn.jev.protocol.v39')).toBe(false)
    expect(isRegisteredJevProtocolVersion('bayn.jev.protocol.v48')).toBe(false)
    expect(jevProtocolDescriptor({ schemaVersion: 'bayn.jev.protocol.unknown' })).toBeUndefined()
  })

  test('classifies executionRiskEnvelope explicitly across standard, V7, and v60 V8 protocols', () => {
    for (const version of JEV_PROTOCOL_VERSIONS) {
      const descriptor = jevProtocolRegistry[version]
      const expected = descriptor.versionNumber === 60 ? 'v8' : descriptor.versionNumber >= 56 ? 'v7' : 'standard'
      expect(descriptor.executionRiskEnvelope).toBe(expected)
      expect(jevProtocolExecutionRiskEnvelope({ schemaVersion: version })).toBe(expected)
    }
    expect(jevProtocolExecutionRiskEnvelope({ schemaVersion: 'bayn.jev.protocol.v60' })).toBe('v8')
    expect(jevProtocolExecutionRiskEnvelope({ schemaVersion: 'bayn.jev.protocol.unknown' })).toBe('standard')
    expect(jevProtocolExecutionRiskEnvelope(undefined)).toBe('standard')
  })

  test('preserves all golden v47..v59 policy and protocol hashes bit-for-bit', () => {
    expect(v59XenonJevPolicyHash).toBe('77966361055af0a1a3a24c7ae9d03dcb9d06cc3e491d2efde128e062e67cfda4')
    expect(v59XenonJevCompletePolicyHash).toBe('0f4f4ea6c1de7484551bf1b27cce2c47bd86b0cbe322b124411eef6a9b17abcd')
    expect(v47EquityPolicyHash).toBe('e383ebd01d19bd02b56ffd4283e4e0c4b3e3412fc3443cea7089fce8dd60df7e')
    expect(v51EquityPolicyHash).toBe('53c580ba1bd4498a0254ff131940f6410fa39bbdf170901c8894cab7089d1c6d')
    expect(v52EquityPolicyHash).toBe('25b9c4f953bf0b5ef97da1b225d2888e4fbd4eb9ad09288f296e47341d70443f')
    expect(v53EquityPolicyHash).toBe('4f8dc13a1fa5d0aeaa57d5dcfd4a631c11fc93c955d489a506516aa8724435f6')
    expect(v54EquityPolicyHash).toBe('02ec5af8042ffa54fa1548d6f9f54e5ef1a5d987903fbb22e8c82cca49d5160d')
    expect(v55EquityPolicyHash).toBe('32d0e009037e65a00fb7afd40d75907d97e77555bfeb3c9ff3db7baaae23b711')
    expect(v56EquityPolicyHash).toBe('5f9c50e8cb9eb4b57808c6e80d0bc98e5e6795af6e040db4afd2c5c2099aff49')
    expect(v57EquityPolicyHash).toBe('f2428284d746b4f3459a99cbfc079b0ea387bbe44c4e72c8132af20304acfbf2')
    expect(v58EquityPolicyHash).toBe('206ec854bea5c3b8b35ed1d3a6c15832f8348b8d2a416ee5943754a26d994d8c')
    expect(morningV59EquityPolicyHash).toBe('642be0d56a5c8a2080d7dc3482a95297c0c725b92270c21075a59bfcf67a9790')
    expect(v59EquityPolicyHash).toBe('4434dd22b49c179c597ed344c88618c0d60e03bfb1ae90ed79fb452bcf4e9d89')
    expect(compositeQuestionPolicyHash).toBe('0b28051c29713ed9ede1e61fe5e58b981b66f130624c83c738dc2732e7ee484d')
    expect(retainedVerifiedStopQuestionPolicyHash).toBe(
      'f799695ed266bcd122cc8ef7a476bbc9a78c38ca62c8453781dbbbd68a1d8682',
    )
    expect(verifiedStopQuestionPolicyHash).toBe('836eb1573d05f48e004cf3efaa78d61e10d295e54b6e559170b9200811946fe4')
    expect(candidateJevProtocolV57Identity.protocolHash).toBe(
      'd5a887b0423c6bc93a78c9b0bb78d492f1c0a1ba7ffc407667af8aac5793548f',
    )
    expect(candidateJevProtocolV58Identity.protocolHash).toBe(
      'f1ec5f74f0bb27bf231862177dd52d8977f8be0666668cbb739bb296cd929d40',
    )
    expect(candidateJevProtocolV59Identity.protocolHash).toBe(
      'f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452',
    )
    expect(v60EquityPolicyHash).toBe('1b3ab9317849189b35aaf7ff66c5a233f99fc1585a6fd62b34b45f01146dafab')
    expect(candidateJevProtocolV60Identity.parameterHash).toBe(
      'dbb7269897ba243c71cb9e48aac47387448fcd952e89b1b8478a5d70affb43d4',
    )
    expect(candidateJevProtocolV60Identity.protocolHash).toBe(
      'bbf18055a5feab8c4529f7dd0a6eebeb5659e5cdc7c4bc67ec427bcb0d5933d9',
    )
  })

  test('explicit sessionSchedule capability accurately distinguishes CONTINUOUS, MORNING_ONLY, and ROLLING_15M', () => {
    for (const version of JEV_PROTOCOL_VERSIONS) {
      const descriptor = jevProtocolRegistry[version]
      const expectedSchedule =
        descriptor.versionNumber <= 52 ? 'CONTINUOUS' : descriptor.versionNumber <= 58 ? 'MORNING_ONLY' : 'ROLLING_15M'
      expect(descriptor.sessionSchedule).toBe(expectedSchedule)
      expect(jevProtocolSessionSchedule({ schemaVersion: version })).toBe(expectedSchedule)
    }

    expect(jevProtocolSessionSchedule(candidateJevProtocolV59Document)).toBe('ROLLING_15M')
    expect(usesRollingXenon(candidateJevProtocolV59Document)).toBe(true)

    expect(jevProtocolSessionSchedule(retainedMorningV59Document)).toBe('MORNING_ONLY')
    expect(usesRollingXenon(retainedMorningV59Document)).toBe(false)

    expect(jevProtocolSessionSchedule({ schemaVersion: 'bayn.jev.protocol.v59', entryMaxMinutesFromOpen: 186 })).toBe(
      'MORNING_ONLY',
    )
    expect(usesRollingXenon({ schemaVersion: 'bayn.jev.protocol.v59', entryMaxMinutesFromOpen: 186 })).toBe(false)
    expect(jevProtocolSessionSchedule({ schemaVersion: 'bayn.jev.protocol.v39' })).toBe('CONTINUOUS')
    expect(usesRollingXenon({ schemaVersion: 'bayn.jev.protocol.v39' })).toBe(false)
  })

  test('every protocol-features predicate matches exact version semantics for v40..v59 and unknown versions', () => {
    const allVersions = [...JEV_PROTOCOL_VERSIONS, 'bayn.jev.protocol.v38', 'bayn.jev.protocol.v39', 'unknown'] as const
    const verNum = (schemaVersion: string) => {
      const match = /^bayn\.jev\.protocol\.v(\d+)$/.exec(schemaVersion)
      return match === null ? -1 : Number(match[1])
    }

    for (const schemaVersion of allVersions) {
      const v = verNum(schemaVersion)
      const p = { schemaVersion }
      const known = isRegisteredJevProtocolVersion(schemaVersion)

      expect(isJevProtocolV45(p)).toBe(v === 45)
      expect(isJevProtocolV46(p)).toBe(v === 46)
      expect(isJevProtocolV50(p)).toBe(v === 50)
      expect(isJevProtocolV51(p)).toBe(v === 51)
      expect(isJevProtocolV52(p)).toBe(v === 52)
      expect(isJevProtocolV53(p)).toBe(v === 53)
      expect(isJevProtocolV54(p)).toBe(v === 54)
      expect(isJevProtocolV55(p)).toBe(v === 55)
      expect(isJevProtocolV56(p)).toBe(v === 56)
      expect(isJevProtocolV57(p)).toBe(v === 57)
      expect(isJevProtocolV58(p)).toBe(v === 58)
      expect(isJevProtocolV59(p)).toBe(v === 59)
      expect(isJevProtocolV60(p)).toBe(v === 60)

      expect(isXenonProtocol(p)).toBe(v === 58 || v === 59 || v === 60)
      expect(usesXenonJevSystemOneFilter(p)).toBe(v === 59 || v === 60)
      expect(usesXenonExecutionParityV2(p)).toBe(v === 59 || v === 60)
      expect(supportsXenonTripleRiskSizing(p)).toBe(v === 60)
      expect(usesRollingXenon(p)).toBe(v === 59 || v === 60)

      expect(isJevProtocolV59OrNewer(p)).toBe(known && v >= 59)
      expect(isJevProtocolV57OrNewer(p)).toBe(known && v >= 57)
      expect(isJevProtocolV56OrNewer(p)).toBe(known && v >= 56)
      expect(isJevProtocolV55OrNewer(p)).toBe(known && v >= 55)
      expect(isJevProtocolV54OrNewer(p)).toBe(known && v >= 54)
      expect(isJevProtocolV53OrNewer(p)).toBe(known && v >= 53)
      expect(isJevProtocolV52OrNewer(p)).toBe(known && v >= 52)

      expect(usesJev116(p)).toBe(known && v >= 50)
      expect(hasVerifiedStopProtocol(p)).toBe(known && v >= 49)
      expect(hasCompositeEntryProtocol(p)).toBe(known && v >= 47)
      expect(hasBreakevenRatchetProtocol(p)).toBe(known && v >= 47 && v <= 54)
      expect(usesTimedAlphaFilter(p)).toBe(known && v >= 46 && v <= 58)
      expect(hasPostStopCooldownProtocol(p)).toBe(known && v >= 45)
      expect(hasShortBidDepthGateProtocol(p)).toBe(known && v >= 45)
      expect(hasRiskSymmetryProtocol(p)).toBe(known && v >= 42)
      expect(usesRetainedObstructionNoul(p)).toBe(known && v >= 42 && v <= 46)
      expect(hasEquityShortProtocol(p)).toBe(known && v >= 41)
      expect(hasBoxChartProtocol(p)).toBe(known && v >= 40 && v <= 58)
    }
  })

  test('every retained and active protocol document decodes via JevProtocolSchema and matches registry qualification', () => {
    for (const version of JEV_PROTOCOL_VERSIONS) {
      const doc = jevDocumentsByVersion[version]
      const decoded = decodeJevProtocol(doc)
      expect(Result.isSuccess(decoded)).toBe(true)
    }
    const decodedMorningV59 = decodeJevProtocol(retainedMorningV59Document)
    expect(Result.isSuccess(decodedMorningV59)).toBe(true)

    const rolling = Result.getOrThrow(decodeJevProtocol(retainedRollingV59Document))
    expect(
      recordedJevProtocolIdentityMatches(rolling, 'fb57f34a40effffaed0653e4466acc902b23f7c9cacf6f88e960c3d6bedf042c'),
    ).toBe(true)
    expect(recordedJevProtocolIdentityMatches(rolling, candidateJevProtocolV59Identity.protocolHash)).toBe(false)
    expect(rolling.equityPolicyHash).toBe('68d44dd4c3f38217fc4bd53dc9fef30493e2230242a890ce3018a070f955f33d')
    expect(
      matchesQualifyingJevProtocolIdentity(rolling, 'fb57f34a40effffaed0653e4466acc902b23f7c9cacf6f88e960c3d6bedf042c'),
    ).toBe(true)
    expect(matchesQualifyingJevProtocolIdentity(rolling, candidateJevProtocolV59Identity.protocolHash)).toBe(false)
    const veto = Result.getOrThrow(decodeJevProtocol(retainedVetoV59Document))
    expect(
      recordedJevProtocolIdentityMatches(veto, '73eb82de000d7d704e125d1774b631eb60de5a5d8f01b0399fdea8313b27d9f7'),
    ).toBe(true)
    expect(matchesQualifyingJevProtocolIdentity(veto, candidateJevProtocolV59Identity.protocolHash)).toBe(false)
    expect(usesXenonVetoes(rolling)).toBe(false)
    expect(usesXenonVetoes(veto)).toBe(true)
    expect(usesReconciledXenonBaskets(veto)).toBe(false)
    expect(usesXenonVetoes(candidateJevProtocolV59Document)).toBe(true)
    expect(usesReconciledXenonBaskets(candidateJevProtocolV59Document)).toBe(true)
    const decodedV59 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV59Document))
    expect(matchesQualifyingJevProtocolIdentity(decodedV59, candidateJevProtocolV59Identity.protocolHash)).toBe(true)
    expect(usesXenonVetoes(candidateJevProtocolV60Document)).toBe(true)
    expect(usesReconciledXenonBaskets(candidateJevProtocolV60Document)).toBe(true)
    const decodedV60 = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60Document))
    expect(matchesQualifyingJevProtocolIdentity(decodedV60, candidateJevProtocolV60Identity.protocolHash)).toBe(true)
    const decodedV60OrderFlow = Result.getOrThrow(decodeJevProtocol(candidateJevProtocolV60OrderFlowDocument))
    expect(qualifyingJevProtocolHash(decodedV60)).toBe(candidateJevProtocolV60Identity.protocolHash)
    expect(qualifyingJevProtocolHash(decodedV60OrderFlow)).toBe(candidateJevProtocolV60OrderFlowIdentity.protocolHash)
    expect(qualifyingJevProtocolHash(rolling)).toBe('fb57f34a40effffaed0653e4466acc902b23f7c9cacf6f88e960c3d6bedf042c')
    expect(qualifyingJevProtocolHash(decodedV59)).toBe(candidateJevProtocolV59Identity.protocolHash)
    expect(qualifyingJevProtocolHash({ ...decodedV60OrderFlow, maximumPositions: 1 })).toBeNull()
    expect(
      matchesQualifyingJevProtocolIdentity(decodedV60OrderFlow, candidateJevProtocolV60OrderFlowIdentity.protocolHash),
    ).toBe(true)
    expect(
      matchesQualifyingJevProtocolIdentity(decodedV60OrderFlow, candidateJevProtocolV60Identity.protocolHash),
    ).toBe(false)

    expect(qualifyingJevProtocolVersions).toEqual([
      'bayn.jev.protocol.v50',
      'bayn.jev.protocol.v52',
      'bayn.jev.protocol.v53',
      'bayn.jev.protocol.v54',
      'bayn.jev.protocol.v55',
      'bayn.jev.protocol.v56',
      'bayn.jev.protocol.v57',
      'bayn.jev.protocol.v58',
      'bayn.jev.protocol.v59',
      'bayn.jev.protocol.v60',
    ])
    expect(jevProtocolVersionsWithCapability('xenon')).toEqual([
      'bayn.jev.protocol.v58',
      'bayn.jev.protocol.v59',
      'bayn.jev.protocol.v60',
    ])
    expect(jevProtocolVersionsWithCapability('breakevenRatchet')).toEqual([
      'bayn.jev.protocol.v47',
      'bayn.jev.protocol.v49',
      'bayn.jev.protocol.v50',
      'bayn.jev.protocol.v51',
      'bayn.jev.protocol.v52',
      'bayn.jev.protocol.v53',
      'bayn.jev.protocol.v54',
    ])
  })
})
