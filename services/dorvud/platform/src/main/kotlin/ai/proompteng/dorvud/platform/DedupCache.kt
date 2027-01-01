package ai.proompteng.dorvud.platform

import java.time.Duration
import java.time.Instant

/**
 * TTL + size bounded dedup cache. Returns true when the key is already present (i.e., duplicate).
 */
class DedupCache<K>(
  private val ttl: Duration,
  private val maxEntries: Int,
) {
  // Keep expiration and insertion order in one bounded store. A separate FIFO must
  // not retain keys after their TTL expires or evict a newer incarnation of a key.
  private val entries = LinkedHashMap<K, Instant>()
  private var lastInsertedAt: Instant? = null
  private var monotonicOrder: Boolean = true
  internal var lastEvictionScannedEntries: Int = 0
    private set

  @Synchronized
  fun isDuplicate(
    key: K,
    now: Instant = Instant.now(),
  ): Boolean {
    evictExpired(now)
    if (entries.containsKey(key)) return true

    val previous = lastInsertedAt
    if (previous != null && now.isBefore(previous)) {
      monotonicOrder = false
    }
    entries[key] = now
    lastInsertedAt = now
    if (entries.size > maxEntries) {
      val oldest = entries.entries.iterator()
      oldest.next()
      oldest.remove()
      if (entries.isEmpty()) {
        lastInsertedAt = null
        monotonicOrder = true
      }
    }
    return false
  }

  private fun evictExpired(now: Instant) {
    lastEvictionScannedEntries = 0
    if (entries.isEmpty()) return
    val cutoff = now.minus(ttl)
    val iterator = entries.entries.iterator()
    if (monotonicOrder) {
      while (iterator.hasNext()) {
        lastEvictionScannedEntries++
        val entry = iterator.next()
        if (entry.value.isBefore(cutoff)) {
          iterator.remove()
        } else {
          break
        }
      }
    } else {
      var previous: Instant? = null
      var stillMonotonic = true
      while (iterator.hasNext()) {
        lastEvictionScannedEntries++
        val entry = iterator.next()
        if (entry.value.isBefore(cutoff)) {
          iterator.remove()
        } else {
          if (previous != null && entry.value.isBefore(previous)) {
            stillMonotonic = false
          }
          previous = entry.value
        }
      }
      monotonicOrder = stillMonotonic
      lastInsertedAt = previous
    }
    if (entries.isEmpty()) {
      lastInsertedAt = null
      monotonicOrder = true
    }
  }
}
