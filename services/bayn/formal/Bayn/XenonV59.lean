module
import Lean.Elab.Tactic.Omega

@[expose] public section

namespace Bayn

/-!
Formal verification of active `bayn.jev.protocol.v59` (Xenon v2d + Jev System One filter):
1. Jev single-stage veto dominance and conviction-tier composite floor monotonicity.
2. `STRICT_HEDGE_PRESERVING` basket hedge invariants (zero orphan hedges, exact F3 L/S pairing,
   50% unhedged-F1 equity cap).
3. Rolling 15-minute schedule safety across regular (390m) and NYSE early-close half-day (210m) sessions.
4. Grace anti-chase guard (`G2`) monotonicity and favorable-move admissibility.
-/

def v59NoulNoMax : Nat := 300000
def v59NoulYesMin : Nat := 700000
def v59RedFlagVetoMin : Nat := 700000
def v59ChartUnreadableMax : Nat := 300000
def v59ExhaustionRejectMin : Nat := 650000
def v59BimodalTailRejectMin : Nat := 350000
def v59FloorHigh : Nat := 650000
def v59FloorStandard : Nat := 680000
def v59FloorCautious : Nat := 720000

inductive V59ConvictionTier where
  | highConviction
  | standard
  | cautiousStandard
  deriving DecidableEq, Repr

def v59TierFloor : V59ConvictionTier → Nat
  | .highConviction => v59FloorHigh
  | .standard => v59FloorStandard
  | .cautiousStandard => v59FloorCautious

def v59FilterAdmitted
    (chartIdentifiable maxRedFlag exhaustionProb maxLowerTail compositeScore : Nat)
    (tier : V59ConvictionTier) : Bool :=
  if chartIdentifiable ≤ v59ChartUnreadableMax then false
  else if maxRedFlag ≥ v59RedFlagVetoMin then false
  else if chartIdentifiable ≥ v59NoulYesMin ∧ exhaustionProb ≥ v59ExhaustionRejectMin then false
  else if maxLowerTail ≥ v59BimodalTailRejectMin then false
  else decide (compositeScore ≥ v59TierFloor tier)

theorem v59_tier_floors_monotone :
    v59FloorHigh ≤ v59FloorStandard ∧ v59FloorStandard ≤ v59FloorCautious := by
  decide

theorem v59_unreadable_chart_always_rejects
    (chartIdentifiable maxRedFlag exhaustionProb maxLowerTail compositeScore : Nat)
    (tier : V59ConvictionTier)
    (h : chartIdentifiable ≤ v59ChartUnreadableMax) :
    v59FilterAdmitted chartIdentifiable maxRedFlag exhaustionProb maxLowerTail compositeScore tier = false := by
  unfold v59FilterAdmitted
  simp [h]

theorem v59_red_flag_always_rejects
    (chartIdentifiable maxRedFlag exhaustionProb maxLowerTail compositeScore : Nat)
    (tier : V59ConvictionTier)
    (h : maxRedFlag ≥ v59RedFlagVetoMin) :
    v59FilterAdmitted chartIdentifiable maxRedFlag exhaustionProb maxLowerTail compositeScore tier = false := by
  unfold v59FilterAdmitted
  split
  · rfl
  · simp

theorem v59_exhaustion_always_rejects
    (chartIdentifiable maxRedFlag exhaustionProb maxLowerTail compositeScore : Nat)
    (tier : V59ConvictionTier)
    (hchart : chartIdentifiable ≥ v59NoulYesMin)
    (h : exhaustionProb ≥ v59ExhaustionRejectMin) :
    v59FilterAdmitted chartIdentifiable maxRedFlag exhaustionProb maxLowerTail compositeScore tier = false := by
  unfold v59FilterAdmitted
  split
  · rfl
  · split
    · rfl
    · simp [hchart, h]

theorem v59_bimodal_tail_always_rejects
    (chartIdentifiable maxRedFlag exhaustionProb maxLowerTail compositeScore : Nat)
    (tier : V59ConvictionTier)
    (h : maxLowerTail ≥ v59BimodalTailRejectMin) :
    v59FilterAdmitted chartIdentifiable maxRedFlag exhaustionProb maxLowerTail compositeScore tier = false := by
  unfold v59FilterAdmitted
  split
  · rfl
  · split
    · rfl
    · split
      · rfl
      · simp

theorem v59_admitted_requires_tier_floor
    (chartIdentifiable maxRedFlag exhaustionProb maxLowerTail compositeScore : Nat)
    (tier : V59ConvictionTier)
    (hadmit : v59FilterAdmitted chartIdentifiable maxRedFlag exhaustionProb maxLowerTail compositeScore tier = true) :
    compositeScore ≥ v59TierFloor tier := by
  unfold v59FilterAdmitted at hadmit
  split at hadmit
  · contradiction
  · split at hadmit
    · contradiction
    · split at hadmit
      · contradiction
      · split at hadmit
        · contradiction
        · exact of_decide_eq_true hadmit

/-! ### STRICT_HEDGE_PRESERVING Basket Hedge Invariants -/

def f1SurvivingHedgeCount (dirCount hedgeCount : Nat) : Nat :=
  if dirCount = 0 then 0 else hedgeCount

def f3SurvivingSideCount (longCount shortCount : Nat) : Nat :=
  min longCount shortCount

def capUnhedgedF1Notional (grossNotional equityMicros : Nat) : Nat :=
  min grossNotional (equityMicros / 2)

theorem v59_f1_zero_orphan_hedges (hedgeCount : Nat) :
    f1SurvivingHedgeCount 0 hedgeCount = 0 := by
  simp [f1SurvivingHedgeCount]

theorem v59_f3_exact_pairing_bounds (longCount shortCount : Nat) :
    f3SurvivingSideCount longCount shortCount ≤ longCount ∧
    f3SurvivingSideCount longCount shortCount ≤ shortCount := by
  unfold f3SurvivingSideCount
  omega

theorem v59_f3_zero_unhedged_when_either_side_empty (n : Nat) :
    f3SurvivingSideCount 0 n = 0 ∧ f3SurvivingSideCount n 0 = 0 := by
  unfold f3SurvivingSideCount
  omega

theorem v59_unhedged_f1_respects_half_equity_cap (grossNotional equityMicros : Nat) :
    capUnhedgedF1Notional grossNotional equityMicros * 2 ≤ equityMicros := by
  unfold capUnhedgedF1Notional
  omega

/-! ### Rolling-15m Early-Close Schedule Safety -/

def xenonHardFlatBeforeCloseMinutes : Nat := 5
def xenonMinimumMinutesBeforeFlatten : Nat := 30
def xenonP2MidExitMinute : Nat := 329
def xenonRollingFirstMinute : Nat := 45
def xenonRollingIntervalMinutes : Nat := 15

def maxRollingXenonMinuteExclusive (totalMinutes : Nat) : Nat :=
  min xenonP2MidExitMinute (totalMinutes - xenonHardFlatBeforeCloseMinutes - xenonMinimumMinutesBeforeFlatten)

def isRollingXenonMinute (minute totalMinutes : Nat) : Bool :=
  decide (
    minute ≥ xenonRollingFirstMinute ∧
    minute < maxRollingXenonMinuteExclusive totalMinutes ∧
    minute % xenonRollingIntervalMinutes = 0
  )

theorem v59_rolling_respects_flatten_margin (minute totalMinutes : Nat)
    (hvalid : totalMinutes ≥ xenonHardFlatBeforeCloseMinutes + xenonMinimumMinutesBeforeFlatten)
    (hadmit : isRollingXenonMinute minute totalMinutes = true) :
    minute + xenonMinimumMinutesBeforeFlatten < totalMinutes - xenonHardFlatBeforeCloseMinutes ∧
    minute < xenonP2MidExitMinute := by
  unfold isRollingXenonMinute maxRollingXenonMinuteExclusive at hadmit
  have h := of_decide_eq_true hadmit
  unfold xenonHardFlatBeforeCloseMinutes xenonMinimumMinutesBeforeFlatten xenonP2MidExitMinute at *
  omega

theorem v59_half_day_210_rejects_175_and_above (minute : Nat) (h : minute ≥ 175) :
    isRollingXenonMinute minute 210 = false := by
  unfold isRollingXenonMinute maxRollingXenonMinuteExclusive
  unfold xenonHardFlatBeforeCloseMinutes xenonMinimumMinutesBeforeFlatten xenonP2MidExitMinute
  unfold xenonRollingFirstMinute xenonRollingIntervalMinutes
  have : ¬ (minute ≥ 45 ∧ minute < min 329 (210 - 5 - 30) ∧ minute % 15 = 0) := by omega
  exact decide_eq_false this

theorem v59_half_day_210_admits_165 : isRollingXenonMinute 165 210 = true := by decide

theorem v59_regular_390_boundary :
    isRollingXenonMinute 315 390 = true ∧ isRollingXenonMinute 330 390 = false := by
  decide

/-! ### Grace Anti-Chase Guard (G2) -/

def adverseDriftMicros (origMicros curMicros : Nat) (isLong : Bool) : Nat :=
  if isLong then curMicros - origMicros else origMicros - curMicros

def graceAntiChaseAdmitted (origMicros curMicros maxDriftBps : Nat) (isLong : Bool) : Bool :=
  decide (adverseDriftMicros origMicros curMicros isLong * 10000 ≤ origMicros * maxDriftBps)

theorem v59_grace_favorable_long_always_admitted (origMicros curMicros maxDriftBps : Nat)
    (hfav : curMicros ≤ origMicros) :
    graceAntiChaseAdmitted origMicros curMicros maxDriftBps true = true := by
  unfold graceAntiChaseAdmitted adverseDriftMicros
  simp only [↓reduceIte]
  have hzero : curMicros - origMicros = 0 := Nat.sub_eq_zero_of_le hfav
  simp [hzero]

theorem v59_grace_favorable_short_always_admitted (origMicros curMicros maxDriftBps : Nat)
    (hfav : origMicros ≤ curMicros) :
    graceAntiChaseAdmitted origMicros curMicros maxDriftBps false = true := by
  unfold graceAntiChaseAdmitted adverseDriftMicros
  simp only [Bool.false_eq_true, ↓reduceIte]
  have hzero : origMicros - curMicros = 0 := Nat.sub_eq_zero_of_le hfav
  simp [hzero]

end Bayn
