// The sandbox mandate binds these dollar ceilings. Execution also respects the
// smaller of the approved ceiling and the current-equity limit at each decision.
export const v7PaperLimits = Object.freeze({
  maxOrderNotionalMicros: 139_358_000_000n,
  maxSymbolExposureMicros: 139_358_000_000n,
  maxGrossExposureMicros: 232_264_000_000n,
  maxNetExposureMicros: 154_873_000_000n,
  maxDailyLossMicros: 4_000_000_000n,
  maxDrawdownMicros: 10_000_000_000n,
})

export const v8PaperLimits = Object.freeze({
  ...v7PaperLimits,
  maxGrossExposureMicros: 278_717_000_000n,
  maxNetExposureMicros: 278_717_000_000n,
  maxDailyLossMicros: 12_000_000_000n,
  // Dec 29 opening drawdown was $6,566.315. Triple the unused $3,433.685
  // of V7 headroom and keep the historical $100,080.975 peak.
  maxDrawdownMicros: 16_867_370_000n,
})
