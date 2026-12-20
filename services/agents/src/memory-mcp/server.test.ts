import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TLSSocket } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { Pool } from 'pg'
import { expect, it, vi } from 'vitest'

import { memoryIdentityFixture } from './__tests__/identity'
import type { MemoriesStore } from '../server/memory-notes-store'
import { resolveAgentsDatabaseConfig } from '../server/storage-config'
import { baynResearchWriterDatabaseUrl, baynResearchWriterPoolConfig, MEMORY_ACCESS_ANNOTATION } from './config'
import { createResearchExperimentUpsert, type ResearchExperimentUpsert } from './research-experiments'
import { createMemoryMcpHandler, maxMemoryMcpRequestBytes } from './server'

const setup = (upsertExperiment?: ResearchExperimentUpsert) => {
  const identity = memoryIdentityFixture()
  const store = {
    get: vi.fn(),
    list: vi.fn(),
    persist: vi.fn(),
    retire: vi.fn(),
    retrieve: vi.fn<MemoriesStore['retrieve']>(async () => ({
      memories: [],
      status: { state: 'ready', canonical: 'ready', knowledge: 'disabled' },
    })),
  }
  return { ...identity, store, handle: createMemoryMcpHandler({ verify: identity.verify, store, upsertExperiment }) }
}

const validNote = {
  namespace: 'engineering',
  summary: 'A controller behavior was verified',
  content: 'Wait for the controller to publish the exact runtime UID before relying on the status.',
  commit: 'a'.repeat(40),
  verification: 'Controller job test passed',
  tags: ['agentrun'],
}

const request = (method: string, params?: object, token = 'test-projected-token', path = '/mcp') =>
  new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
const toolCall = (name: string, args: object) => request('tools/call', { name, arguments: args })

it('exposes only lookup tools and rejects writes with the verified Job read-only annotation', async () => {
  const { job, handle, store } = setup()
  Object.assign(job.metadata, { annotations: { [MEMORY_ACCESS_ANNOTATION]: 'read-only' } })
  const tools = await (await handle(request('tools/list'))).json()
  expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
    'retrieve_memory',
    'memory_list',
    'memory_get',
  ])
  const denied = await (await handle(toolCall('persist_memory', validNote))).json()
  expect(denied.result).toMatchObject({ isError: true, structuredContent: { error: 'tool_not_exposed' } })
  expect(store.persist).not.toHaveBeenCalled()
  const lookup = await (await handle(toolCall('retrieve_memory', { query: 'release evidence' }))).json()
  expect(lookup.result.structuredContent).toEqual({
    status: { state: 'ready', canonical: 'ready', knowledge: 'disabled' },
    memories: [],
  })
  expect(store.retrieve).toHaveBeenCalledWith(
    expect.objectContaining({ query: 'release evidence' }),
    expect.any(AbortSignal),
    { readOnly: true },
  )
  const textLookup = await (
    await handle(toolCall('retrieve_memory', { query: 'release evidence', mode: 'lexical' }))
  ).json()
  expect(textLookup.result.structuredContent).toEqual({
    mode: 'lexical',
    status: { state: 'ready', canonical: 'ready', knowledge: 'disabled' },
    memories: [],
  })
  expect(store.retrieve).toHaveBeenLastCalledWith(
    expect.objectContaining({ query: 'release evidence' }),
    expect.any(AbortSignal),
    { readOnly: true, mode: 'lexical' },
  )

  store.retrieve.mockResolvedValueOnce({
    memories: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        namespace: 'engineering',
        summary: 'Canonical note retained during recall timeout',
        content: 'Saigak serves canonical results when Hindsight times out.',
        tags: ['saigak'],
        metadata: { repository: 'proompteng/lab', commit: 'a'.repeat(40) },
        createdAt: '2026-12-13T00:00:00.000Z',
        retiredAt: null,
        retirementReason: null,
        replacementId: null,
        distance: 0.12,
      },
    ],
    status: {
      state: 'degraded',
      canonical: 'ready',
      knowledge: 'degraded',
      message: 'Hindsight recall timed out; returning canonical memory notes only.',
    },
  })
  const degradedLookup = await (await handle(toolCall('retrieve_memory', { query: 'saigak timeout' }))).json()
  expect(degradedLookup.result.structuredContent).toMatchObject({
    degraded: true,
    message: 'Hindsight recall timed out; returning canonical memory notes only.',
    status: { state: 'degraded', canonical: 'ready', knowledge: 'degraded' },
    memories: [{ id: '11111111-1111-4111-8111-111111111111', commit: 'a'.repeat(40) }],
  })
})

const experimentTool = 'record_research_experiment'
const experiment = {
  experiment_id: 'ALPHA-EXPERIMENT',
  date: '2028-02-29',
  git_commit: 'a'.repeat(40),
  hypothesis: 'Low-turnover rebalancing reduces trading costs.',
  universe: ['SPY', 'QQQ'],
  compute_target: 'galactic-cpu',
  dev_cpcv_pbo: 0.12,
  dev_dsr: null,
  corr_vs_b0: -0.1,
  corr_vs_macro_v3: null,
  verdict: 'NO_PROMOTION',
  holdout_cost_surface: { '5bp': { sharpe: 0.81, status: 'sealed evaluation', cagr: null } },
  artifact_s3_uri: 's3://bayn-research/receipts/alpha-experiment.json',
  artifact_sha256: 'b'.repeat(64),
  notes: 'The sealed evaluation missed the return hurdle.',
}
const memoryId = '11111111-1111-4111-8111-111111111111'
const setupWriter = () => {
  const query = vi.fn(async (_sql: string, _values: unknown[]) => undefined)
  const fixture = setup(createResearchExperimentUpsert(query))
  fixture.store.persist.mockResolvedValue({ id: memoryId })
  return { ...fixture, query }
}

it('keeps the experiment tool hidden and unavailable without a writer', async () => {
  const { handle, store } = setup()
  const list = await (await handle(request('tools/list'))).json()
  expect(list.result.tools).toHaveLength(5)
  expect(list.result.tools.map(({ name }: { name: string }) => name)).not.toContain(experimentTool)
  const response = await (await handle(toolCall(experimentTool, experiment))).json()
  expect(response.result).toMatchObject({ isError: true, structuredContent: { error: 'tool_not_exposed' } })
  expect(store.persist).not.toHaveBeenCalled()
})

it('accepts only the dedicated writer identity and verify-full TLS in the optional database URL', () => {
  expect(baynResearchWriterDatabaseUrl(undefined)).toBeUndefined()
  expect(baynResearchWriterDatabaseUrl(' ')).toBeUndefined()
  const url = 'postgresql://bayn_research_writer@writer.invalid/bayn?sslmode=verify-full'
  expect(baynResearchWriterDatabaseUrl(url)?.href).toBe(url)
  const fqdnUri = 'postgresql://bayn_research_writer:secret@bayn-db-rw.bayn.svc.cluster.local:5432/bayn'
  expect(baynResearchWriterDatabaseUrl(fqdnUri)?.href).toBe(fqdnUri)
  const stagedFqdnUri = `${fqdnUri}?sslmode=verify-full&sslrootcert=/var/run/secrets/bayn-research-writer/ca.crt`
  expect(baynResearchWriterDatabaseUrl(stagedFqdnUri)?.href).toBe(stagedFqdnUri)
  for (const invalid of [
    url.replace('bayn_research_writer', 'bayn_app'),
    url.replace('bayn_research_writer', 'bayn_audit_ro'),
    url.replace('bayn_research_writer', 'bayn_research'),
    url.replace('bayn_research_writer', 'postgres'),
    'postgresql://writer.invalid/bayn?sslmode=verify-full',
    `${url}&user=bayn_app`,
    `${url}&USER=bayn_app`,
    `${url}&host=other.invalid`,
    `${url}&hostaddr=127.0.0.1`,
    `${url}&port=5433`,
    `${url}&dbname=other`,
    `${url}&database=other`,
    `${url}&ssl=false`,
    `${url}&ssl=0`,
    `${url}&ssl=no-verify`,
    `${url}&uselibpqcompat=true`,
    `${url}&sslmode=require`,
    `${url}&sslrootcert=`,
    url.replace('verify-full', 'disable'),
    url.replace('verify-full', 'allow'),
    url.replace('verify-full', 'prefer'),
    url.replace('verify-full', 'require'),
    url.replace('verify-full', 'verify-ca'),
    url.replace('verify-full', 'no-verify'),
    `${fqdnUri}/extra`,
    `${fqdnUri}#fragment`,
    'not-a-database-url',
  ]) {
    expect(() => baynResearchWriterDatabaseUrl(invalid), invalid).toThrow(
      'BAYN_RESEARCH_WRITER_DATABASE_URL must be a PostgreSQL URL for bayn_research_writer',
    )
  }
})

it('builds explicit verify-full TLS pool config without connectionString clobbering and fails closed on bad CA', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agents-writer-ca-'))
  const caPath = join(dir, 'ca.crt')
  const altCaPath = join(dir, 'alt-ca.crt')
  const badCaPath = join(dir, 'not-a-cert.txt')
  const samplePem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'
  const altPem = '-----BEGIN CERTIFICATE-----\nMIIC\n-----END CERTIFICATE-----\n'
  try {
    await writeFile(caPath, samplePem)
    await writeFile(altCaPath, altPem)
    await writeFile(badCaPath, 'not a pem certificate')

    const fqdnUrl =
      'postgresql://bayn_research_writer:pass%40word@bayn-db-rw.bayn.svc.cluster.local:5432/bayn?sslmode=verify-full'
    const config = baynResearchWriterPoolConfig(fqdnUrl, {
      BAYN_RESEARCH_WRITER_SSLROOTCERT: caPath,
      PGSSLROOTCERT: altCaPath,
    })
    expect(config).toBeDefined()
    expect(config?.connectionString).toBeUndefined()
    expect(config?.host).toBe('bayn-db-rw.bayn.svc.cluster.local')
    expect(config?.port).toBe(5432)
    expect(config?.user).toBe('bayn_research_writer')
    expect(config?.password).toBe('pass@word')
    expect(config?.database).toBe('bayn')
    expect(config?.ssl).toEqual({
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
      ca: samplePem,
    })

    // Exact staged DSN forms: literal and percent-encoded sslrootcert query parameter (plus optional target_session_attrs).
    for (const stagedDsn of [
      `${fqdnUrl}&sslrootcert=${caPath}`,
      `${fqdnUrl}&sslrootcert=${encodeURIComponent(caPath)}`,
      `${fqdnUrl}&sslrootcert=${caPath}&target_session_attrs=read-write`,
    ]) {
      const stagedConfig = baynResearchWriterPoolConfig(stagedDsn, {
        BAYN_RESEARCH_WRITER_SSLROOTCERT: altCaPath,
        PGSSLROOTCERT: altCaPath,
      })
      expect(stagedConfig?.host).toBe('bayn-db-rw.bayn.svc.cluster.local')
      expect(stagedConfig?.ssl).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.3', ca: samplePem })
    }

    // Preserve strict per-pool trust: PGSSLROOTCERT belongs to agents-db-next and never leaks into the Bayn writer pool.
    const isolatedEnv = { PGSSLROOTCERT: join(dir, 'agents-db-only-missing.crt') }
    expect(resolveAgentsDatabaseConfig(isolatedEnv).caCertPath).toBe(isolatedEnv.PGSSLROOTCERT)
    const isolatedWriter = baynResearchWriterPoolConfig(fqdnUrl, isolatedEnv)
    expect(isolatedWriter?.ssl).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.3' })

    // Omitting sslmode (standard CNPG fqdn-uri) still enforces verify-full with the mounted CA.
    const bareFqdn = 'postgresql://bayn_research_writer:pw@bayn-db-rw.bayn.svc.cluster.local:5432/bayn'
    const bareConfig = baynResearchWriterPoolConfig(bareFqdn, { BAYN_RESEARCH_WRITER_SSLROOTCERT: caPath })
    expect(bareConfig?.ssl).toEqual({ rejectUnauthorized: true, minVersion: 'TLSv1.3', ca: samplePem })

    expect(() =>
      baynResearchWriterPoolConfig(fqdnUrl, { BAYN_RESEARCH_WRITER_SSLROOTCERT: join(dir, 'missing.crt') }),
    ).toThrow('BAYN_RESEARCH_WRITER_SSLROOTCERT must point to a readable PEM CA certificate')
    expect(() => baynResearchWriterPoolConfig(fqdnUrl, { BAYN_RESEARCH_WRITER_SSLROOTCERT: badCaPath })).toThrow(
      'BAYN_RESEARCH_WRITER_SSLROOTCERT must contain a PEM CA certificate',
    )
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
})

it('enforces real pg Pool TLS 1.3 verify-full certificate and hostname/IP verification', async () => {
  const execFileAsync = promisify(execFile)
  const dir = await mkdtemp(join(tmpdir(), 'agents-writer-tls-'))
  const runOpenssl = (args: string[]) => execFileAsync('openssl', args, { cwd: dir })

  const createCa = async (prefix: string) => {
    await runOpenssl(['genrsa', '-out', `${prefix}.key`, '2048'])
    await runOpenssl([
      'req',
      '-x509',
      '-new',
      '-nodes',
      '-key',
      `${prefix}.key`,
      '-sha256',
      '-days',
      '2',
      '-subj',
      `/CN=${prefix}`,
      '-out',
      `${prefix}.crt`,
    ])
  }

  const createLeaf = async (prefix: string, caPrefix: string, cn: string, san: string) => {
    await writeFile(join(dir, `${prefix}.ext`), `subjectAltName=${san}\nextendedKeyUsage=serverAuth\n`)
    await runOpenssl(['genrsa', '-out', `${prefix}.key`, '2048'])
    await runOpenssl(['req', '-new', '-key', `${prefix}.key`, '-subj', `/CN=${cn}`, '-out', `${prefix}.csr`])
    await runOpenssl([
      'x509',
      '-req',
      '-in',
      `${prefix}.csr`,
      '-CA',
      `${caPrefix}.crt`,
      '-CAkey',
      `${caPrefix}.key`,
      '-CAcreateserial',
      '-out',
      `${prefix}.crt`,
      '-days',
      '2',
      '-sha256',
      '-extfile',
      `${prefix}.ext`,
    ])
  }

  const startPgTlsResponder = async (options: {
    rejectSsl?: boolean
    key?: string
    cert?: string
    maxVersion?: 'TLSv1.2' | 'TLSv1.3'
  }) => {
    let handshakes = 0
    const sockets = new Set<{ destroy: () => void }>()
    const server = createNetServer((socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      socket.once('data', (chunk) => {
        // PostgreSQL SSLRequest: 8 bytes (len=8, code=80877103).
        if (!Buffer.isBuffer(chunk) || chunk.length !== 8 || chunk.readInt32BE(4) !== 80877103) {
          socket.destroy()
          return
        }
        if (options.rejectSsl) {
          socket.write('N')
          socket.end()
          return
        }
        socket.write('S')
        const tlsSocket = new TLSSocket(socket, {
          isServer: true,
          key: options.key,
          cert: options.cert,
          ...(options.maxVersion ? { maxVersion: options.maxVersion } : {}),
        })
        sockets.add(tlsSocket)
        tlsSocket.once('close', () => sockets.delete(tlsSocket))
        tlsSocket.on('error', () => tlsSocket.destroy())
        tlsSocket.once('secure', () => {
          handshakes += 1
          // After TLS succeeds, respond to PG startup with AuthenticationOk + ReadyForQuery so pg.Pool connects.
          tlsSocket.once('data', () => {
            const authOk = Buffer.from([0x52, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00])
            const ready = Buffer.from([0x5a, 0x00, 0x00, 0x00, 0x05, 0x49])
            tlsSocket.write(Buffer.concat([authOk, ready]))
          })
        })
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP port')
    return {
      port: address.port,
      handshakes: () => handshakes,
      close: async () => {
        for (const socket of sockets) socket.destroy()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      },
    }
  }

  try {
    await createCa('good-ca')
    await createCa('other-ca')
    await createLeaf('good-server', 'good-ca', 'localhost', 'DNS:localhost,IP:127.0.0.1')
    await createLeaf(
      'wrong-host-server',
      'good-ca',
      'bayn-db-ro.bayn.svc.cluster.local',
      'DNS:bayn-db-ro.bayn.svc.cluster.local',
    )

    const goodKey = await readFile(join(dir, 'good-server.key'), 'utf8')
    const goodCert = await readFile(join(dir, 'good-server.crt'), 'utf8')
    const wrongHostKey = await readFile(join(dir, 'wrong-host-server.key'), 'utf8')
    const wrongHostCert = await readFile(join(dir, 'wrong-host-server.crt'), 'utf8')
    const goodCaPath = join(dir, 'good-ca.crt')
    const otherCaPath = join(dir, 'other-ca.crt')

    // 1. Positive: valid CA + matching DNS SAN (localhost) AND matching IP SAN (127.0.0.1), via both DSN sslrootcert and env.
    const goodServer = await startPgTlsResponder({ key: goodKey, cert: goodCert })
    try {
      for (const [target, env] of [
        [
          `postgresql://bayn_research_writer:pw@localhost:${goodServer.port}/bayn?sslmode=verify-full&sslrootcert=${goodCaPath}`,
          { PGSSLROOTCERT: otherCaPath },
        ],
        [
          `postgresql://bayn_research_writer:pw@localhost:${goodServer.port}/bayn?sslmode=verify-full`,
          { BAYN_RESEARCH_WRITER_SSLROOTCERT: goodCaPath, PGSSLROOTCERT: otherCaPath },
        ],
        [
          `postgresql://bayn_research_writer:pw@127.0.0.1:${goodServer.port}/bayn`,
          { BAYN_RESEARCH_WRITER_SSLROOTCERT: goodCaPath },
        ],
      ] as const) {
        const pool = new Pool(baynResearchWriterPoolConfig(target, env))
        try {
          const client = await pool.connect()
          client.release()
        } finally {
          await pool.end()
        }
      }
      expect(goodServer.handshakes()).toBe(3)

      // 2. Negative: untrusted CA rejected.
      const wrongCaPool = new Pool(
        baynResearchWriterPoolConfig(
          `postgresql://bayn_research_writer:pw@localhost:${goodServer.port}/bayn?sslmode=verify-full`,
          { BAYN_RESEARCH_WRITER_SSLROOTCERT: otherCaPath },
        ),
      )
      try {
        await expect(wrongCaPool.connect()).rejects.toThrow(/certificate|self-signed|unable to verify/i)
      } finally {
        await wrongCaPool.end()
      }
    } finally {
      await goodServer.close()
    }

    // 3. Negative: valid CA but mismatched hostname SAN rejected (proves verify-full, not verify-ca).
    const wrongHostServer = await startPgTlsResponder({ key: wrongHostKey, cert: wrongHostCert })
    try {
      for (const host of ['localhost', '127.0.0.1']) {
        const mismatchPool = new Pool(
          baynResearchWriterPoolConfig(
            `postgresql://bayn_research_writer:pw@${host}:${wrongHostServer.port}/bayn?sslmode=verify-full`,
            { BAYN_RESEARCH_WRITER_SSLROOTCERT: goodCaPath },
          ),
        )
        try {
          await expect(mismatchPool.connect()).rejects.toThrow(/altname|hostname|identity|not in the cert/i)
        } finally {
          await mismatchPool.end()
        }
      }
    } finally {
      await wrongHostServer.close()
    }

    // 4. Negative: TLS 1.2-only server rejected (enforces TLSv1.3 minimum matching bayn-db).
    const tls12Server = await startPgTlsResponder({ key: goodKey, cert: goodCert, maxVersion: 'TLSv1.2' })
    try {
      const tls12Pool = new Pool(
        baynResearchWriterPoolConfig(
          `postgresql://bayn_research_writer:pw@localhost:${tls12Server.port}/bayn?sslmode=verify-full`,
          { BAYN_RESEARCH_WRITER_SSLROOTCERT: goodCaPath },
        ),
      )
      try {
        await expect(tls12Pool.connect()).rejects.toThrow(/protocol|version|handshake|ECONNRESET|ended/i)
      } finally {
        await tls12Pool.end()
      }
    } finally {
      await tls12Server.close()
    }

    // 5. Negative: plaintext-only server rejected.
    const plainServer = await startPgTlsResponder({ rejectSsl: true })
    try {
      const plainPool = new Pool(
        baynResearchWriterPoolConfig(
          `postgresql://bayn_research_writer:pw@localhost:${plainServer.port}/bayn?sslmode=verify-full`,
          { BAYN_RESEARCH_WRITER_SSLROOTCERT: goodCaPath },
        ),
      )
      try {
        await expect(plainPool.connect()).rejects.toThrow(/does not support SSL/i)
      } finally {
        await plainPool.end()
      }
    } finally {
      await plainServer.close()
    }
  } finally {
    await rm(dir, { force: true, recursive: true })
  }
})

it('exposes the strict schema and saves the Bayn row before acknowledging the memory note', async () => {
  const { handle, query, store } = setupWriter()
  const list = await (await handle(request('tools/list'))).json()
  expect(list.result.tools).toContainEqual(
    expect.objectContaining({
      name: experimentTool,
      inputSchema: expect.objectContaining({ additionalProperties: false }),
    }),
  )
  const { result } = await (await handle(toolCall(experimentTool, experiment))).json()
  expect(result.structuredContent).toEqual({
    experiment_id: experiment.experiment_id,
    verdict: experiment.verdict,
    memory_id: memoryId,
  })
  expect(query).toHaveBeenCalledWith(expect.stringMatching(/^SELECT public\.upsert_research_experiment\(/), [
    experiment.experiment_id,
    experiment.date,
    experiment.hypothesis,
    experiment.universe,
    experiment.compute_target,
    experiment.dev_cpcv_pbo,
    experiment.dev_dsr,
    experiment.corr_vs_b0,
    experiment.corr_vs_macro_v3,
    experiment.verdict,
    JSON.stringify(experiment.holdout_cost_surface),
    experiment.artifact_s3_uri,
    experiment.artifact_sha256,
    experiment.git_commit,
    experiment.notes,
  ])
  expect(query).toHaveBeenCalledOnce()
  expect(store.persist).toHaveBeenCalledOnce()
  expect(query.mock.invocationCallOrder[0]).toBeLessThan(store.persist.mock.invocationCallOrder[0])
  const [note] = store.persist.mock.calls[0]
  expect(note).toMatchObject({
    namespace: 'bayn-alpha-research',
    summary: 'ALPHA-EXPERIMENT: NO_PROMOTION',
    tags: [experiment.experiment_id, experiment.verdict],
    metadata: {
      agentRunUid: 'run-uid',
      agentRunNamespace: 'synthesis',
      repository: 'proompteng/lab',
      commit: experiment.git_commit,
      artifactUri: experiment.artifact_s3_uri,
    },
  })
  expect(JSON.parse(note.content)).toMatchObject({
    experiment_id: experiment.experiment_id,
    hypothesis: experiment.hypothesis,
    verdict: experiment.verdict,
    dev_cpcv_pbo: experiment.dev_cpcv_pbo,
    artifact_sha256: experiment.artifact_sha256,
  })
})

const developmentNotes = (changes: Record<string, unknown> = {}) =>
  JSON.stringify({
    evidence_scope: 'development',
    dev_metrics: { pnl_usd: 0, sharpe: null, trial: 'first' },
    failure_modes: ['Costs erased gross returns.'],
    ...changes,
  })

it('keeps development-only measurements out of the holdout on both writes', async () => {
  const { handle, query, store } = setupWriter()
  const notes = developmentNotes()
  const args = { ...experiment, holdout_cost_surface: {}, notes }
  const { result } = await (await handle(toolCall(experimentTool, args))).json()
  expect(result.structuredContent.verdict).toBe('NO_PROMOTION')
  expect(query).toHaveBeenCalledTimes(1)
  const parameters = query.mock.calls[0]?.[1]
  expect(parameters?.[10]).toBe('{}')
  expect(parameters?.[14]).toBe(notes)
  expect(store.persist).toHaveBeenCalledTimes(1)
  expect(JSON.parse(store.persist.mock.calls[0][0].content)).toMatchObject({ evidence_scope: 'development' })
})

it('does not let anonymous or inactive runs reach the writer', async () => {
  const { handle, query, store, run } = setupWriter()
  const args = { name: experimentTool, arguments: experiment }
  expect((await handle(request('tools/call', args, ''))).status).toBe(401)
  run.status.phase = 'Succeeded'
  expect((await handle(request('tools/call', args))).status).toBe(403)
  expect(query).not.toHaveBeenCalled()
  expect(store.persist).not.toHaveBeenCalled()
})

it.each([
  ['abbreviated commit', { git_commit: 'abc1234' }],
  ['bad SHA-256', { artifact_sha256: 'z'.repeat(64) }],
  ['nonterminal verdict', { verdict: 'RUNNING' }],
  ['out-of-range PBO', { dev_cpcv_pbo: -0.01 }],
  ['coerced PBO', { dev_cpcv_pbo: '0.1' }],
  ['out-of-range DSR', { dev_dsr: 1.01 }],
  ['out-of-range B0 correlation', { corr_vs_b0: 1.01 }],
  ['out-of-range Macro V3 correlation', { corr_vs_macro_v3: -1.01 }],
  ['missing nullable metric', { dev_dsr: undefined }],
  ['impossible calendar date', { date: '2026-02-29' }],
  ['untyped date', { date: '2026-11-29T00:00:00Z' }],
  ['empty universe', { universe: [] }],
  ['blank universe item', { universe: [' '] }],
  ['empty cost tiers', { holdout_cost_surface: {} }],
  ['status-only promotion', { verdict: 'PROMOTED', holdout_cost_surface: { sealed_holdout: { status: 'untouched' } } }],
  ['development promotion', { verdict: 'PROMOTED', holdout_cost_surface: {}, notes: developmentNotes() }],
  ['contradictory holdout', { notes: developmentNotes() }],
  ['unknown scope', { holdout_cost_surface: {}, notes: developmentNotes({ evidence_scope: 'validation' }) }],
  ['missing measurement', { holdout_cost_surface: {}, notes: developmentNotes({ dev_metrics: { pnl: null } }) }],
  ['only text', { holdout_cost_surface: {}, notes: developmentNotes({ dev_metrics: { pnl: 'unknown' } }) }],
  ['bad measurement', { holdout_cost_surface: {}, notes: developmentNotes({ dev_metrics: { n: 1, ok: true } }) }],
  ['missing reason', { holdout_cost_surface: {}, notes: developmentNotes({ failure_modes: [] }) }],
  ['blank reason', { holdout_cost_surface: {}, notes: developmentNotes({ failure_modes: ['  '] }) }],
  ['empty tier metrics', { holdout_cost_surface: { '5bp': {} } }],
  ['blank metric name', { holdout_cost_surface: { '5bp': { ' ': null } } }],
  ['non-scalar metric', { holdout_cost_surface: { '5bp': { sharpe: [1] } } }],
  ['boolean metric', { holdout_cost_surface: { '5bp': { qualified: true } } }],
  ['non-S3 receipt URI', { artifact_s3_uri: 'https://example.test/receipt.json' }],
  ['missing S3 object', { artifact_s3_uri: 's3://bayn-research/' }],
  ['signed S3 URI', { artifact_s3_uri: 's3://bayn-research/receipt.json?signature=abc' }],
  ['injected provenance', { agentRunUid: 'another-run' }],
  ['invalid notes type', { notes: 42 }],
])('rejects %s before either write', async (_reason, patch) => {
  const { handle, query, store } = setupWriter()
  const { result } = await (await handle(toolCall(experimentTool, { ...experiment, ...patch }))).json()
  expect(result).toMatchObject({ isError: true, structuredContent: { error: 'argument_denied' } })
  expect(query).not.toHaveBeenCalled()
  expect(store.persist).not.toHaveBeenCalled()
})

it('rejects sensitive keys and values even when omitted from the memory summary', async () => {
  const { handle, query, store } = setupWriter()
  const secret = 'ghp_testCredential'
  for (const patch of [
    { notes: secret },
    {
      holdout_cost_surface: {},
      notes: developmentNotes({ failure_modes: [secret] }).replace('ghp_', 'ghp\\u005f'),
    },
    { holdout_cost_surface: { '5bp': { status: secret } } },
    { holdout_cost_surface: { '5bp': { [secret]: 'dev only' } } },
  ]) {
    const response = await (await handle(toolCall(experimentTool, { ...experiment, ...patch }))).text()
    expect(response).not.toContain(secret)
    expect(JSON.parse(response).result).toMatchObject({
      isError: true,
      structuredContent: { error: 'sensitive_input' },
    })
  }
  expect(query).not.toHaveBeenCalled()
  expect(store.persist).not.toHaveBeenCalled()
})

it('binds SQL-like inputs as values and accepts omitted S3 references and notes', async () => {
  const { handle, query } = setupWriter()
  const payload = "SPY'); DROP TABLE public.orders; --"
  const { result } = await (
    await handle(
      toolCall(experimentTool, {
        ...experiment,
        hypothesis: payload,
        universe: [payload],
        artifact_s3_uri: undefined,
        notes: undefined,
      }),
    )
  ).json()
  expect(result.structuredContent.memory_id).toBe(memoryId)
  const [statement, parameters] = query.mock.calls[0]
  expect(statement).not.toContain(payload)
  expect(statement.match(/\$\d+/g)).toEqual(Array.from({ length: 15 }, (_, index) => `$${index + 1}`))
  expect(parameters[2]).toBe(payload)
  expect(parameters[3]).toEqual([payload])
  expect(parameters[11]).toBeNull()
  expect(parameters[14]).toBeNull()
})

it('does not attempt a memory save when the Bayn upsert is unconfirmed', async () => {
  const { handle, query, store } = setupWriter()
  query.mockRejectedValueOnce(new Error('internal connection information'))
  const response = await (await handle(toolCall(experimentTool, experiment))).text()
  expect(response).not.toContain('internal connection information')
  expect(JSON.parse(response).result).toMatchObject({
    isError: true,
    structuredContent: { error: 'research_write_unconfirmed' },
  })
  expect(store.persist).not.toHaveBeenCalled()
})

it('reports an incomplete save and retries with identical SQL and memory inputs', async () => {
  const { handle, query, store } = setupWriter()
  store.persist.mockRejectedValueOnce(new Error('internal embedding information'))
  const response = await (await handle(toolCall(experimentTool, experiment))).text()
  expect(response).not.toContain('internal embedding information')
  expect(JSON.parse(response).result).toMatchObject({
    isError: true,
    structuredContent: { error: 'research_memory_unconfirmed' },
  })
  const { result } = await (await handle(toolCall(experimentTool, experiment))).json()
  expect(result.structuredContent.memory_id).toBe(memoryId)
  expect(query).toHaveBeenCalledTimes(2)
  expect(query.mock.calls[0]).toEqual(query.mock.calls[1])
  expect(store.persist).toHaveBeenCalledTimes(2)
  expect(store.persist.mock.calls[0][0]).toEqual(store.persist.mock.calls[1][0])
})

it('rejects anonymous, invalid-audience and non-AgentRun requests before storage', async () => {
  const { handle, review, job, store } = setup()
  expect((await handle(request('tools/list', undefined, ''))).status).toBe(401)
  expect((await handle(request('tools/list', undefined, 'unknown-token'))).status).toBe(401)
  const audiences = review.audiences
  review.audiences = ['unrelated']
  expect((await handle(request('tools/list'))).status).toBe(401)
  review.audiences = audiences
  job.metadata.ownerReferences = []
  expect((await handle(toolCall('persist_memory', validNote))).status).toBe(403)
  expect(store.persist).not.toHaveBeenCalled()
})

it('does not forward control-plane tools, methods or HTTP routes', async () => {
  const { handle, store } = setup()
  for (const name of ['create_agent_run', 'cancel_agent_run', 'rerun_agent_run', 'execute_sql', '__proto__']) {
    const result = await (await handle(toolCall(name, {}))).json()
    expect(result.result).toMatchObject({ isError: true, structuredContent: { error: 'tool_not_exposed' } })
  }
  expect((await handle(request('tools/list', undefined, undefined, '/v1/agent-runs'))).status).toBe(404)
  expect(store.persist).not.toHaveBeenCalled()
  expect(store.retire).not.toHaveBeenCalled()
})

it.each([
  'sk-proj-fakeCredential',
  'ghp_testCredential',
  'github_pat_testCredential',
  'AKIA0000000000000000',
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  'postgres://demo:fake-password@localhost/db',
  'RefreshToken: fake-value',
  'Bearer not-a-real-token',
  'fixture@example.test',
  '000-00-0000',
  '(202) 555-0123',
  'g\u200bhp_testCredential',
])('rejects sensitive submissions without echoing input (%s)', async (content) => {
  const { handle, store } = setup()
  const response = await handle(toolCall('persist_memory', { ...validNote, content }))
  const body = await response.text()
  expect(body).not.toContain(content)
  expect(JSON.parse(body).result).toMatchObject({ isError: true, structuredContent: { error: 'sensitive_input' } })
  expect(store.persist).not.toHaveBeenCalled()
})

it('checks every write field and refuses spoofed provenance or oversized notes', async () => {
  const { handle, store } = setup()
  for (const patch of [
    { namespace: 'fixture@example.test' },
    { summary: 'ghp_testCredential' },
    { tags: ['sk-proj-fakeCredential'] },
    { verification: 'Bearer not-a-real-token' },
    { artifactUri: 's3://agents-artifacts/github_pat_testCredential' },
  ]) {
    const result = await (await handle(toolCall('persist_memory', { ...validNote, ...patch }))).json()
    expect(result.result.structuredContent.error).toBe('sensitive_input')
  }
  for (const patch of [
    { metadata: { agentRunUid: 'forged' } },
    { repository: 'another/repository' },
    { commit: 'abc' },
    { content: '🚀'.repeat(2_001) },
    { artifactUri: 'https://example.test/upload?secret=not-allowed' },
  ]) {
    const result = await (await handle(toolCall('persist_memory', { ...validNote, ...patch }))).json()
    expect(result.result.structuredContent.error).toBe('argument_denied')
  }
  const huge = await handle(toolCall('persist_memory', { ...validNote, content: 'a'.repeat(maxMemoryMcpRequestBytes) }))
  expect(huge.status).toBe(413)
  const retire = await (
    await handle(
      toolCall('memory_retire', {
        id: '11111111-1111-4111-8111-111111111111',
        replacementId: '22222222-2222-4222-8222-222222222222',
        retirementReason: 'Do not store fixture@example.test',
      }),
    )
  ).json()
  expect(retire.result.structuredContent.error).toBe('sensitive_input')
  const search = await (await handle(toolCall('retrieve_memory', { query: 'github_pat_testCredential' }))).json()
  expect(search.result.structuredContent.error).toBe('sensitive_input')
  expect(store.persist).not.toHaveBeenCalled()
  expect(store.retrieve).not.toHaveBeenCalled()
  expect(store.get).not.toHaveBeenCalled()
  expect(store.retire).not.toHaveBeenCalled()
})

it('runs the bundled stdio bridge through HTTP with a rotating projected token', async () => {
  const { handle, rotate, store } = setup()
  const directory = await mkdtemp(join(tmpdir(), 'agents-memory-bridge-'))
  const tokenPath = join(directory, 'token')
  const client = new Client({ name: 'memory-test', version: '1' })
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const result = await handle(
      new Request(`http://127.0.0.1${request.url}`, {
        method: request.method,
        headers: new Headers(request.headers as Record<string, string>),
        ...(request.method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
      }),
    )
    response.writeHead(result.status, Object.fromEntries(result.headers))
    response.end(Buffer.from(await result.arrayBuffer()))
  })
  try {
    const entry = fileURLToPath(new URL('../../scripts/codex/memory-mcp-bridge.ts', import.meta.url))
    const outfile = join(directory, 'bridge.js')
    await promisify(execFile)('bun', ['build', entry, '--target', 'bun', '--outfile', outfile])
    await writeFile(tokenPath, 'test-projected-token\n')
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test TCP address')
    await client.connect(
      new StdioClientTransport({
        command: 'bun',
        args: [outfile],
        env: { AGENTS_MEMORY_MCP_URL: `http://127.0.0.1:${address.port}/mcp`, AGENTS_MEMORY_MCP_TOKEN_PATH: tokenPath },
      }),
      { timeout: 5000 },
    )
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
      'retrieve_memory',
      'persist_memory',
      'memory_list',
      'memory_get',
      'memory_retire',
    ])
    rotate('new-projected-token')
    await writeFile(tokenPath, 'new-projected-token\n')
    const result = await client.callTool(
      { name: 'retrieve_memory', arguments: { query: 'AgentRun state' } },
      CallToolResultSchema,
    )
    expect(result.structuredContent).toEqual({
      status: { state: 'ready', canonical: 'ready', knowledge: 'disabled' },
      memories: [],
    })
    expect(store.retrieve).toHaveBeenCalledOnce()
  } finally {
    await client.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(directory, { force: true, recursive: true })
  }
})
