module

@[expose] public section

namespace Bayn

/-- Exact cross-multiplied upper breakout test for `etf-noise-area`:
    `close / upperAnchor > 1 + band / denom` without floating-point rounding. -/
def noiseAreaLongBreakout (close upperAnchor band denom : Nat) : Bool :=
  decide (0 < denom ∧ upperAnchor * (denom + band) < close * denom)

/-- Exact cross-multiplied lower breakout test for `etf-noise-area`:
    `close / lowerAnchor < 1 - band / denom` without floating-point rounding. -/
def noiseAreaShortBreakout (close lowerAnchor band denom : Nat) : Bool :=
  decide (0 < denom ∧ band < denom ∧ close * denom < lowerAnchor * (denom - band))

/-- Adaptive stop-limit collar matching `src/strategy/etf-noise-area/exit-plan.ts`:
    `min(stop * maxCollarBps, max(stop * minCollarBps, atr14 * atrMultipleBps))`. -/
def noiseAreaAdaptiveCollarBpsScaled
    (stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps : Nat) : Nat :=
  let floor := stopPriceMicros * minCollarBps
  let cap := stopPriceMicros * maxCollarBps
  let adaptive := atr14Micros * atrMultipleBps
  min cap (max floor adaptive)

/-- Whole-share entry allocation matching `planNoiseAreaEntries`:
    `floor(min(floor(budget * weight / totalWeight), remaining) / reservePrice)`. -/
def noiseAreaEntryShares (budget weight totalWeight remaining reservePrice : Nat) : Nat :=
  if totalWeight = 0 ∨ reservePrice = 0 then 0
  else min ((budget * weight) / totalWeight) remaining / reservePrice

/-- Exact cross-multiplied deadband threshold matching `src/strategy/macro-etf-core/planner.ts`:
    `max(buyDrift, sellDrift) * bpsScale >= equity * weightScale * deadbandBps`. -/
def macroEtfRebalanceDue
    (buyDrift sellDrift equity weightScale deadbandBps bpsScale : Nat) : Bool :=
  decide (equity * weightScale * deadbandBps ≤ max buyDrift sellDrift * bpsScale)

/-- Residual SHY carry weight ensuring allocated risky sleeves + SHY fill 100% of capital. -/
def macroEtfShyResidual (riskyWeightSum scale : Nat) : Nat :=
  if riskyWeightSum ≤ scale then scale - riskyWeightSum else 0

/-- Signed exposure-reducing close admission matching `src/execution/protection-close-basis.ts`. -/
def signedCloseReducesExposure (inventory : Int) (side : String) (quantity : Int) : Bool :=
  decide (
    0 < quantity ∧
    ((0 < inventory ∧ side = "SELL" ∧ quantity ≤ inventory) ∨
     (inventory < 0 ∧ side = "BUY" ∧ quantity ≤ -inventory)))

def postCloseInventory (inventory : Int) (side : String) (quantity : Int) : Int :=
  if side = "SELL" then inventory - quantity else inventory + quantity

/-- A single bar close cannot trigger both long and short noise-area breakouts when `lowerAnchor <= upperAnchor`. -/
theorem noise_area_breakouts_mutually_exclusive
    (close lowerAnchor upperAnchor band denom : Nat)
    (hordered : lowerAnchor ≤ upperAnchor) :
    ¬ (noiseAreaLongBreakout close upperAnchor band denom = true ∧
       noiseAreaShortBreakout close lowerAnchor band denom = true) := by
  intro ⟨hlong, hshort⟩
  unfold noiseAreaLongBreakout at hlong
  unfold noiseAreaShortBreakout at hshort
  simp only [decide_eq_true_eq] at hlong hshort
  have h1 : lowerAnchor * (denom - band) ≤ upperAnchor * (denom - band) :=
    Nat.mul_le_mul_right _ hordered
  have h2 : upperAnchor * (denom - band) ≤ upperAnchor * (denom + band) :=
    Nat.mul_le_mul_left _ (by omega)
  omega

/-- Adaptive stop-limit collar always remains clamped inside `[floor, cap]` whenever `minCollarBps <= maxCollarBps`. -/
theorem noise_area_collar_within_bounds
    (stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps : Nat)
    (hbounds : minCollarBps ≤ maxCollarBps) :
    stopPriceMicros * minCollarBps ≤
      noiseAreaAdaptiveCollarBpsScaled stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps ∧
    noiseAreaAdaptiveCollarBpsScaled stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps ≤
      stopPriceMicros * maxCollarBps := by
  unfold noiseAreaAdaptiveCollarBpsScaled
  dsimp only
  have hfc : stopPriceMicros * minCollarBps ≤ stopPriceMicros * maxCollarBps :=
    Nat.mul_le_mul_left stopPriceMicros hbounds
  constructor
  · exact Nat.le_min.mpr ⟨hfc, Nat.le_max_left _ _⟩
  · exact Nat.min_le_left _ _

/-- Reserved gross notional never exceeds either remaining budget or the symbol's weighted cohort allocation. -/
theorem noise_area_reserved_gross_respects_budget
    (budget weight totalWeight remaining reservePrice : Nat) :
    noiseAreaEntryShares budget weight totalWeight remaining reservePrice * reservePrice ≤ remaining ∧
    noiseAreaEntryShares budget weight totalWeight remaining reservePrice * reservePrice ≤
      (budget * weight) / totalWeight := by
  unfold noiseAreaEntryShares
  split
  · simp
  · have hdiv := Nat.div_mul_le_self (min ((budget * weight) / totalWeight) remaining) reservePrice
    constructor
    · exact Nat.le_trans hdiv (Nat.min_le_right _ _)
    · exact Nat.le_trans hdiv (Nat.min_le_left _ _)

/-- Zero drift never triggers a macro-ETF rebalance when equity, weightScale, and deadband are positive. -/
theorem macro_zero_drift_never_rebalances
    (equity weightScale deadbandBps bpsScale : Nat)
    (heq : 0 < equity) (hw : 0 < weightScale) (hdb : 0 < deadbandBps) :
    macroEtfRebalanceDue 0 0 equity weightScale deadbandBps bpsScale = false := by
  unfold macroEtfRebalanceDue
  have hpos : 0 < equity * weightScale * deadbandBps :=
    Nat.mul_pos (Nat.mul_pos heq hw) hdb
  simp [Nat.not_le_of_lt hpos]

/-- Adding SHY residual carry conserves total portfolio allocation at exactly `scale`. -/
theorem macro_shy_carry_sums_to_scale (riskyWeightSum scale : Nat) (hle : riskyWeightSum ≤ scale) :
    riskyWeightSum + macroEtfShyResidual riskyWeightSum scale = scale := by
  unfold macroEtfShyResidual
  split
  · omega
  · contradiction

/-- **Signed Position-Reduction Invariant**:
    Every accepted protection close strictly reduces absolute inventory exposure and never flips sign. -/
theorem accepted_close_strictly_reduces_exposure_without_flip
    (inventory : Int) (side : String) (quantity : Int)
    (hadmitted : signedCloseReducesExposure inventory side quantity = true) :
    (postCloseInventory inventory side quantity).natAbs < inventory.natAbs ∧
    (0 < inventory → 0 ≤ postCloseInventory inventory side quantity) ∧
    (inventory < 0 → postCloseInventory inventory side quantity ≤ 0) := by
  unfold signedCloseReducesExposure at hadmitted
  simp only [decide_eq_true_eq] at hadmitted
  obtain ⟨hqty, hdir⟩ := hadmitted
  rcases hdir with ⟨hlong, hsell, hle⟩ | ⟨hshort, hbuy, hle⟩
  · unfold postCloseInventory
    rw [hsell]
    simp only [↓reduceIte]
    refine ⟨by omega, fun _ => by omega, fun hneg => by omega⟩
  · unfold postCloseInventory
    rw [hbuy]
    have hneq : ¬ ("BUY" = "SELL") := by decide
    simp only [hneq, ↓reduceIte]
    refine ⟨by omega, fun hpos => by omega, fun _ => by omega⟩

theorem reachable_short_protection_close_reduction :
    signedCloseReducesExposure (-5_000_000_000) "BUY" 5_000_000_000 = true ∧
    postCloseInventory (-5_000_000_000) "BUY" 5_000_000_000 = 0 := by
  decide

end Bayn
