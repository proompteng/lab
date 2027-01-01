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

test('createMultiFrameZstdDecompress honors readable backpressure on 16x4 MiB highly compressible frames in Bun and Node 24', async () => {
  const frameCount = 16
  const frameBytes = 4 * 1024 * 1024
  const highWaterMark = 64 * 1024
  const frames = Array.from({ length: frameCount }, (_, index) => {
    const raw = Buffer.alloc(frameBytes, 0x41 + index)
    return {
      fillByte: 0x41 + index,
      compressed: zstdCompressSync(raw, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 } }),
    }
  })
  const concatenated = Buffer.concat(frames.map((frame) => frame.compressed))
  expect(concatenated.byteLength).toBeLessThan(8 * 1024)

  // 1. Verify backpressure and exact bit-for-bit drain in Bun.
  const dec = createMultiFrameZstdDecompress({ readableHighWaterMark: highWaterMark })
  let finishedWrite = false
  dec.end(concatenated, () => {
    finishedWrite = true
  })
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(finishedWrite).toBe(false)
  expect(dec.readableLength).toBeLessThanOrEqual(highWaterMark + 64 * 1024)

  let totalBytes = 0
  let maxBufferedWhileDraining = dec.readableLength
  for await (const chunk of dec) {
    const buf = chunk as Buffer
    maxBufferedWhileDraining = Math.max(maxBufferedWhileDraining, dec.readableLength)
    for (let i = 0; i < buf.length; i++) {
      const frameIndex = Math.floor((totalBytes + i) / frameBytes)
      if (buf[i] !== 0x41 + frameIndex) {
        throw new Error(`Byte mismatch at offset ${totalBytes + i}`)
      }
    }
    totalBytes += buf.length
  }
  expect(totalBytes).toBe(frameCount * frameBytes)
  expect(finishedWrite).toBe(true)
  expect(maxBufferedWhileDraining).toBeLessThan(2 * 1024 * 1024)

  // 2. Verify identical backpressure and exact 64 MiB drain in real Node 24.
  const tempDir = await mkdtemp(join(tmpdir(), 'bayn-zstd-bp-node-'))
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
        `import { pathToFileURL } from 'node:url';
import { constants, zstdCompressSync } from 'node:zlib';
const { createMultiFrameZstdDecompress } = await import(pathToFileURL(process.argv[1]).href);
const frameCount = 16;
const frameBytes = 4 * 1024 * 1024;
const hwm = 64 * 1024;
const frames = Array.from({ length: frameCount }, (_, i) =>
  zstdCompressSync(Buffer.alloc(frameBytes, 0x41 + i), { params: { [constants.ZSTD_c_compressionLevel]: 1 } })
);
const all = Buffer.concat(frames);
const dec = createMultiFrameZstdDecompress({ readableHighWaterMark: hwm });
let writeDone = false;
dec.end(all, () => { writeDone = true; });
await new Promise((r) => setTimeout(r, 120));
const pausedBuffered = dec.readableLength;
if (writeDone) throw new Error('Expected write to pause under backpressure');
if (pausedBuffered > hwm + 64 * 1024) throw new Error('Buffered too much while paused: ' + pausedBuffered);
let total = 0;
for await (const chunk of dec) {
  for (let i = 0; i < chunk.length; i++) {
    const expected = 0x41 + Math.floor((total + i) / frameBytes);
    if (chunk[i] !== expected) throw new Error('Mismatch at ' + (total + i));
  }
  total += chunk.length;
}
if (total !== frameCount * frameBytes) throw new Error('Short drain: ' + total);
if (!writeDone) throw new Error('Write callback did not settle');
process.stdout.write(JSON.stringify({ pausedBuffered, total, compressedBytes: all.byteLength }));`,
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
    const report = JSON.parse(stdout) as { pausedBuffered: number; total: number; compressedBytes: number }
    expect(report.total).toBe(frameCount * frameBytes)
    expect(report.pausedBuffered).toBeLessThanOrEqual(highWaterMark + 64 * 1024)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }

  // 3. Destroying a backpressured stream settles cleanly without hanging.
  const aborted = createMultiFrameZstdDecompress({ readableHighWaterMark: highWaterMark })
  const closed = new Promise<void>((resolve) => aborted.once('close', resolve))
  aborted.write(concatenated)
  await new Promise((resolve) => setTimeout(resolve, 50))
  aborted.destroy()
  await closed
})
