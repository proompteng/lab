import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { Effect, Exit, Result, Schema } from 'effect'

import { controllerArchiveUsage, parseControllerArchiveArgs } from '../controller-archive-command'
import { sha256 } from '../hash'
import { createS3SigV4Client, type S3SigV4Client } from '../storage/s3-sigv4'
import { startMockS3Server, type MockS3Server } from '../storage/mock-s3-server.test-support'
import {
  CONTROLLER_OBSERVATION_ARCHIVE_ROW_SCHEMA_VERSION,
  controllerObservationArchiveObjectKey,
  ControllerObservationArchiveRecordSchema,
  ControllerObservationPartitionNameSchema,
  DEFAULT_CONTROLLER_OBSERVATION_PARTITION,
  LEGACY_CONTROLLER_OBSERVATION_PARTITION,
  normalizeControllerArchiveKeyPrefix,
  parseRangePartitionBoundExpression,
  serializeControllerObservationArchiveRecord,
  verifyControllerObservationArchiveS3Readback,
  type PagedControllerObservationRow,
} from './controller-observation-archive'

const sampleRow = (overrides: Partial<PagedControllerObservationRow> = {}): PagedControllerObservationRow => ({
  observationId: '42',
  controllerKey: 'primary',
  recordedAt: '2026-03-01T15:00:00.123456Z',
  statusJson:
    '{"active": true, "last_pass": {"positionHold": {"evidence": {"portfolio": {"brokerState": {"orders": [{"amount": 1.00}]}}}}}}',
  ordersSha256: 'a'.repeat(64),
  ordersSourceId: null,
  calendarBlobSha256: null,
  entryAbstentionBlobSha256: null,
  ordersBlobSha256: null,
  holdSourceBlobSha256: null,
  insertedXid: null,
  planHash: 'b'.repeat(64),
  active: true,
  epoch: '1',
  lastSequence: '7',
  lastReceiptHash: 'c'.repeat(64),
  completedAt: '2026-03-01T15:00:00.123456Z',
  executionIssuedAt: null,
  executionBuildSourceRevision: 'd'.repeat(40),
  executionBuildImageDigest: `sha256:${'e'.repeat(64)}`,
  hasLastPassObject: true,
  ...overrides,
})

describe('controller observation archive pure helpers', () => {
  test('parses DEFAULT, MINVALUE, weekly RANGE, and MAXVALUE partition bound expressions', () => {
    expect(Result.getOrThrow(parseRangePartitionBoundExpression('DEFAULT'))).toEqual({ _tag: 'Default' })
    expect(
      Result.getOrThrow(
        parseRangePartitionBoundExpression("FOR VALUES FROM (MINVALUE) TO ('2026-04-06 12:34:56.123457+00')"),
      ),
    ).toEqual({
      _tag: 'Range',
      fromRaw: null,
      toRaw: '2026-04-06 12:34:56.123457+00',
    })
    expect(
      Result.getOrThrow(
        parseRangePartitionBoundExpression("FOR VALUES FROM ('2026-04-06 00:00:00+00') TO ('2026-04-13 00:00:00+00')"),
      ),
    ).toEqual({
      _tag: 'Range',
      fromRaw: '2026-04-06 00:00:00+00',
      toRaw: '2026-04-13 00:00:00+00',
    })
    expect(
      Result.getOrThrow(parseRangePartitionBoundExpression("FOR VALUES FROM ('2026-04-13 00:00:00+00') TO (MAXVALUE)")),
    ).toEqual({
      _tag: 'Range',
      fromRaw: '2026-04-13 00:00:00+00',
      toRaw: null,
    })
    expect(Result.isFailure(parseRangePartitionBoundExpression('FOR VALUES IN (1, 2)'))).toBe(true)
  })

  test('validates partition identifiers and rejects DEFAULT and unsafe names', () => {
    expect(Schema.is(ControllerObservationPartitionNameSchema)(LEGACY_CONTROLLER_OBSERVATION_PARTITION)).toBe(true)
    expect(Schema.is(ControllerObservationPartitionNameSchema)('execution_controller_observations_w2026_03_02')).toBe(
      true,
    )
    expect(Schema.is(ControllerObservationPartitionNameSchema)(DEFAULT_CONTROLLER_OBSERVATION_PARTITION)).toBe(false)
    expect(Schema.is(ControllerObservationPartitionNameSchema)('execution_controller_observations_legacy; DROP')).toBe(
      false,
    )
    expect(Schema.is(ControllerObservationPartitionNameSchema)('public.execution_controller_observations_legacy')).toBe(
      false,
    )
    expect(Schema.is(ControllerObservationPartitionNameSchema)('other_table')).toBe(false)
  })

  test('normalizes S3 key prefixes and builds deterministic object keys', async () => {
    expect(await Effect.runPromise(normalizeControllerArchiveKeyPrefix(undefined))).toBe('controller-observations/v1')
    expect(await Effect.runPromise(normalizeControllerArchiveKeyPrefix('/cold/controller/v2/'))).toBe(
      'cold/controller/v2',
    )
    expect(
      controllerObservationArchiveObjectKey('controller-observations/v1', LEGACY_CONTROLLER_OBSERVATION_PARTITION),
    ).toBe('controller-observations/v1/execution_controller_observations_legacy.ndjson.zst')
    for (const invalid of ['', '   ', 'a/../b', 'a/./b', 'has space/v1', 'a//b']) {
      expect(Exit.isFailure(await Effect.runPromiseExit(normalizeControllerArchiveKeyPrefix(invalid)))).toBe(true)
    }
  })

  test('serializes replayed NDJSON records preserving numeric precision and rejecting invalid statusJson', () => {
    const line = Result.getOrThrow(
      serializeControllerObservationArchiveRecord(LEGACY_CONTROLLER_OBSERVATION_PARTITION, sampleRow()),
    )
    expect(line.endsWith('\n')).toBe(true)
    expect(line).toContain('"amount": 1.00')
    const decoded = Schema.decodeUnknownSync(ControllerObservationArchiveRecordSchema)(JSON.parse(line))
    expect(decoded.schemaVersion).toBe(CONTROLLER_OBSERVATION_ARCHIVE_ROW_SCHEMA_VERSION)
    expect(decoded.partitionName).toBe(LEGACY_CONTROLLER_OBSERVATION_PARTITION)
    expect(decoded.observationId).toBe('42')
    expect(decoded.recordedAt).toBe('2026-03-01T15:00:00.123456Z')

    expect(
      Result.isFailure(
        serializeControllerObservationArchiveRecord(
          LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          sampleRow({ statusJson: '[]' }),
        ),
      ),
    ).toBe(true)
    expect(
      Result.isFailure(
        serializeControllerObservationArchiveRecord(
          LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          sampleRow({ statusJson: '{"a":1}\n' }),
        ),
      ),
    ).toBe(true)
  })

  test('CLI parser enforces safe dry-run default and rejects conflicting or unsafe flags', () => {
    expect(Result.getOrThrow(parseControllerArchiveArgs([]))).toEqual({
      _tag: 'Run',
      partitionName: undefined,
      minAgeDays: 14,
      qualificationGraceDays: 7,
      limit: 100,
      pageSize: 100,
      keyPrefix: 'controller-observations/v1',
      applyArchive: false,
      applyDrop: false,
      verifyS3: false,
    })

    expect(Result.getOrThrow(parseControllerArchiveArgs(['--help']))).toEqual({ _tag: 'Help' })
    expect(controllerArchiveUsage).toContain('--apply-drop')

    expect(
      Result.getOrThrow(
        parseControllerArchiveArgs([
          '--partition',
          LEGACY_CONTROLLER_OBSERVATION_PARTITION,
          '--min-age-days',
          '0',
          '--qualification-grace-days',
          '10',
          '--limit',
          '5',
          '--page-size',
          '250',
          '--key-prefix',
          'custom/prefix',
          '--apply-archive',
          '--apply-drop',
        ]),
      ),
    ).toEqual({
      _tag: 'Run',
      partitionName: LEGACY_CONTROLLER_OBSERVATION_PARTITION,
      minAgeDays: 0,
      qualificationGraceDays: 10,
      limit: 5,
      pageSize: 250,
      keyPrefix: 'custom/prefix',
      applyArchive: true,
      applyDrop: true,
      verifyS3: false,
    })

    for (const badArgs of [
      ['--dry-run', '--apply-archive'],
      ['--dry-run', '--apply-drop'],
      ['--partition', DEFAULT_CONTROLLER_OBSERVATION_PARTITION],
      ['--partition', 'not_valid'],
      ['--page-size', '0'],
      ['--page-size', '2001'],
      ['--limit', '0'],
      ['--min-age-days', '-1'],
      ['--key-prefix', '--apply-drop'],
      ['--unknown-flag'],
    ]) {
      expect(Result.isFailure(parseControllerArchiveArgs(badArgs))).toBe(true)
    }
  })
})

describe('verifyControllerObservationArchiveS3Readback', () => {
  let mockS3: MockS3Server
  let s3: S3SigV4Client

  const bucket = 'bayn-controller-unit-test'
  const accessKeyId = 'UNITKEY01'
  const secretAccessKey = 'unit-secret-key-xyz'

  beforeEach(async () => {
    mockS3 = await startMockS3Server({ bucket, accessKeyId, secretAccessKey })
    s3 = createS3SigV4Client({
      endpoint: mockS3.endpoint,
      bucket,
      accessKeyId,
      secretAccessKey,
    })
  })

  afterEach(async () => {
    await mockS3?.close()
  })

  test('verifies multi-frame zstd NDJSON and 0-row archives, and fails closed on corruption, truncation, or bound violations', async () => {
    const part = LEGACY_CONTROLLER_OBSERVATION_PARTITION
    const line1 = Result.getOrThrow(
      serializeControllerObservationArchiveRecord(
        part,
        sampleRow({ observationId: '10', recordedAt: '2026-03-01T15:00:00.123456Z' }),
      ),
    )
    const line2 = Result.getOrThrow(
      serializeControllerObservationArchiveRecord(
        part,
        sampleRow({ observationId: '11', recordedAt: '2026-03-01T15:00:00.123457Z' }),
      ),
    )
    const zstdOpts = {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: 3, [zlibConstants.ZSTD_c_checksumFlag]: 1 },
    }
    const frame1 = zstdCompressSync(Buffer.from(line1, 'utf8'), zstdOpts)
    const frame2 = zstdCompressSync(Buffer.from(line2, 'utf8'), zstdOpts)
    const combined = Buffer.concat([frame1, frame2])
    const key = controllerObservationArchiveObjectKey('controller-observations/v1', part)
    await s3.putObject({ key, body: combined, contentType: 'application/zstd', ifNoneMatch: '*' })

    const verified = await Effect.runPromise(
      verifyControllerObservationArchiveS3Readback(s3, {
        partitionName: part,
        recordedFrom: null,
        recordedTo: '2026-03-01T15:00:00.123458Z',
        key,
        expectedDataSha256: sha256(combined),
        expectedDataBytes: combined.byteLength,
        expectedUncompressedSha256: sha256(line1 + line2),
        expectedRowCount: 2,
        expectedMinObservationId: '10',
        expectedMaxObservationId: '11',
        expectedMinRecordedAt: '2026-03-01T15:00:00.123456Z',
        expectedMaxRecordedAt: '2026-03-01T15:00:00.123457Z',
      }),
    )
    expect(verified).toEqual({
      dataS3Uri: `s3://${bucket}/${key}`,
      dataSha256: sha256(combined),
      dataBytes: combined.byteLength,
      uncompressedSha256: sha256(line1 + line2),
      rowCount: 2,
      minObservationId: '10',
      maxObservationId: '11',
      minRecordedAt: '2026-03-01T15:00:00.123456Z',
      maxRecordedAt: '2026-03-01T15:00:00.123457Z',
    })

    // Microsecond upper bound violation (row 2 has recordedAt === recordedTo).
    const boundExit = await Effect.runPromiseExit(
      verifyControllerObservationArchiveS3Readback(s3, {
        partitionName: part,
        recordedFrom: null,
        recordedTo: '2026-03-01T15:00:00.123457Z',
        key,
      }),
    )
    expect(Exit.isFailure(boundExit)).toBe(true)

    // Corrupted S3 GET fails closed.
    mockS3.corruptGetKeys.add(key)
    const corruptExit = await Effect.runPromiseExit(
      verifyControllerObservationArchiveS3Readback(s3, {
        partitionName: part,
        recordedFrom: null,
        recordedTo: '2026-03-01T15:00:00.123458Z',
        key,
        expectedDataSha256: sha256(combined),
      }),
    )
    expect(Exit.isFailure(corruptExit)).toBe(true)
    mockS3.corruptGetKeys.delete(key)

    // Truncated S3 GET fails closed.
    mockS3.truncateGetKeys.add(key)
    const truncExit = await Effect.runPromiseExit(
      verifyControllerObservationArchiveS3Readback(s3, {
        partitionName: part,
        recordedFrom: null,
        recordedTo: '2026-03-01T15:00:00.123458Z',
        key,
      }),
    )
    expect(Exit.isFailure(truncExit)).toBe(true)
    mockS3.truncateGetKeys.delete(key)

    // SHA-256 mismatch fails closed even on valid zstd content.
    const shaMismatchExit = await Effect.runPromiseExit(
      verifyControllerObservationArchiveS3Readback(s3, {
        partitionName: part,
        recordedFrom: null,
        recordedTo: '2026-03-01T15:00:00.123458Z',
        key,
        expectedDataSha256: '0'.repeat(64),
      }),
    )
    expect(Exit.isFailure(shaMismatchExit)).toBe(true)

    // 0-row archive (valid empty zstd frame, dataBytes > 0).
    const emptyPart = 'execution_controller_observations_w2026_03_02'
    const emptyKey = controllerObservationArchiveObjectKey('controller-observations/v1', emptyPart)
    const emptyFrame = zstdCompressSync(Buffer.alloc(0), zstdOpts)
    await s3.putObject({ key: emptyKey, body: emptyFrame, contentType: 'application/zstd', ifNoneMatch: '*' })
    const verifiedEmpty = await Effect.runPromise(
      verifyControllerObservationArchiveS3Readback(s3, {
        partitionName: emptyPart,
        recordedFrom: '2026-03-02T00:00:00.000000Z',
        recordedTo: '2026-03-09T00:00:00.000000Z',
        key: emptyKey,
        expectedDataSha256: sha256(emptyFrame),
        expectedDataBytes: emptyFrame.byteLength,
        expectedRowCount: 0,
        expectedMinObservationId: null,
        expectedMaxObservationId: null,
      }),
    )
    expect(verifiedEmpty.rowCount).toBe(0)
    expect(verifiedEmpty.dataBytes).toBeGreaterThan(0)
    expect(verifiedEmpty.minObservationId).toBeNull()
    expect(verifiedEmpty.maxObservationId).toBeNull()
  })
})
