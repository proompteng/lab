import { Duplex, type DuplexOptions } from 'node:stream'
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
 * RFC 8878 multi-frame Zstandard decompression Duplex stream.
 *
 * Node 24's built-in `zlib.createZstdDecompress()` stops silently after the first
 * frame when decompressing concatenated zstd frames (e.g., exported multi-chunk
 * `.ndjson.zst` archives). This stream parses RFC 8878 frame and block boundaries
 * incrementally in O(1) memory, feeds each complete frame into a fresh
 * `createZstdDecompress()` instance, and honors downstream readable backpressure by
 * pausing inner decoding whenever `push()` returns `false` until `_read()` resumes.
 */
export const createMultiFrameZstdDecompress = (options?: DuplexOptions): Duplex => {
  let state: ParseState = ParseState.FrameStart
  let headerNeed = 0
  let headerPos = 0
  const smallBuf = Buffer.allocUnsafe(16)
  let hasChecksum = false
  let lastBlock = false
  let remainingBytes = 0
  let activeDecoder: ZstdDecompress | null = null
  let activeDone: Promise<void> | null = null
  let settleActiveDone: ((err?: Error) => void) | null = null
  let activeError: Error | null = null
  let readablePaused = false
  let resumeReadableWaiter: (() => void) | null = null
  let inWrite = false
  let destroyed = false

  const wakeReadable = (): void => {
    if (resumeReadableWaiter !== null) {
      const wake = resumeReadableWaiter
      resumeReadableWaiter = null
      wake()
    }
  }

  const waitForReadableDemand = (): Promise<void> | undefined => {
    if (!readablePaused || destroyed || activeError !== null) return undefined
    return new Promise<void>((resolve) => {
      resumeReadableWaiter = resolve
    })
  }

  const startFrame = (duplex: Duplex): void => {
    const innerChunkSize = Math.max(1024, Math.min(16 * 1024, duplex.readableHighWaterMark))
    const decoder = createZstdDecompress({ chunkSize: innerChunkSize })
    activeError = null
    decoder.on('data', (chunk: Buffer) => {
      if (destroyed) return
      if (!duplex.push(chunk)) {
        readablePaused = true
        decoder.pause()
      }
    })
    activeDone = new Promise<void>((resolve, reject) => {
      let settled = false
      settleActiveDone = (err?: Error) => {
        if (settled) return
        settled = true
        if (err !== undefined) reject(err)
        else resolve()
      }
      decoder.once('error', (err) => {
        const error = err instanceof Error ? err : new Error(String(err))
        activeError = error
        settleActiveDone?.(error)
        wakeReadable()
        if (!inWrite && !destroyed) duplex.destroy(error)
      })
      decoder.once('end', () => {
        settleActiveDone?.()
      })
      decoder.once('close', () => {
        settleActiveDone?.(activeError ?? undefined)
      })
    })
    // Prevent unhandled rejection before activeDone is awaited on frame completion or destruction.
    activeDone.catch(() => {})
    activeDecoder = decoder
    if (readablePaused) decoder.pause()
  }

  const writeToActive = (chunk: Uint8Array): Promise<void> | undefined => {
    if (activeError !== null) return Promise.reject(activeError)
    if (destroyed) return undefined
    const decoder = activeDecoder
    if (decoder === null) return Promise.reject(new Error('Missing active zstd frame decoder'))
    if (decoder.write(chunk)) return undefined
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        decoder.off('drain', onDrain)
        decoder.off('error', onError)
        decoder.off('close', onClose)
      }
      const onDrain = () => {
        cleanup()
        resolve()
      }
      const onError = (err: Error) => {
        cleanup()
        reject(err)
      }
      const onClose = () => {
        cleanup()
        if (activeError !== null) reject(activeError)
        else resolve()
      }
      decoder.once('drain', onDrain)
      decoder.once('error', onError)
      decoder.once('close', onClose)
    })
  }

  const finishFrame = async (): Promise<void> => {
    const decoder = activeDecoder
    const done = activeDone
    if (decoder === null || done === null) return
    if (activeError !== null) return Promise.reject(activeError)
    if (destroyed) {
      destroyActive()
      return
    }
    try {
      decoder.end()
      await done
    } finally {
      if (activeDecoder === decoder) {
        activeDecoder = null
        activeDone = null
        settleActiveDone = null
      }
    }
  }

  const destroyActive = (): void => {
    const settle = settleActiveDone
    settleActiveDone = null
    if (activeDecoder !== null) {
      activeDecoder.destroy()
      activeDecoder = null
    }
    activeDone = null
    settle?.(activeError ?? undefined)
  }

  const duplex = new Duplex({
    ...options,
    read() {
      readablePaused = false
      if (activeDecoder !== null) {
        activeDecoder.resume()
      }
      wakeReadable()
    },
    write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      inWrite = true
      void (async () => {
        let offset = 0
        while (offset < chunk.length && !destroyed) {
          const demandWait = waitForReadableDemand()
          if (demandWait !== undefined) await demandWait
          if (destroyed) return
          if (activeError !== null) return Promise.reject(activeError)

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
              startFrame(duplex)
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
        () => {
          inWrite = false
          callback()
        },
        (err) => {
          inWrite = false
          destroyActive()
          callback(err instanceof Error ? err : new Error(String(err)))
        },
      )
    },
    final(callback: (error?: Error | null) => void) {
      if (state !== ParseState.FrameStart || headerPos !== 0) {
        destroyActive()
        callback(new Error('Truncated zstd frame'))
        return
      }
      if (activeError !== null) {
        callback(activeError)
        return
      }
      duplex.push(null)
      callback()
    },
    destroy(err, callback) {
      destroyed = true
      wakeReadable()
      destroyActive()
      callback(err)
    },
  })

  return duplex
}
