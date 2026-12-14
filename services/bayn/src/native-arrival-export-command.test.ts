import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NodeServices } from '@effect/platform-node'
import { PgClient } from '@effect/sql-pg'
import { ConfigProvider, Effect, Redacted, Result } from 'effect'

import { PostgresClientLive } from './db/postgres-client'
import { nativeArrivalExportPostgresConfig } from './native-arrival-export-command'
import {
  createPostgresTlsCertificates,
  standbyDnsServerName,
  startPostgresTlsListener,
  type PostgresTlsCertificates,
} from './testing/postgres-tls-fixture.test-support'

const loadExportPostgresConfig = (env: Record<string, string>) =>
  Effect.runPromise(
    nativeArrivalExportPostgresConfig.pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env, preserveEmptyStrings: true })),
      Effect.result,
    ),
  )

describe('native arrival export PostgreSQL TLS configuration', () => {
  const baseUrl = 'postgresql://bayn_app@127.0.0.1:55432/bayn'

  test('defaults to verified TLS with the Bayn CA and no servername override', async () => {
    const result = await loadExportPostgresConfig({ BAYN_POSTGRES_URL: baseUrl })
    expect(Result.isSuccess(result)).toBe(true)
    if (Result.isSuccess(result)) {
      expect(Redacted.value(result.success.url)).toBe(baseUrl)
      expect(result.success.tls).toBe(true)
      expect(result.success.caPath).toBe('/var/run/secrets/bayn/postgres/ca.crt')
      expect(result.success.servername).toBeUndefined()
    }
  })

  test('accepts optional BAYN_POSTGRES_TLS_SERVERNAME alongside a custom CA path', async () => {
    const result = await loadExportPostgresConfig({
      BAYN_POSTGRES_URL: baseUrl,
      BAYN_POSTGRES_TLS: 'true',
      BAYN_POSTGRES_CA_PATH: '/operator/bayn-ca.crt',
      BAYN_POSTGRES_TLS_SERVERNAME: standbyDnsServerName,
    })
    expect(Result.isSuccess(result)).toBe(true)
    if (Result.isSuccess(result)) {
      expect(result.success.tls).toBe(true)
      expect(result.success.caPath).toBe('/operator/bayn-ca.crt')
      expect(result.success.servername).toBe(standbyDnsServerName)
    }
  })

  test('preserves local non-TLS fixtures without requiring servername', async () => {
    const result = await loadExportPostgresConfig({
      BAYN_POSTGRES_URL: baseUrl,
      BAYN_POSTGRES_TLS: 'false',
    })
    expect(Result.isSuccess(result)).toBe(true)
    if (Result.isSuccess(result)) {
      expect(result.success.tls).toBe(false)
      expect(result.success.servername).toBeUndefined()
    }
  })

  test.each([
    { BAYN_POSTGRES_TLS: 'maybe' },
    { BAYN_POSTGRES_CA_PATH: '' },
    { BAYN_POSTGRES_CA_PATH: ' ' },
    { BAYN_POSTGRES_TLS_SERVERNAME: '' },
    { BAYN_POSTGRES_TLS_SERVERNAME: ' ' },
    { BAYN_POSTGRES_TLS_SERVERNAME: ` ${standbyDnsServerName} ` },
    { BAYN_POSTGRES_TLS_SERVERNAME: '127.0.0.1' },
    { BAYN_POSTGRES_TLS_SERVERNAME: '::1' },
    { BAYN_POSTGRES_TLS_SERVERNAME: '[::1]' },
  ] as Record<string, string>[])('fails closed on invalid TLS setting (%j)', async (override) => {
    const result = await loadExportPostgresConfig({ BAYN_POSTGRES_URL: baseUrl, ...override })
    expect(Result.isFailure(result)).toBe(true)
  })
})

const causeCodes = (value: unknown): readonly string[] => {
  const codes: string[] = []
  const seen = new Set<unknown>()
  let current: unknown = value
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current)
    if ('code' in current && typeof current.code === 'string') codes.push(current.code)
    if ('reason' in current) {
      current = current.reason
      continue
    }
    if ('cause' in current) {
      current = current.cause
      continue
    }
    break
  }
  return codes
}

describe('PostgreSQL TLS SAN override and verification', () => {
  let certDir: string
  let certs: PostgresTlsCertificates

  beforeAll(async () => {
    certDir = await mkdtemp(join(tmpdir(), 'bayn-pg-tls-'))
    certs = await createPostgresTlsCertificates(certDir)
  })

  afterAll(async () => {
    await rm(certDir, { recursive: true, force: true })
  })

  const probe = (postgres: {
    readonly url: string
    readonly caPath: string
    readonly servername?: string | undefined
  }) =>
    Effect.runPromise(
      Effect.flatMap(PgClient.PgClient, (sql) => sql`SELECT 1 AS ok`).pipe(
        Effect.provide(
          PostgresClientLive(
            {
              operationTimeoutMs: 5_000,
              postgres: {
                url: Redacted.make(postgres.url),
                tls: true,
                caPath: postgres.caPath,
                servername: postgres.servername,
              },
            },
            { maxConnections: 1, applicationName: 'bayn-native-arrival-export', readOnly: true },
          ),
        ),
        Effect.provide(NodeServices.layer),
        Effect.result,
      ),
    )

  test('verifies the standby DNS SAN while dialing a loopback port-forward socket', async () => {
    const server = await startPostgresTlsListener({ key: certs.standbyKey, cert: certs.standbyCert })
    try {
      const url = `postgresql://bayn_app@127.0.0.1:${server.port}/bayn`

      const matched = await probe({
        url,
        caPath: certs.trustedCaPath,
        servername: standbyDnsServerName,
      })
      expect(Result.isSuccess(matched)).toBe(true)
      expect(server.seenServernames).toContain(standbyDnsServerName)
      expect(server.handshakes()).toBeGreaterThanOrEqual(1)

      const mismatched = await probe({
        url,
        caPath: certs.trustedCaPath,
        servername: 'wrong.bayn.svc.cluster.local',
      })
      expect(Result.isFailure(mismatched)).toBe(true)
      if (Result.isFailure(mismatched)) {
        expect(mismatched.failure).toMatchObject({
          _tag: 'DatabaseError',
          failure: 'unavailable',
          operation: 'connect',
        })
        expect(causeCodes(mismatched.failure)).toContain('ERR_TLS_CERT_ALTNAME_INVALID')
      }

      const omittedOnLoopback = await probe({
        url,
        caPath: certs.trustedCaPath,
      })
      expect(Result.isFailure(omittedOnLoopback)).toBe(true)
      if (Result.isFailure(omittedOnLoopback)) {
        expect(causeCodes(omittedOnLoopback.failure)).toContain('ERR_TLS_CERT_ALTNAME_INVALID')
      }

      const untrustedCa = await probe({
        url,
        caPath: certs.untrustedCaPath,
        servername: standbyDnsServerName,
      })
      expect(Result.isFailure(untrustedCa)).toBe(true)
      if (Result.isFailure(untrustedCa)) {
        expect(causeCodes(untrustedCa.failure)).not.toContain('ERR_TLS_CERT_ALTNAME_INVALID')
        expect(causeCodes(untrustedCa.failure).length).toBeGreaterThan(0)
      }
    } finally {
      await server.close()
    }
  })

  test('preserves default hostname verification when URL host already matches the SAN', async () => {
    const server = await startPostgresTlsListener({ key: certs.localhostKey, cert: certs.localhostCert })
    try {
      const result = await probe({
        url: `postgresql://bayn_app@localhost:${server.port}/bayn`,
        caPath: certs.trustedCaPath,
      })
      expect(Result.isSuccess(result)).toBe(true)
      expect(server.seenServernames).toContain('localhost')
    } finally {
      await server.close()
    }
  })

  test('CLI rejects blank BAYN_POSTGRES_TLS_SERVERNAME and mismatched SAN without leaking credentials', async () => {
    const server = await startPostgresTlsListener({ key: certs.standbyKey, cert: certs.standbyCert })
    const secret = 'synthetic-standby-secret-never-log'
    const outputDir = join(certDir, 'cli-mismatch-output')
    try {
      const blankChild = Bun.spawn(
        [
          process.execPath,
          `${import.meta.dir}/native-arrival-export-command.ts`,
          '--capture-id',
          '1'.repeat(64),
          '--through-ordinal',
          '0',
          '--output',
          outputDir,
        ],
        {
          env: {
            ...process.env,
            BAYN_POSTGRES_URL: `postgresql://bayn_app:${secret}@127.0.0.1:${server.port}/bayn`,
            BAYN_POSTGRES_TLS: 'true',
            BAYN_POSTGRES_CA_PATH: certs.trustedCaPath,
            BAYN_POSTGRES_TLS_SERVERNAME: '',
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const [blankStdout, blankStderr, blankCode] = await Promise.all([
        new Response(blankChild.stdout).text(),
        new Response(blankChild.stderr).text(),
        blankChild.exited,
      ])
      expect(blankCode).toBe(1)
      expect(blankStdout).toBe('')
      expect(blankStderr).toContain('BAYN_POSTGRES_TLS_SERVERNAME')
      expect(blankStderr).not.toContain(secret)

      const mismatchChild = Bun.spawn(
        [
          process.execPath,
          `${import.meta.dir}/native-arrival-export-command.ts`,
          '--capture-id',
          '1'.repeat(64),
          '--through-ordinal',
          '0',
          '--output',
          outputDir,
        ],
        {
          env: {
            ...process.env,
            BAYN_POSTGRES_URL: `postgresql://bayn_app:${secret}@127.0.0.1:${server.port}/bayn`,
            BAYN_POSTGRES_TLS: 'true',
            BAYN_POSTGRES_CA_PATH: certs.trustedCaPath,
            BAYN_POSTGRES_TLS_SERVERNAME: 'wrong.bayn.svc.cluster.local',
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      const [mismatchStdout, mismatchStderr, mismatchCode] = await Promise.all([
        new Response(mismatchChild.stdout).text(),
        new Response(mismatchChild.stderr).text(),
        mismatchChild.exited,
      ])
      expect(mismatchCode).toBe(1)
      expect(mismatchStdout).toBe('')
      expect(mismatchStderr).toContain('without source-receipt.json is incomplete')
      expect(mismatchStderr).not.toContain(secret)
    } finally {
      await server.close()
    }
  })
})
