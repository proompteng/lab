import { Transform, type TransformCallback } from 'node:stream'
import { createZstdDecompress, type ZstdDecompress } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528

const enum ParseState {
  FrameStart = 0,
  FrameHeader = 1,
  BlockHeader = 2,
  BlockPayload = 3,
  Checksum = 4,
}

/**
 * RFC 8878 multi-frame Zstandard decompression Transform stream.
 *
 * Node 24's built-in `zlib.createZstdDecompress()` stops silently after the first
 * frame when decompressing concatenated zstd frames (e.g., exported multi-chunk
 * `.ndjson.zst` archives). This stream parses RFC 8878 frame and block boundaries
 * incrementally in O(1) memory and feeds each complete frame into a fresh
 * `createZstdDecompress()` instance, guaranteeing identical fail-closed multi-frame
 * streaming behavior across both Node 24 and Bun.
 */
export const createMultiFrameZstdDecompress = (): Transform => {
  let state: ParseState = ParseState.FrameStart
  let headerNeed = 0
  let headerPos = 0
  const smallBuf = Buffer.allocUnsafe(16)
  let hasChecksum = false
  let lastBlock = false
  let remainingBytes = 0
  let activeDecoder: ZstdDecompress | null = null
  let activeDone: Promise<void> | null = null
  let activeError: Error | null = null

  const startFrame = (transform: Transform): void => {
    const decoder = createZstdDecompress()
    activeError = null
    decoder.on('data', (chunk: Buffer) => {
      transform.push(chunk)
    })
    activeDone = new Promise<void>((resolve, reject) => {
      decoder.once('error', (err) => {
        activeError = err instanceof Error ? err : new Error(String(err))
        reject(activeError)
      })
      decoder.once('end', () => {
        resolve()
      })
    })
    // Prevent unhandled rejection before we await activeDone on frame end or flush.
    activeDone.catch(() => {})
    activeDecoder = decoder
  }

  const writeToActive = (chunk: Uint8Array): Promise<void> | undefined => {
    if (activeError !== null) return Promise.reject(activeError)
    const decoder = activeDecoder
    if (decoder === null) return Promise.reject(new Error('Missing active zstd frame decoder'))
    if (decoder.write(chunk)) return undefined
    return new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        decoder.off('error', onError)
        resolve()
      }
      const onError = (err: Error) => {
        decoder.off('drain', onDrain)
        reject(err)
      }
      decoder.once('drain', onDrain)
      decoder.once('error', onError)
    })
  }

  const finishFrame = async (): Promise<void> => {
    const decoder = activeDecoder
    const done = activeDone
    activeDecoder = null
    activeDone = null
    if (decoder === null || done === null) return
    if (activeError !== null) return Promise.reject(activeError)
    decoder.end()
    await done
  }

  const destroyActive = (): void => {
    if (activeDecoder !== null) {
      activeDecoder.destroy()
      activeDecoder = null
    }
    activeDone = null
  }

  const transform = new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      void (async () => {
        let offset = 0
        while (offset < chunk.length) {
          switch (state) {
            case ParseState.FrameStart: {
              const take = Math.min(5 - headerPos, chunk.length - offset)
              chunk.copy(smallBuf, headerPos, offset, offset + take)
              headerPos += take
              offset += take
              if (headerPos < 5) break
              const magic = smallBuf.readUInt32LE(0)
              if (magic !== ZSTD_MAGIC) {
                throw new Error(`Invalid zstd frame magic: 0x${magic.toString(16)}`)
              }
              const fhd = smallBuf[4] ?? 0
              if (((fhd >> 3) & 1) !== 0) {
                throw new Error('Invalid zstd frame header descriptor: reserved bit set')
              }
              const fcsFlag = (fhd >> 6) & 0x03
              const singleSegment = ((fhd >> 5) & 1) === 1
              hasChecksum = ((fhd >> 2) & 1) === 1
              const dictIdFlag = fhd & 0x03
              const windowDescLen = singleSegment ? 0 : 1
              const dictIdLen = dictIdFlag === 0 ? 0 : dictIdFlag === 1 ? 1 : dictIdFlag === 2 ? 2 : 4
              const fcsLen = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
              startFrame(transform)
              const writePromise = writeToActive(Buffer.from(smallBuf.subarray(0, 5)))
              if (writePromise !== undefined) await writePromise
              headerPos = 0
              headerNeed = windowDescLen + dictIdLen + fcsLen
              state = headerNeed > 0 ? ParseState.FrameHeader : ParseState.BlockHeader
              break
            }
            case ParseState.FrameHeader: {
              const take = Math.min(headerNeed - headerPos, chunk.length - offset)
              const slice = chunk.subarray(offset, offset + take)
              headerPos += take
              offset += take
              const writePromise = writeToActive(slice)
              if (writePromise !== undefined) await writePromise
              if (headerPos === headerNeed) {
                headerPos = 0
                headerNeed = 0
                state = ParseState.BlockHeader
              }
              break
            }
            case ParseState.BlockHeader: {
              const take = Math.min(3 - headerPos, chunk.length - offset)
              chunk.copy(smallBuf, headerPos, offset, offset + take)
              headerPos += take
              offset += take
              if (headerPos < 3) break
              const header = (smallBuf[0] ?? 0) | ((smallBuf[1] ?? 0) << 8) | ((smallBuf[2] ?? 0) << 16)
              lastBlock = (header & 1) === 1
              const blockType = (header >> 1) & 0x03
              const blockSize = header >>> 3
              if (blockType === 3) {
                throw new Error('Invalid zstd block header: reserved block type')
              }
              const writePromise = writeToActive(Buffer.from(smallBuf.subarray(0, 3)))
              if (writePromise !== undefined) await writePromise
              headerPos = 0
              remainingBytes = blockType === 1 ? 1 : blockSize
              if (remainingBytes > 0) {
                state = ParseState.BlockPayload
              } else if (lastBlock) {
                if (hasChecksum) {
                  remainingBytes = 4
                  state = ParseState.Checksum
                } else {
                  await finishFrame()
                  state = ParseState.FrameStart
                }
              } else {
                state = ParseState.BlockHeader
              }
              break
            }
            case ParseState.BlockPayload: {
              const take = Math.min(remainingBytes, chunk.length - offset)
              const slice = chunk.subarray(offset, offset + take)
              remainingBytes -= take
              offset += take
              const writePromise = writeToActive(slice)
              if (writePromise !== undefined) await writePromise
              if (remainingBytes === 0) {
                if (lastBlock) {
                  if (hasChecksum) {
                    remainingBytes = 4
                    state = ParseState.Checksum
                  } else {
                    await finishFrame()
                    state = ParseState.FrameStart
                  }
                } else {
                  state = ParseState.BlockHeader
                }
              }
              break
            }
            case ParseState.Checksum: {
              const take = Math.min(remainingBytes, chunk.length - offset)
              const slice = chunk.subarray(offset, offset + take)
              remainingBytes -= take
              offset += take
              const writePromise = writeToActive(slice)
              if (writePromise !== undefined) await writePromise
              if (remainingBytes === 0) {
                await finishFrame()
                state = ParseState.FrameStart
              }
              break
            }
          }
        }
      })().then(
        () => callback(),
        (err) => {
          destroyActive()
          callback(err instanceof Error ? err : new Error(String(err)))
        },
      )
    },
    flush(callback: TransformCallback) {
      if (state !== ParseState.FrameStart || headerPos !== 0) {
        destroyActive()
        callback(new Error('Truncated zstd frame'))
        return
      }
      callback()
    },
    destroy(err, callback) {
      destroyActive()
      callback(err)
    },
  })

  return transform
}
