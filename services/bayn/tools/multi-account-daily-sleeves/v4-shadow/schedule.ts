import { pureEtfCheckpointMinutes } from '@/src/market-data/intraday/trailing-baseline'
import { intradayAlphaNoiseAreaSymbols } from '@/src/strategy/intraday-alpha/constants'
import { barDelayMs, minuteMs } from '../intraday-shadow/data'
import type { ShadowSession } from '../intraday-shadow/market'
import { v4ShadowVariants } from './policy'
import type { V4ShadowJournal, V4ShadowVariantConfig } from './types'

export const isEntryTickForVariants = (
  day: ShadowSession,
  minute: number,
  journal: V4ShadowJournal,
  variants: readonly V4ShadowVariantConfig[],
): boolean => {
  const elapsed = minute + 1
  const isSleeve1Checkpoint = pureEtfCheckpointMinutes.some((cp) => cp === elapsed) && elapsed <= day.minutes - 30
  for (const variant of variants) {
    if (isSleeve1Checkpoint && variant.sleeve1.enabled) {
      const taken = journal.takenSleeve1ByVariant[variant.id] ?? {}
      if (
        intradayAlphaNoiseAreaSymbols.some((sym) => (taken[sym] ?? 0) < variant.sleeve1.maxEntriesPerSymbolPerSession)
      ) {
        return true
      }
    }
    const completed = journal.completedTurnsByVariant[variant.id] ?? []
    for (const turn of variant.sleeve2Turns) {
      if (
        day.minutes >= turn.minimumSessionMinutes &&
        !completed.includes(turn.turnId) &&
        minute >= turn.entryStartMinuteFromOpen &&
        minute <= turn.entryEndMinuteFromOpen
      ) {
        return true
      }
    }
  }
  return false
}

export const v4EntryShortCheckSymbols = (
  day: ShadowSession,
  minute: number,
  journal: V4ShadowJournal,
  variants: readonly V4ShadowVariantConfig[] = v4ShadowVariants,
): readonly string[] => {
  const elapsed = minute + 1
  const isSleeve1Checkpoint = pureEtfCheckpointMinutes.some((cp) => cp === elapsed) && elapsed <= day.minutes - 30
  const needed = new Set<string>()
  for (const variant of variants) {
    if (isSleeve1Checkpoint && variant.sleeve1.enabled) {
      const taken = journal.takenSleeve1ByVariant[variant.id] ?? {}
      for (const sym of intradayAlphaNoiseAreaSymbols) {
        if ((taken[sym] ?? 0) < variant.sleeve1.maxEntriesPerSymbolPerSession) needed.add(sym)
      }
    }
    const completed = journal.completedTurnsByVariant[variant.id] ?? []
    for (const turn of variant.sleeve2Turns) {
      if (
        day.minutes >= turn.minimumSessionMinutes &&
        !completed.includes(turn.turnId) &&
        minute >= turn.entryStartMinuteFromOpen &&
        minute <= turn.entryEndMinuteFromOpen
      ) {
        for (const sym of variant.equitySymbols) needed.add(sym)
      }
    }
  }
  return [...needed].sort()
}

export const v4NextDueMinute = (
  day: ShadowSession,
  afterMinute: number,
  journal: V4ShadowJournal,
  variants: readonly V4ShadowVariantConfig[] = v4ShadowVariants,
): number | null => {
  const lastTradableMinute = day.minutes - 2
  if (afterMinute >= lastTradableMinute) return null
  if (journal.tickets.some((t) => t.open)) {
    return afterMinute + 1
  }
  for (let m = afterMinute + 1; m <= lastTradableMinute; m++) {
    if (isEntryTickForVariants(day, m, journal, variants)) {
      return m
    }
  }
  return null
}

export const v4DueTimeForMinute = (day: ShadowSession, minute: number): number =>
  day.openMs + (minute + 1) * minuteMs + barDelayMs
