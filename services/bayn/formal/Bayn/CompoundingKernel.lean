module

@[expose] public section

namespace Bayn

/-- Fixed-point multiplicative wealth step `floor(wealth * (scale^2 + leverage * ret) / scale^2)`.
    All ratios (`leverageMicros`, `returnMicros`) are scaled by `scale` (default `1_000_000`). -/
def wealthStep (scale wealth leverageMicros : Nat) (returnMicros : Int) : Nat :=
  let denom := scale * scale
  let numer : Int := (scale : Int) * (scale : Int) + (leverageMicros : Int) * returnMicros
  if denom = 0 ∨ numer ≤ 0 then 0
  else (wealth * numer.toNat) / denom

/-- Exact ceiling equity floor `ceil(peak * (scale - maxDrawdownMicros) / scale)` enforcing
    that drawdown never exceeds `maxDrawdownMicros / scale` relative to `peak`. -/
def drawdownBarrierFloor (scale peak maxDrawdownMicros : Nat) : Nat :=
  if scale = 0 ∨ scale ≤ maxDrawdownMicros then 0
  else (peak * (scale - maxDrawdownMicros) + scale - 1) / scale

/-- Cushion-scaled CPPI leverage cap ensuring that even under worst-case single-step adverse
    return `-maxStepLossMicros / scale`, integer-floored `wealthStep` stays `>= drawdownBarrierFloor`. -/
def cppiLeverageMicros
    (scale wealth peak maxDrawdownMicros maxStepLossMicros maxLeverageMicros : Nat) : Nat :=
  if scale = 0 ∨ wealth = 0 ∨ maxStepLossMicros = 0 ∨ scale ≤ maxDrawdownMicros then 0
  else
    let floor := drawdownBarrierFloor scale peak maxDrawdownMicros
    if wealth ≤ floor then 0
    else
      let cushion := wealth - floor
      let barrierCap := (cushion * scale * scale) / (wealth * maxStepLossMicros)
      min maxLeverageMicros barrierCap

/-- Net multiplicative wealth step after explicit step execution/financing costs `costMicros`. -/
def wealthStepNet (scale wealth leverageMicros costMicros : Nat) (returnMicros : Int) : Nat :=
  wealthStep scale wealth leverageMicros returnMicros - costMicros

/-- Cost-reserved CPPI leverage cap: reserves `maxStepCostMicros` above `drawdownBarrierFloor`
    so `wealthStepNet` survives `>= drawdownBarrierFloor` for every `ret >= -maxStepLossMicros`
    and every `costMicros <= maxStepCostMicros`. -/
def cppiCostReservedLeverageMicros
    (scale wealth peak maxDrawdownMicros maxStepLossMicros maxStepCostMicros maxLeverageMicros : Nat) : Nat :=
  if scale = 0 ∨ wealth = 0 ∨ maxStepLossMicros = 0 ∨ scale ≤ maxDrawdownMicros then 0
  else
    let floor := drawdownBarrierFloor scale peak maxDrawdownMicros
    if wealth ≤ floor + maxStepCostMicros then 0
    else
      let cushion := wealth - (floor + maxStepCostMicros)
      let barrierCap := (cushion * scale * scale) / (wealth * maxStepLossMicros)
      min maxLeverageMicros barrierCap

/-- Integer fractional Kelly leverage `min(maxLeverage, floor(mean * scale * fraction / variance))`. -/
def fractionalKellyMicros
    (scale : Nat) (meanMicros : Int) (varianceMicros2 fractionMicros maxLeverageMicros : Nat) : Nat :=
  if scale = 0 ∨ varianceMicros2 = 0 ∨ meanMicros ≤ 0 then 0
  else
    let raw := (meanMicros.toNat * scale * fractionMicros) / varianceMicros2
    min maxLeverageMicros raw

/-- Twice the quadratic log-growth approximation `2 * g(f) = 2 * mu * f - sigma2 * f^2`. -/
def twiceLogGrowth (mu sigma2 f : Int) : Int :=
  2 * mu * f - sigma2 * f * f

/-- Capacity-adjusted net expected return `grossMeanMicros - floor(impactCoeff * participation / scale)`. -/
def capacityImpactDragMicros (scale impactCoeffMicros participationMicros : Nat) : Nat :=
  if scale = 0 then 0
  else (impactCoeffMicros * participationMicros) / scale

def capacityAdjustedNetReturnMicros
    (scale : Nat) (grossMeanMicros : Int) (impactCoeffMicros participationMicros : Nat) : Int :=
  grossMeanMicros - (capacityImpactDragMicros scale impactCoeffMicros participationMicros : Int)

/-- Cross-multiplied marginal log-growth orthogonality test:
    new sleeve adds positive marginal portfolio log-growth iff `SR_new > rho * SR_portfolio`,
    i.e. `corr * portfolioMean * newVol < scale * newMean * portfolioVol`. -/
def hasPositiveMarginalLogGrowth
    (scale : Nat) (newMeanMicros : Int) (newVolMicros : Nat)
    (portfolioMeanMicros : Int) (portfolioVolMicros : Nat) (corrMicros : Int) : Bool :=
  decide (
    0 < scale ∧
    0 < newVolMicros ∧
    0 < portfolioVolMicros ∧
    -(scale : Int) ≤ corrMicros ∧
    corrMicros ≤ (scale : Int) ∧
    corrMicros * portfolioMeanMicros * (newVolMicros : Int) <
      (scale : Int) * newMeanMicros * (portfolioVolMicros : Int))

private theorem div_mul_le_of_le (a b c : Nat) (h : c ≤ a / b) : c * b ≤ a :=
  Nat.le_trans (Nat.mul_le_mul_right b h) (Nat.div_mul_le_self a b)

theorem cppi_leverage_respects_max
    (scale wealth peak maxDrawdownMicros maxStepLossMicros maxLeverageMicros : Nat) :
    cppiLeverageMicros scale wealth peak maxDrawdownMicros maxStepLossMicros maxLeverageMicros ≤
      maxLeverageMicros := by
  unfold cppiLeverageMicros
  split
  · exact Nat.zero_le _
  · dsimp only
    split
    · exact Nat.zero_le _
    · exact Nat.min_le_left _ _

theorem cppi_leverage_zero_at_or_below_barrier
    (scale wealth peak maxDrawdownMicros maxStepLossMicros maxLeverageMicros : Nat)
    (hbelow : wealth ≤ drawdownBarrierFloor scale peak maxDrawdownMicros) :
    cppiLeverageMicros scale wealth peak maxDrawdownMicros maxStepLossMicros maxLeverageMicros = 0 := by
  unfold cppiLeverageMicros
  split
  · rfl
  · dsimp only
    split
    · rfl
    · omega

/-- **Exact Drawdown-Barrier Survival Theorem**:
    If equity starts at or above `drawdownBarrierFloor`, any leverage chosen by `cppiLeverageMicros`
    guarantees that for EVERY single-step return `ret >= -maxStepLossMicros`, the integer-floored
    post-step equity stays strictly at or above `drawdownBarrierFloor` across all equity scales. -/
theorem cppi_drawdown_barrier_guarantees_survival
    (scale wealth peak maxDrawdownMicros maxStepLossMicros maxLeverageMicros : Nat)
    (ret : Int)
    (hscale : 0 < scale) (hwealth : 0 < wealth) (hloss : 0 < maxStepLossMicros)
    (hdd : maxDrawdownMicros < scale)
    (habove : drawdownBarrierFloor scale peak maxDrawdownMicros ≤ wealth)
    (hret : -(maxStepLossMicros : Int) ≤ ret) :
    drawdownBarrierFloor scale peak maxDrawdownMicros ≤
      wealthStep scale wealth
        (cppiLeverageMicros scale wealth peak maxDrawdownMicros maxStepLossMicros maxLeverageMicros)
        ret := by
  let floor := drawdownBarrierFloor scale peak maxDrawdownMicros
  let lev := cppiLeverageMicros scale wealth peak maxDrawdownMicros maxStepLossMicros maxLeverageMicros
  change floor ≤ wealthStep scale wealth lev ret
  have habove' : floor ≤ wealth := habove
  have hdenomPos : 0 < scale * scale := Nat.mul_pos hscale hscale
  by_cases hle : wealth ≤ floor
  · have hlev0 : lev = 0 := cppi_leverage_zero_at_or_below_barrier _ _ _ _ _ _ hle
    have heq : wealth = floor := Nat.le_antisymm hle habove'
    unfold wealthStep
    dsimp only
    rw [hlev0, heq]
    have hnum : (scale : Int) * (scale : Int) + (0 : Nat) * ret = ((scale * scale : Nat) : Int) := by simp
    rw [hnum, Int.toNat_natCast]
    have hnot : ¬ (scale * scale = 0 ∨ ((scale * scale : Nat) : Int) ≤ 0) := by omega
    split
    · contradiction
    · rw [Nat.mul_div_cancel floor hdenomPos]
      exact Nat.le_refl floor
  · have hlevDef : lev = min maxLeverageMicros (((wealth - floor) * scale * scale) / (wealth * maxStepLossMicros)) := by
      dsimp only [lev, floor]
      unfold cppiLeverageMicros
      have hcond : ¬ (scale = 0 ∨ wealth = 0 ∨ maxStepLossMicros = 0 ∨ scale ≤ maxDrawdownMicros) := by omega
      split
      · contradiction
      · dsimp only
        split
        · omega
        · rfl
    have hlevCap : lev ≤ ((wealth - floor) * scale * scale) / (wealth * maxStepLossMicros) := by
      rw [hlevDef]
      exact Nat.min_le_right _ _
    have hmul : lev * (wealth * maxStepLossMicros) ≤ (wealth - floor) * scale * scale :=
      div_mul_le_of_le _ _ _ hlevCap
    have hboundNat : wealth * (lev * maxStepLossMicros) ≤ (wealth - floor) * (scale * scale) := by
      have h1 : wealth * (lev * maxStepLossMicros) = lev * (wealth * maxStepLossMicros) := by
        rw [Nat.mul_left_comm]
      have h2 : (wealth - floor) * scale * scale = (wealth - floor) * (scale * scale) :=
        Nat.mul_assoc _ _ _
      omega
    have hlossSmall : lev * maxStepLossMicros ≤ scale * scale := by
      apply Nat.le_of_not_lt
      intro hgt
      have h1 : wealth * (scale * scale) < wealth * (lev * maxStepLossMicros) :=
        Nat.mul_lt_mul_of_pos_left hgt hwealth
      have h2 : (wealth - floor) * (scale * scale) ≤ wealth * (scale * scale) :=
        Nat.mul_le_mul_right _ (Nat.sub_le wealth floor)
      omega
    have hnumerLower : ((scale * scale - lev * maxStepLossMicros : Nat) : Int) ≤
        (scale : Int) * (scale : Int) + (lev : Int) * ret := by
      have hmulRet : -((lev : Int) * (maxStepLossMicros : Int)) ≤ (lev : Int) * ret := by
        rw [← Int.mul_neg]
        exact Int.mul_le_mul_of_nonneg_left hret (Int.natCast_nonneg lev)
      have hsubCast : ((scale * scale - lev * maxStepLossMicros : Nat) : Int) =
          (scale : Int) * (scale : Int) - (lev : Int) * (maxStepLossMicros : Int) := by
        omega
      omega
    have hfloorMul : floor * (scale * scale) ≤ wealth * (scale * scale - lev * maxStepLossMicros) := by
      have hsub : wealth * (scale * scale) - wealth * (lev * maxStepLossMicros) =
          wealth * (scale * scale - lev * maxStepLossMicros) := (Nat.mul_sub_left_distrib _ _ _).symm
      have hwf : floor * (scale * scale) + (wealth - floor) * (scale * scale) = wealth * (scale * scale) := by
        rw [← Nat.add_mul, Nat.add_sub_cancel' habove']
      omega
    unfold wealthStep
    dsimp only
    by_cases hzero : scale * scale = 0 ∨ (scale : Int) * (scale : Int) + (lev : Int) * ret ≤ 0
    · cases hzero with
      | inl h0 => omega
      | inr hnp =>
        have hdiff0 : scale * scale - lev * maxStepLossMicros = 0 := by omega
        rw [hdiff0, Nat.mul_zero] at hfloorMul
        have hfloor0 : floor = 0 := by
          have hmul0 : floor * (scale * scale) = 0 := Nat.eq_zero_of_le_zero hfloorMul
          cases Nat.mul_eq_zero.mp hmul0 with
          | inl hf => exact hf
          | inr hs => exact False.elim (Nat.ne_of_gt hdenomPos hs)
        simp [hfloor0]
    · split
      · contradiction
      · have htoNat : scale * scale - lev * maxStepLossMicros ≤
            ((scale : Int) * (scale : Int) + (lev : Int) * ret).toNat := by omega
        have hprod : floor * (scale * scale) ≤
            wealth * ((scale : Int) * (scale : Int) + (lev : Int) * ret).toNat :=
          Nat.le_trans hfloorMul (Nat.mul_le_mul_left wealth htoNat)
        exact (Nat.le_div_iff_mul_le hdenomPos).mpr hprod

/-- Ceiling barrier guarantees the exact rational drawdown constraint `peak * (scale - maxDd) <= wealth * scale`. -/
theorem drawdown_barrier_floor_enforces_ratio (scale peak maxDrawdownMicros wealth : Nat)
    (hscale : 0 < scale) (hdd : maxDrawdownMicros < scale)
    (habove : drawdownBarrierFloor scale peak maxDrawdownMicros ≤ wealth) :
    peak * (scale - maxDrawdownMicros) ≤ wealth * scale := by
  unfold drawdownBarrierFloor at habove
  have hcond : ¬ (scale = 0 ∨ scale ≤ maxDrawdownMicros) := by omega
  split at habove
  · contradiction
  · have h1 : peak * (scale - maxDrawdownMicros) ≤
        ((peak * (scale - maxDrawdownMicros) + scale - 1) / scale) * scale := by
      have hmod := Nat.div_add_mod (peak * (scale - maxDrawdownMicros) + scale - 1) scale
      have hlt := Nat.mod_lt (peak * (scale - maxDrawdownMicros) + scale - 1) hscale
      rw [Nat.mul_comm] at hmod
      omega
    exact Nat.le_trans h1 (Nat.mul_le_mul_right scale habove)

/-- **Kelly Optimality Theorem**: quadratic log-growth is uniquely maximized at `sigma2 * f = mu`. -/
theorem quadratic_log_growth_peak_at_kelly (mu sigma2 f : Int) :
    sigma2 * twiceLogGrowth mu sigma2 f ≤ mu * mu := by
  unfold twiceLogGrowth
  have hsq : 0 ≤ (mu - sigma2 * f) * (mu - sigma2 * f) := by
    by_cases h : 0 ≤ mu - sigma2 * f
    · exact Int.mul_nonneg h h
    · have hneg : mu - sigma2 * f ≤ 0 := by omega
      exact Int.mul_nonneg_of_nonpos_of_nonpos hneg hneg
  have hid : (mu - sigma2 * f) * (mu - sigma2 * f) =
      mu * mu - sigma2 * (2 * mu * f - sigma2 * f * f) := by grind
  omega

/-- **Half-Kelly Efficiency Theorem**: half-Kelly (`2 * sigma2 * f = mu`) achieves exactly 75% of max log-growth. -/
theorem half_kelly_achieves_three_quarters_growth (mu sigma2 f : Int)
    (hhalf : 2 * sigma2 * f = mu) :
    4 * sigma2 * twiceLogGrowth mu sigma2 f = 3 * (mu * mu) := by
  unfold twiceLogGrowth
  grind

/-- **Overbetting Self-Destruction Theorem**: betting beyond `2 * f*` yields strictly negative log-growth. -/
theorem overbetting_past_double_kelly_is_negative (mu sigma2 f : Int)
    (hpos : 0 < f) (hover : 2 * mu < sigma2 * f) :
    twiceLogGrowth mu sigma2 f < 0 := by
  unfold twiceLogGrowth
  have h1 : 2 * mu - sigma2 * f < 0 := by omega
  have h2 : (2 * mu - sigma2 * f) * f < 0 := Int.mul_neg_of_neg_of_pos h1 hpos
  have h3 : (2 * mu - sigma2 * f) * f = 2 * mu * f - sigma2 * f * f := by
    rw [Int.sub_mul]
  omega

/-- Higher capital participation monotonically reduces capacity-adjusted net expected return. -/
theorem capacity_net_return_antitone_in_participation
    (scale : Nat) (grossMeanMicros : Int) (impactCoeffMicros p₁ p₂ : Nat) (hle : p₁ ≤ p₂) :
    capacityAdjustedNetReturnMicros scale grossMeanMicros impactCoeffMicros p₂ ≤
      capacityAdjustedNetReturnMicros scale grossMeanMicros impactCoeffMicros p₁ := by
  unfold capacityAdjustedNetReturnMicros capacityImpactDragMicros
  split
  · exact Int.le_refl _
  · have hdrag : (impactCoeffMicros * p₁) / scale ≤ (impactCoeffMicros * p₂) / scale :=
      Nat.div_le_div_right (Nat.mul_le_mul_left impactCoeffMicros hle)
    omega

/-- An uncorrelated candidate with strictly positive expected return always improves portfolio log-growth. -/
theorem uncorrelated_positive_edge_adds_growth
    (scale newVol portfolioVol : Nat) (newMean portfolioMean : Int)
    (hscale : 0 < scale) (hnewVol : 0 < newVol) (hpVol : 0 < portfolioVol) (hmean : 0 < newMean) :
    hasPositiveMarginalLogGrowth scale newMean newVol portfolioMean portfolioVol 0 = true := by
  unfold hasPositiveMarginalLogGrowth
  have hpos : 0 < (scale : Int) * newMean * (portfolioVol : Int) :=
    Int.mul_pos (Int.mul_pos (by omega) hmean) (by omega)
  simp [hscale, hnewVol, hpVol, hpos]

/-- A perfectly correlated clone with equal or lower Sharpe is rejected by the marginal log-growth gate. -/
theorem perfectly_correlated_non_superior_rejected
    (scale newVol portfolioVol : Nat) (newMean portfolioMean : Int)
    (hweak : newMean * (portfolioVol : Int) ≤ portfolioMean * (newVol : Int)) :
    hasPositiveMarginalLogGrowth scale newMean newVol portfolioMean portfolioVol (scale : Int) = false := by
  unfold hasPositiveMarginalLogGrowth
  have hle : (scale : Int) * newMean * (portfolioVol : Int) ≤
      (scale : Int) * portfolioMean * (newVol : Int) := by
    have h1 := Int.mul_le_mul_of_nonneg_left hweak (Int.natCast_nonneg scale)
    have h2 : (scale : Int) * (newMean * (portfolioVol : Int)) = (scale : Int) * newMean * (portfolioVol : Int) :=
      (Int.mul_assoc _ _ _).symm
    have h3 : (scale : Int) * (portfolioMean * (newVol : Int)) = (scale : Int) * portfolioMean * (newVol : Int) :=
      (Int.mul_assoc _ _ _).symm
    omega
  simp [Int.not_lt.mpr hle]

theorem reachable_cppi_barrier_survival :
    let lev := cppiLeverageMicros 1_000_000 92_000_000 100_000_000 100_000 50_000 2_000_000
    drawdownBarrierFloor 1_000_000 100_000_000 100_000 ≤ wealthStep 1_000_000 92_000_000 lev (-50_000) := by
  decide

/-- **Cost-Reserved CPPI Drawdown-Barrier Survival Theorem**:
    Reserving `maxStepCostMicros` above `drawdownBarrierFloor` guarantees that for EVERY adverse return
    `ret >= -maxStepLossMicros` and EVERY realized cost `costMicros <= maxStepCostMicros`, the net
    post-step equity `wealthStepNet` remains `>= drawdownBarrierFloor` across all equity scales. -/
theorem cppi_net_cost_reserved_survival
    (scale wealth peak maxDrawdownMicros maxStepLossMicros maxStepCostMicros maxLeverageMicros costMicros : Nat)
    (ret : Int)
    (hscale : 0 < scale) (hwealth : 0 < wealth) (hloss : 0 < maxStepLossMicros)
    (hdd : maxDrawdownMicros < scale)
    (hcost : costMicros ≤ maxStepCostMicros)
    (habove : drawdownBarrierFloor scale peak maxDrawdownMicros + maxStepCostMicros ≤ wealth)
    (hret : -(maxStepLossMicros : Int) ≤ ret) :
    drawdownBarrierFloor scale peak maxDrawdownMicros ≤
      wealthStepNet scale wealth
        (cppiCostReservedLeverageMicros scale wealth peak maxDrawdownMicros maxStepLossMicros maxStepCostMicros maxLeverageMicros)
        costMicros ret := by
  let floor := drawdownBarrierFloor scale peak maxDrawdownMicros
  let target := floor + maxStepCostMicros
  let lev := cppiCostReservedLeverageMicros scale wealth peak maxDrawdownMicros maxStepLossMicros maxStepCostMicros maxLeverageMicros
  change floor ≤ wealthStep scale wealth lev ret - costMicros
  have htarget_le : target ≤ wealth := habove
  have hdenomPos : 0 < scale * scale := Nat.mul_pos hscale hscale
  suffices hgross : target ≤ wealthStep scale wealth lev ret by omega
  by_cases hle : wealth ≤ target
  · have hlev0 : lev = 0 := by
      dsimp only [lev, target, floor]
      unfold cppiCostReservedLeverageMicros
      split
      · rfl
      · dsimp only
        split
        · rfl
        · omega
    have heq : wealth = target := Nat.le_antisymm hle htarget_le
    unfold wealthStep
    dsimp only
    rw [hlev0, heq]
    have hnum : (scale : Int) * (scale : Int) + (0 : Nat) * ret = ((scale * scale : Nat) : Int) := by simp
    rw [hnum, Int.toNat_natCast]
    have hnot : ¬ (scale * scale = 0 ∨ ((scale * scale : Nat) : Int) ≤ 0) := by omega
    split
    · contradiction
    · rw [Nat.mul_div_cancel target hdenomPos]
      exact Nat.le_refl target
  · have hlevDef : lev = min maxLeverageMicros (((wealth - target) * scale * scale) / (wealth * maxStepLossMicros)) := by
      dsimp only [lev, target, floor]
      unfold cppiCostReservedLeverageMicros
      have hcond : ¬ (scale = 0 ∨ wealth = 0 ∨ maxStepLossMicros = 0 ∨ scale ≤ maxDrawdownMicros) := by omega
      split
      · contradiction
      · dsimp only
        split
        · omega
        · rfl
    have hlevCap : lev ≤ ((wealth - target) * scale * scale) / (wealth * maxStepLossMicros) := by
      rw [hlevDef]
      exact Nat.min_le_right _ _
    have hmul : lev * (wealth * maxStepLossMicros) ≤ (wealth - target) * scale * scale :=
      div_mul_le_of_le _ _ _ hlevCap
    have hboundNat : wealth * (lev * maxStepLossMicros) ≤ (wealth - target) * (scale * scale) := by
      have h1 : wealth * (lev * maxStepLossMicros) = lev * (wealth * maxStepLossMicros) := by
        rw [Nat.mul_left_comm]
      have h2 : (wealth - target) * scale * scale = (wealth - target) * (scale * scale) :=
        Nat.mul_assoc _ _ _
      omega
    have hlossSmall : lev * maxStepLossMicros ≤ scale * scale := by
      apply Nat.le_of_not_lt
      intro hgt
      have h1 : wealth * (scale * scale) < wealth * (lev * maxStepLossMicros) :=
        Nat.mul_lt_mul_of_pos_left hgt hwealth
      have h2 : (wealth - target) * (scale * scale) ≤ wealth * (scale * scale) :=
        Nat.mul_le_mul_right _ (Nat.sub_le wealth target)
      omega
    have hnumerLower : ((scale * scale - lev * maxStepLossMicros : Nat) : Int) ≤
        (scale : Int) * (scale : Int) + (lev : Int) * ret := by
      have hmulRet : -((lev : Int) * (maxStepLossMicros : Int)) ≤ (lev : Int) * ret := by
        rw [← Int.mul_neg]
        exact Int.mul_le_mul_of_nonneg_left hret (Int.natCast_nonneg lev)
      have hsubCast : ((scale * scale - lev * maxStepLossMicros : Nat) : Int) =
          (scale : Int) * (scale : Int) - (lev : Int) * (maxStepLossMicros : Int) := by
        omega
      omega
    have htargetMul : target * (scale * scale) ≤ wealth * (scale * scale - lev * maxStepLossMicros) := by
      have hsub : wealth * (scale * scale) - wealth * (lev * maxStepLossMicros) =
          wealth * (scale * scale - lev * maxStepLossMicros) := (Nat.mul_sub_left_distrib _ _ _).symm
      have hwt : target * (scale * scale) + (wealth - target) * (scale * scale) = wealth * (scale * scale) := by
        rw [← Nat.add_mul, Nat.add_sub_cancel' htarget_le]
      omega
    unfold wealthStep
    dsimp only
    by_cases hzero : scale * scale = 0 ∨ (scale : Int) * (scale : Int) + (lev : Int) * ret ≤ 0
    · cases hzero with
      | inl h0 => omega
      | inr hnp =>
        have hdiff0 : scale * scale - lev * maxStepLossMicros = 0 := by omega
        rw [hdiff0, Nat.mul_zero] at htargetMul
        have ht0 : target = 0 := by
          have hmul0 : target * (scale * scale) = 0 := Nat.eq_zero_of_le_zero htargetMul
          cases Nat.mul_eq_zero.mp hmul0 with
          | inl ht => exact ht
          | inr hs => exact False.elim (Nat.ne_of_gt hdenomPos hs)
        simp [ht0]
    · split
      · contradiction
      · have htoNat : scale * scale - lev * maxStepLossMicros ≤
            ((scale : Int) * (scale : Int) + (lev : Int) * ret).toNat := by omega
        have hprod : target * (scale * scale) ≤
            wealth * ((scale : Int) * (scale : Int) + (lev : Int) * ret).toNat :=
          Nat.le_trans htargetMul (Nat.mul_le_mul_left wealth htoNat)
        exact (Nat.le_div_iff_mul_le hdenomPos).mpr hprod

end Bayn
