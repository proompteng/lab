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

/-- Inward-rounded executable tick-quantized stop-limit price matching `planNoiseAreaProtection`:
    longs round UP to the nearest tick (toward stop, keeping collar <= cap),
    shorts round DOWN to the nearest tick (toward stop, keeping collar <= cap). -/
def quantizeTickDown (price tick : Nat) : Nat :=
  if tick = 0 then price else (price / tick) * tick

def quantizeTickUp (price tick : Nat) : Nat :=
  if tick = 0 then price else ((price + tick - 1) / tick) * tick

/-- Price-dependent Alpaca equity tick increment matching `src/broker/alpaca-price.ts`:
    `>= $1.00` (`1_000_000` micros) uses `$0.01` (`10_000` micros); sub-dollar uses `$0.0001` (`100` micros). -/
def alpacaTickMicros (priceMicros : Nat) : Nat :=
  if 1_000_000 ≤ priceMicros then 10_000 else 100

def quantizeAlpacaDown (priceMicros : Nat) : Nat :=
  quantizeTickDown priceMicros (alpacaTickMicros priceMicros)

def quantizeAlpacaUp (priceMicros : Nat) : Nat :=
  quantizeTickUp priceMicros (alpacaTickMicros priceMicros)

def noiseAreaQuantizedStopLimit
    (long : Bool) (stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps bpsScale tickMicros : Nat) : Nat :=
  if bpsScale = 0 ∨ tickMicros = 0 then stopPriceMicros
  else
    let collar := noiseAreaAdaptiveCollarBpsScaled stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps
    if long then
      let rawLimit := stopPriceMicros * bpsScale - collar
      let ceilLimit := (rawLimit + bpsScale - 1) / bpsScale
      quantizeTickUp ceilLimit tickMicros
    else
      let rawLimit := stopPriceMicros * bpsScale + collar
      let floorLimit := rawLimit / bpsScale
      quantizeTickDown floorLimit tickMicros

/-- Exact production-matching equity stop-limit price using price-dependent Alpaca tick selection
    on the pre-quantized limit price (`src/strategy/etf-noise-area/exit-plan.ts:153-162`). -/
def noiseAreaAlpacaStopLimit
    (long : Bool) (stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps bpsScale : Nat) : Nat :=
  if bpsScale = 0 then stopPriceMicros
  else
    let collar := noiseAreaAdaptiveCollarBpsScaled stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps
    if long then
      let rawLimit := stopPriceMicros * bpsScale - collar
      let ceilLimit := (rawLimit + bpsScale - 1) / bpsScale
      quantizeAlpacaUp ceilLimit
    else
      let rawLimit := stopPriceMicros * bpsScale + collar
      let floorLimit := rawLimit / bpsScale
      quantizeAlpacaDown floorLimit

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

/-- **Exact Inward Tick-Quantized Collar Theorem**:
    For a short exit where `stopPriceMicros` is already tick-aligned, inward quantization
    (`quantizeTickDown`) guarantees the executable collar `limit - stop` NEVER exceeds `maxCollarBps`,
    and is ALWAYS within one tick (`tickMicros`) of `minCollarBps`. -/
theorem noise_area_short_quantized_collar_bounds
    (stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps bpsScale tickMicros : Nat)
    (hbounds : minCollarBps ≤ maxCollarBps) (hbps : 0 < bpsScale) (htick : 0 < tickMicros)
    (haligned : stopPriceMicros % tickMicros = 0) :
    let limit := noiseAreaQuantizedStopLimit false stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps bpsScale tickMicros
    stopPriceMicros ≤ limit ∧
    (limit - stopPriceMicros) * bpsScale ≤ stopPriceMicros * maxCollarBps ∧
    stopPriceMicros * minCollarBps ≤ (limit - stopPriceMicros + tickMicros) * bpsScale := by
  dsimp only
  unfold noiseAreaQuantizedStopLimit quantizeTickDown
  have hbne : bpsScale ≠ 0 := Nat.ne_of_gt hbps
  have htne : tickMicros ≠ 0 := Nat.ne_of_gt htick
  simp only [hbne, htne, or_self, ↓reduceIte, Bool.false_eq_true]
  let collar := noiseAreaAdaptiveCollarBpsScaled stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps
  have hcBounds := noise_area_collar_within_bounds stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps hbounds
  let floorLimit := (stopPriceMicros * bpsScale + collar) / bpsScale
  have hstopLeFloor : stopPriceMicros ≤ floorLimit := by
    apply (Nat.le_div_iff_mul_le hbps).mpr
    omega
  have hstopDiv : (stopPriceMicros / tickMicros) * tickMicros = stopPriceMicros := by
    have hmod := Nat.div_add_mod stopPriceMicros tickMicros
    rw [haligned, Nat.add_zero, Nat.mul_comm] at hmod
    exact hmod
  have hqGeStop : stopPriceMicros ≤ (floorLimit / tickMicros) * tickMicros := by
    rw [← hstopDiv]
    exact Nat.mul_le_mul_right tickMicros (Nat.div_le_div_right hstopLeFloor)
  have hqLeFloor : (floorLimit / tickMicros) * tickMicros ≤ floorLimit := by
    rw [Nat.mul_comm]
    exact Nat.mul_div_le floorLimit tickMicros
  have hfloorMulLe : floorLimit * bpsScale ≤ stopPriceMicros * bpsScale + collar :=
    Nat.div_mul_le_self _ _
  have hfloorAddGt : stopPriceMicros * bpsScale + collar < (floorLimit + 1) * bpsScale := by
    have hmod := Nat.div_add_mod (stopPriceMicros * bpsScale + collar) bpsScale
    have hlt := Nat.mod_lt (stopPriceMicros * bpsScale + collar) hbps
    rw [Nat.mul_comm] at hmod
    have hadd : (floorLimit + 1) * bpsScale = floorLimit * bpsScale + bpsScale := Nat.succ_mul _ _
    dsimp only [floorLimit] at hadd ⊢
    omega
  have hqPlusTick : floorLimit < (floorLimit / tickMicros) * tickMicros + tickMicros := by
    have hmod := Nat.div_add_mod floorLimit tickMicros
    have hlt := Nat.mod_lt floorLimit htick
    rw [Nat.mul_comm] at hmod
    omega
  have hqLeCap : ((floorLimit / tickMicros) * tickMicros - stopPriceMicros) * bpsScale ≤ collar := by
    have hmul : (floorLimit / tickMicros) * tickMicros * bpsScale ≤ stopPriceMicros * bpsScale + collar :=
      Nat.le_trans (Nat.mul_le_mul_right bpsScale hqLeFloor) hfloorMulLe
    have hsub : ((floorLimit / tickMicros) * tickMicros - stopPriceMicros) * bpsScale =
        (floorLimit / tickMicros) * tickMicros * bpsScale - stopPriceMicros * bpsScale :=
      Nat.sub_mul _ _ _
    omega
  have hqGeFloorMinusTick : collar ≤ ((floorLimit / tickMicros) * tickMicros - stopPriceMicros + tickMicros) * bpsScale := by
    have h1 : floorLimit + 1 ≤ (floorLimit / tickMicros) * tickMicros + tickMicros := hqPlusTick
    have h2 : (floorLimit + 1) * bpsScale ≤ ((floorLimit / tickMicros) * tickMicros + tickMicros) * bpsScale :=
      Nat.mul_le_mul_right bpsScale h1
    have h3 : ((floorLimit / tickMicros) * tickMicros - stopPriceMicros + tickMicros) * bpsScale + stopPriceMicros * bpsScale =
        ((floorLimit / tickMicros) * tickMicros + tickMicros) * bpsScale := by
      rw [← Nat.add_mul]
      have : (floorLimit / tickMicros) * tickMicros - stopPriceMicros + tickMicros + stopPriceMicros =
          (floorLimit / tickMicros) * tickMicros + tickMicros := by omega
      rw [this]
    omega
  refine ⟨hqGeStop, Nat.le_trans hqLeCap hcBounds.2, Nat.le_trans hcBounds.1 hqGeFloorMinusTick⟩

/-- **Universal Short Alpaca Price-Dependent Tick Collar Theorem (including `$1.00` tick-regime crossing)**:
    Assuming only that the stop trigger itself was Alpaca-quantized (`stopPriceMicros % alpacaTickMicros stopPriceMicros = 0`),
    production inward quantization (`quantizeAlpacaDown` using the pre-quantized limit's tick) preserves `stop <= limit`,
    never exceeds `maxCollarBps`, and stays within strictly less than one actual limit tick of `minCollarBps`. -/
theorem noise_area_short_alpaca_quantized_collar_bounds
    (stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps bpsScale : Nat)
    (hbounds : minCollarBps ≤ maxCollarBps) (hbps : 0 < bpsScale)
    (haligned : stopPriceMicros % alpacaTickMicros stopPriceMicros = 0) :
    let collar := noiseAreaAdaptiveCollarBpsScaled stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps
    let floorLimit := (stopPriceMicros * bpsScale + collar) / bpsScale
    let limitTick := alpacaTickMicros floorLimit
    let limit := noiseAreaAlpacaStopLimit false stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps bpsScale
    stopPriceMicros ≤ limit ∧
    (limit - stopPriceMicros) * bpsScale ≤ stopPriceMicros * maxCollarBps ∧
    stopPriceMicros * minCollarBps ≤ (limit - stopPriceMicros + limitTick) * bpsScale := by
  dsimp only
  unfold noiseAreaAlpacaStopLimit quantizeAlpacaDown quantizeTickDown
  have hbne : bpsScale ≠ 0 := Nat.ne_of_gt hbps
  simp only [hbne, ↓reduceIte, Bool.false_eq_true]
  let collar := noiseAreaAdaptiveCollarBpsScaled stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps
  have hcBounds := noise_area_collar_within_bounds stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps hbounds
  let floorLimit := (stopPriceMicros * bpsScale + collar) / bpsScale
  let limitTick := alpacaTickMicros floorLimit
  have htickPos : 0 < limitTick := by
    dsimp only [limitTick, alpacaTickMicros]
    split <;> omega
  have htne : limitTick ≠ 0 := Nat.ne_of_gt htickPos
  have hstopLeFloor : stopPriceMicros ≤ floorLimit := by
    apply (Nat.le_div_iff_mul_le hbps).mpr
    omega
  have hqGeStop : stopPriceMicros ≤ (floorLimit / limitTick) * limitTick := by
    by_cases hfl : 1_000_000 ≤ floorLimit
    · have hlt : limitTick = 10_000 := by
        dsimp only [limitTick, alpacaTickMicros]
        simp [hfl]
      rw [hlt]
      by_cases hst : 1_000_000 ≤ stopPriceMicros
      · have hstTick : alpacaTickMicros stopPriceMicros = 10_000 := by
          unfold alpacaTickMicros; simp [hst]
        rw [hstTick] at haligned
        have hdiv : (stopPriceMicros / 10_000) * 10_000 = stopPriceMicros := by
          have hmod := Nat.div_add_mod stopPriceMicros 10_000
          rw [haligned, Nat.add_zero, Nat.mul_comm] at hmod
          exact hmod
        rw [← hdiv]
        exact Nat.mul_le_mul_right 10_000 (Nat.div_le_div_right hstopLeFloor)
      · have hge1m : 1_000_000 ≤ (floorLimit / 10_000) * 10_000 := by omega
        omega
    · have hst : ¬ 1_000_000 ≤ stopPriceMicros := by omega
      have hlt : limitTick = 100 := by
        dsimp only [limitTick, alpacaTickMicros]; simp [hfl]
      have hstTick : alpacaTickMicros stopPriceMicros = 100 := by
        unfold alpacaTickMicros; simp [hst]
      rw [hstTick] at haligned
      rw [hlt]
      have hdiv : (stopPriceMicros / 100) * 100 = stopPriceMicros := by
        have hmod := Nat.div_add_mod stopPriceMicros 100
        rw [haligned, Nat.add_zero, Nat.mul_comm] at hmod
        exact hmod
      rw [← hdiv]
      exact Nat.mul_le_mul_right 100 (Nat.div_le_div_right hstopLeFloor)
  have hqLeFloor : (floorLimit / limitTick) * limitTick ≤ floorLimit := by
    rw [Nat.mul_comm]
    exact Nat.mul_div_le floorLimit limitTick
  have hfloorMulLe : floorLimit * bpsScale ≤ stopPriceMicros * bpsScale + collar :=
    Nat.div_mul_le_self _ _
  have hfloorAddGt : stopPriceMicros * bpsScale + collar < (floorLimit + 1) * bpsScale := by
    have hmod := Nat.div_add_mod (stopPriceMicros * bpsScale + collar) bpsScale
    have hlt := Nat.mod_lt (stopPriceMicros * bpsScale + collar) hbps
    rw [Nat.mul_comm] at hmod
    have hadd : (floorLimit + 1) * bpsScale = floorLimit * bpsScale + bpsScale := Nat.succ_mul _ _
    dsimp only [floorLimit] at hadd ⊢
    omega
  have hqPlusTick : floorLimit < (floorLimit / limitTick) * limitTick + limitTick := by
    have hmod := Nat.div_add_mod floorLimit limitTick
    have hlt := Nat.mod_lt floorLimit htickPos
    rw [Nat.mul_comm] at hmod
    omega
  have hqLeCap : ((floorLimit / limitTick) * limitTick - stopPriceMicros) * bpsScale ≤ collar := by
    have hmul : (floorLimit / limitTick) * limitTick * bpsScale ≤ stopPriceMicros * bpsScale + collar :=
      Nat.le_trans (Nat.mul_le_mul_right bpsScale hqLeFloor) hfloorMulLe
    have hsub : ((floorLimit / limitTick) * limitTick - stopPriceMicros) * bpsScale =
        (floorLimit / limitTick) * limitTick * bpsScale - stopPriceMicros * bpsScale :=
      Nat.sub_mul _ _ _
    omega
  have hqGeFloorMinusTick : collar ≤ ((floorLimit / limitTick) * limitTick - stopPriceMicros + limitTick) * bpsScale := by
    have h1 : floorLimit + 1 ≤ (floorLimit / limitTick) * limitTick + limitTick := hqPlusTick
    have h2 : (floorLimit + 1) * bpsScale ≤ ((floorLimit / limitTick) * limitTick + limitTick) * bpsScale :=
      Nat.mul_le_mul_right bpsScale h1
    have h3 : ((floorLimit / limitTick) * limitTick - stopPriceMicros + limitTick) * bpsScale + stopPriceMicros * bpsScale =
        ((floorLimit / limitTick) * limitTick + limitTick) * bpsScale := by
      rw [← Nat.add_mul]
      have : (floorLimit / limitTick) * limitTick - stopPriceMicros + limitTick + stopPriceMicros =
          (floorLimit / limitTick) * limitTick + limitTick := by omega
      rw [this]
    omega
  change
    stopPriceMicros ≤ (if limitTick = 0 then floorLimit else (floorLimit / limitTick) * limitTick) ∧
    ((if limitTick = 0 then floorLimit else (floorLimit / limitTick) * limitTick) - stopPriceMicros) * bpsScale ≤
      stopPriceMicros * maxCollarBps ∧
    stopPriceMicros * minCollarBps ≤
      ((if limitTick = 0 then floorLimit else (floorLimit / limitTick) * limitTick) - stopPriceMicros + limitTick) * bpsScale
  simp only [htne, ↓reduceIte]
  refine ⟨hqGeStop, Nat.le_trans hqLeCap hcBounds.2, Nat.le_trans hcBounds.1 hqGeFloorMinusTick⟩

/-- **Universal Long Alpaca Price-Dependent Tick Collar Theorem (including `$1.00` tick-regime crossing)**:
    Assuming only that the stop trigger itself was Alpaca-quantized (`stopPriceMicros % alpacaTickMicros stopPriceMicros = 0`)
    and `maxCollarBps <= bpsScale`, production inward quantization (`quantizeAlpacaUp` using the pre-quantized limit's tick)
    preserves `limit <= stop`, never exceeds `maxCollarBps`, and stays within strictly less than one actual limit tick
    of `minCollarBps` (explaining the `$103.49 / $1 ATR -> 49.0244 bps` intentional inward-rounding underrun). -/
theorem noise_area_long_alpaca_quantized_collar_bounds
    (stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps bpsScale : Nat)
    (hbounds : minCollarBps ≤ maxCollarBps) (hcap : maxCollarBps ≤ bpsScale) (hbps : 0 < bpsScale)
    (haligned : stopPriceMicros % alpacaTickMicros stopPriceMicros = 0) :
    let collar := noiseAreaAdaptiveCollarBpsScaled stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps
    let ceilLimit := (stopPriceMicros * bpsScale - collar + bpsScale - 1) / bpsScale
    let limitTick := alpacaTickMicros ceilLimit
    let limit := noiseAreaAlpacaStopLimit true stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps bpsScale
    limit ≤ stopPriceMicros ∧
    (stopPriceMicros - limit) * bpsScale ≤ stopPriceMicros * maxCollarBps ∧
    stopPriceMicros * minCollarBps ≤ (stopPriceMicros - limit + limitTick) * bpsScale := by
  dsimp only
  unfold noiseAreaAlpacaStopLimit quantizeAlpacaUp quantizeTickUp
  have hbne : bpsScale ≠ 0 := Nat.ne_of_gt hbps
  simp only [hbne, ↓reduceIte]
  let collar := noiseAreaAdaptiveCollarBpsScaled stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps
  have hcBounds := noise_area_collar_within_bounds stopPriceMicros atr14Micros minCollarBps maxCollarBps atrMultipleBps hbounds
  have hcollarLeStopBps : collar ≤ stopPriceMicros * bpsScale :=
    Nat.le_trans hcBounds.2 (Nat.mul_le_mul_left stopPriceMicros hcap)
  let rawLimit := stopPriceMicros * bpsScale - collar
  let ceilLimit := (rawLimit + bpsScale - 1) / bpsScale
  let limitTick := alpacaTickMicros ceilLimit
  have htickPos : 0 < limitTick := by
    dsimp only [limitTick, alpacaTickMicros]
    split <;> omega
  have htne : limitTick ≠ 0 := Nat.ne_of_gt htickPos
  have hceilLeStop : ceilLimit ≤ stopPriceMicros := by
    have hnum : rawLimit + bpsScale - 1 < (stopPriceMicros + 1) * bpsScale := by
      have hsucc : (stopPriceMicros + 1) * bpsScale = stopPriceMicros * bpsScale + bpsScale := Nat.succ_mul _ _
      dsimp only [rawLimit]
      omega
    have hlt : ceilLimit < stopPriceMicros + 1 := (Nat.div_lt_iff_lt_mul hbps).mpr hnum
    omega
  have hqLeStop : ((ceilLimit + limitTick - 1) / limitTick) * limitTick ≤ stopPriceMicros := by
    by_cases hcl : 1_000_000 ≤ ceilLimit
    · have hst : 1_000_000 ≤ stopPriceMicros := Nat.le_trans hcl hceilLeStop
      have hlt : limitTick = 10_000 := by dsimp only [limitTick, alpacaTickMicros]; simp [hcl]
      have hstTick : alpacaTickMicros stopPriceMicros = 10_000 := by unfold alpacaTickMicros; simp [hst]
      rw [hstTick] at haligned
      rw [hlt]
      omega
    · have hlt : limitTick = 100 := by dsimp only [limitTick, alpacaTickMicros]; simp [hcl]
      rw [hlt]
      by_cases hst : 1_000_000 ≤ stopPriceMicros
      · have hle1m : ((ceilLimit + 100 - 1) / 100) * 100 ≤ 1_000_000 := by omega
        exact Nat.le_trans hle1m hst
      · have hstTick : alpacaTickMicros stopPriceMicros = 100 := by unfold alpacaTickMicros; simp [hst]
        rw [hstTick] at haligned
        omega
  have hceilLeQ : ceilLimit ≤ ((ceilLimit + limitTick - 1) / limitTick) * limitTick := by
    have hmod := Nat.div_add_mod (ceilLimit + limitTick - 1) limitTick
    have hlt := Nat.mod_lt (ceilLimit + limitTick - 1) htickPos
    rw [Nat.mul_comm] at hmod
    omega
  have hrawLeCeilMul : rawLimit ≤ ceilLimit * bpsScale := by
    have hmod := Nat.div_add_mod (rawLimit + bpsScale - 1) bpsScale
    have hlt := Nat.mod_lt (rawLimit + bpsScale - 1) hbps
    rw [Nat.mul_comm] at hmod
    dsimp only [ceilLimit]
    omega
  have hceilMulLe : ceilLimit * bpsScale ≤ rawLimit + bpsScale - 1 :=
    Nat.div_mul_le_self _ _
  have hqLeCeilPlusTick : ((ceilLimit + limitTick - 1) / limitTick) * limitTick ≤ ceilLimit + limitTick - 1 :=
    Nat.div_mul_le_self _ _
  have hqLeCap : (stopPriceMicros - ((ceilLimit + limitTick - 1) / limitTick) * limitTick) * bpsScale ≤ collar := by
    have h1 : rawLimit ≤ ((ceilLimit + limitTick - 1) / limitTick) * limitTick * bpsScale :=
      Nat.le_trans hrawLeCeilMul (Nat.mul_le_mul_right bpsScale hceilLeQ)
    have hsub : (stopPriceMicros - ((ceilLimit + limitTick - 1) / limitTick) * limitTick) * bpsScale =
        stopPriceMicros * bpsScale - ((ceilLimit + limitTick - 1) / limitTick) * limitTick * bpsScale :=
      Nat.sub_mul _ _ _
    dsimp only [rawLimit] at h1
    omega
  have hqGeFloorMinusTick :
      collar ≤ (stopPriceMicros - ((ceilLimit + limitTick - 1) / limitTick) * limitTick + limitTick) * bpsScale := by
    have h1 : ((ceilLimit + limitTick - 1) / limitTick) * limitTick * bpsScale ≤
        (ceilLimit + limitTick - 1) * bpsScale :=
      Nat.mul_le_mul_right bpsScale hqLeCeilPlusTick
    have h2 : (ceilLimit + limitTick - 1) * bpsScale = ceilLimit * bpsScale + (limitTick - 1) * bpsScale := by
      rw [Nat.add_sub_assoc htickPos ceilLimit, Nat.add_mul]
    have h3 : (limitTick - 1) * bpsScale + bpsScale = limitTick * bpsScale := by
      have hlt1 : (limitTick - 1) + 1 = limitTick := Nat.sub_add_cancel htickPos
      calc (limitTick - 1) * bpsScale + bpsScale
          = (limitTick - 1) * bpsScale + 1 * bpsScale := by simp
        _ = ((limitTick - 1) + 1) * bpsScale := by rw [← Nat.add_mul]
        _ = limitTick * bpsScale := by rw [hlt1]
    have h4 : (stopPriceMicros - ((ceilLimit + limitTick - 1) / limitTick) * limitTick + limitTick) * bpsScale +
        ((ceilLimit + limitTick - 1) / limitTick) * limitTick * bpsScale =
        stopPriceMicros * bpsScale + limitTick * bpsScale := by
      rw [← Nat.add_mul]
      have hre : stopPriceMicros - ((ceilLimit + limitTick - 1) / limitTick) * limitTick + limitTick +
          ((ceilLimit + limitTick - 1) / limitTick) * limitTick = stopPriceMicros + limitTick := by omega
      rw [hre, Nat.add_mul]
    dsimp only [rawLimit] at hceilMulLe
    omega
  change
    (if limitTick = 0 then ceilLimit else ((ceilLimit + limitTick - 1) / limitTick) * limitTick) ≤ stopPriceMicros ∧
    (stopPriceMicros - (if limitTick = 0 then ceilLimit else ((ceilLimit + limitTick - 1) / limitTick) * limitTick)) * bpsScale ≤
      stopPriceMicros * maxCollarBps ∧
    stopPriceMicros * minCollarBps ≤
      (stopPriceMicros - (if limitTick = 0 then ceilLimit else ((ceilLimit + limitTick - 1) / limitTick) * limitTick) + limitTick) * bpsScale
  simp only [htne, ↓reduceIte]
  refine ⟨hqLeStop, Nat.le_trans hqLeCap hcBounds.2, Nat.le_trans hcBounds.1 hqGeFloorMinusTick⟩

theorem reachable_short_protection_close_reduction :
    signedCloseReducesExposure (-5_000_000_000) "BUY" 5_000_000_000 = true ∧
    postCloseInventory (-5_000_000_000) "BUY" 5_000_000_000 = 0 := by
  decide

theorem reachable_oracle_qqq_stop_limit_tick_rounding :
    noiseAreaAlpacaStopLimit true 101_990_000 1_000_000 50 150 2500 10000 = 101_490_000 := by
  decide

theorem reachable_oracle_subdollar_short_crossing :
    noiseAreaAlpacaStopLimit false 999_900 100 50 150 2500 10000 = 1_000_000 := by
  decide

theorem reachable_subdollar_long_crossing :
    noiseAreaAlpacaStopLimit true 1_000_000 100 50 150 2500 10000 = 995_000 := by
  decide

end Bayn
