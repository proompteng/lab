import { mkdir, open, rename } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { NodeRuntime } from '@effect/platform-node'
import { S3Client } from 'bun'
import { Config, Data, Effect, Redacted } from 'effect'

import { sources } from '@/tools/noise-area-study-data'
import { receipts } from '@/tools/research/etf/pure-etf-dual-horizon-data'

const bucket = 'agents-artifacts'
const development = sources.development
const stageObjects = [
  [development.manifest, 'sip-manifest.json', development.manifestSha256],
  [development.calendar, 'sip-calendar.json', development.calendarSha256],
  [development.bars, 'sip.tsv.gz', receipts.datasets.blind.sha256],
] as const

async function sha256(body: ReadableStream<Uint8Array>) {
  const hash = new Bun.CryptoHasher('sha256')
  for await (const block of body) hash.update(block)
  return hash.digest('hex')
}

async function get(client: S3Client, key: string) {
  const response = await fetch(client.presign(key, { expiresIn: 300 }), {
    redirect: 'error',
    decompress: false,
  }).catch(() => {
    throw new Error(`S3 transport failed for ${key}`)
  })
  if (!response.ok || response.body === null) {
    await response.body?.cancel()
    throw new Error(`S3 read returned HTTP ${response.status} for ${key}`)
  }
  return response.body
}

async function stage(client: S3Client, directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  for (const [key, name, expected] of stageObjects) {
    const path = join(directory, name)
    const existing = Bun.file(path)
    if (await existing.exists()) {
      if ((await sha256(existing.stream())) !== expected)
        throw new Error(`Existing staging file fails its pin: ${name}`)
      continue
    }
    const partial = path + '.partial'
    const handle = await open(partial, 'wx', 0o600)
    const hash = new Bun.CryptoHasher('sha256')
    try {
      for await (const block of await get(client, key)) {
        hash.update(block)
        await handle.writeFile(block)
      }
    } finally {
      await handle.close()
    }
    if (hash.digest('hex') !== expected) throw new Error(`S3 pin mismatch for ${key}`)
    await rename(partial, path)
  }
}

async function publish(client: S3Client, directory: string) {
  const native: unknown = await Bun.file(join(directory, 'native.json')).json()
  if (typeof native !== 'object' || native === null || !('backend' in native)) {
    throw new Error('ALPHA-32 publication requires a native compute receipt')
  }
  const backend = native.backend
  if (backend !== 'cpu' && backend !== 'cuda') throw new Error('Unknown ALPHA-32 compute backend')
  const prefix = `bayn-research-experiments/alpha32${backend === 'cpu' ? '/cpu-diagnostic' : ''}`
  const outputs = [
    ['canonical.json', 'bayn-research-results/ALPHA-32', '.json'],
    ['formal-evidence.json.gz', prefix, '.json.gz'],
    ['checkpoint.npz', prefix, '.npz'],
  ] as const
  const result = new Map<string, { uri: string; sha256: string }>()
  for (const [name, prefix, extension] of outputs) {
    const file = Bun.file(join(directory, name))
    const digest = await sha256(file.stream())
    const key = `${prefix}/${digest}${extension}`
    await client.write(key, file).catch(() => {
      throw new Error(`S3 write failed for ${key}`)
    })
    if ((await sha256(await get(client, key))) !== digest) throw new Error(`S3 readback mismatch for ${key}`)
    result.set(name, { uri: `s3://${bucket}/${key}`, sha256: digest })
  }
  const published = await open(join(directory, 'published.json'), 'wx', 0o600)
  try {
    await published.writeFile(JSON.stringify(Object.fromEntries(result), null, 2) + '\n')
  } finally {
    await published.close()
  }
}

class ArtifactError extends Data.TaggedError('Alpha32ArtifactError')<{ readonly message: string }> {}

if (import.meta.main) {
  NodeRuntime.runMain(
    Effect.gen(function* () {
      const [action, output, ...extra] = Bun.argv.slice(2)
      const config = yield* Config.all({
        endpoint: Config.NonEmptyString('AGENTS_ARTIFACTS_ENDPOINT'),
        bucket: Config.NonEmptyString('AGENTS_ARTIFACTS_BUCKET'),
        accessKeyId: Config.Redacted('AWS_ACCESS_KEY_ID'),
        secretAccessKey: Config.Redacted('AWS_SECRET_ACCESS_KEY'),
      })
      if (config.bucket !== bucket || (action !== 'stage' && action !== 'publish') || !output || extra.length !== 0) {
        return yield* new ArtifactError({
          message: 'Usage: alpha32-artifacts.ts stage|publish <private-directory> with the Galactic archive identity',
        })
      }
      const client = new S3Client({
        bucket,
        endpoint: config.endpoint,
        accessKeyId: Redacted.value(config.accessKeyId),
        secretAccessKey: Redacted.value(config.secretAccessKey),
        region: 'us-east-1',
      })
      yield* Effect.tryPromise({
        try: () => (action === 'stage' ? stage : publish)(client, resolve(output)),
        catch: (cause) =>
          new ArtifactError({ message: cause instanceof Error ? cause.message : 'S3 operation failed' }),
      })
    }),
  )
}
