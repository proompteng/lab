import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'

import { makeStrategyProtocolHashResult } from '../contracts'
import { canonicalHashV1Result, sha256 } from '../hash'
import { decideJevEntry, JevEntryTargetSchema } from './decision'
import { nativeJevDecisionEvidence, nativeJevFixture } from './native.test-support'
import { decodeJevProtocol, jevBehaviorHash, jevDocumentsByVersion } from './protocol'
import { shortNativeEntryFixture } from './short-entry.test-support'

// Captured at 05b2c6bc4ab65fea7a5034d4f3e938e7b679d8ae before the cutover. Each target
// includes the full observation, chart handoff, provider answers, funding and exit plan.
const baselines = [
  {
    version: 'bayn.jev.protocol.v40',
    parameterHash: '6b47647a539b3a35971cfbc596c0a431300cababddea3d50ea460b4308a671bb',
    protocolHash: '140d646d825c1f77d3c5e1f21c425680f64d99226d2c2aacca97f70b11675dcf',
    long: '88460368f0cc0ca1b545c068273bb30ec752e852ba0e7a9b4be86f284b8f7237',
    short: null,
  },
  {
    version: 'bayn.jev.protocol.v41',
    parameterHash: '004604dcc48754ff553976d366a4d7643a6a3a1157acac4b89acc879b56c4696',
    protocolHash: 'b97dc08473946b82b89f9e4bfae09d18c4bae4ebd8b854f5a6b2b805e35a19c9',
    long: '02d6ea04f46e6f932971469654e20b39f70f61635a00d086a81e7e59e44be269',
    short: '3fdf318b74fee381947414454b875b6e46ee7927c1dfafc288bff98e5dbd4baf',
  },
  {
    version: 'bayn.jev.protocol.v42',
    parameterHash: 'c78a10a127b6d4fbfd2fa3d2a433744f02295aa9a2b47b20bacfbd9804ba8ed5',
    protocolHash: '825c8806ba7d16783fcb96fc0d12f49b1e35f03ee81d82f6990bc7b11174d339',
    long: 'a592e6a5f07046d967d77bedb3aab9c4cc791f022488ccc69637353b4a957182',
    short: '6743649d36d77086be3aacb33c95cb39950aa6be712e3cf9f17174443f7261cf',
  },
  {
    version: 'bayn.jev.protocol.v43',
    parameterHash: '810fedc00003ee940f3af6982ce65357662e241ec8c43b7d89922f6766108774',
    protocolHash: 'f9eaf3c7258e7f9bb5c4f070cfbde7d119cd6cd43f1272653f713bea680da17e',
    long: 'bb21247b419a5131e244a2be27b9ddb9856c8224c25dc896962c6db7ed23473a',
    short: 'aa8f3cd94315451c2eb3515819577cfe31d8fe307d1c70cd515c55dc27992653',
  },
  {
    version: 'bayn.jev.protocol.v44',
    parameterHash: 'ba1bf25a3c184102bb0243ee2311cd76406a952f48533d7e4bfe1dd04c80e2b3',
    protocolHash: 'a6b1d3f53ffefeb407e82c2821c7843f4ff0c952ff66ebf714d30aa24f6257f1',
    long: '3f5828abc01db7759cbf91f89e07bc71ccb2f9d5deaf6bb8af567a0519e4dfc7',
    short: 'f64a303d70c39721e0962fa9d94c796e6330a9e5a129609e426f96413527821c',
  },
  {
    version: 'bayn.jev.protocol.v45',
    parameterHash: '1356e848c46946a3899aaa304fa9db7fdbf9fc22e012bf73d00649e36ef36423',
    protocolHash: '462f3486a769f1cc5bfe17f8bde9f81c61213aee24ff4bf0230c56160ccf6dde',
    long: 'aee7efede6921634dc357a406fbd768154c3e9db6f718fbccfaa0c194bea24be',
    short: '8cc08b2ab0371af33294bd30ead450ac311cff9e87248e34421361ad2214e046',
  },
  {
    version: 'bayn.jev.protocol.v46',
    parameterHash: '541fdfbd605f4c02262c0bab214209d1cd00588d3c2e85d96f19bc502a7fcdcb',
    protocolHash: 'd066459dba810cb630f2dc5047a2130775a44662a1f8c989ac7edad60a3f6adb',
    long: '2d1b0bf25a5988d4fcb2fe630dc571d6c31185928f3e9a996f5a74e04efeb547',
    short: '8e3e44f1aab42161fed15d5c64874610d620a5d3b324f38b53f8fd3c9c90bfbc',
  },
  // v47 and the full serialized bundle were captured on 9ddd3e6338 before registering v48.
  {
    version: 'bayn.jev.protocol.v47',
    parameterHash: 'd5b2f4be0b8fe985395b3921412d8550fc0ded9f799dae58a58e03909a69ce3c',
    protocolHash: '97a75374f8c33e8f88b69c4cec89a3e1d2dbb046d4cb6f653c7b09da66e9a8b6',
    long: 'ae005543ae3d78703754230bd75bf9430d102b6f6b4743b1bbd91c4bd82c15b1',
    short: 'f61b469c484820608e3d9678fb18ebb43500b848f0127c1ec51807af6c26d859',
  },
] as const

const hash = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))
const replayHash = (value: unknown) =>
  hash(Schema.decodeUnknownSync(JevEntryTargetSchema)(JSON.parse(JSON.stringify(value))))

test('v40 through v47 retain their compiled identities and all fifteen complete target documents byte for byte', () => {
  const receipts = baselines.map((expected) => {
    const protocol = Result.getOrThrow(decodeJevProtocol(jevDocumentsByVersion[expected.version]))
    const parameterHash = hash(protocol)
    expect(parameterHash).toBe(expected.parameterHash)
    expect(jevBehaviorHash).toBe('76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67')
    expect(
      Result.getOrThrow(
        makeStrategyProtocolHashResult({
          name: 'jev',
          behaviorHash: jevBehaviorHash,
          parameterHash,
          parameterSchemaVersion: protocol.schemaVersion,
        }),
      ),
    ).toBe(expected.protocolHash)
    const fixture = nativeJevFixture(undefined, undefined, undefined, protocol)
    const long = Result.getOrThrow(decideJevEntry(nativeJevDecisionEvidence(fixture)))
    expect(replayHash(long)).toBe(expected.long)
    const short =
      expected.short === null ? null : Result.getOrThrow(shortNativeEntryFixture(undefined, protocol)).decision
    expect(short === null ? null : replayHash(short)).toBe(expected.short)
    return { protocol, long, short }
  })
  const serialized = JSON.stringify(receipts)
  expect(Buffer.byteLength(serialized)).toBe(10_089_568)
  expect(sha256(serialized)).toBe('ff4839b9d7699c34630ffd5ef75a5b9fd7a0370a9a26ff626e97ce839ae77a5a')
}, 30_000)
