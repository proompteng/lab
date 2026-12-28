import { describe, expect, test } from 'bun:test'

import { postgresShardTemplateName } from '../../tools/ci/postgres-test-databases'
import { selectMigrationCheckpoints } from './postgres-template.test-support'

describe('postgres-template test support', () => {
  test('selectMigrationCheckpoints builds sorted checkpoints for minimum, repeated, and strided ids', () => {
    expect(selectMigrationCheckpoints([])).toEqual([])
    expect(selectMigrationCheckpoints([240, 240, 240])).toEqual([240])
    expect(
      selectMigrationCheckpoints([
        182,
        185,
        198,
        211,
        215,
        217,
        220,
        228,
        235,
        ...Array.from({ length: 15 }, () => 239),
        240,
        240,
        243,
        243,
        247,
        247,
        249,
        249,
        252,
        252,
        253,
        253,
        254,
        254,
        255,
        255,
        256,
        256,
        257,
        257,
        258,
        258,
        259,
        259,
        260,
        260,
        263,
        263,
        264,
        264,
      ]),
    ).toEqual([182, 198, 211, 228, 239, 252, 264])
  })

  test('postgresShardTemplateName accepts only generated shard template identifiers', () => {
    const valid = `bayn_shard_template_${'a'.repeat(32)}_test`
    expect(postgresShardTemplateName(undefined)).toBeUndefined()
    expect(postgresShardTemplateName('')).toBeUndefined()
    expect(postgresShardTemplateName(valid)).toBe(valid)
    expect(() => postgresShardTemplateName('bayn_test')).toThrow('Invalid PostgreSQL shard template database name')
    expect(() => postgresShardTemplateName('bayn_shard_template_bad_test')).toThrow(
      'Invalid PostgreSQL shard template database name',
    )
    expect(() => postgresShardTemplateName(`${valid}; DROP DATABASE bayn_test`)).toThrow(
      'Invalid PostgreSQL shard template database name',
    )
  })
})
