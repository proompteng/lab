module

@[expose] public section

namespace Bayn

/-- Exact mathematical floor division `floor(a / b)` (toward `-infinity`), returning `0` when `b <= 0`.
    In Lean 4, `/` on `Int` is Euclidean division `Int.ediv`, which satisfies `0 <= a % b < b` for `b > 0`. -/
def floorDiv (a b : Int) : Int :=
  if b ≤ 0 then 0 else a / b

/-- Exact mathematical ceiling division `ceil(a / b)` (toward `+infinity`), returning `0` when `b <= 0`. -/
def ceilDiv (a b : Int) : Int :=
  if b ≤ 0 then 0 else -((-a) / b)

/-- Conservative lower-quantized return difference for promotion testing (`H0: E[d] <= 0`).
    Floors candidate return and ceils benchmark return so integer quantization can never create positive bias. -/
def directedPromotionDiffMicros (scale candPnl candEq benchPnl benchEq : Int) : Int :=
  floorDiv (candPnl * scale) candEq - ceilDiv (benchPnl * scale) benchEq

/-- Conservative upper-quantized return difference for decay testing (`H0_live: E[d] >= 0`, negated to `-d`).
    Ceils candidate return and floors benchmark return so `-decayDiff` is a conservative lower bound on `-d`. -/
def directedDecayDiffMicros (scale candPnl candEq benchPnl benchEq : Int) : Int :=
  ceilDiv (candPnl * scale) candEq - floorDiv (benchPnl * scale) benchEq

/-- Fixed-point betting multiplier numerator `scale^2 + lam * diff`.
    Both `lam` and `diff` are scaled by `scale` (default `1_000_000` for micro-units). -/
def bettingMultiplierNumerator (scale lam : Nat) (diff : Int) : Int :=
  (scale : Int) * (scale : Int) + (lam : Int) * diff

/-- Conservative floored betting wealth transition `floor(wealth * (scale^2 + lam * diff) / scale^2)`.
    Returns `0` if `scale = 0` or the multiplier is non-positive so wealth never becomes negative
    and never overstates the exact rational supermartingale value. -/
def stepEValue (scale wealth lam : Nat) (diff : Int) : Nat :=
  let denom := scale * scale
  let numer := bettingMultiplierNumerator scale lam diff
  if denom = 0 ∨ numer ≤ 0 then 0
  else (wealth * numer.toNat) / denom

/-- Conservative Ramdas–Wang `q = 1/2` adjuster converting a retrospective peak wealth into a valid e-value:
    `floor(sqrt(initialWealth * peakWealth) / 2)`. -/
def adjustPeakToValidEValue (initialWealth peakWealth : Nat) : Nat :=
  Nat.sqrt (initialWealth * peakWealth) / 2

structure SequentialStep where
  betMicros : Nat
  decayBetMicros : Nat
  diffMicros : Int
  decayDiffMicros : Int
deriving Repr, DecidableEq

structure EProcessState where
  wealth : Nat
  peakWealth : Nat
  frozenQualificationWealth : Option Nat
  decayWealth : Nat
  peakDecayWealth : Nat
  steps : Nat
deriving Repr, DecidableEq

def initialEProcessState (initialWealth : Nat) : EProcessState :=
  { wealth := initialWealth
  , peakWealth := initialWealth
  , frozenQualificationWealth := none
  , decayWealth := initialWealth
  , peakDecayWealth := initialWealth
  , steps := 0 }

/-- Valid stopped e-value `E_i(t ∧ τ_i)` safe for Wang–Ramdas e-BH selection:
    freezes at first qualification time `τ_i` rather than retrospectively picking `peakWealth`. -/
def selectorEValue (state : EProcessState) : Nat :=
  state.frozenQualificationWealth.getD state.wealth

/-- Advances the promotion betting e-process (`wealth`, `peakWealth`, `frozenQualificationWealth`)
    and the Page-CUSUM decay e-detector (`decayWealth`, `peakDecayWealth`). -/
def advanceEProcessState (scale initialWealth promotionMultiplier : Nat)
    (state : EProcessState) (step : SequentialStep) : EProcessState :=
  let nextWealth := stepEValue scale state.wealth step.betMicros step.diffMicros
  let nextPeak := max state.peakWealth nextWealth
  let nextFrozen :=
    match state.frozenQualificationWealth with
    | some frozen => some frozen
    | none =>
      if 0 < initialWealth ∧ 0 < promotionMultiplier ∧ initialWealth * promotionMultiplier ≤ nextWealth then
        some nextWealth
      else none
  let rawDecay := stepEValue scale state.decayWealth step.decayBetMicros (-step.decayDiffMicros)
  let nextDecay := max initialWealth rawDecay
  let nextPeakDecay := max state.peakDecayWealth nextDecay
  { wealth := nextWealth
  , peakWealth := nextPeak
  , frozenQualificationWealth := nextFrozen
  , decayWealth := nextDecay
  , peakDecayWealth := nextPeakDecay
  , steps := state.steps + 1 }

def runEProcess (scale initialWealth promotionMultiplier : Nat)
    (steps : List SequentialStep) : EProcessState :=
  steps.foldl (advanceEProcessState scale initialWealth promotionMultiplier) (initialEProcessState initialWealth)

def eProcessPromoted (initialWealth promotionMultiplier : Nat) (state : EProcessState) : Bool :=
  decide (0 < initialWealth ∧ 0 < promotionMultiplier ∧ initialWealth * promotionMultiplier ≤ state.peakWealth)

def eProcessDecayed (initialWealth decayMultiplier : Nat) (state : EProcessState) : Bool :=
  decide (0 < initialWealth ∧ 0 < decayMultiplier ∧ initialWealth * decayMultiplier ≤ state.peakDecayWealth)

/-- Normalized e-value witness pairing raw wealth with its explicit initial wealth `W0 > 0`,
    preventing bookkeeping unit changes from creating fake statistical evidence. -/
structure NormalizedEValue where
  wealth : Nat
  initialWealth : Nat
deriving Repr, DecidableEq

/-- Exact cross-multiplied Wang–Ramdas e-BH qualifying count over per-witness normalized e-values
    `E_i = wealth_i / initialWealth_i` for rational `alpha = alphaNum / alphaDenom`:
    `E_i >= m / (alpha * k)` iff `0 < initialWealth_i ∧ alphaDenom * m * initialWealth_i <= alphaNum * k * wealth_i`. -/
def eBhQualifyingCountNormalized (alphaNum alphaDenom total : Nat) (values : List NormalizedEValue) (k : Nat) : Nat :=
  (values.filter fun v => decide (0 < v.initialWealth ∧ total * alphaDenom * v.initialWealth ≤ alphaNum * k * v.wealth)).length

def eBhSelectedAuxNormalized (alphaNum alphaDenom total : Nat) (values : List NormalizedEValue) : Nat → Nat
  | 0 => 0
  | k + 1 =>
    if k + 1 ≤ eBhQualifyingCountNormalized alphaNum alphaDenom total values (k + 1) then k + 1
    else eBhSelectedAuxNormalized alphaNum alphaDenom total values k

/-- Largest `k <= m` such that at least `k` normalized witnesses satisfy `E_i >= m / (alpha * k)`. -/
def eBhSelectedCountNormalized (alphaNum alphaDenom : Nat) (values : List NormalizedEValue) : Nat :=
  if alphaNum = 0 ∨ alphaDenom = 0 then 0
  else eBhSelectedAuxNormalized alphaNum alphaDenom values.length values values.length

/-- Exact cross-multiplied Wang–Ramdas e-BH qualifying count for uniform `initialWealth` and rational `alpha = alphaNum / alphaDenom`:
    `E_i >= m / (alpha * k)` iff `alphaDenom * m * W0 <= alphaNum * k * e_i`.
    Caller MUST pass valid stopped or adjusted e-values, never raw retrospective `peakWealth`. -/
def eBhQualifyingCount (initialWealth alphaNum alphaDenom total : Nat) (wealths : List Nat) (k : Nat) : Nat :=
  (wealths.filter fun e => decide (total * alphaDenom * initialWealth ≤ alphaNum * k * e)).length

def eBhSelectedAux (initialWealth alphaNum alphaDenom total : Nat) (wealths : List Nat) : Nat → Nat
  | 0 => 0
  | k + 1 =>
    if k + 1 ≤ eBhQualifyingCount initialWealth alphaNum alphaDenom total wealths (k + 1) then k + 1
    else eBhSelectedAux initialWealth alphaNum alphaDenom total wealths k

/-- Largest `k <= m` such that at least `k` strategies satisfy `E_i >= m / (alpha * k)` for `alpha = alphaNum / alphaDenom`. -/
def eBhSelectedCount (initialWealth alphaNum alphaDenom : Nat) (wealths : List Nat) : Nat :=
  if initialWealth = 0 ∨ alphaNum = 0 ∨ alphaDenom = 0 then 0
  else eBhSelectedAux initialWealth alphaNum alphaDenom wealths.length wealths wealths.length

theorem floor_div_mul_le (a b : Int) (hb : 0 < b) : floorDiv a b * b ≤ a := by
  unfold floorDiv
  have hnot : ¬ (b ≤ 0) := by omega
  split
  · contradiction
  · have hmod : b * (a / b) + a % b = a := Int.mul_ediv_add_emod a b
    have hrem : 0 ≤ a % b := Int.emod_nonneg a (by omega)
    rw [Int.mul_comm] at hmod
    omega

theorem le_ceil_div_mul (a b : Int) (hb : 0 < b) : a ≤ ceilDiv a b * b := by
  unfold ceilDiv
  have hnot : ¬ (b ≤ 0) := by omega
  split
  · contradiction
  · have hmod : b * ((-a) / b) + (-a) % b = -a := Int.mul_ediv_add_emod (-a) b
    have hrem : 0 ≤ (-a) % b := Int.emod_nonneg (-a) (by omega)
    have hneg : (-((-a) / b)) * b = -(b * ((-a) / b)) := by
      rw [Int.neg_mul, Int.mul_comm]
    omega

/-- Directed return quantization conservatively sandwiches the exact rational paired return difference:
    `directedPromotionDiff * (candEq * benchEq) <= scale * (candPnl * benchEq - benchPnl * candEq)
      <= directedDecayDiff * (candEq * benchEq)`. -/
theorem directed_quantization_sandwiches_exact
    (scale candPnl candEq benchPnl benchEq : Int)
    (hc : 0 < candEq) (hb : 0 < benchEq) :
    directedPromotionDiffMicros scale candPnl candEq benchPnl benchEq * (candEq * benchEq) ≤
      scale * (candPnl * benchEq - benchPnl * candEq) ∧
    scale * (candPnl * benchEq - benchPnl * candEq) ≤
      directedDecayDiffMicros scale candPnl candEq benchPnl benchEq * (candEq * benchEq) := by
  unfold directedPromotionDiffMicros directedDecayDiffMicros
  have hcf := floor_div_mul_le (candPnl * scale) candEq hc
  have hcc := le_ceil_div_mul (candPnl * scale) candEq hc
  have hbf := floor_div_mul_le (benchPnl * scale) benchEq hb
  have hbc := le_ceil_div_mul (benchPnl * scale) benchEq hb
  have h1 : floorDiv (candPnl * scale) candEq * candEq * benchEq ≤ candPnl * scale * benchEq :=
    Int.mul_le_mul_of_nonneg_right hcf (by omega)
  have h2 : benchPnl * scale * candEq ≤ ceilDiv (benchPnl * scale) benchEq * benchEq * candEq :=
    Int.mul_le_mul_of_nonneg_right hbc (by omega)
  have h3 : candPnl * scale * benchEq ≤ ceilDiv (candPnl * scale) candEq * candEq * benchEq :=
    Int.mul_le_mul_of_nonneg_right hcc (by omega)
  have h4 : floorDiv (benchPnl * scale) benchEq * benchEq * candEq ≤ benchPnl * scale * candEq :=
    Int.mul_le_mul_of_nonneg_right hbf (by omega)
  constructor <;> grind

theorem adjusted_peak_squared_bound (initialWealth peakWealth : Nat) :
    4 * (adjustPeakToValidEValue initialWealth peakWealth * adjustPeakToValidEValue initialWealth peakWealth) ≤
      initialWealth * peakWealth := by
  unfold adjustPeakToValidEValue
  have hdiv : 2 * (Nat.sqrt (initialWealth * peakWealth) / 2) ≤ Nat.sqrt (initialWealth * peakWealth) :=
    Nat.mul_div_le _ 2
  have hsq : Nat.sqrt (initialWealth * peakWealth) * Nat.sqrt (initialWealth * peakWealth) ≤
      initialWealth * peakWealth := Nat.sqrt_le _
  have hmul : (2 * (Nat.sqrt (initialWealth * peakWealth) / 2)) *
      (2 * (Nat.sqrt (initialWealth * peakWealth) / 2)) ≤
      Nat.sqrt (initialWealth * peakWealth) * Nat.sqrt (initialWealth * peakWealth) :=
    Nat.mul_le_mul hdiv hdiv
  have hrew : 4 * (Nat.sqrt (initialWealth * peakWealth) / 2 * (Nat.sqrt (initialWealth * peakWealth) / 2)) =
      (2 * (Nat.sqrt (initialWealth * peakWealth) / 2)) * (2 * (Nat.sqrt (initialWealth * peakWealth) / 2)) := by
    grind
  omega

theorem betting_multiplier_positive (scale lam bound : Nat) (diff : Int)
    (lower : -(bound : Int) ≤ diff) (betSafe : lam * bound < scale * scale) :
    0 < bettingMultiplierNumerator scale lam diff := by
  unfold bettingMultiplierNumerator
  have h1 : -((lam : Int) * (bound : Int)) ≤ (lam : Int) * diff := by
    rw [← Int.mul_neg]
    exact Int.mul_le_mul_of_nonneg_left lower (Int.natCast_nonneg lam)
  have h2 : (lam : Int) * (bound : Int) < (scale : Int) * (scale : Int) := by
    exact_mod_cast betSafe
  omega

theorem step_e_value_conservative (scale wealth lam : Nat) (diff : Int) :
    (stepEValue scale wealth lam diff : Int) * ((scale : Int) * (scale : Int)) ≤
      (wealth : Int) * max 0 (bettingMultiplierNumerator scale lam diff) := by
  unfold stepEValue
  dsimp only
  split
  · have hmax : 0 ≤ max 0 (bettingMultiplierNumerator scale lam diff) := by omega
    have hnonneg : 0 ≤ (wealth : Int) * max 0 (bettingMultiplierNumerator scale lam diff) :=
      Int.mul_nonneg (Int.natCast_nonneg wealth) hmax
    simpa using hnonneg
  · rename_i h
    have hpos : 0 < bettingMultiplierNumerator scale lam diff := by omega
    have hmax : max 0 (bettingMultiplierNumerator scale lam diff) = bettingMultiplierNumerator scale lam diff := by
      omega
    rw [hmax]
    have hdiv : ((wealth * (bettingMultiplierNumerator scale lam diff).toNat) / (scale * scale)) * (scale * scale) ≤
        wealth * (bettingMultiplierNumerator scale lam diff).toNat :=
      Nat.div_mul_le_self _ _
    have hcast : (((wealth * (bettingMultiplierNumerator scale lam diff).toNat) / (scale * scale) : Nat) : Int) *
        ((scale : Int) * (scale : Int)) ≤
        (wealth : Int) * (((bettingMultiplierNumerator scale lam diff).toNat : Nat) : Int) := by
      exact_mod_cast hdiv
    have htoNat : (((bettingMultiplierNumerator scale lam diff).toNat : Nat) : Int) =
        bettingMultiplierNumerator scale lam diff := by omega
    rwa [htoNat] at hcast

theorem step_e_value_zero_bet_preserves_wealth (scale wealth : Nat) (diff : Int) (hscale : 0 < scale) :
    stepEValue scale wealth 0 diff = wealth := by
  unfold stepEValue bettingMultiplierNumerator
  dsimp only
  have hdenom : 0 < scale * scale := Nat.mul_pos hscale hscale
  have hnumer : (scale : Int) * (scale : Int) + (0 : Nat) * diff = ((scale * scale : Nat) : Int) := by
    simp
  rw [hnumer, Int.toNat_natCast]
  have hnot : ¬ (scale * scale = 0 ∨ ((scale * scale : Nat) : Int) ≤ 0) := by omega
  split
  · contradiction
  · exact Nat.mul_div_cancel wealth hdenom

theorem step_e_value_zero_wealth (scale lam : Nat) (diff : Int) :
    stepEValue scale 0 lam diff = 0 := by
  unfold stepEValue
  dsimp only
  split <;> simp

theorem step_e_value_monotone_in_wealth (scale w₁ w₂ lam : Nat) (diff : Int) (hle : w₁ ≤ w₂) :
    stepEValue scale w₁ lam diff ≤ stepEValue scale w₂ lam diff := by
  unfold stepEValue
  dsimp only
  split
  · exact Nat.le_refl 0
  · exact Nat.div_le_div_right (Nat.mul_le_mul_right _ hle)

theorem step_e_value_monotone_in_diff (scale wealth lam : Nat) (d₁ d₂ : Int) (hle : d₁ ≤ d₂) :
    stepEValue scale wealth lam d₁ ≤ stepEValue scale wealth lam d₂ := by
  unfold stepEValue
  dsimp only
  have hnum : bettingMultiplierNumerator scale lam d₁ ≤ bettingMultiplierNumerator scale lam d₂ := by
    unfold bettingMultiplierNumerator
    have hm := Int.mul_le_mul_of_nonneg_left hle (Int.natCast_nonneg lam)
    omega
  split
  · exact Nat.zero_le _
  · split
    · omega
    · have htoNat : (bettingMultiplierNumerator scale lam d₁).toNat ≤
          (bettingMultiplierNumerator scale lam d₂).toNat := by omega
      exact Nat.div_le_div_right (Nat.mul_le_mul_left wealth htoNat)

theorem advance_preserves_frozen_witness (scale initialWealth promotionMultiplier : Nat)
    (state : EProcessState) (step : SequentialStep) (w : Nat)
    (hfrozen : state.frozenQualificationWealth = some w) :
    (advanceEProcessState scale initialWealth promotionMultiplier state step).frozenQualificationWealth = some w ∧
    selectorEValue (advanceEProcessState scale initialWealth promotionMultiplier state step) = w := by
  unfold advanceEProcessState selectorEValue
  simp [hfrozen]

theorem advance_peak_monotone (scale initialWealth promotionMultiplier : Nat)
    (state : EProcessState) (step : SequentialStep) :
    state.peakWealth ≤ (advanceEProcessState scale initialWealth promotionMultiplier state step).peakWealth :=
  Nat.le_max_left _ _

theorem advance_peak_decay_monotone (scale initialWealth promotionMultiplier : Nat)
    (state : EProcessState) (step : SequentialStep) :
    state.peakDecayWealth ≤ (advanceEProcessState scale initialWealth promotionMultiplier state step).peakDecayWealth :=
  Nat.le_max_left _ _

theorem advance_decay_ge_initial (scale initialWealth promotionMultiplier : Nat)
    (state : EProcessState) (step : SequentialStep) :
    initialWealth ≤ (advanceEProcessState scale initialWealth promotionMultiplier state step).decayWealth :=
  Nat.le_max_left _ _

private theorem foldl_peak_monotone (scale initialWealth promotionMultiplier : Nat)
    (steps : List SequentialStep) (state : EProcessState) :
    state.peakWealth ≤
      (steps.foldl (advanceEProcessState scale initialWealth promotionMultiplier) state).peakWealth := by
  induction steps generalizing state with
  | nil => exact Nat.le_refl _
  | cons step rest ih =>
    exact Nat.le_trans (advance_peak_monotone scale initialWealth promotionMultiplier state step) (ih _)

private theorem foldl_peak_decay_monotone (scale initialWealth promotionMultiplier : Nat)
    (steps : List SequentialStep) (state : EProcessState) :
    state.peakDecayWealth ≤
      (steps.foldl (advanceEProcessState scale initialWealth promotionMultiplier) state).peakDecayWealth := by
  induction steps generalizing state with
  | nil => exact Nat.le_refl _
  | cons step rest ih =>
    exact Nat.le_trans (advance_peak_decay_monotone scale initialWealth promotionMultiplier state step) (ih _)

private theorem foldl_steps_count (scale initialWealth promotionMultiplier : Nat)
    (steps : List SequentialStep) (state : EProcessState) :
    (steps.foldl (advanceEProcessState scale initialWealth promotionMultiplier) state).steps =
      state.steps + steps.length := by
  induction steps generalizing state with
  | nil => simp
  | cons step rest ih =>
    simp only [List.foldl_cons, List.length_cons, ih, advanceEProcessState]
    omega

theorem run_e_process_peak_ge_initial (scale initialWealth promotionMultiplier : Nat)
    (steps : List SequentialStep) :
    initialWealth ≤ (runEProcess scale initialWealth promotionMultiplier steps).peakWealth :=
  foldl_peak_monotone scale initialWealth promotionMultiplier steps (initialEProcessState initialWealth)

theorem run_e_process_peak_decay_ge_initial (scale initialWealth promotionMultiplier : Nat)
    (steps : List SequentialStep) :
    initialWealth ≤ (runEProcess scale initialWealth promotionMultiplier steps).peakDecayWealth :=
  foldl_peak_decay_monotone scale initialWealth promotionMultiplier steps (initialEProcessState initialWealth)

theorem run_e_process_steps_length (scale initialWealth promotionMultiplier : Nat)
    (steps : List SequentialStep) :
    (runEProcess scale initialWealth promotionMultiplier steps).steps = steps.length := by
  simpa [runEProcess, initialEProcessState] using
    foldl_steps_count scale initialWealth promotionMultiplier steps (initialEProcessState initialWealth)

private theorem foldl_zero_bets_preserves (scale initialWealth promotionMultiplier : Nat) (hscale : 0 < scale)
    (steps : List SequentialStep) (state : EProcessState)
    (hzero : ∀ s ∈ steps, s.betMicros = 0)
    (hwealth : state.wealth = initialWealth) (hpeak : state.peakWealth = initialWealth) :
    (steps.foldl (advanceEProcessState scale initialWealth promotionMultiplier) state).wealth = initialWealth ∧
    (steps.foldl (advanceEProcessState scale initialWealth promotionMultiplier) state).peakWealth = initialWealth := by
  induction steps generalizing state with
  | nil => exact ⟨hwealth, hpeak⟩
  | cons step rest ih =>
    have hstep : step.betMicros = 0 := hzero step (List.mem_cons_self ..)
    have hrest : ∀ s ∈ rest, s.betMicros = 0 := fun s hs => hzero s (List.mem_cons_of_mem step hs)
    have hnextW : (advanceEProcessState scale initialWealth promotionMultiplier state step).wealth = initialWealth := by
      simp [advanceEProcessState, hstep, hwealth, step_e_value_zero_bet_preserves_wealth scale initialWealth _ hscale]
    have hnextP : (advanceEProcessState scale initialWealth promotionMultiplier state step).peakWealth = initialWealth := by
      simp [advanceEProcessState, hstep, hwealth, hpeak, step_e_value_zero_bet_preserves_wealth scale initialWealth _ hscale]
    exact ih _ hrest hnextW hnextP

theorem run_e_process_zero_bets_never_promotes (scale initialWealth promotionMultiplier : Nat)
    (hscale : 0 < scale) (hinit : 0 < initialWealth) (hmult : 1 < promotionMultiplier)
    (steps : List SequentialStep) (hzero : ∀ s ∈ steps, s.betMicros = 0) :
    eProcessPromoted initialWealth promotionMultiplier
      (runEProcess scale initialWealth promotionMultiplier steps) = false := by
  have h := foldl_zero_bets_preserves scale initialWealth promotionMultiplier hscale steps
    (initialEProcessState initialWealth) hzero rfl rfl
  unfold eProcessPromoted runEProcess
  rw [h.2]
  have hlt : initialWealth < initialWealth * promotionMultiplier := by
    have : initialWealth * 1 < initialWealth * promotionMultiplier := Nat.mul_lt_mul_of_pos_left hmult hinit
    simpa using this
  simp [Nat.not_le_of_lt hlt]

theorem e_bh_aux_le_bound (initialWealth alphaNum alphaDenom total : Nat) (wealths : List Nat) (k : Nat) :
    eBhSelectedAux initialWealth alphaNum alphaDenom total wealths k ≤ k := by
  induction k with
  | zero => exact Nat.le_refl 0
  | succ k ih =>
    unfold eBhSelectedAux
    split
    · exact Nat.le_refl (k + 1)
    · exact Nat.le_trans ih (Nat.le_succ k)

theorem e_bh_selected_le_length (initialWealth alphaNum alphaDenom : Nat) (wealths : List Nat) :
    eBhSelectedCount initialWealth alphaNum alphaDenom wealths ≤ wealths.length := by
  unfold eBhSelectedCount
  split
  · exact Nat.zero_le _
  · exact e_bh_aux_le_bound initialWealth alphaNum alphaDenom wealths.length wealths wealths.length

theorem e_bh_empty_zero (initialWealth alphaNum alphaDenom : Nat) :
    eBhSelectedCount initialWealth alphaNum alphaDenom [] = 0 := by
  unfold eBhSelectedCount
  split
  · rfl
  · rfl

private theorem e_bh_aux_admissible (initialWealth alphaNum alphaDenom total : Nat) (wealths : List Nat) (bound : Nat)
    (hpos : 0 < eBhSelectedAux initialWealth alphaNum alphaDenom total wealths bound) :
    let k := eBhSelectedAux initialWealth alphaNum alphaDenom total wealths bound
    k ≤ eBhQualifyingCount initialWealth alphaNum alphaDenom total wealths k := by
  induction bound with
  | zero => simp [eBhSelectedAux] at hpos
  | succ b ih =>
    unfold eBhSelectedAux at hpos ⊢
    split at hpos
    · rename_i h
      simp [h]
    · rename_i h
      simpa [h] using ih hpos

theorem e_bh_selected_is_admissible (initialWealth alphaNum alphaDenom : Nat) (wealths : List Nat)
    (hpos : 0 < eBhSelectedCount initialWealth alphaNum alphaDenom wealths) :
    let k := eBhSelectedCount initialWealth alphaNum alphaDenom wealths
    k ≤ eBhQualifyingCount initialWealth alphaNum alphaDenom wealths.length wealths k := by
  unfold eBhSelectedCount at hpos ⊢
  split at hpos
  · contradiction
  · rename_i h
    simpa [h] using e_bh_aux_admissible initialWealth alphaNum alphaDenom wealths.length wealths wealths.length hpos

theorem reachable_e_process_promotion :
    let steps : List SequentialStep := List.replicate 6
      { betMicros := 8_000_000, decayBetMicros := 2_000_000, diffMicros := 85_000, decayDiffMicros := 85_000 }
    let state := runEProcess 1_000_000 1_000_000_000 20 steps
    eProcessPromoted 1_000_000_000 20 state = true ∧ 20_000_000_000 ≤ selectorEValue state := by
  decide

theorem reachable_e_process_decay_demotion :
    let steps : List SequentialStep := List.replicate 6
      { betMicros := 2_000_000, decayBetMicros := 8_000_000, diffMicros := -85_000, decayDiffMicros := -85_000 }
    eProcessDecayed 1_000_000_000 20 (runEProcess 1_000_000 1_000_000_000 20 steps) = true := by
  decide

/-- Scaling a witness's `(wealth, initialWealth)` by any positive factor `c > 0` preserves e-BH eligibility identically,
    proving bookkeeping unit changes cannot fabricate statistical evidence. -/
theorem e_bh_normalized_witness_scale_invariant
    (alphaNum alphaDenom total k c : Nat) (hc : 0 < c) (v : NormalizedEValue) :
    decide (0 < c * v.initialWealth ∧ total * alphaDenom * (c * v.initialWealth) ≤ alphaNum * k * (c * v.wealth)) =
      decide (0 < v.initialWealth ∧ total * alphaDenom * v.initialWealth ≤ alphaNum * k * v.wealth) := by
  have h1 : (0 < c * v.initialWealth) ↔ (0 < v.initialWealth) := by
    constructor
    · intro h
      cases hv : v.initialWealth with
      | zero => simp [hv] at h
      | succ _ => exact Nat.succ_pos _
    · intro h
      exact Nat.mul_pos hc h
  have h2 : (total * alphaDenom * (c * v.initialWealth) ≤ alphaNum * k * (c * v.wealth)) ↔
      (total * alphaDenom * v.initialWealth ≤ alphaNum * k * v.wealth) := by
    have hl : total * alphaDenom * (c * v.initialWealth) = (total * alphaDenom * v.initialWealth) * c := by
      rw [Nat.mul_left_comm (total * alphaDenom) c v.initialWealth, Nat.mul_comm c]
    have hr : alphaNum * k * (c * v.wealth) = (alphaNum * k * v.wealth) * c := by
      rw [Nat.mul_left_comm (alphaNum * k) c v.wealth, Nat.mul_comm c]
    rw [hl, hr]
    constructor
    · exact fun h => Nat.le_of_mul_le_mul_right h hc
    · exact fun h => Nat.mul_le_mul_right c h
  by_cases hp : 0 < v.initialWealth ∧ total * alphaDenom * v.initialWealth ≤ alphaNum * k * v.wealth
  · have hq : 0 < c * v.initialWealth ∧ total * alphaDenom * (c * v.initialWealth) ≤ alphaNum * k * (c * v.wealth) :=
      ⟨h1.mpr hp.1, h2.mpr hp.2⟩
    simp [hp, hq]
  · have hnq : ¬ (0 < c * v.initialWealth ∧ total * alphaDenom * (c * v.initialWealth) ≤ alphaNum * k * (c * v.wealth)) := by
      intro hq
      exact hp ⟨h1.mp hq.1, h2.mp hq.2⟩
    simp [hp, hnq]

theorem reachable_e_bh_multi_strategy_selection :
    eBhSelectedCount 1_000_000_000 1 20 [45_000_000_000, 42_000_000_000, 5_000_000_000, 800_000_000] = 2 := by
  decide

theorem reachable_e_bh_normalized_rejects_rescaled_empty_peer :
    eBhSelectedCountNormalized 1 20 [
      { wealth := 22_008_051_519, initialWealth := 1_000_000_000 },
      { wealth := 20_000_000_000, initialWealth := 20_000_000_000 }
    ] = 0 := by
  decide

end Bayn
