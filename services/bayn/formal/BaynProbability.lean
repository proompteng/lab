module
public import Bayn.ConditionalConfidence
public import Bayn.SequentialConfidence
public import Mathlib.Probability.Moments.SubGaussian
public import Mathlib.Probability.Martingale.OptionalStopping

@[expose] public section
open MeasureTheory ProbabilityTheory
open scoped NNReal

namespace Bayn

theorem paired_support_without_independence (candidate control lowerC upperC lowerB upperB : ℝ)
    (c : lowerC ≤ candidate ∧ candidate ≤ upperC) (b : lowerB ≤ control ∧ control ≤ upperB) :
    lowerC-upperB ≤ candidate-control ∧ candidate-control ≤ upperC-lowerB := by constructor <;> linarith

theorem bounded_support_gives_centered_mgf {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    [IsProbabilityMeasure μ] {X : Ω → ℝ} {lower upper : ℝ} (measurable : AEMeasurable X μ)
    (support : ∀ᵐ ω ∂μ, X ω ∈ Set.Icc lower upper) :
    HasSubgaussianMGF (fun ω => X ω - ∫ x, X x ∂μ) ((‖upper-lower‖₊/2)^2) μ :=
  hasSubgaussianMGF_of_mem_Icc measurable support

theorem conditional_exponential_budget (denominator : Nat) (positive : 0 < denominator) :
    Real.exp (-(conditionalLogBound denominator : ℝ)) ≤ 1 / (denominator : ℝ) := by
  have two_le : (2 : ℝ) ≤ Real.exp 1 := by
    have bound := Real.add_one_le_exp (1 : ℝ)
    norm_num at bound ⊢
    exact bound
  have power : (2 : ℝ) ^ conditionalLogBound denominator ≤ Real.exp (conditionalLogBound denominator) := by
    calc
      _ ≤ (Real.exp 1) ^ conditionalLogBound denominator := pow_le_pow_left₀ (by norm_num) two_le _
      _ = Real.exp ((conditionalLogBound denominator : ℝ) * 1) := (Real.exp_nat_mul 1 _).symm
      _ = _ := by rw [mul_one]
  have lower : (denominator : ℝ) ≤ (2 : ℝ) ^ conditionalLogBound denominator := by
    exact_mod_cast conditional_log_rounds_outward denominator
  have bound := one_div_le_one_div_of_le (by exact_mod_cast positive : (0 : ℝ) < denominator) (lower.trans power)
  simpa [Real.exp_neg, one_div] using bound

theorem finite_attempt_budget (n : Nat) :
    ∑ k ∈ Finset.range n, 1 / (20 * ((k : ℝ)+1) * ((k : ℝ)+2)) =
      (1 - 1 / ((n : ℝ)+1)) / 20 := by
  induction n with
  | zero => norm_num
  | succ n ih =>
    rw [Finset.sum_range_succ, ih]
    push_cast
    have first : (n : ℝ)+1 ≠ 0 := by positivity
    have next : (n : ℝ)+2 ≠ 0 := by positivity
    field_simp
    ring

theorem all_attempts_preserve_frozen_familywise_alpha (n : Nat) :
    ∑ k ∈ Finset.range n, 1 / (20 * ((k : ℝ)+1) * ((k : ℝ)+2)) ≤ 1/20 := by
  rw [finite_attempt_budget]
  have nonnegative : (0 : ℝ) ≤ 1 / ((n : ℝ)+1) := by positivity
  linarith

theorem matched_claims_share_one_attempt_budget (attempt claims : ℝ)
    (positiveAttempt : 0 < attempt) (positiveClaims : 0 < claims) :
    claims * (1 / (20 * attempt * (attempt+1) * claims)) = 1 / (20 * attempt * (attempt+1)) := by
  have nonzeroAttempt : attempt ≠ 0 := ne_of_gt positiveAttempt
  have next : attempt+1 ≠ 0 := by linarith
  have nonzeroClaims : claims ≠ 0 := ne_of_gt positiveClaims
  field_simp

theorem deterministic_support_forces_value (x lower upper : ℝ)
    (support : lower ≤ x ∧ x ≤ upper) (zeroWidth : lower = upper) : x = lower := by linarith

theorem conditional_process_tail_bound {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    [IsProbabilityMeasure μ] [StandardBorelSpace Ω] {Y : ℕ → Ω → ℝ} {c : ℕ → ℝ≥0} {ℱ : Filtration ℕ mΩ}
    (adapted : StronglyAdapted ℱ Y) (first : HasSubgaussianMGF (Y 0) (c 0) μ) (n : ℕ)
    (conditional : ∀ i < n - 1, HasCondSubgaussianMGF (ℱ i) (ℱ.le i) (Y (i + 1)) (c (i + 1)) μ)
    {radius : ℝ} (nonnegative : 0 ≤ radius) :
    μ.real {ω | radius ≤ ∑ i ∈ Finset.range n, Y i ω} ≤
      Real.exp (-radius ^ 2 / (2 * ∑ i ∈ Finset.range n, c i)) := by
  exact measure_sum_ge_le_of_hasCondSubgaussianMGF adapted first n conditional nonnegative

/-- The market-side MGF and causal-filtration assumptions are printed in the assessment, not inferred from observations. -/
theorem rounded_radius_has_conservative_tail (variance radius logBound : ℝ)
    (positive : 0 < variance) (radiusBound : variance * logBound ≤ 2 * radius ^ 2) :
    Real.exp (-2 * radius ^ 2 / variance) ≤ Real.exp (-logBound) := by
  apply Real.exp_le_exp.mpr
  apply (div_le_iff₀ positive).2
  nlinarith

theorem conditional_lower_mean_exclusion_implies_tail (sample expected radius count : ℝ)
    (nonempty : 0 < count) (excluded : expected/count < (sample-radius)/count) :
    radius ≤ sample-expected := by
  have comparison := mul_lt_mul_of_pos_right excluded nonempty
  have nonzero : count ≠ 0 := ne_of_gt nonempty
  simp only [div_mul_cancel₀ _ nonzero] at comparison
  linarith

theorem conditional_process_covered_at_registered_alpha {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    [IsProbabilityMeasure μ] [StandardBorelSpace Ω] {Y : ℕ → Ω → ℝ} {c : ℕ → ℝ≥0} {ℱ : Filtration ℕ mΩ}
    (adapted : StronglyAdapted ℱ Y) (first : HasSubgaussianMGF (Y 0) (c 0) μ) (n denominator : Nat)
    (conditional : ∀ i < n - 1, HasCondSubgaussianMGF (ℱ i) (ℱ.le i) (Y (i + 1)) (c (i + 1)) μ)
    (variance radius : ℝ) (variancePositive : 0 < variance) (radiusNonnegative : 0 ≤ radius)
    (varianceIdentity : 2 * ∑ i ∈ Finset.range n, (c i : ℝ) = variance/2)
    (radiusBound : variance * (conditionalLogBound denominator : ℝ) ≤ 2 * radius ^ 2)
    (positiveAlpha : 0 < denominator) :
    μ.real {ω | radius ≤ ∑ i ∈ Finset.range n, Y i ω} ≤ 1 / (denominator : ℝ) := by
  calc
    _ ≤ Real.exp (-radius^2/(2 * ∑ i ∈ Finset.range n, c i)) :=
      conditional_process_tail_bound adapted first n conditional radiusNonnegative
    _ = Real.exp (-2*radius^2/variance) := by
      push_cast
      rw [varianceIdentity]
      congr 1
      field_simp
    _ ≤ Real.exp (-(conditionalLogBound denominator : ℝ)) :=
      rounded_radius_has_conservative_tail variance radius _ variancePositive radiusBound
    _ ≤ _ := conditional_exponential_budget denominator positiveAlpha

/-- Fixed session means are a required registered model assumption. Random pathwise means are a different estimand. -/
theorem registered_expected_profit_bound {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    [IsProbabilityMeasure μ] [StandardBorelSpace Ω] {X : ℕ → Ω → ℝ} {c : ℕ → ℝ≥0} {ℱ : Filtration ℕ mΩ}
    (means : ℕ → ℝ) (n denominator : Nat)
    (meanIdentity : ∀ i < n, means i = ∫ ω, X i ω ∂μ)
    (adapted : StronglyAdapted ℱ (fun i ω => X i ω - means i))
    (first : HasSubgaussianMGF (fun ω => X 0 ω - means 0) (c 0) μ)
    (conditional : ∀ i < n - 1, HasCondSubgaussianMGF (ℱ i) (ℱ.le i)
      (fun ω => X (i+1) ω - means (i+1)) (c (i+1)) μ)
    (variance radius : ℝ) (variancePositive : 0 < variance) (radiusNonnegative : 0 ≤ radius)
    (varianceIdentity : 2 * ∑ i ∈ Finset.range n, (c i : ℝ) = variance/2)
    (radiusBound : variance * (conditionalLogBound denominator : ℝ) ≤ 2 * radius ^ 2)
    (positiveAlpha : 0 < denominator) :
    μ.real {ω | radius ≤ (∑ i ∈ Finset.range n, X i ω) - (∑ i ∈ Finset.range n, ∫ x, X i x ∂μ)} ≤
      1 / (denominator : ℝ) := by
  have equalMeans : (∑ i ∈ Finset.range n, means i) = ∑ i ∈ Finset.range n, ∫ ω, X i ω ∂μ := by
    apply Finset.sum_congr rfl
    intro i hi
    exact meanIdentity i (Finset.mem_range.mp hi)
  have bound := conditional_process_covered_at_registered_alpha adapted first n denominator conditional
    variance radius variancePositive radiusNonnegative varianceIdentity radiusBound positiveAlpha
  simpa only [Finset.sum_sub_distrib, equalMeans] using bound


/-- Instantiate the concentration theorem with the exact radius computed by the executable model. -/
theorem executable_radius_covers_registered_expected_profit
    {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    [IsProbabilityMeasure μ] [StandardBorelSpace Ω] {X : ℕ → Ω → ℝ} {ℱ : Filtration ℕ mΩ}
    (means : ℕ → ℝ) (n width denominator : Nat)
    (nonempty : 0 < n) (positiveWidth : 0 < width) (positiveAlpha : 0 < denominator)
    (meanIdentity : ∀ i < n, means i = ∫ ω, X i ω ∂μ)
    (adapted : StronglyAdapted ℱ (fun i ω => X i ω - means i))
    (first : HasSubgaussianMGF (fun ω => X 0 ω - means 0) ((width : ℝ≥0)^2/4) μ)
    (conditional : ∀ i < n - 1, HasCondSubgaussianMGF (ℱ i) (ℱ.le i)
      (fun ω => X (i+1) ω - means (i+1)) ((width : ℝ≥0)^2/4) μ) :
    μ.real {ω | (conditionalRadius n width denominator : ℝ) ≤
      (∑ i ∈ Finset.range n, X i ω) - (∑ i ∈ Finset.range n, ∫ x, X i x ∂μ)} ≤
        1 / (denominator : ℝ) := by
  apply registered_expected_profit_bound (c := fun _ => (width : ℝ≥0)^2/4) means n denominator meanIdentity adapted first conditional
    ((n : ℝ) * width^2) (conditionalRadius n width denominator)
  · positivity
  · positivity
  · simp only [Finset.sum_const, Finset.card_range, nsmul_eq_mul]
    push_cast
    ring
  · have normalized : n * width^2 * conditionalLogBound denominator ≤ 2 * (conditionalRadius n width denominator)^2 := by
      simpa only [pow_two, Nat.mul_assoc] using conditional_radius_never_understates_variance n width denominator
    exact_mod_cast normalized
  · exact positiveAlpha

/-- A zero-width policy uses a strict lower-bound failure event. Its point-support premise is an
    explicit registration obligation; observed equal values do not establish it. -/
theorem zero_width_point_support_has_no_strict_lower_bound_failure
    {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    [IsProbabilityMeasure μ] {X : ℕ → Ω → ℝ}
    (values : ℕ → ℝ) (n denominator : Nat)
    (pointSupport : ∀ i < n, ∀ᵐ ω ∂μ, X i ω = values i) :
    μ.real {ω | (∑ i ∈ Finset.range n, ∫ x, X i x ∂μ) <
      (∑ i ∈ Finset.range n, X i ω) - (conditionalRadius n 0 denominator : ℝ)} = 0 := by
  have radiusZero : (conditionalRadius n 0 denominator : ℝ) = 0 := by
    simp [conditionalRadius, ceilSquareRoot]
  have expected : (∑ i ∈ Finset.range n, ∫ x, X i x ∂μ) =
      ∑ i ∈ Finset.range n, values i := by
    apply Finset.sum_congr rfl
    intro i member
    calc
      (∫ x, X i x ∂μ) = ∫ _x, values i ∂μ :=
        integral_congr_ae (pointSupport i (Finset.mem_range.mp member))
      _ = values i := by simp
  have jointSupport : ∀ᵐ ω ∂μ, ∀ i ∈ (Finset.range n : Set ℕ), X i ω = values i :=
    (ae_ball_iff (Finset.range n).finite_toSet.countable).mpr fun i member =>
      pointSupport i (Finset.mem_range.mp member)
  have noFailure : ∀ᵐ ω ∂μ, ¬ (∑ i ∈ Finset.range n, ∫ x, X i x ∂μ) <
      (∑ i ∈ Finset.range n, X i ω) - (conditionalRadius n 0 denominator : ℝ) := by
    filter_upwards [jointSupport] with ω supported
    have actual : (∑ i ∈ Finset.range n, X i ω) = ∑ i ∈ Finset.range n, values i :=
      Finset.sum_congr rfl supported
    rw [radiusZero, sub_zero, expected, actual]
    exact lt_irrefl _
  simpa only [Measure.real, not_not, ENNReal.toReal_zero] using
    congrArg ENNReal.toReal (ae_iff.mp noFailure)

/-- Single-step betting supermartingale property under arbitrary adapted non-i.i.d. distributions:
    if `E_i >= 0` and `lam_i >= 0` are predictable (`ℱ_i`-measurable) and the next excess return
    satisfies `E[d | ℱ_i] <= 0` a.s., then `E[E_i * (1 + lam_i * d) | ℱ_i] <= E_i` a.s.
    Unlike `registered_expected_profit_bound`, no fixed deterministic per-session mean is required. -/
theorem betting_wealth_step_condExp_le {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    [IsProbabilityMeasure μ] {ℱ : Filtration ℕ mΩ} {i : ℕ}
    {E lam d : Ω → ℝ}
    (hE_meas : StronglyMeasurable[ℱ i] E) (hlam_meas : StronglyMeasurable[ℱ i] lam)
    (hE_nonneg : ∀ ω, 0 ≤ E ω) (hlam_nonneg : ∀ ω, 0 ≤ lam ω)
    (hE_int : Integrable E μ) (hd_int : Integrable d μ)
    (hprod_int : Integrable ((E * lam) * d) μ)
    (hnull : μ[d | ℱ i] ≤ᵐ[μ] 0) :
    μ[fun ω => E ω * (1 + lam ω * d ω) | ℱ i] ≤ᵐ[μ] E := by
  have hrew : (fun ω => E ω * (1 + lam ω * d ω)) = E + (E * lam) * d := by
    funext ω
    simp only [Pi.add_apply, Pi.mul_apply]
    ring
  rw [hrew]
  have hadd : μ[E + (E * lam) * d | ℱ i] =ᵐ[μ] μ[E | ℱ i] + μ[(E * lam) * d | ℱ i] :=
    condExp_add hE_int hprod_int (ℱ i)
  have hself : μ[E | ℱ i] = E :=
    condExp_of_stronglyMeasurable (ℱ.le i) hE_meas hE_int
  have hpull : μ[(E * lam) * d | ℱ i] =ᵐ[μ] (E * lam) * μ[d | ℱ i] :=
    condExp_mul_of_stronglyMeasurable_left (hE_meas.mul hlam_meas) hprod_int hd_int
  filter_upwards [hadd, hpull, hnull] with ω h1 h2 h3
  rw [h1, Pi.add_apply, hself, h2, Pi.mul_apply, Pi.mul_apply]
  have hcoeff : 0 ≤ E ω * lam ω := mul_nonneg (hE_nonneg ω) (hlam_nonneg ω)
  have hterm : E ω * lam ω * μ[d | ℱ i] ω ≤ 0 := mul_nonpos_of_nonneg_of_nonpos hcoeff h3
  linarith

/-- **Ville's Inequality (anytime-valid sequential Type-I error bound)**:
    For any nonnegative supermartingale `E` with `E[E 0] <= 1`, the probability that the running
    supremum `sup_{k <= n} E_k` ever crosses threshold `c > 0` is at most `1 / c`.
    Valid under arbitrary data-dependent optional stopping without horizon-splitting penalties. -/
theorem ville_anytime_valid_type_i_bound {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    [IsProbabilityMeasure μ] {ℱ : Filtration ℕ mΩ} {E : ℕ → Ω → ℝ}
    (hsuper : Supermartingale E ℱ μ) (hnonneg : ∀ k ω, 0 ≤ E k ω)
    (hinit : ∫ ω, E 0 ω ∂μ ≤ 1) {c : ℝ} (hc : 0 < c) (n : ℕ) :
    μ.real {ω | c ≤ (Finset.range (n + 1)).sup' Finset.nonempty_range_add_one fun k => E k ω} ≤
      1 / c := by
  let A : Set Ω :=
    {ω | c ≤ (Finset.range (n + 1)).sup' Finset.nonempty_range_add_one fun k => E k ω}
  let τ : Ω → WithTop ℕ := fun ω => (hittingBtwn E {y : ℝ | c ≤ y} 0 n ω : ℕ)
  have hτ : IsStoppingTime ℱ τ :=
    hsuper.stronglyAdapted.adapted.isStoppingTime_hittingBtwn measurableSet_Ici
  have hτ_le : ∀ ω, τ ω ≤ (n : WithTop ℕ) := by
    intro ω
    exact WithTop.coe_le_coe.mpr (hittingBtwn_le ω)
  have hA_meas : MeasurableSet A :=
    measurableSet_le measurable_const
      (Finset.measurable_range_sup'' fun k _ => (hsuper.stronglyMeasurable k).measurable.le (ℱ.le k))
  have hhit : ∀ ω ∈ A, c ≤ stoppedValue E τ ω := by
    intro ω hω
    change c ≤ (Finset.range (n + 1)).sup' Finset.nonempty_range_add_one (fun k => E k ω) at hω
    simp_rw [Finset.le_sup'_iff, Finset.mem_range, Nat.lt_succ_iff] at hω
    obtain ⟨j, hj₁, hj₂⟩ := hω
    exact stoppedValue_hittingBtwn_mem ⟨j, ⟨Nat.zero_le j, hj₁⟩, hj₂⟩
  have hstop_neg_int : Integrable (stoppedValue (-E) τ) μ :=
    hsuper.neg.integrable_stoppedValue hτ hτ_le
  have hstop_eq_neg : stoppedValue (-E) τ = -stoppedValue E τ := by
    funext ω
    simp [stoppedValue, τ]
  have hstop_int : Integrable (stoppedValue E τ) μ := by
    have h := hstop_neg_int.neg
    rwa [hstop_eq_neg, neg_neg] at h
  have hstop_nonneg : ∀ ω, 0 ≤ stoppedValue E τ ω := by
    intro ω
    exact hnonneg _ ω
  have host_neg :
      ∫ ω, stoppedValue (-E) (fun _ => (0 : WithTop ℕ)) ω ∂μ ≤
        ∫ ω, stoppedValue (-E) τ ω ∂μ :=
    hsuper.neg.expected_stoppedValue_mono (isStoppingTime_const ℱ 0) hτ (fun _ => bot_le) hτ_le
  have host : ∫ ω, stoppedValue E τ ω ∂μ ≤ ∫ ω, E 0 ω ∂μ := by
    have h0 : stoppedValue (-E) (fun _ => (0 : WithTop ℕ)) = -(E 0) := by
      funext ω
      simp [stoppedValue]
    rw [h0, hstop_eq_neg] at host_neg
    simp only [Pi.neg_apply, integral_neg, neg_le_neg_iff] at host_neg
    exact host_neg
  have hmarkov : c * μ.real A ≤ ∫ ω in A, stoppedValue E τ ω ∂μ :=
    setIntegral_ge_of_const_le_real hA_meas (measure_ne_top μ A) hhit hstop_int.integrableOn
  have hmono : ∫ ω in A, stoppedValue E τ ω ∂μ ≤ ∫ ω, stoppedValue E τ ω ∂μ :=
    setIntegral_le_integral hstop_int (Filter.Eventually.of_forall hstop_nonneg)
  have htotal : c * μ.real A ≤ 1 :=
    hmarkov.trans (hmono.trans (host.trans hinit))
  rw [le_div_iff₀ hc]
  linarith

/-- Anytime-valid Type-I error bound at significance level `alpha = 1 / alphaDenom`. -/
theorem ville_anytime_valid_alpha_bound {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    [IsProbabilityMeasure μ] {ℱ : Filtration ℕ mΩ} {E : ℕ → Ω → ℝ}
    (hsuper : Supermartingale E ℱ μ) (hnonneg : ∀ k ω, 0 ≤ E k ω)
    (hinit : ∫ ω, E 0 ω ∂μ ≤ 1) (alphaDenom n : ℕ) (halpha : 0 < alphaDenom) :
    μ.real {ω | (alphaDenom : ℝ) ≤
      (Finset.range (n + 1)).sup' Finset.nonempty_range_add_one fun k => E k ω} ≤
      1 / (alphaDenom : ℝ) :=
  ville_anytime_valid_type_i_bound hsuper hnonneg hinit (by exact_mod_cast halpha) n

/-- Bridges the executable integer `stepEValue` floor directly into the real betting supermartingale:
    integer truncation can only reduce wealth, preserving Ville's inequality conservatively. -/
theorem discretized_e_process_dominated_by_continuous
    (scale initialWealth wealth lam : Nat) (diff : Int) (eReal : ℝ)
    (hscale : 0 < scale) (hinit : 0 < initialWealth)
    (hdom : (wealth : ℝ) / (initialWealth : ℝ) ≤ eReal)
    (hmult : 0 ≤ bettingMultiplierNumerator scale lam diff) :
    (stepEValue scale wealth lam diff : ℝ) / (initialWealth : ℝ) ≤
      eReal * (1 + ((lam : ℝ) / (scale : ℝ)) * ((diff : ℝ) / (scale : ℝ))) := by
  have hscaleR : (0 : ℝ) < (scale : ℝ) := by exact_mod_cast hscale
  have hinitR : (0 : ℝ) < (initialWealth : ℝ) := by exact_mod_cast hinit
  have hs2 : (0 : ℝ) < (scale : ℝ) * (scale : ℝ) := mul_pos hscaleR hscaleR
  have hcons := step_e_value_conservative scale wealth lam diff
  have hmax : max 0 (bettingMultiplierNumerator scale lam diff) =
      bettingMultiplierNumerator scale lam diff := max_eq_right hmult
  rw [hmax] at hcons
  have hconsR : (stepEValue scale wealth lam diff : ℝ) * ((scale : ℝ) * (scale : ℝ)) ≤
      (wealth : ℝ) * ((scale : ℝ) * (scale : ℝ) + (lam : ℝ) * (diff : ℝ)) := by
    have hcast : ((stepEValue scale wealth lam diff : Int) * ((scale : Int) * (scale : Int)) : ℝ) ≤
        ((wealth : Int) * bettingMultiplierNumerator scale lam diff : ℝ) := by
      exact_mod_cast hcons
    simpa [bettingMultiplierNumerator] using hcast
  have hfac_nonneg : 0 ≤ 1 + ((lam : ℝ) / (scale : ℝ)) * ((diff : ℝ) / (scale : ℝ)) := by
    have hnumR : (0 : ℝ) ≤ (scale : ℝ) * (scale : ℝ) + (lam : ℝ) * (diff : ℝ) := by
      have : (0 : ℝ) ≤ (bettingMultiplierNumerator scale lam diff : ℝ) := by exact_mod_cast hmult
      simpa [bettingMultiplierNumerator] using this
    have hdiv : 0 ≤ ((scale : ℝ) * (scale : ℝ) + (lam : ℝ) * (diff : ℝ)) / ((scale : ℝ) * (scale : ℝ)) :=
      div_nonneg hnumR (le_of_lt hs2)
    have heq : ((scale : ℝ) * (scale : ℝ) + (lam : ℝ) * (diff : ℝ)) / ((scale : ℝ) * (scale : ℝ)) =
        1 + ((lam : ℝ) / (scale : ℝ)) * ((diff : ℝ) / (scale : ℝ)) := by
      field_simp
    rwa [heq] at hdiv
  have hstep1 : (stepEValue scale wealth lam diff : ℝ) / (initialWealth : ℝ) ≤
      ((wealth : ℝ) / (initialWealth : ℝ)) *
        (1 + ((lam : ℝ) / (scale : ℝ)) * ((diff : ℝ) / (scale : ℝ))) := by
    have hdivS : (stepEValue scale wealth lam diff : ℝ) ≤
        (wealth : ℝ) * (1 + ((lam : ℝ) / (scale : ℝ)) * ((diff : ℝ) / (scale : ℝ))) := by
      have h1 : (stepEValue scale wealth lam diff : ℝ) ≤
          ((wealth : ℝ) * ((scale : ℝ) * (scale : ℝ) + (lam : ℝ) * (diff : ℝ))) /
            ((scale : ℝ) * (scale : ℝ)) := (le_div_iff₀ hs2).mpr hconsR
      have heq : ((wealth : ℝ) * ((scale : ℝ) * (scale : ℝ) + (lam : ℝ) * (diff : ℝ))) /
          ((scale : ℝ) * (scale : ℝ)) =
          (wealth : ℝ) * (1 + ((lam : ℝ) / (scale : ℝ)) * ((diff : ℝ) / (scale : ℝ))) := by
        field_simp
      rwa [heq] at h1
    have hdivW := div_le_div_of_nonneg_right hdivS (le_of_lt hinitR)
    simpa [mul_div_assoc, div_mul_eq_mul_div] using hdivW
  exact hstep1.trans (mul_le_mul_of_nonneg_right hdom hfac_nonneg)

/-- Convex mixtures of valid e-values remain valid e-values under arbitrary dependence across sleeves. -/
theorem e_value_convex_mixture_valid {Ω ι : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    {s : Finset ι} {w : ι → ℝ} {E : ι → Ω → ℝ}
    (hw_nonneg : ∀ i ∈ s, 0 ≤ w i) (hw_sum : ∑ i ∈ s, w i ≤ 1)
    (hE_int : ∀ i ∈ s, Integrable (E i) μ)
    (hE_valid : ∀ i ∈ s, ∫ ω, E i ω ∂μ ≤ 1) :
    ∫ ω, (∑ i ∈ s, w i * E i ω) ∂μ ≤ 1 := by
  have hint : ∀ i ∈ s, Integrable (fun ω => w i * E i ω) μ :=
    fun i hi => (hE_int i hi).const_mul (w i)
  rw [integral_finsetSum s hint]
  calc
    ∑ i ∈ s, ∫ ω, w i * E i ω ∂μ
      = ∑ i ∈ s, w i * ∫ ω, E i ω ∂μ := by
        apply Finset.sum_congr rfl
        intro i _
        exact integral_const_mul (w i) (E i)
    _ ≤ ∑ i ∈ s, w i * 1 := by
        apply Finset.sum_le_sum
        intro i hi
        exact mul_le_mul_of_nonneg_left (hE_valid i hi) (hw_nonneg i hi)
    _ = ∑ i ∈ s, w i := by simp
    _ ≤ 1 := hw_sum

/-- Core pointwise inequality of Wang–Ramdas e-BH under arbitrary dependence:
    if hypothesis `i` is selected among `R >= 1` discoveries with `E_i >= m / (alpha * R)`,
    then `I(selected) / max(1, R) <= (alpha / m) * E_i`. -/
theorem e_bh_fdr_pointwise_bound {m : ℕ} {alpha eVal : ℝ} {R : ℕ} {selected : Bool}
    (hm : 0 < m) (halpha : 0 < alpha) (he : 0 ≤ eVal)
    (hsel : selected = true → 0 < R ∧ (m : ℝ) / (alpha * (R : ℝ)) ≤ eVal) :
    (if selected then (1 : ℝ) / (max 1 R : ℕ) else 0) ≤ (alpha / (m : ℝ)) * eVal := by
  have hmR : (0 : ℝ) < (m : ℝ) := by exact_mod_cast hm
  cases selected with
  | false =>
    simp only [Bool.false_eq_true, ↓reduceIte]
    exact mul_nonneg (div_nonneg (le_of_lt halpha) (le_of_lt hmR)) he
  | true =>
    simp only [↓reduceIte]
    obtain ⟨hRpos, hthresh⟩ := hsel rfl
    have hmax : (max 1 R : ℕ) = R := Nat.max_eq_right hRpos
    rw [hmax]
    have hRR : (0 : ℝ) < (R : ℝ) := by exact_mod_cast hRpos
    have hprod : 0 < alpha * (R : ℝ) := mul_pos halpha hRR
    have h1 : (m : ℝ) ≤ eVal * (alpha * (R : ℝ)) := (div_le_iff₀ hprod).mp hthresh
    have h2 : (1 : ℝ) / (R : ℝ) ≤ (alpha / (m : ℝ)) * eVal := by
      rw [div_mul_eq_mul_div, div_le_div_iff₀ hRR hmR]
      nlinarith
    exact h2

/-- **Wang–Ramdas e-BH False Discovery Rate Control under arbitrary dependence**:
    For `m` candidate strategies where true nulls `H0 ⊆ Fin m` have valid e-values (`E[E_i] <= 1`),
    the expected False Discovery Proportion satisfies `FDR <= alpha * |H0| / m <= alpha`. -/
theorem e_bh_fdr_control {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    {m : ℕ} (hm : 0 < m) {alpha : ℝ} (halpha : 0 < alpha)
    {H0 : Finset (Fin m)} {E : Fin m → Ω → ℝ}
    {R : Ω → ℕ} {selected : Fin m → Ω → Bool}
    (hE_nonneg : ∀ i ∈ H0, ∀ ω, 0 ≤ E i ω)
    (hE_int : ∀ i ∈ H0, Integrable (E i) μ)
    (hE_valid : ∀ i ∈ H0, ∫ ω, E i ω ∂μ ≤ 1)
    (hfdp_int : Integrable (fun ω => ∑ i ∈ H0, if selected i ω then (1 : ℝ) / (max 1 (R ω) : ℕ) else 0) μ)
    (hebh : ∀ i ∈ H0, ∀ ω, selected i ω = true → 0 < R ω ∧ (m : ℝ) / (alpha * (R ω : ℝ)) ≤ E i ω) :
    ∫ ω, (∑ i ∈ H0, if selected i ω then (1 : ℝ) / (max 1 (R ω) : ℕ) else 0) ∂μ ≤ alpha := by
  have hmR : (0 : ℝ) < (m : ℝ) := by exact_mod_cast hm
  have hrhs_int : Integrable (fun ω => ∑ i ∈ H0, (alpha / (m : ℝ)) * E i ω) μ :=
    integrable_finsetSum H0 fun i hi => (hE_int i hi).const_mul (alpha / (m : ℝ))
  have hpt : ∀ ω, (∑ i ∈ H0, if selected i ω then (1 : ℝ) / (max 1 (R ω) : ℕ) else 0) ≤
      ∑ i ∈ H0, (alpha / (m : ℝ)) * E i ω := by
    intro ω
    apply Finset.sum_le_sum
    intro i hi
    exact e_bh_fdr_pointwise_bound hm halpha (hE_nonneg i hi ω) (hebh i hi ω)
  calc
    ∫ ω, (∑ i ∈ H0, if selected i ω then (1 : ℝ) / (max 1 (R ω) : ℕ) else 0) ∂μ
      ≤ ∫ ω, (∑ i ∈ H0, (alpha / (m : ℝ)) * E i ω) ∂μ :=
        integral_mono hfdp_int hrhs_int hpt
    _ = ∑ i ∈ H0, ∫ ω, (alpha / (m : ℝ)) * E i ω ∂μ :=
        integral_finsetSum H0 fun i hi => (hE_int i hi).const_mul (alpha / (m : ℝ))
    _ = ∑ i ∈ H0, (alpha / (m : ℝ)) * ∫ ω, E i ω ∂μ := by
        apply Finset.sum_congr rfl
        intro i _
        exact integral_const_mul (alpha / (m : ℝ)) (E i)
    _ ≤ ∑ _i ∈ H0, (alpha / (m : ℝ)) * 1 := by
        apply Finset.sum_le_sum
        intro i hi
        exact mul_le_mul_of_nonneg_left (hE_valid i hi) (div_nonneg (le_of_lt halpha) (le_of_lt hmR))
    _ = ((H0.card : ℝ) / (m : ℝ)) * alpha := by
        simp only [mul_one, Finset.sum_const, nsmul_eq_mul]
        ring
    _ ≤ 1 * alpha := by
        have hcard : (H0.card : ℝ) ≤ (m : ℝ) := by
          have hc : H0.card ≤ Fintype.card (Fin m) := Finset.card_le_univ H0
          simpa using (Nat.cast_le (α := ℝ)).mpr hc
        have hfrac : (H0.card : ℝ) / (m : ℝ) ≤ 1 := (div_le_one hmR).mpr hcard
        exact mul_le_mul_of_nonneg_right hfrac (le_of_lt halpha)
    _ = alpha := one_mul alpha

/-- **Global-Filtration Stopped E-Value Validity**:
    For any nonnegative supermartingale `E` adapted to the global filtration `ℱ` with `E[E 0] <= 1`,
    stopping at ANY bounded `ℱ`-stopping time `τ` (such as first qualification `t ∧ τ_i`) preserves
    `E[E_τ] <= 1`. This proves stopped e-values (unlike raw retrospective peaks `sup_{s <= t} E_s`)
    are valid inputs to `e_bh_fdr_control`. -/
theorem stopped_supermartingale_valid_e_value {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    [IsProbabilityMeasure μ] {ℱ : Filtration ℕ mΩ} {E : ℕ → Ω → ℝ} {τ : Ω → WithTop ℕ}
    (hsuper : Supermartingale E ℱ μ) (hinit : ∫ ω, E 0 ω ∂μ ≤ 1)
    (hτ : IsStoppingTime ℱ τ) {N : ℕ} (hbdd : ∀ ω, τ ω ≤ N) :
    ∫ ω, stoppedValue E τ ω ∂μ ≤ 1 := by
  have host_neg :
      ∫ ω, stoppedValue (-E) (fun _ => (0 : WithTop ℕ)) ω ∂μ ≤
        ∫ ω, stoppedValue (-E) τ ω ∂μ :=
    hsuper.neg.expected_stoppedValue_mono (isStoppingTime_const ℱ 0) hτ (fun _ => bot_le) hbdd
  have h0 : stoppedValue (-E) (fun _ => (0 : WithTop ℕ)) = -(E 0) := by
    funext ω; simp [stoppedValue]
  have hstop : stoppedValue (-E) τ = -stoppedValue E τ := by
    funext ω; simp [stoppedValue]
  rw [h0, hstop] at host_neg
  simp only [Pi.neg_apply, integral_neg, neg_le_neg_iff] at host_neg
  exact host_neg.trans hinit

/-- **First-Selection Witness Cumulative e-BH FDR Control**:
    For a fixed registered family of size `m`, if each strategy freezes its globally stopped e-value
    `E_i(τ_i)` at first qualification and the cumulative union discovery count satisfies `U >= R_τ_i >= 1`
    whenever `i` enters the union, then the cumulative False Discovery Rate stays `<= alpha`. -/
theorem first_selection_witness_fdr {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    {m : ℕ} (hm : 0 < m) {alpha : ℝ} (halpha : 0 < alpha)
    {H0 : Finset (Fin m)} {E_stop : Fin m → Ω → ℝ}
    {U : Ω → ℕ} {R_at_first : Fin m → Ω → ℕ} {inUnion : Fin m → Ω → Bool}
    (hE_nonneg : ∀ i ∈ H0, ∀ ω, 0 ≤ E_stop i ω)
    (hE_int : ∀ i ∈ H0, Integrable (E_stop i) μ)
    (hE_valid : ∀ i ∈ H0, ∫ ω, E_stop i ω ∂μ ≤ 1)
    (hfdp_int : Integrable (fun ω => ∑ i ∈ H0, if inUnion i ω then (1 : ℝ) / (max 1 (U ω) : ℕ) else 0) μ)
    (hfirst : ∀ i ∈ H0, ∀ ω, inUnion i ω = true →
      0 < R_at_first i ω ∧ R_at_first i ω ≤ U ω ∧ (m : ℝ) / (alpha * (R_at_first i ω : ℝ)) ≤ E_stop i ω) :
    ∫ ω, (∑ i ∈ H0, if inUnion i ω then (1 : ℝ) / (max 1 (U ω) : ℕ) else 0) ∂μ ≤ alpha := by
  refine e_bh_fdr_control hm halpha hE_nonneg hE_int hE_valid hfdp_int ?_
  intro i hi ω hin
  obtain ⟨hRpos, hRleU, hthresh⟩ := hfirst i hi ω hin
  refine ⟨Nat.lt_of_lt_of_le hRpos hRleU, ?_⟩
  have h1 : (m : ℝ) / (alpha * (U ω : ℝ)) ≤ (m : ℝ) / (alpha * (R_at_first i ω : ℝ)) := by
    apply div_le_div_of_nonneg_left (by positivity)
    · exact mul_pos halpha (by exact_mod_cast hRpos)
    · exact mul_le_mul_of_nonneg_left (by exact_mod_cast hRleU) (le_of_lt halpha)
  exact h1.trans hthresh

/-- **Recursive Cohort Alpha-Budget FDR Inequality**:
    Across discovery generations `g ∈ G` with false/total discovery counts `V_g, R_g` and per-cohort
    budgets `alpha_g` summing to at most `alpha`, cumulative FDP is bounded pointwise by the sum of
    per-cohort FDPs, so cumulative FDR is bounded by `alpha`. -/
theorem cohort_cumulative_fdp_le_sum {ι : Type*} (G : Finset ι) (V R : ι → ℕ) :
    (∑ g ∈ G, (V g : ℝ)) / (max 1 (∑ g ∈ G, R g) : ℕ) ≤
      ∑ g ∈ G, (V g : ℝ) / (max 1 (R g) : ℕ) := by
  rw [Finset.sum_div]
  apply Finset.sum_le_sum
  intro g hg
  have hle : R g ≤ ∑ j ∈ G, R j := Finset.single_le_sum (f := R) (fun _ _ => Nat.zero_le _) hg
  have hmax : max 1 (R g) ≤ max 1 (∑ j ∈ G, R j) := max_le_max_left 1 hle
  have hpos : (0 : ℝ) < (max 1 (R g) : ℕ) := by exact_mod_cast (Nat.lt_of_lt_of_le Nat.zero_lt_one (Nat.le_max_left 1 (R g)))
  exact div_le_div_of_nonneg_left (by positivity) hpos (by exact_mod_cast hmax)

/-- Rational Catoni-style e-factor for heavy-tailed distributions without a hard return support bound. -/
noncomputable def catoniRational (z : ℝ) : ℝ :=
  if 0 ≤ z then 1 + z + z ^ 2 / 2 else (1 - z + z ^ 2 / 2)⁻¹

theorem catoni_rational_pos (z : ℝ) : 0 < catoniRational z := by
  unfold catoniRational
  split_ifs with h
  · nlinarith [sq_nonneg z]
  · have hpos : 0 < 1 - z + z ^ 2 / 2 := by nlinarith [sq_nonneg (z - 1)]
    exact inv_pos.mpr hpos

theorem catoni_rational_le_quadratic (z : ℝ) : catoniRational z ≤ 1 + z + z ^ 2 / 2 := by
  unfold catoniRational
  split_ifs with h
  · exact le_rfl
  · have hpos : 0 < 1 - z + z ^ 2 / 2 := by nlinarith [sq_nonneg (z - 1)]
    rw [inv_le_iff_one_le_mul₀' hpos]
    have hid : (1 - z + z ^ 2 / 2) * (1 + z + z ^ 2 / 2) = 1 + z ^ 4 / 4 := by ring
    rw [hid]
    have h4 : 0 ≤ z ^ 4 / 4 := by positivity
    linarith

/-- **Heavy-Tail Rational Catoni E-Factor Supermartingale Step**:
    Under an explicit predictable conditional second-moment bound `E[X^2 | ℱ_i] <= v` and raw mean
    null `E[X | ℱ_i] <= 0`, `L = catoniRational(b * X) / (1 + b^2 * v / 2)` is strictly positive
    and satisfies `E[L | ℱ_i] <= 1` a.s., removing the hard return-support requirement. -/
theorem catoni_rational_factor_condExp_le {Ω : Type*} {mΩ : MeasurableSpace Ω} {μ : Measure Ω}
    [IsProbabilityMeasure μ] {ℱ : Filtration ℕ mΩ} {i : ℕ}
    {b v X : Ω → ℝ}
    (hb_meas : StronglyMeasurable[ℱ i] b) (hv_meas : StronglyMeasurable[ℱ i] v)
    (hb_nonneg : ∀ ω, 0 ≤ b ω) (hv_nonneg : ∀ ω, 0 ≤ v ω)
    (hX_int : Integrable X μ) (hX2_int : Integrable (fun ω => X ω ^ 2) μ)
    (hL_int : Integrable (fun ω => catoniRational (b ω * X ω) / (1 + b ω ^ 2 * v ω / 2)) μ)
    (hquad_int : Integrable (fun ω => (1 + b ω * X ω + (b ω * X ω) ^ 2 / 2) / (1 + b ω ^ 2 * v ω / 2)) μ)
    (hbX_int : Integrable (fun ω => b ω * X ω) μ)
    (hb2X2_int : Integrable (fun ω => b ω ^ 2 * X ω ^ 2) μ)
    (hnull : μ[X | ℱ i] ≤ᵐ[μ] 0)
    (hmom : μ[fun ω => X ω ^ 2 | ℱ i] ≤ᵐ[μ] v) :
    μ[fun ω => catoniRational (b ω * X ω) / (1 + b ω ^ 2 * v ω / 2) | ℱ i] ≤ᵐ[μ]
      fun _ => (1 : ℝ) := by
  let denom : Ω → ℝ := fun ω => 1 + b ω ^ 2 * v ω / 2
  have hdenom_pos : ∀ ω, 0 < denom ω := fun ω => by
    have : 0 ≤ b ω ^ 2 * v ω / 2 := by
      exact div_nonneg (mul_nonneg (sq_nonneg _) (hv_nonneg ω)) (by norm_num)
    dsimp only [denom]; linarith
  have hdenom_meas : StronglyMeasurable[ℱ i] denom := by
    have h1 : StronglyMeasurable[ℱ i] (fun _ : Ω => (1 : ℝ)) := stronglyMeasurable_const
    have h2 : StronglyMeasurable[ℱ i] (fun ω => b ω ^ 2 * v ω / 2) :=
      ((hb_meas.pow 2).mul hv_meas).div stronglyMeasurable_const
    exact h1.add h2
  have hpt : (fun ω => catoniRational (b ω * X ω) / denom ω) ≤ᵐ[μ]
      fun ω => (1 + b ω * X ω + (b ω * X ω) ^ 2 / 2) / denom ω := by
    filter_upwards with ω
    exact div_le_div_of_nonneg_right (catoni_rational_le_quadratic _) (le_of_lt (hdenom_pos ω))
  have hmono := condExp_mono (m := ℱ i) hL_int hquad_int hpt
  have hinv_meas : StronglyMeasurable[ℱ i] (fun ω => (denom ω)⁻¹) :=
    hdenom_meas.measurable.inv.stronglyMeasurable
  have hnum_int : Integrable (fun ω => 1 + b ω * X ω + (b ω * X ω) ^ 2 / 2) μ := by
    have hc : Integrable (fun _ : Ω => (1 : ℝ)) μ := integrable_const 1
    have hsq : Integrable (fun ω => (b ω * X ω) ^ 2 / 2) μ := by
      have : (fun ω => (b ω * X ω) ^ 2 / 2) = fun ω => (b ω ^ 2 * X ω ^ 2) / 2 := by
        funext ω; ring
      rw [this]
      exact hb2X2_int.div_const 2
    exact (hc.add hbX_int).add hsq
  have hrew : (fun ω => (1 + b ω * X ω + (b ω * X ω) ^ 2 / 2) / denom ω) =
      (fun ω => (denom ω)⁻¹) * (fun ω => 1 + b ω * X ω + (b ω * X ω) ^ 2 / 2) := by
    funext ω; simp only [Pi.mul_apply, div_eq_inv_mul]
  have hpull : μ[(fun ω => (1 + b ω * X ω + (b ω * X ω) ^ 2 / 2) / denom ω) | ℱ i] =ᵐ[μ]
      (fun ω => (denom ω)⁻¹) * μ[fun ω => 1 + b ω * X ω + (b ω * X ω) ^ 2 / 2 | ℱ i] := by
    rw [hrew]
    exact condExp_mul_of_stronglyMeasurable_left hinv_meas (hrew ▸ hquad_int) hnum_int
  have hlin1 : μ[fun ω => 1 + b ω * X ω + (b ω * X ω) ^ 2 / 2 | ℱ i] =ᵐ[μ]
      μ[fun ω => 1 + b ω * X ω | ℱ i] + μ[fun ω => (b ω * X ω) ^ 2 / 2 | ℱ i] := by
    have hsq : Integrable (fun ω => (b ω * X ω) ^ 2 / 2) μ := by
      have : (fun ω => (b ω * X ω) ^ 2 / 2) = fun ω => (b ω ^ 2 * X ω ^ 2) / 2 := by
        funext ω; ring
      rw [this]
      exact hb2X2_int.div_const 2
    exact condExp_add ((integrable_const (1 : ℝ)).add hbX_int) hsq (ℱ i)
  have hlin2 : μ[fun ω => 1 + b ω * X ω | ℱ i] =ᵐ[μ]
      (fun _ => (1 : ℝ)) + μ[fun ω => b ω * X ω | ℱ i] := by
    have h := condExp_add (integrable_const (1 : ℝ)) hbX_int (ℱ i)
    rwa [condExp_const (ℱ.le i) (1 : ℝ)] at h
  have hpull_bX : μ[fun ω => b ω * X ω | ℱ i] =ᵐ[μ] b * μ[X | ℱ i] :=
    condExp_mul_of_stronglyMeasurable_left hb_meas hbX_int hX_int
  have hpull_b2X2 : μ[fun ω => (b ω * X ω) ^ 2 / 2 | ℱ i] =ᵐ[μ]
      (fun ω => b ω ^ 2 / 2) * μ[fun ω => X ω ^ 2 | ℱ i] := by
    have heq : (fun ω => (b ω * X ω) ^ 2 / 2) = (fun ω => b ω ^ 2 / 2) * (fun ω => X ω ^ 2) := by
      funext ω; simp only [Pi.mul_apply]; ring
    have hint : Integrable ((fun ω => b ω ^ 2 / 2) * (fun ω => X ω ^ 2)) μ := by
      have : ((fun ω => b ω ^ 2 / 2) * (fun ω => X ω ^ 2)) = fun ω => (b ω ^ 2 * X ω ^ 2) / 2 := by
        funext ω; simp only [Pi.mul_apply]; ring
      rw [this]
      exact hb2X2_int.div_const 2
    rw [heq]
    exact condExp_mul_of_stronglyMeasurable_left ((hb_meas.pow 2).div stronglyMeasurable_const) hint hX2_int
  filter_upwards [hmono, hpull, hlin1, hlin2, hpull_bX, hpull_b2X2, hnull, hmom]
    with ω h1 h2 h3 h4 h5 h6 h7 h8
  have hval : μ[fun ω => (1 + b ω * X ω + (b ω * X ω) ^ 2 / 2) / denom ω | ℱ i] ω =
      (denom ω)⁻¹ * (1 + b ω * μ[X | ℱ i] ω + (b ω ^ 2 / 2) * μ[fun ω => X ω ^ 2 | ℱ i] ω) := by
    rw [h2, Pi.mul_apply, h3, Pi.add_apply, h4, Pi.add_apply, h5, Pi.mul_apply, h6, Pi.mul_apply]
  have hnum_le : 1 + b ω * μ[X | ℱ i] ω + (b ω ^ 2 / 2) * μ[fun ω => X ω ^ 2 | ℱ i] ω ≤ denom ω := by
    have ht1 : b ω * μ[X | ℱ i] ω ≤ 0 := mul_nonpos_of_nonneg_of_nonpos (hb_nonneg ω) h7
    have ht2 : (b ω ^ 2 / 2) * μ[fun ω => X ω ^ 2 | ℱ i] ω ≤ (b ω ^ 2 / 2) * v ω :=
      mul_le_mul_of_nonneg_left h8 (by positivity)
    dsimp only [denom]
    linarith
  have hdiv_le : (denom ω)⁻¹ * (1 + b ω * μ[X | ℱ i] ω + (b ω ^ 2 / 2) * μ[fun ω => X ω ^ 2 | ℱ i] ω) ≤ 1 := by
    have hd := hdenom_pos ω
    have hmul := mul_le_mul_of_nonneg_left hnum_le (inv_nonneg.mpr (le_of_lt hd))
    rwa [inv_mul_cancel₀ (ne_of_gt hd)] at hmul
  exact h1.trans (hval ▸ hdiv_le)

/-- **Certified Log-Growth Quadratic Lower Bound**:
    For every net leveraged step return `x` with `|x| <= b < 1`,
    `x - x^2 / 2 - |x|^3 / (3 * (1 - b)) <= log(1 + x)`,
    connecting quadratic Kelly optimization directly to true multiplicative log-wealth growth. -/
theorem log_one_plus_quadratic_lower_bound {b x : ℝ} (hb0 : 0 ≤ b) (hb1 : b < 1) (hx : |x| ≤ b) :
    x - x ^ 2 / 2 - |x| ^ 3 / (3 * (1 - b)) ≤ Real.log (1 + x) := by
  have h1mb : 0 < 1 - b := by linarith
  have hderiv_poly_pos : ∀ t : ℝ,
      HasDerivAt (fun u : ℝ => u - u ^ 2 / 2 - u ^ 3 / (3 * (1 - b)))
        (1 - t - t ^ 2 / (1 - b)) t := by
    intro t
    have ha : HasDerivAt (fun u : ℝ => u ^ 2 / 2) t t := by
      convert (hasDerivAt_pow 2 t).div_const 2 using 1
      norm_num
    have hb' : HasDerivAt (fun u : ℝ => u ^ 3 / (3 * (1 - b))) (t ^ 2 / (1 - b)) t := by
      convert (hasDerivAt_pow 3 t).div_const (3 * (1 - b)) using 1
      field_simp [ne_of_gt h1mb]
      norm_num
      ring
    exact ((hasDerivAt_id t).sub ha).sub hb'
  have hderiv_poly_neg : ∀ t : ℝ,
      HasDerivAt (fun s : ℝ => -s - s ^ 2 / 2 - s ^ 3 / (3 * (1 - b)))
        (-1 - t - t ^ 2 / (1 - b)) t := by
    intro t
    have ha : HasDerivAt (fun s : ℝ => s ^ 2 / 2) t t := by
      convert (hasDerivAt_pow 2 t).div_const 2 using 1
      norm_num
    have hb' : HasDerivAt (fun s : ℝ => s ^ 3 / (3 * (1 - b))) (t ^ 2 / (1 - b)) t := by
      convert (hasDerivAt_pow 3 t).div_const (3 * (1 - b)) using 1
      field_simp [ne_of_gt h1mb]
      norm_num
      ring
    exact (((hasDerivAt_id t).neg).sub ha).sub hb'
  rcases le_or_gt 0 x with hx0 | hx0
  · rw [abs_of_nonneg hx0]
    let f : ℝ → ℝ := fun t => Real.log (1 + t) - (t - t ^ 2 / 2 - t ^ 3 / (3 * (1 - b)))
    have hf_deriv : ∀ t ∈ Set.Ioo 0 b, HasDerivAt f ((1 + t)⁻¹ - (1 - t - t ^ 2 / (1 - b))) t := by
      intro t ht
      have hpos : 0 < 1 + t := by linarith [ht.1]
      have h1 : HasDerivAt (fun u : ℝ => Real.log (1 + u)) ((1 + t)⁻¹) t := by
        have hlin : HasDerivAt (fun u : ℝ => 1 + u) 1 t := (hasDerivAt_id t).const_add 1
        simpa using hlin.log (ne_of_gt hpos)
      exact h1.sub (hderiv_poly_pos t)
    have hmono : MonotoneOn f (Set.Icc 0 b) := by
      apply monotoneOn_of_deriv_nonneg (convex_Icc 0 b)
      · intro t ht
        have hpos : 0 < 1 + t := by linarith [ht.1]
        exact ((Real.continuousAt_log (ne_of_gt hpos)).comp (continuousAt_const.add continuousAt_id)).sub
          (by fun_prop) |>.continuousWithinAt
      · intro t ht
        rw [interior_Icc] at ht
        exact (hf_deriv t ht).differentiableAt.differentiableWithinAt
      · intro t ht
        rw [interior_Icc] at ht
        have hpos : 0 < 1 + t := by linarith [ht.1]
        rw [(hf_deriv t ht).deriv]
        have hid : (1 + t)⁻¹ - (1 - t - t ^ 2 / (1 - b)) = t ^ 2 / (1 + t) + t ^ 2 / (1 - b) := by
          field_simp [ne_of_gt hpos, ne_of_gt h1mb]
          ring
        rw [hid]
        positivity
    have hxb : x ≤ b := by rwa [abs_of_nonneg hx0] at hx
    have hge := hmono ⟨le_rfl, hb0⟩ ⟨hx0, hxb⟩ hx0
    have hf0 : f 0 = 0 := by simp [f]
    dsimp only [f] at hge hf0
    linarith
  · have hu0 : 0 ≤ -x := by linarith
    have hub : -x ≤ b := by rwa [abs_of_neg hx0] at hx
    rw [abs_of_neg hx0]
    let g : ℝ → ℝ := fun t => Real.log (1 - t) - (-t - t ^ 2 / 2 - t ^ 3 / (3 * (1 - b)))
    have hg_deriv : ∀ t ∈ Set.Ioo 0 b, HasDerivAt g (-(1 - t)⁻¹ - (-1 - t - t ^ 2 / (1 - b))) t := by
      intro t ht
      have hpos : 0 < 1 - t := by linarith [ht.2]
      have h1 : HasDerivAt (fun s : ℝ => Real.log (1 - s)) (-(1 - t)⁻¹) t := by
        have hlin : HasDerivAt (fun s : ℝ => 1 - s) (-1) t := (hasDerivAt_id t).const_sub 1
        have hlog := hlin.log (ne_of_gt hpos)
        convert hlog using 1
        ring
      exact h1.sub (hderiv_poly_neg t)
    have hmono : MonotoneOn g (Set.Icc 0 b) := by
      apply monotoneOn_of_deriv_nonneg (convex_Icc 0 b)
      · intro t ht
        have hpos : 0 < 1 - t := by linarith [ht.2]
        exact ((Real.continuousAt_log (ne_of_gt hpos)).comp (continuousAt_const.sub continuousAt_id)).sub
          (by fun_prop) |>.continuousWithinAt
      · intro t ht
        rw [interior_Icc] at ht
        exact (hg_deriv t ht).differentiableAt.differentiableWithinAt
      · intro t ht
        rw [interior_Icc] at ht
        have hpos : 0 < 1 - t := by linarith [ht.2]
        rw [(hg_deriv t ht).deriv]
        have hid : -(1 - t)⁻¹ - (-1 - t - t ^ 2 / (1 - b)) =
            t ^ 2 * (b - t) / ((1 - t) * (1 - b)) := by
          field_simp [ne_of_gt hpos, ne_of_gt h1mb]
          ring
        rw [hid]
        have hbt : 0 ≤ b - t := by linarith [ht.2]
        positivity
    have hge := hmono ⟨le_rfl, hb0⟩ ⟨hu0, hub⟩ hu0
    have hg0 : g 0 = 0 := by simp [g]
    dsimp only [g] at hge hg0
    have hxrew : 1 - -x = 1 + x := by ring
    have hsqrew : (-x) ^ 2 = x ^ 2 := by ring
    rw [hxrew, hsqrew] at hge
    linarith

end Bayn
