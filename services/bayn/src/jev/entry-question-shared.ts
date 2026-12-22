import { MarketKind } from '../instruments'
import { EntrySetup } from './entry-proposals'
import { ShortEntrySetup } from './short-entry'

export const questionNames = (setup: EntrySetup, market: MarketKind, includeEquityObstruction = false) => {
  const setupName = setup === EntrySetup.SupportRecovery ? 'support_recovery' : 'base_breakout'
  const prefix = `${market === MarketKind.Equity ? 'equity' : 'crypto'}_${setupName}`
  const common = { setup: `${prefix}_confirmed`, stop: `${prefix}_stop_invalidates` }
  return market === MarketKind.Equity && !includeEquityObstruction
    ? ({ market: MarketKind.Equity, ...common } as const)
    : ({ market, ...common, obstruction: `${prefix}_target_obstructed` } as const)
}

export const shortQuestionNames = (setup: ShortEntrySetup) => {
  const name = setup === ShortEntrySetup.ResistanceRejection ? 'resistance_rejection' : 'base_breakdown'
  return {
    setup: `equity_${name}_confirmed`,
    stop: `equity_${name}_stop_invalidates`,
    obstruction: `equity_${name}_target_obstructed`,
  }
}
