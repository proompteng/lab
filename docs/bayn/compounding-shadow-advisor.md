# Bayn compounding shadow advisor

Replay settled session telemetry for `B0`, `Macro V3`, and optional paper candidates. The advisor is a local,
read-only tool. It does not connect to Bayn's trading runtime, place SHY or sleeve orders, transfer cash, or change
capital authority. The report and every snapshot carry `grantsLiveCapitalAuthority: false`, including snapshots
whose advisory lifecycle says `CapitalAuthorized`.

```sh
bun services/bayn/tools/run-meta-allocator-shadow.ts --demo
bun services/bayn/tools/run-meta-allocator-shadow.ts --input /private/sessions.json > /private/advisory-report.json
```

The demo is synthetic. Its symbols, policy, and alarm threshold are not live settings.

## Prepare inputs

Use the [replay CLI](../../services/bayn/tools/run-meta-allocator-shadow.ts) and
[advisor schemas](../../services/bayn/src/compounding/shadow-advisor.ts) as the input contract. Start with
`schemaVersion: "bayn.shadow-compounding-replay.v1"`, a `config` object, and a nonempty `sessions` array.

- **Config.** Supply opening simulated wealth and peak, maximum drawdown, step loss, leverage and step cost, the
  aggregate and per-sleeve micro caps, score floor and learning rate, and decay settings. List every sleeve with
  its ID, manifest generation, initial score, weight cap, and symbols. Use IDs `B0` and `Macro V3` for the
  comparison. All sleeves start at `PaperShadow`, with no evidence or pending exposure, at kill epoch 0.
- **Sessions.** Supply strictly increasing ISO dates, ordered actions known **before** each session, and one
  settled observation per registered sleeve at its post-action manifest generation. Supply net sleeve returns,
  the SHY return, advisory realized cost, and verified closing pending-exposure status. A zero must be observed
  or defined by the simulation, not filled in for missing data. The tool does not authenticate source receipts or
  infer a trading calendar. Retain the verified sources and replay input privately.
- **Units.** Returns, weights, scores, and policy ratios are decimal integer strings at scale 1,000,000.
  `"50000"` is 5% and `"1000000"` is 1× exposure. Equity and cost are in the same absolute micros (for USD,
  `"1000000"` is $1). `realizedCostMicros` is additional portfolio-level cost; do not charge costs already
  included in the sleeve returns. Manifest generations and kill epochs are non-negative JSON integers.
- **Decay.** `decayDiffMicros` is the upper-directed difference `ceil(sleeve return) - floor(benchmark return)`
  in micros, from a paired benchmark fixed before observing returns. Bayn's
  [directed quantizer](../../services/bayn/src/system-assessment/sequential-confidence.ts) can derive it from
  matched P&L and opening equity. Register a fixed positive `decay.betMicros` strictly below
  `1,000,000² / decay.returnBoundMicros` and a whole-number `decay.thresholdMultiplier` greater than one.
  Out-of-support data rejects the replay; it is not clipped.

The [SelfImprovementGate](../../services/bayn/formal/tla/SelfImprovementGate.tla) lifecycle is projected onto
advisory eligibility and observed exposure:

| Opening action or closing observation                             | Advisory effect                                                                                                                          |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `ApplyEvidence` with `sleeveId` and `evidenceGen`                 | Attaches evidence once for the current manifest on a paper or micro sleeve.                                                              |
| `AuthorizeMicroExperiment` with `sleeveId` and `killEpoch`        | Takes `PaperShadow` to `AuthorizedMicro`, subject to the joint experiment budget.                                                        |
| `QualifyPaper` with `sleeveId`                                    | Requires fresh evidence. Takes paper or micro to `Qualified`, with zero sleeve weight.                                                   |
| `PromoteShadow` with `sleeveId` and `killEpoch`                   | Requires fresh evidence on `Qualified`. Marks `CapitalAuthorized` for the promoted sizing tier only.                                     |
| `MutatePolicy` with `sleeveId` and next `manifestGen`             | Invalidates prior evidence and resets score and decay. Returns to `PaperShadow`, or `Draining` if exposure remains.                      |
| Decay threshold crosses                                           | Latches the alarm for the manifest. Stops micro, qualified, or promoted sleeves. Pending exposure means `Draining`; otherwise `Retired`. |
| `TriggerGlobalKill`                                               | Increments the epoch, retires or drains eligible sleeves, and zeros every weight, including SHY.                                         |
| Verified `hasPendingExposure: false` with `marketAvailable: true` | Retires a draining sleeve and releases its symbols. No liquidation is attempted.                                                         |
| `ClearGlobalKill` with `killEpoch`                                | Requires all pending exposure to be gone. Does not rewind the epoch or restore retired sleeves.                                          |

Each action in `sessions[].actions` uses its name in `_tag`, for example
`{"_tag":"ApplyEvidence","sleeveId":"B0","evidenceGen":0}`. Overlapping symbols reject the step if both sleeves
claim them. Eligible and draining sleeves retain ownership even at zero weight. Pending exposure is an observation
for lifecycle and exclusivity. It is not a position quantity or an estimate of reserved live capital.

## Read the report

- `openingPlan` used opening equity, actions, and prior scores. It earns this session's returns.
  `closingPlan` uses the new equity, updated scores, and decay alarms. It suggests weights for the next session
  if there are no new actions. Weights are never fitted to the return they earn.
- The CPPI ceiling is the cost-reserved drawdown ceiling. Active-set water-filling redistributes unused capacity
  when a sleeve hits its cap. `residualCarryWeightMicros` is the exact effective cap minus the sleeve weights,
  including fixed-point rounding remainder. The replay applies the supplied SHY return to this modeled gross
  exposure. It is not unencumbered account cash. A global kill sets the effective cap to zero even if the raw
  CPPI ceiling is positive.
- `survivedBarrier` compares settled simulated equity with the opening floor. The Lean CPPI guarantee applies
  only when `barrierPremisesMet`: opening wealth covers floor plus reserve, blended loss is within the registered
  bound, and cost is within reserve. SHY contributes to the blended return. The bound is not guaranteed for
  market gaps or unrestricted shorts.
- Decay is a Page-CUSUM e-detector. Under the registered conditional-mean null, threshold `h` gives average run
  length at least `h` and a finite-horizon bound `P(τ ≤ T) ≤ T/h`, not a lifetime false-alarm probability.
  It never qualifies or promotes a sleeve.
- Cumulative natural log-growth compares simulated closing wealth to its opening wealth and a daily rebalanced,
  unlevered 50/50 of the supplied B0 and Macro V3 net returns. The static comparison has no extra overlay cost.
  This is descriptive, not a performance guarantee or a like-for-like risk comparison. A zero-wealth path has
  undefined finite log-growth (`null`).
- Each snapshot's `sha256` hashes its other fields with [Bayn canonical JSON v1](../../services/bayn/src/hash.ts).
  The config hash, session hash, and previous snapshot hash bind replay inputs and sequence. Compare the hashes
  when rerunning the same input. They detect a change; they do not certify data provenance. A rejected replay
  exits nonzero without a partial JSON report.
