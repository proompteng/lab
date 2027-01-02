import { CaptureDisposition } from './transport-evidence'
import type { StreamingUniverse } from './raw-events'

export interface HistorySequence<A> {
  readonly length: number
  findLast(predicate: (value: A) => boolean): A | undefined
  some(predicate: (value: A) => boolean): boolean
}

export interface LiveIncorporationResult {
  readonly disposition: CaptureDisposition
  readonly notifyDataChange: boolean
  readonly sequenceChanged: boolean
  readonly technicalRejected: boolean
  readonly webullRejected: boolean
  readonly webullMqttRejected: boolean
  readonly taSignalRejected: boolean
  readonly webullBarsChanged: boolean
}

const makeLiveResult = (
  disposition: CaptureDisposition,
  options: Partial<Omit<LiveIncorporationResult, 'disposition'>> = {},
): LiveIncorporationResult =>
  Object.freeze({
    disposition,
    notifyDataChange: options.notifyDataChange ?? false,
    sequenceChanged: options.sequenceChanged ?? false,
    technicalRejected: options.technicalRejected ?? false,
    webullRejected: options.webullRejected ?? false,
    webullMqttRejected: options.webullMqttRejected ?? false,
    taSignalRejected: options.taSignalRejected ?? false,
    webullBarsChanged: options.webullBarsChanged ?? false,
  })

export const LIVE_ACCEPTED_DATA = makeLiveResult(CaptureDisposition.Accepted, {
  notifyDataChange: true,
  sequenceChanged: true,
})
export const LIVE_ACCEPTED_SILENT = makeLiveResult(CaptureDisposition.Accepted, {
  notifyDataChange: false,
  sequenceChanged: true,
})
export const LIVE_ACCEPTED_WEBULL_BARS = makeLiveResult(CaptureDisposition.Accepted, {
  notifyDataChange: true,
  sequenceChanged: true,
  webullBarsChanged: true,
})
export const LIVE_IGNORED_SEQ_CHANGED = makeLiveResult(CaptureDisposition.Ignored, {
  sequenceChanged: true,
})
export const LIVE_IGNORED_UNCHANGED = makeLiveResult(CaptureDisposition.Ignored)
export const LIVE_REJECTED_PRIMARY_SEQ_CHANGED = makeLiveResult(CaptureDisposition.Rejected, {
  sequenceChanged: true,
})
export const LIVE_REJECTED_PRIMARY_UNCHANGED = makeLiveResult(CaptureDisposition.Rejected)
export const LIVE_REJECTED_TECHNICAL_SEQ_CHANGED = makeLiveResult(CaptureDisposition.Rejected, {
  sequenceChanged: true,
  technicalRejected: true,
})
export const LIVE_REJECTED_TECHNICAL_UNCHANGED = makeLiveResult(CaptureDisposition.Rejected, {
  technicalRejected: true,
})
export const LIVE_REJECTED_WEBULL_BARS_SEQ_CHANGED = makeLiveResult(CaptureDisposition.Rejected, {
  sequenceChanged: true,
  webullRejected: true,
})
export const LIVE_REJECTED_WEBULL_MQTT_SEQ_CHANGED = makeLiveResult(CaptureDisposition.Rejected, {
  sequenceChanged: true,
  webullMqttRejected: true,
})
export const LIVE_REJECTED_WEBULL_BOTH_SEQ_CHANGED = makeLiveResult(CaptureDisposition.Rejected, {
  sequenceChanged: true,
  webullRejected: true,
  webullMqttRejected: true,
})
export const LIVE_REJECTED_WEBULL_BOTH_UNCHANGED = makeLiveResult(CaptureDisposition.Rejected, {
  webullRejected: true,
  webullMqttRejected: true,
})
export const LIVE_REJECTED_TA_SIGNAL_SEQ_CHANGED = makeLiveResult(CaptureDisposition.Rejected, {
  sequenceChanged: true,
  taSignalRejected: true,
})
export const LIVE_REJECTED_TA_SIGNAL_UNCHANGED = makeLiveResult(CaptureDisposition.Rejected, {
  taSignalRejected: true,
})

export interface MutableProjectionHost {
  getSequence(): number
  getOffset(key: string): string | undefined
  advanceSequenceAndOffset(key: string, offset: string, universe: StreamingUniverse): number
}

/**
 * Single-owner bounded FIFO circular buffer with O(1) push/eviction,
 * zero-copy scans, and cached immutable array snapshots.
 */
export class BoundedRingBuffer<T> implements HistorySequence<T> {
  private readonly capacity: number
  private readonly buffer: T[] = []
  private head = 0
  private count = 0
  private snapshotCache: readonly T[] | undefined

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new RangeError(`BoundedRingBuffer capacity must be a positive integer (got ${capacity})`)
    }
    this.capacity = capacity
  }

  get length(): number {
    return this.count
  }

  /** Append one entry in O(1), returning the evicted oldest entry when at capacity. */
  push(entry: T): T | undefined {
    this.snapshotCache = undefined
    if (this.count < this.capacity) {
      this.buffer.push(entry)
      this.count++
      return undefined
    }
    const evicted = this.buffer[this.head]
    this.buffer[this.head] = entry
    this.head = this.head + 1 === this.capacity ? 0 : this.head + 1
    return evicted
  }

  /** Read logical index 0 (oldest) .. length - 1 (newest) in O(1). */
  at(index: number): T | undefined {
    if (index < 0 || index >= this.count) return undefined
    const physical = this.head + index
    return this.buffer[physical >= this.capacity ? physical - this.capacity : physical]
  }

  /** Read the newest entry in O(1). */
  last(): T | undefined {
    if (this.count === 0) return undefined
    const physical = this.head + this.count - 1
    return this.buffer[physical >= this.capacity ? physical - this.capacity : physical]
  }

  /** Reverse scan from newest to oldest without allocating an array. */
  findLast(predicate: (value: T) => boolean): T | undefined {
    for (let index = this.count - 1; index >= 0; index--) {
      const physical = this.head + index
      const entry = this.buffer[physical >= this.capacity ? physical - this.capacity : physical]!
      if (predicate(entry)) return entry
    }
    return undefined
  }

  /** Forward scan matching Array.prototype.some without allocating an array. */
  some(predicate: (value: T) => boolean): boolean {
    for (let index = 0; index < this.count; index++) {
      const physical = this.head + index
      if (predicate(this.buffer[physical >= this.capacity ? physical - this.capacity : physical]!)) return true
    }
    return false
  }

  /** Forward scan matching Array.prototype.find without allocating an array. */
  find(predicate: (value: T) => boolean): T | undefined {
    for (let index = 0; index < this.count; index++) {
      const physical = this.head + index
      const entry = this.buffer[physical >= this.capacity ? physical - this.capacity : physical]!
      if (predicate(entry)) return entry
    }
    return undefined
  }

  /** Return an immutable ordered array snapshot [oldest..newest], cached until the next push. */
  toArray(): readonly T[] {
    if (this.snapshotCache !== undefined) return this.snapshotCache
    if (this.count === 0) {
      this.snapshotCache = []
      return this.snapshotCache
    }
    if (this.head === 0) {
      this.snapshotCache = this.buffer.slice()
      return this.snapshotCache
    }
    const out: T[] = []
    for (let index = this.head; index < this.capacity; index++) {
      out.push(this.buffer[index]!)
    }
    for (let index = 0; index < this.head; index++) {
      out.push(this.buffer[index]!)
    }
    this.snapshotCache = out
    return out
  }
}
