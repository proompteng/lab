import { Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { IntradayCandidateEvidencePolicy } from '../market-data/intraday/model'
import { retainedJevModel } from './contract'
import { retainedEntryJudgmentPolicy } from './entry-questions'
import {
  CurrentProtocol,
  JevProtocolSchema,
  jevProtocolSchemaForQuestionPolicy,
  observedQuestionPolicyHash,
  protocolFields,
  retainedMarketQuestionPolicyHash,
  validateProtocol,
  type JevProtocol,
} from './protocol-schema'
import { stagedChartQuestionPolicy as retainedJevChartPolicy } from './retained-jev-staged-chart-questions'

export const RetainedJevProtocolV30Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v22'),
  ...protocolFields(retainedMarketQuestionPolicyHash),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v30'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotes,
    ),
  ),
)

export const RetainedJevProtocolV31Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v22'),
  ...protocolFields(retainedMarketQuestionPolicyHash),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v31'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
    ),
  ),
)

export const RetainedJevProtocolV32Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v22'),
  ...protocolFields('c6c8032291a3840de13db71ca02aaf8149b8d862e425cc24fdc5327b47cd3c03'),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v32'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
    ),
  ),
)

export const RetainedJevProtocolV33Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  ...protocolFields('864658b2565a176ecad7e6e2460a9f9be9340bf9f304d5af41db81ce49551158'),
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v22'),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v33'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
    ),
  ),
)

export const RetainedJevProtocolV34Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v23'),
  ...protocolFields('864658b2565a176ecad7e6e2460a9f9be9340bf9f304d5af41db81ce49551158'),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v34'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
    ),
  ),
)

export const RetainedJevProtocolV35Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v23'),
  ...protocolFields(observedQuestionPolicyHash),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v35'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
    ),
  ),
)

export const RetainedJevProtocolV36Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v23'),
  ...protocolFields(observedQuestionPolicyHash),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v36'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
      true,
    ),
  ),
)

// Original default at 4467bce540bb135b96a59b1ee37396885914df0a; retained readers cannot substitute new parameters.
export const retainedJevProtocolV37ParameterHash = '4b6e3e1012a6439823c36fd3d7d982a87b263f13fccf079ff19e7f5d359953d6'

export const RetainedJevProtocolV37Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  ...protocolFields(
    Result.getOrThrow(canonicalHashV1Result({ chart: retainedJevChartPolicy, jev: retainedEntryJudgmentPolicy })),
  ),
  schemaVersion: Schema.Literal('bayn.jev.protocol.v37'),
  inputDefinition: Schema.Literal('bayn.jev-entry-state.v23'),
  entrySignalPolicy: Schema.Literal('jev-only'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
      true,
    ),
  ),
)

export const RetainedJevProtocolV38Schema = Schema.Struct({
  ...CurrentProtocol.fields,
  schemaVersion: Schema.Literal('bayn.jev.protocol.v38'),
  model: Schema.Literal(retainedJevModel),
  entryQuestionPolicyHash: Schema.Literal('885a786fd4f29564b999c745a5740e0087fcf63aced4d92dcf6b98f0d8a7270f'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
      true,
    ),
  ),
)

export const RetainedJevProtocolV39Schema = Schema.Struct({
  ...RetainedJevProtocolV38Schema.fields,
  schemaVersion: Schema.Literal('bayn.jev.protocol.v39'),
}).check(
  Schema.makeFilter((protocol) =>
    validateProtocol(
      protocol,
      Math.min(protocol.lookbackMinutes.equity, protocol.lookbackMinutes.crypto),
      IntradayCandidateEvidencePolicy.MarketQuotesV2,
      true,
    ),
  ),
)

export const RetainedVisualJevProtocolSchema = Schema.Union([
  RetainedJevProtocolV38Schema,
  RetainedJevProtocolV39Schema,
])

// Historical registration started at v28. This reader never admits a protocol for execution.
export const HistoricalJevProtocolSchema = Schema.Union([
  JevProtocolSchema,
  RetainedJevProtocolV39Schema,
  RetainedJevProtocolV38Schema,
  RetainedJevProtocolV37Schema,
  RetainedJevProtocolV35Schema,
  RetainedJevProtocolV36Schema,
  jevProtocolSchemaForQuestionPolicy(
    'abf1e97da2d6a9bdef380aa224cde4245aa332c2686976bb9d755ad9a1a60910',
    'bayn.jev.protocol.v28',
  ),
  jevProtocolSchemaForQuestionPolicy(
    'abf1e97da2d6a9bdef380aa224cde4245aa332c2686976bb9d755ad9a1a60910',
    'bayn.jev.protocol.v29',
  ),
  RetainedJevProtocolV30Schema,
  RetainedJevProtocolV31Schema,
  RetainedJevProtocolV32Schema,
  RetainedJevProtocolV33Schema,
  RetainedJevProtocolV34Schema,
])

export type JevProtocolMaterial =
  | JevProtocol
  | typeof RetainedJevProtocolV39Schema.Type
  | typeof RetainedJevProtocolV38Schema.Type
  | typeof RetainedJevProtocolV37Schema.Type
  | typeof RetainedJevProtocolV30Schema.Type
  | typeof RetainedJevProtocolV31Schema.Type
  | typeof RetainedJevProtocolV32Schema.Type
  | typeof RetainedJevProtocolV33Schema.Type
  | typeof RetainedJevProtocolV34Schema.Type
  | typeof RetainedJevProtocolV35Schema.Type
  | typeof RetainedJevProtocolV36Schema.Type
  | (Omit<JevProtocol, 'schemaVersion' | 'lookbackMinutes' | 'inputDefinition' | 'entrySignalPolicy' | 'model'> & {
      readonly model: typeof retainedJevModel
      readonly entrySignalPolicy: 'openai-decisions-then-jev'
      readonly inputDefinition: 'bayn.jev-entry-state.v22'
      readonly lookbackMinutes: 30
      readonly schemaVersion:
        | 'bayn.jev.protocol.v24'
        | 'bayn.jev.protocol.v25'
        | 'bayn.jev.protocol.v26'
        | 'bayn.jev.protocol.v27'
        | 'bayn.jev.protocol.v28'
        | 'bayn.jev.protocol.v29'
    })
