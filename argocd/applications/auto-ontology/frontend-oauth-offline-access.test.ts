import { expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'

import { patchChunksDir, patchOAuthSessionCheck } from './frontend-oauth-offline-access.mjs'

// Exact minified opaque-token validator shape from nvcr.io/nvidia/auto-ontology-frontend:1.4.0.
const SERVER_CHUNK_VALIDATOR =
  'async function ts(e,t,i,n){let o,a,c=i;let l=await e.context.adapter.findOne({model:"oauthAccessToken",where:[{field:"token",value:c}]});if(!l)throw Error("not found");if(!l.expiresAt||l.expiresAt<new Date||l.revoked)return ti();let u=l.sessionId??void 0;if(u){let t=await e.context.adapter.findOne({model:"session",where:[{field:"id",value:u}]});if(!t||t.expiresAt<new Date)return ti()}l.userId&&(a=await e.context.internalAdapter.findUserById(l?.userId));return{payload:{active:!0,client_id:l.clientId,sub:a?.id,sid:u,scope:l.scopes?.join(" ")},requestedUserInfoClaims:[]}}'

const SSR_CHUNK_VALIDATOR =
  'async function bc(a,b,i,e){let f,h;let j=await a.context.adapter.findOne({model:"oauthAccessToken",where:[{field:"token",value:i}]});if(!j)throw Error("not found");if(!j.expiresAt||j.expiresAt<new Date||j.revoked)return bd();let l=j.sessionId??void 0;if(l){let b=await a.context.adapter.findOne({model:"session",where:[{field:"id",value:l}]});if(!b||b.expiresAt<new Date)return bd()}j.userId&&(h=await a.context.internalAdapter.findUserById(j?.userId));return{payload:{active:!0,client_id:j.clientId,sub:h?.id,sid:l,scope:j.scopes?.join(" ")},requestedUserInfoClaims:[]}}'

type TokenRow = {
  clientId: string
  sessionId: string | null
  userId: string
  expiresAt: Date
  revoked: Date | null
  scopes: string[]
}

type SessionRow = { id: string; expiresAt: Date } | null

function compileValidator(source: string, fnName: 'ts' | 'bc', inactiveName: 'ti' | 'bd') {
  const { patched, matches } = patchOAuthSessionCheck(source, `${fnName}.js`)
  expect(matches).toBe(1)
  const sandbox: Record<string, unknown> = {
    Date,
    Error,
    [inactiveName]: () => ({ payload: { active: false }, requestedUserInfoClaims: [] }),
  }
  vm.runInNewContext(`${patched}; globalThis.__fn = ${fnName};`, sandbox)
  return sandbox.__fn as (
    ctx: {
      context: {
        adapter: { findOne: (q: { model: string }) => Promise<TokenRow | SessionRow> }
        internalAdapter: { findUserById: (id: string) => Promise<{ id: string }> }
      }
    },
    opts: Record<string, unknown>,
    token: string,
    clientId?: string,
  ) => Promise<{ payload: { active: boolean; sid?: string; sub?: string; client_id?: string } }>
}

function makeCtx(tokenRow: TokenRow, sessionRow: SessionRow) {
  return {
    context: {
      adapter: {
        findOne: async ({ model }: { model: string }) =>
          model === 'oauthAccessToken' ? tokenRow : sessionRow,
      },
      internalAdapter: {
        findUserById: async (id: string) => ({ id }),
      },
    },
  }
}

test.each([
  ['server chunk', SERVER_CHUNK_VALIDATOR, 'ts' as const, 'ti' as const],
  ['ssr chunk', SSR_CHUNK_VALIDATOR, 'bc' as const, 'bd' as const],
])('%s allows offline_access tokens after browser session expiry while preserving revocation and non-offline checks', async (_label, source, fnName, inactiveName) => {
  const validate = compileValidator(source, fnName, inactiveName)
  const future = new Date(Date.now() + 3600_000)
  const past = new Date(Date.now() - 3600_000)

  // 1. offline_access token with expired browser session succeeds and drops stale sid.
  const expiredSession = await validate(
    makeCtx(
      {
        clientId: 'opencode-client',
        sessionId: 'sess-expired',
        userId: 'user-1',
        expiresAt: future,
        revoked: null,
        scopes: ['openid', 'profile', 'email', 'offline_access'],
      },
      { id: 'sess-expired', expiresAt: past },
    ),
    {},
    'opaque-token',
  )
  expect(expiredSession.payload).toMatchObject({
    active: true,
    client_id: 'opencode-client',
    sub: 'user-1',
    sid: undefined,
  })

  // 2. offline_access token whose session row was deleted also succeeds with sid cleared.
  const missingSession = await validate(
    makeCtx(
      {
        clientId: 'codex-client',
        sessionId: 'sess-deleted',
        userId: 'user-1',
        expiresAt: future,
        revoked: null,
        scopes: ['openid', 'offline_access'],
      },
      null,
    ),
    {},
    'opaque-token',
  )
  expect(missingSession.payload.active).toBe(true)
  expect(missingSession.payload.sid).toBeUndefined()

  // 3. Non-offline_access token still fails closed when its session has expired.
  const nonOffline = await validate(
    makeCtx(
      {
        clientId: 'browser-client',
        sessionId: 'sess-expired',
        userId: 'user-1',
        expiresAt: future,
        revoked: null,
        scopes: ['openid', 'profile', 'email'],
      },
      { id: 'sess-expired', expiresAt: past },
    ),
    {},
    'opaque-token',
  )
  expect(nonOffline.payload.active).toBe(false)

  // 4. Revoked offline_access access token still fails closed.
  const revoked = await validate(
    makeCtx(
      {
        clientId: 'opencode-client',
        sessionId: 'sess-expired',
        userId: 'user-1',
        expiresAt: future,
        revoked: past,
        scopes: ['openid', 'offline_access'],
      },
      { id: 'sess-expired', expiresAt: past },
    ),
    {},
    'opaque-token',
  )
  expect(revoked.payload.active).toBe(false)

  // 5. Expired offline_access access token still fails closed.
  const expiredToken = await validate(
    makeCtx(
      {
        clientId: 'opencode-client',
        sessionId: 'sess-active',
        userId: 'user-1',
        expiresAt: past,
        revoked: null,
        scopes: ['openid', 'offline_access'],
      },
      { id: 'sess-active', expiresAt: future },
    ),
    {},
    'opaque-token',
  )
  expect(expiredToken.payload.active).toBe(false)
})

test('patchChunksDir patches nested chunks and fails closed when an upgraded image has zero matches', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-oauth-patch-'))
  try {
    const src = path.join(tmp, 'src')
    const dst = path.join(tmp, 'dst')
    fs.mkdirSync(path.join(src, 'ssr'), { recursive: true })
    fs.writeFileSync(path.join(src, 'a.js'), SERVER_CHUNK_VALIDATOR, 'utf8')
    fs.writeFileSync(path.join(src, 'ssr', 'b.js'), SSR_CHUNK_VALIDATOR, 'utf8')
    fs.writeFileSync(path.join(src, 'unchanged.js'), 'export const ok = 1;\n', 'utf8')

    const result = patchChunksDir(src, dst)
    expect(result.patchedFiles.sort()).toEqual(['a.js', path.join('ssr', 'b.js')])
    expect(result.totalMatches).toBe(2)
    expect(fs.readFileSync(path.join(dst, 'unchanged.js'), 'utf8')).toBe('export const ok = 1;\n')

    const emptySrc = path.join(tmp, 'empty-src')
    const emptyDst = path.join(tmp, 'empty-dst')
    fs.mkdirSync(emptySrc, { recursive: true })
    fs.writeFileSync(path.join(emptySrc, 'noop.js'), 'export const x = 2;\n', 'utf8')
    expect(() => patchChunksDir(emptySrc, emptyDst)).toThrow(/0 chunks matched/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('CLI executes when invoked through a Kubernetes ConfigMap-style symlink', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-oauth-symlink-'))
  try {
    const src = path.join(tmp, 'src')
    const dst = path.join(tmp, 'dst')
    const link = path.join(tmp, 'frontend-oauth-offline-access.mjs')
    fs.mkdirSync(src, { recursive: true })
    fs.writeFileSync(path.join(src, 'server.js'), SERVER_CHUNK_VALIDATOR, 'utf8')
    fs.symlinkSync(path.join(import.meta.dir, 'frontend-oauth-offline-access.mjs'), link)

    const run = Bun.spawnSync(['node', link, src, dst], { stderr: 'pipe', stdout: 'pipe' })
    expect(run.exitCode).toBe(0)
    expect(run.stdout.toString()).toContain('[oauth-offline-access] patched 1 chunk(s)')
    expect(fs.readFileSync(path.join(dst, 'server.js'), 'utf8')).toContain(
      'scopes?.includes("offline_access")',
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
