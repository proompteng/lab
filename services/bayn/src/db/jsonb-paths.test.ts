import { describe, expect, test } from 'bun:test'
import { PgClient } from '@effect/sql-pg'
import * as Statement from 'effect/sql/Statement'

import {
  ClosureDocumentPaths,
  DecisionDeltaRiskPaths,
  DecisionDocumentPaths,
  FeeDataJsonbPaths,
  InferenceWorkPayloadPaths,
  ObservationPayloadPaths,
  ProtectionJsonbPaths,
  jsonbInteger,
  jsonbNumeric,
  jsonbText,
  jsonbTimestamptz,
  jsonbValue,
} from './jsonb-paths'

const compiler = PgClient.makeCompiler()
const compile = (fragment: Statement.Fragment): readonly [string, ReadonlyArray<unknown>] =>
  compiler.compile(fragment, false)

describe('src/db/jsonb-paths', () => {
  test('emits single-key ->> and -> expressions without bind parameters', () => {
    expect(compile(jsonbText('payload', InferenceWorkPayloadPaths.expiresAt))).toEqual([
      `"payload" ->> 'expiresAt'`,
      [],
    ])
    expect(compile(jsonbText('d.document', DecisionDocumentPaths.mode))).toEqual([`"d"."document" ->> 'mode'`, []])
    expect(compile(jsonbValue('d.document', DecisionDocumentPaths.orderedIntentIds))).toEqual([
      `"d"."document" -> 'orderedIntentIds'`,
      [],
    ])
    expect(compile(jsonbText('i.protection', ProtectionJsonbPaths.tag))).toEqual([`"i"."protection" ->> '_tag'`, []])
  })

  test('emits multi-segment #>> and #> expressions preserving Postgres expression-index compatibility', () => {
    expect(compile(jsonbText('observation.payload', ObservationPayloadPaths.manifestRangeEndAt))).toEqual([
      `"observation"."payload" #>> '{manifest,rangeEndAt}'`,
      [],
    ])
    expect(compile(jsonbText('decision.document', DecisionDocumentPaths.bindingsAccountId))).toEqual([
      `"decision"."document" #>> '{bindings,accountId}'`,
      [],
    ])
    expect(
      compile(jsonbValue('decision.document', DecisionDocumentPaths.strategyObservationXenonFilledSymbols)),
    ).toEqual([`"decision"."document" #> '{strategyDecision,evidence,observation,xenonFilledSymbols}'`, []])
    expect(compile(jsonbValue('closure.document', ClosureDocumentPaths.orderedIntentIds))).toEqual([
      `"closure"."document" #> '{document,orderedIntentIds}'`,
      [],
    ])
    expect(compile(jsonbText('closure.document', ClosureDocumentPaths.strategySchemaVersion))).toEqual([
      `"closure"."document" #>> '{document,strategyDecision,schemaVersion}'`,
      [],
    ])
    expect(compile(jsonbText('closure.document', ClosureDocumentPaths.strategyExitReason))).toEqual([
      `"closure"."document" #>> '{document,strategyDecision,reason}'`,
      [],
    ])
    expect(compile(jsonbText('f.data', FeeDataJsonbPaths.coinDebitSymbol))).toEqual([
      `"f"."data" #>> '{coinDebit,symbol}'`,
      [],
    ])
  })

  test('emits typed cast wrappers for timestamptz, numeric, and integer', () => {
    expect(compile(jsonbTimestamptz('closure.document', ClosureDocumentPaths.createdAt))).toEqual([
      `("closure"."document" ->> 'createdAt')::timestamptz`,
      [],
    ])
    expect(compile(jsonbTimestamptz('o.payload', ObservationPayloadPaths.manifestRangeStartAt))).toEqual([
      `("o"."payload" #>> '{manifest,rangeStartAt}')::timestamptz`,
      [],
    ])
    expect(compile(jsonbNumeric('i.protection', ProtectionJsonbPaths.stopPriceMicros))).toEqual([
      `("i"."protection" ->> 'stopPriceMicros')::numeric`,
      [],
    ])
    expect(compile(jsonbNumeric('f.data', FeeDataJsonbPaths.coinDebitQuantityAtoms))).toEqual([
      `("f"."data" #>> '{coinDebit,quantityAtoms}')::numeric`,
      [],
    ])
    expect(compile(jsonbInteger('d.document', DecisionDocumentPaths.strategyObservationAccountCryptoFeeTier))).toEqual([
      `("d"."document" #>> '{strategyDecision,evidence,observation,portfolio,brokerState,account,cryptoFeeTier}')::integer`,
      [],
    ])
  })

  test('rejects invalid SQL column references and unsafe JSONB path segments', () => {
    expect(() => jsonbText("d.document'; DROP TABLE intents;--", ['mode'])).toThrow(RangeError)
    expect(() => jsonbText('a.b.c', ['mode'])).toThrow(RangeError)
    expect(() => jsonbText('UPPER', ['mode'])).toThrow(RangeError)
    expect(() => jsonbText('d.document', ["mode' OR '1'='1"])).toThrow(RangeError)
    expect(() => jsonbText('d.document', ['manifest', 'range,EndAt'])).toThrow(RangeError)
    expect(() => jsonbValue('d.document', [''])).toThrow(RangeError)
  })

  test('every catalog entry produces a valid fragment with zero parameters', () => {
    const catalogs = [
      DecisionDeltaRiskPaths,
      DecisionDocumentPaths,
      ClosureDocumentPaths,
      ObservationPayloadPaths,
      InferenceWorkPayloadPaths,
      ProtectionJsonbPaths,
      FeeDataJsonbPaths,
    ]
    for (const catalog of catalogs) {
      for (const path of Object.values(catalog)) {
        const [textSql, textParams] = compile(jsonbText('t.col', path))
        const [valSql, valParams] = compile(jsonbValue('t.col', path))
        expect(textSql.startsWith('"t"."col" ')).toBe(true)
        expect(valSql.startsWith('"t"."col" ')).toBe(true)
        expect(textParams).toEqual([])
        expect(valParams).toEqual([])
      }
    }
  })
})
