import { expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { constants as zlibConstants, gzipSync, zstdCompress, zstdCompressSync } from 'node:zlib'

import { createMultiFrameZstdDecompress } from './zstd-stream'

const zstdCompressAsync = promisify(zstdCompress)

const decompressChunks = async (input: Uint8Array, splitSize: number): Promise<Buffer> => {
  const dec = createMultiFrameZstdDecompress()
  const out: Buffer[] = []
  dec.on('data', (chunk: Buffer) => out.push(chunk))
  const done = new Promise<void>((resolve, reject) => {
    dec.once('end', resolve)
    dec.once('error', reject)
  })
  for (let offset = 0; offset < input.byteLength; offset += splitSize) {
    dec.write(input.subarray(offset, Math.min(input.byteLength, offset + splitSize)))
  }
  dec.end()
  await done
  return Buffer.concat(out)
}

test('createMultiFrameZstdDecompress handles RLE, raw, compressed, checksummed, empty, and async frames at arbitrary chunk boundaries', async () => {
  const payloads = [
    Buffer.from('A'.repeat(40_000) + '\n', 'utf8'), // RLE block
    Buffer.concat([randomBytes(12_000), Buffer.from('\n')]), // Raw/incompressible block
    Buffer.from('{"symbol":"AAPL","bp":180.12,"ap":180.14}\n'.repeat(400), 'utf8'), // Compressed block
    Buffer.alloc(0), // Empty zstd frame
    Buffer.from('{"symbol":"BTC/USD","payload":"λ"}\n'.repeat(50), 'utf8'), // UTF-8 with checksum
  ]
  const frames = [
    zstdCompressSync(payloads[0]!, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 } }),
    await zstdCompressAsync(payloads[1]!, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 } }),
    zstdCompressSync(payloads[2]!, {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: 3, [zlibConstants.ZSTD_c_checksumFlag]: 1 },
    }),
    zstdCompressSync(payloads[3]!, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 } }),
    await zstdCompressAsync(payloads[4]!, {
      params: { [zlibConstants.ZSTD_c_compressionLevel]: 1, [zlibConstants.ZSTD_c_checksumFlag]: 1 },
    }),
  ]
  const expected = Buffer.concat(payloads)
  const concatenated = Buffer.concat(frames)

  for (const splitSize of [1, 3, 7, 19, 1024, concatenated.byteLength]) {
    const actual = await decompressChunks(concatenated, splitSize)
    expect(actual.equals(expected)).toBe(true)
  }
})

test('createMultiFrameZstdDecompress fails closed on wrong magic, truncated frames, reserved bits, and corrupted payloads', async () => {
  const valid = zstdCompressSync(Buffer.from('{"ok":true}\n'.repeat(100)), {
    params: { [zlibConstants.ZSTD_c_compressionLevel]: 1, [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
  const reservedFhd = Buffer.from(valid)
  reservedFhd[4] = (reservedFhd[4] ?? 0) | 0x08
  const flippedPayload = Buffer.from(valid)
  flippedPayload[flippedPayload.length - 1] = (flippedPayload[flippedPayload.length - 1] ?? 0) ^ 0xff
  const badInputs = [
    gzipSync(Buffer.from('not-zstd')),
    valid.subarray(0, 3),
    valid.subarray(0, 5),
    valid.subarray(0, valid.length - 2),
    reservedFhd,
    flippedPayload,
    Buffer.concat([valid, Buffer.from([0x28, 0xb5])]),
    Buffer.concat([valid, Buffer.from('trailing-garbage')]),
  ]
  for (const bad of badInputs) {
    await expect(decompressChunks(bad, 7)).rejects.toThrow()
  }
})

test('createMultiFrameZstdDecompress decodes multi-frame sync+async concatenated zstd cleanly in real Node 24', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'bayn-zstd-node-'))
  try {
    const built = await Bun.build({
      entrypoints: [`${import.meta.dir}/zstd-stream.ts`],
      target: 'node',
      outdir: tempDir,
    })
    expect(built.success).toBe(true)
    const child = Bun.spawn(
      [
        'node',
        '--input-type=module',
        '-e',
        `import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { constants, zstdCompress, zstdCompressSync } from 'node:zlib';
const zca = promisify(zstdCompress);
const { createMultiFrameZstdDecompress } = await import(pathToFileURL(process.argv[1]).href);
const p1 = Buffer.from('A'.repeat(25000) + '\\n');
const p2 = Buffer.from('{"symbol":"NVDA","bp":140.5}\\n'.repeat(300));
const p3 = Buffer.concat([randomBytes(8000), Buffer.from('\\n')]);
const f1 = zstdCompressSync(p1, { params: { [constants.ZSTD_c_compressionLevel]: 1 } });
const f2 = await zca(p2, { params: { [constants.ZSTD_c_compressionLevel]: 1, [constants.ZSTD_c_checksumFlag]: 1 } });
const f3 = zstdCompressSync(p3, { params: { [constants.ZSTD_c_compressionLevel]: 3 } });
const all = Buffer.concat([f1, f2, f3]);
const expected = Buffer.concat([p1, p2, p3]);
for (const step of [1, 13, all.length]) {
  const dec = createMultiFrameZstdDecompress();
  const out = [];
  dec.on('data', (c) => out.push(c));
  const done = new Promise((res, rej) => { dec.once('end', res); dec.once('error', rej); });
  for (let i = 0; i < all.length; i += step) dec.write(all.subarray(i, Math.min(all.length, i + step)));
  dec.end();
  await done;
  if (!Buffer.concat(out).equals(expected)) throw new Error('Mismatch at step ' + step);
}
process.stdout.write('node-24-multiframe-ok');`,
        join(tempDir, 'zstd-stream.js'),
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    )
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' })
    expect(stdout).toBe('node-24-multiframe-ok')
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})
