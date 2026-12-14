module
public import Bayn.SequentialConfidence

@[expose] public section

namespace Bayn

structure MetaSleeveInput where
  sleeveId : String
  scoreMicros : Nat
  promoted : Bool
  decayed : Bool
  killed : Bool
  maxWeightMicros : Nat
deriving Repr, DecidableEq

structure WaterfillItem where
  cap : Nat
  score : Nat
deriving Repr, DecidableEq

def sumNat : List Nat → Nat
  | [] => 0
  | x :: xs => x + sumNat xs

def zipAdd : List Nat → List Nat → List Nat
  | x :: xs, y :: ys => (x + y) :: zipAdd xs ys
  | xs, [] => xs
  | [], ys => ys

def activeScoreSum (items : List WaterfillItem) : Nat :=
  sumNat (items.map fun item => if item.cap = 0 then 0 else item.score)

def isSaturating (budget totalScore : Nat) (item : WaterfillItem) : Bool :=
  decide (0 < item.cap ∧ 0 < item.score ∧ item.cap * totalScore ≤ budget * item.score)

/-- Exact iterative active-set water-filling allocation for capped proportional weights.
    Eliminates capital stranding when one sleeve hits its cap by saturating capped sleeves
    and redistributing excess budget proportionally among remaining active sleeves. -/
def waterfillAux : Nat → Nat → List WaterfillItem → List Nat
  | 0, _, items => items.map fun _ => 0
  | fuel + 1, budget, items =>
    let totalScore := activeScoreSum items
    if budget = 0 ∨ totalScore = 0 then
      items.map fun _ => 0
    else
      let anySaturated := items.any (isSaturating budget totalScore)
      if anySaturated then
        let pinned := items.map fun item =>
          if isSaturating budget totalScore item then item.cap else 0
        let remainingItems := items.map fun item =>
          if isSaturating budget totalScore item then { cap := 0, score := 0 } else item
        let pinnedTotal := sumNat pinned
        let nextBudget := budget - pinnedTotal
        zipAdd pinned (waterfillAux fuel nextBudget remainingItems)
      else
        items.map fun item =>
          if item.cap = 0 ∨ item.score = 0 then 0
          else min item.cap ((budget * item.score) / totalScore)

def waterfill (budget : Nat) (items : List WaterfillItem) : List Nat :=
  waterfillAux (items.length + 1) budget items

/-- Unpromoted (authorized micro-experiment) sleeve cap, zeroed for killed/decayed/promoted/globalKill. -/
def experimentSleeveCap (globalKill : Bool) (shadowMicroCapMicros : Nat) (sleeve : MetaSleeveInput) : Nat :=
  if globalKill ∨ sleeve.killed ∨ sleeve.decayed ∨ sleeve.promoted then 0
  else min sleeve.maxWeightMicros shadowMicroCapMicros

/-- Promoted sleeve cap, zeroed for killed/decayed/unpromoted/globalKill. -/
def promotedSleeveCap (globalKill : Bool) (sleeve : MetaSleeveInput) : Nat :=
  if globalKill ∨ sleeve.killed ∨ sleeve.decayed ∨ !sleeve.promoted then 0
  else sleeve.maxWeightMicros

/-- Two-tier water-filling meta-allocator:
    1. Allocates unpromoted experiment sleeves inside `min(totalCapMicros, aggregateExperimentCapMicros)`
       so spawning many unpromoted candidates can NEVER multiply experiment risk authority.
    2. Allocates promoted sleeves via water-filling inside remaining `totalCapMicros - sum(experimentWeights)`. -/
def allocateExperimentWeights
    (globalKill : Bool) (totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros : Nat)
    (sleeves : List MetaSleeveInput) : List Nat :=
  let expBudget := if globalKill then 0 else min totalCapMicros aggregateExperimentCapMicros
  let items := sleeves.map fun s =>
    { cap := experimentSleeveCap globalKill shadowMicroCapMicros s, score := s.scoreMicros }
  waterfill expBudget items

def allocatePromotedWeights
    (globalKill : Bool) (totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros : Nat)
    (sleeves : List MetaSleeveInput) : List Nat :=
  let expWeights := allocateExperimentWeights globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves
  let promoBudget := if globalKill then 0 else totalCapMicros - sumNat expWeights
  let items := sleeves.map fun s =>
    { cap := promotedSleeveCap globalKill s, score := s.scoreMicros }
  waterfill promoBudget items

def allocateMetaWeights
    (globalKill : Bool) (totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros : Nat)
    (sleeves : List MetaSleeveInput) : List Nat :=
  let expWeights := allocateExperimentWeights globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves
  let promoWeights := allocatePromotedWeights globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves
  zipAdd expWeights promoWeights

/-- Residual unallocated capital (cash or explicit carry sleeve). -/
def residualCarryWeight
    (globalKill : Bool) (totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros : Nat)
    (sleeves : List MetaSleeveInput) : Nat :=
  totalCapMicros -
    sumNat (allocateMetaWeights globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves)

/-- Online exponentiated-gradient score update using the exact first-order log-growth gradient
    `(r_i - r_P) / (1 + r_P)` conservatively floored, with a positive exploration floor. -/
def updateSleeveScoreLogGradient
    (scale floorScore score learningRateMicros : Nat)
    (sleeveReturnMicros portfolioReturnMicros : Int) : Nat :=
  let grossDenom : Int := (scale : Int) + portfolioReturnMicros
  if scale = 0 ∨ grossDenom ≤ 0 then floorScore
  else
    let relGrad : Int := floorDiv ((sleeveReturnMicros - portfolioReturnMicros) * (scale : Int)) grossDenom
    let denom := scale * scale
    let numer : Int := (scale : Int) * (scale : Int) + (learningRateMicros : Int) * relGrad
    if numer ≤ 0 then floorScore
    else max floorScore ((score * numer.toNat) / denom)

private theorem sumNat_zeros {α : Type} (xs : List α) : sumNat (xs.map fun _ => 0) = 0 := by
  induction xs with
  | nil => rfl
  | cons _ rest ih => simp [sumNat, ih]

private theorem sumNat_zipAdd (xs ys : List Nat) : sumNat (zipAdd xs ys) = sumNat xs + sumNat ys := by
  induction xs generalizing ys with
  | nil => cases ys <;> simp [zipAdd, sumNat]
  | cons x xs ih =>
    cases ys with
    | nil => simp [zipAdd, sumNat]
    | cons y ys =>
      simp only [zipAdd, sumNat, ih]
      omega

private theorem sumNat_div_mul_le (D : Nat) (xs : List Nat) :
    sumNat (xs.map fun x => x / D) * D ≤ sumNat xs := by
  induction xs with
  | nil => simp [sumNat]
  | cons x rest ih =>
    simp only [List.map_cons, sumNat, Nat.add_mul]
    exact Nat.add_le_add (Nat.div_mul_le_self x D) ih

private theorem sumNat_le_of_pointwise {α : Type} (f g : α → Nat) (xs : List α)
    (hle : ∀ x ∈ xs, f x ≤ g x) :
    sumNat (xs.map f) ≤ sumNat (xs.map g) := by
  induction xs with
  | nil => exact Nat.le_refl 0
  | cons x rest ih =>
    simp only [List.map_cons, sumNat]
    exact Nat.add_le_add
      (hle x (List.mem_cons_self ..))
      (ih fun y hy => hle y (List.mem_cons_of_mem x hy))

private theorem sumNat_mul_const (c : Nat) (xs : List Nat) :
    sumNat (xs.map fun x => c * x) = c * sumNat xs := by
  induction xs with
  | nil => simp [sumNat]
  | cons x rest ih =>
    simp only [List.map_cons, sumNat, ih, Nat.mul_add]

private theorem pinned_sum_mul_le (budget totalScore : Nat) (items : List WaterfillItem) :
    sumNat (items.map fun item => if isSaturating budget totalScore item then item.cap else 0) * totalScore ≤
      budget * activeScoreSum items := by
  induction items with
  | nil => simp [activeScoreSum, sumNat]
  | cons item rest ih =>
    simp only [List.map_cons, sumNat, activeScoreSum, Nat.add_mul, Nat.mul_add]
    have hhead : (if isSaturating budget totalScore item then item.cap else 0) * totalScore ≤
        budget * (if item.cap = 0 then 0 else item.score) := by
      cases hsat : isSaturating budget totalScore item with
      | false =>
        simp only [Bool.false_eq_true, ↓reduceIte, Nat.zero_mul]
        exact Nat.zero_le _
      | true =>
        simp only [↓reduceIte]
        unfold isSaturating at hsat
        simp only [decide_eq_true_eq] at hsat
        have hne : item.cap ≠ 0 := Nat.ne_of_gt hsat.1
        simp only [hne, ↓reduceIte]
        exact hsat.2.2
    exact Nat.add_le_add hhead ih

private theorem pinned_sum_le_budget (budget totalScore : Nat) (hpos : 0 < totalScore)
    (items : List WaterfillItem) (htot : totalScore = activeScoreSum items) :
    sumNat (items.map fun item => if isSaturating budget totalScore item then item.cap else 0) ≤ budget := by
  have hmul := pinned_sum_mul_le budget totalScore items
  rw [← htot] at hmul
  exact Nat.le_of_mul_le_mul_right hmul hpos

/-- Every water-filling execution conserves its budget: `sum(waterfillAux fuel budget items) <= budget`. -/
theorem waterfillAux_conserves_budget (fuel budget : Nat) (items : List WaterfillItem) :
    sumNat (waterfillAux fuel budget items) ≤ budget := by
  induction fuel generalizing budget items with
  | zero =>
    simp only [waterfillAux, sumNat_zeros]
    exact Nat.zero_le budget
  | succ fuel ih =>
    unfold waterfillAux
    dsimp only
    split
    · rw [sumNat_zeros]
      exact Nat.zero_le budget
    · rename_i hnonzero
      have htotPos : 0 < activeScoreSum items := by omega
      split
      · rw [sumNat_zipAdd]
        have hpin := pinned_sum_le_budget budget (activeScoreSum items) htotPos items rfl
        have hrec := ih
          (budget - sumNat (items.map fun item =>
            if isSaturating budget (activeScoreSum items) item then item.cap else 0))
          (items.map fun item =>
            if isSaturating budget (activeScoreSum items) item then { cap := 0, score := 0 } else item)
        omega
      · have h1 : sumNat (items.map fun item =>
            if item.cap = 0 ∨ item.score = 0 then 0
            else min item.cap ((budget * item.score) / activeScoreSum items)) ≤
            sumNat (items.map fun item =>
              (budget * (if item.cap = 0 then 0 else item.score)) / activeScoreSum items) := by
          apply sumNat_le_of_pointwise
          intro item _
          split
          · exact Nat.zero_le _
          · rename_i hact
            have hne : item.cap ≠ 0 := by omega
            simp only [hne, ↓reduceIte]
            exact Nat.min_le_right _ _
        have h2 : sumNat (items.map fun item =>
              (budget * (if item.cap = 0 then 0 else item.score)) / activeScoreSum items) * activeScoreSum items ≤
            sumNat (items.map fun item =>
              budget * (if item.cap = 0 then 0 else item.score)) := by
          have hmap : (items.map fun item =>
                (budget * (if item.cap = 0 then 0 else item.score)) / activeScoreSum items) =
              ((items.map fun item =>
                budget * (if item.cap = 0 then 0 else item.score)).map fun x => x / activeScoreSum items) := by
            rw [List.map_map]; rfl
          rw [hmap]
          exact sumNat_div_mul_le (activeScoreSum items) _
        have h3 : sumNat (items.map fun item => budget * (if item.cap = 0 then 0 else item.score)) =
            budget * activeScoreSum items := by
          have hmap : (items.map fun item => budget * (if item.cap = 0 then 0 else item.score)) =
              ((items.map fun item => if item.cap = 0 then 0 else item.score).map fun x => budget * x) := by
            rw [List.map_map]; rfl
          rw [hmap, sumNat_mul_const]
          rfl
        have hmul : sumNat (items.map fun item =>
              if item.cap = 0 ∨ item.score = 0 then 0
              else min item.cap ((budget * item.score) / activeScoreSum items)) * activeScoreSum items ≤
            budget * activeScoreSum items :=
          Nat.le_trans (Nat.mul_le_mul_right (activeScoreSum items) h1) (h3 ▸ h2)
        exact Nat.le_of_mul_le_mul_right hmul htotPos

theorem waterfillAux_length (fuel budget : Nat) (items : List WaterfillItem) :
    (waterfillAux fuel budget items).length = items.length := by
  induction fuel generalizing budget items with
  | zero => simp [waterfillAux]
  | succ fuel ih =>
    unfold waterfillAux
    dsimp only
    split
    · simp
    · split
      · have hlenZip : ∀ (a b : List Nat), a.length = b.length → (zipAdd a b).length = a.length := by
          intro a
          induction a with
          | nil => intro b hb; cases b <;> simp [zipAdd] at hb ⊢
          | cons x xs iha =>
            intro b hb
            cases b with
            | nil => simp at hb
            | cons y ys => simp [zipAdd, iha ys (by simpa using hb)]
        have hrec := ih (budget - sumNat (items.map fun item =>
          if isSaturating budget (activeScoreSum items) item then item.cap else 0))
          (items.map fun item =>
            if isSaturating budget (activeScoreSum items) item then { cap := 0, score := 0 } else item)
        rw [List.length_map] at hrec
        rw [hlenZip _ _ (by simp [hrec]), List.length_map]
      · simp

/-- **Per-Item Cap Theorem**: every element output by `waterfillAux` is bounded by its item's `cap`. -/
theorem waterfillAux_respects_caps (fuel budget : Nat) (items : List WaterfillItem) (i : Nat)
    (hi : i < items.length) :
    (waterfillAux fuel budget items)[i]?.getD 0 ≤ (items[i]?.map (·.cap)).getD 0 := by
  induction fuel generalizing budget items with
  | zero =>
    simp [waterfillAux, hi]
  | succ fuel ih =>
    unfold waterfillAux
    dsimp only
    split
    · simp [hi]
    · split
      · let rem := items.map fun item =>
          if isSaturating budget (activeScoreSum items) item then { cap := 0, score := 0 } else item
        let pin := items.map fun item =>
          if isSaturating budget (activeScoreSum items) item then item.cap else 0
        have hzipGet : ∀ (a b : List Nat) (k : Nat),
            k < a.length → a.length = b.length →
            (zipAdd a b)[k]?.getD 0 = a[k]?.getD 0 + b[k]?.getD 0 := by
          intro a
          induction a with
          | nil => intro b k hk _; simp at hk
          | cons x xs iha =>
            intro b k hk hlen
            cases b with
            | nil => simp at hlen
            | cons y ys =>
              cases k with
              | zero => simp [zipAdd]
              | succ k =>
                simp only [zipAdd, List.getElem?_cons_succ]
                exact iha ys k (by simpa using hk) (by simpa using hlen)
        have hpinLen : pin.length = items.length := List.length_map ..
        have hrecLen : (waterfillAux fuel (budget - sumNat pin) rem).length = items.length := by
          rw [waterfillAux_length, List.length_map]
        rw [hzipGet pin (waterfillAux fuel (budget - sumNat pin) rem) i (hpinLen ▸ hi) (by rw [hpinLen, hrecLen])]
        have hrec := ih (budget - sumNat pin) rem (by rw [List.length_map]; exact hi)
        simp only [pin, rem, List.getElem?_map, List.getElem?_eq_getElem hi, Option.map_some, Option.getD_some] at hrec ⊢
        cases hsat : isSaturating budget (activeScoreSum items) items[i] with
        | true =>
          simp only [hsat, ↓reduceIte] at hrec ⊢
          omega
        | false =>
          simp only [hsat, Bool.false_eq_true, ↓reduceIte, Nat.zero_add] at hrec ⊢
          exact hrec
      · simp only [List.getElem?_map, List.getElem?_eq_getElem hi, Option.map_some, Option.getD_some]
        split
        · exact Nat.zero_le _
        · exact Nat.min_le_left _ _

theorem waterfill_conserves_budget (budget : Nat) (items : List WaterfillItem) :
    sumNat (waterfill budget items) ≤ budget :=
  waterfillAux_conserves_budget (items.length + 1) budget items

/-- **Aggregate Experiment Budget Theorem**:
    The sum of weights across ALL unpromoted sleeves NEVER exceeds `aggregateExperimentCapMicros`,
    regardless of how many unpromoted candidates are spawned. -/
theorem experiment_allocation_respects_aggregate_budget
    (globalKill : Bool) (totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros : Nat)
    (sleeves : List MetaSleeveInput) :
    sumNat (allocateExperimentWeights globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves) ≤
      aggregateExperimentCapMicros := by
  unfold allocateExperimentWeights
  dsimp only
  have hcons := waterfill_conserves_budget
    (if globalKill then 0 else min totalCapMicros aggregateExperimentCapMicros)
    (sleeves.map fun s => { cap := experimentSleeveCap globalKill shadowMicroCapMicros s, score := s.scoreMicros })
  cases globalKill with
  | true =>
    simp only [↓reduceIte] at hcons ⊢
    exact Nat.le_trans hcons (Nat.zero_le _)
  | false =>
    simp only [Bool.false_eq_true, ↓reduceIte] at hcons ⊢
    exact Nat.le_trans hcons (Nat.min_le_right _ _)

/-- **Global Capital Conservation Theorem**:
    The sum of all experiment and promoted sleeve weights NEVER exceeds `totalCapMicros`. -/
theorem meta_allocation_conserves_capital
    (globalKill : Bool) (totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros : Nat)
    (sleeves : List MetaSleeveInput) :
    sumNat (allocateMetaWeights globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves) ≤
      totalCapMicros := by
  unfold allocateMetaWeights
  dsimp only
  rw [sumNat_zipAdd]
  have hexp : sumNat (allocateExperimentWeights globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves) ≤
      totalCapMicros := by
    unfold allocateExperimentWeights
    dsimp only
    have hcons := waterfill_conserves_budget
      (if globalKill then 0 else min totalCapMicros aggregateExperimentCapMicros)
      (sleeves.map fun s => { cap := experimentSleeveCap globalKill shadowMicroCapMicros s, score := s.scoreMicros })
    cases globalKill with
    | true =>
      simp only [↓reduceIte] at hcons ⊢
      exact Nat.le_trans hcons (Nat.zero_le _)
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte] at hcons ⊢
      exact Nat.le_trans hcons (Nat.min_le_left _ _)
  have hpromo : sumNat (allocatePromotedWeights globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves) ≤
      totalCapMicros -
        sumNat (allocateExperimentWeights globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves) := by
    unfold allocatePromotedWeights
    dsimp only
    have hcons := waterfill_conserves_budget
      (if globalKill then 0 else totalCapMicros -
        sumNat (allocateExperimentWeights globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves))
      (sleeves.map fun s => { cap := promotedSleeveCap globalKill s, score := s.scoreMicros })
    cases globalKill with
    | true =>
      simp only [↓reduceIte] at hcons ⊢
      exact Nat.le_trans hcons (Nat.zero_le _)
    | false =>
      simp only [Bool.false_eq_true, ↓reduceIte] at hcons ⊢
      exact hcons
  omega

/-- Allocated weights plus residual carry sum identically to `totalCapMicros`. -/
theorem meta_allocation_plus_carry_equals_total_cap
    (globalKill : Bool) (totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros : Nat)
    (sleeves : List MetaSleeveInput) :
    sumNat (allocateMetaWeights globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves) +
      residualCarryWeight globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves =
      totalCapMicros := by
  unfold residualCarryWeight
  have hle := meta_allocation_conserves_capital globalKill totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves
  omega

/-- Global kill switch zeros total allocation unconditionally. -/
theorem meta_allocation_global_kill_zeros_all
    (totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros : Nat)
    (sleeves : List MetaSleeveInput) :
    sumNat (allocateMetaWeights true totalCapMicros aggregateExperimentCapMicros shadowMicroCapMicros sleeves) = 0 := by
  unfold allocateMetaWeights allocateExperimentWeights allocatePromotedWeights
  dsimp only
  rw [sumNat_zipAdd]
  simp only [↓reduceIte]
  have h1 := waterfill_conserves_budget 0
    (sleeves.map fun s => { cap := experimentSleeveCap true shadowMicroCapMicros s, score := s.scoreMicros })
  have h2 := waterfill_conserves_budget 0
    (sleeves.map fun s => { cap := promotedSleeveCap true s, score := s.scoreMicros })
  omega

/-- Log-gradient score update always preserves at least `floorScore`. -/
theorem update_sleeve_score_ge_floor
    (scale floorScore score lr : Nat) (sleeveRet portfolioRet : Int) :
    floorScore ≤ updateSleeveScoreLogGradient scale floorScore score lr sleeveRet portfolioRet := by
  unfold updateSleeveScoreLogGradient
  dsimp only
  split
  · exact Nat.le_refl floorScore
  · split
    · exact Nat.le_refl floorScore
    · exact Nat.le_max_left _ _

/-- Verifies Oracle's stranding example: `s = (9, 1)`, `c = (0.1, 1.0)`, `B = 1.0` deploys `[0.1, 0.9]` with 0% stranded cash! -/
theorem reachable_waterfill_eliminates_stranding :
    let sleeves : List MetaSleeveInput := [
      { sleeveId := "capped-sleeve", scoreMicros := 9_000_000, promoted := true, decayed := false, killed := false, maxWeightMicros := 100_000 },
      { sleeveId := "uncapped-sleeve", scoreMicros := 1_000_000, promoted := true, decayed := false, killed := false, maxWeightMicros := 1_000_000 }
    ]
    allocateMetaWeights false 1_000_000 50_000 20_000 sleeves = [100_000, 900_000] := by
  decide

/-- Verifies aggregate experiment cap bounds 5 unpromoted sleeves to 50_000 total instead of 5 * 20_000 = 100_000. -/
theorem reachable_aggregate_experiment_budget_cap :
    let sleeves : List MetaSleeveInput := List.replicate 5
      { sleeveId := "exp", scoreMicros := 1_000_000, promoted := false, decayed := false, killed := false, maxWeightMicros := 500_000 }
    sumNat (allocateMetaWeights false 1_000_000 50_000 20_000 sleeves) = 50_000 := by
  decide

end Bayn
