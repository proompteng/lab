import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

interface SeededResearchExperiment {
  readonly experiment_id: string
  readonly experiment_date: string
  readonly hypothesis: string
  readonly universe: readonly string[]
  readonly compute_target: string
  readonly dev_cpcv_pbo: number | null
  readonly dev_dsr: number | null
  readonly corr_vs_b0: number | null
  readonly corr_vs_macro_v3: number | null
  readonly verdict: 'PROMOTED' | 'NO_PROMOTION' | 'RUNNING'
  readonly holdout_cost_surface: Readonly<Record<string, unknown>>
  readonly artifact_s3_uri: string | null
  readonly artifact_sha256: string
  readonly git_commit: string
  readonly notes: string | null
}

// Historical ALPHA-5A..ALPHA-16 experiment facts backfilled from services/bayn/research/experiments/ledger.jsonl
// so multi-agent research queries Postgres + Auto Ontology instead of contending on a Git text file.
const seededResearchExperiments: readonly SeededResearchExperiment[] = [
  {
    experiment_id: 'ALPHA-5A',
    experiment_date: '2026-11-27',
    hypothesis:
      'Macro V3 coordinated low-turnover cash F4+O1 portfolio with variance-overlap discounting, 7% target vol, and 12% drift band.',
    universe: ['SPY', 'GLD', 'IEF', 'DBC', 'UUP', 'SHY', 'QQQ', 'TLT', 'HYG', 'LQD'],
    compute_target: 'galactic-cpu',
    dev_cpcv_pbo: null,
    dev_dsr: null,
    corr_vs_b0: null,
    corr_vs_macro_v3: 1,
    verdict: 'PROMOTED',
    holdout_cost_surface: {
      '10bp': {
        abs_b0_corr_cap: 0.15,
        cagr_floor: 0.0691,
        max_drawdown_cap: 0.12,
        one_way_turnover_cap: 2,
        sharpe_floor: 1.165,
      },
      '5bp': {
        abs_b0_corr_cap: 0.15,
        cagr_floor: 0.0685,
        max_drawdown_cap: 0.12,
        one_way_turnover_cap: 2,
        sharpe_floor: 1.175,
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: 'a9986a67d95d546b62b6d63f6000d2993386070444a204968a69349d074d0145',
    git_commit: '52c89aed93192d3d7a38c734be955bfd6eff23d2',
    notes:
      'Seeded historical promotion from services/bayn/tools/research-macro-portfolio-v3.ts and walk-forward-v3.ts. dev_cpcv_pbo, dev_dsr, and exact corr_vs_b0 are null because only walk-forward promotion gate bounds (|corr_vs_b0| < 0.15, CAGR/Sharpe floors) are committed in source.',
  },
  {
    experiment_id: 'ALPHA-5B',
    experiment_date: '2026-11-27',
    hypothesis:
      'Stepped PASSIVE_NBBO depth-weighted microprice entry/exit execution with spread-blowout guard, minimum dwell, and pre-deadline marketable escalation.',
    universe: ['QQQ', 'SMH'],
    compute_target: 'galactic-cpu',
    dev_cpcv_pbo: null,
    dev_dsr: null,
    corr_vs_b0: null,
    corr_vs_macro_v3: null,
    verdict: 'PROMOTED',
    holdout_cost_surface: {
      nbbo_replay: {
        matched_fill_savings_bp: 4.67,
        opportunity_fill_rate: 0.6,
        terminal_cancel_rate_after: 0.4,
        terminal_cancel_rate_before: 0.643,
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: '909bb12fa57d34ef13b69dc20342f5feb8f75f3772bbeb2cb30a3f25f657c995',
    git_commit: '52c89aed93192d3d7a38c734be955bfd6eff23d2',
    notes:
      'Seeded historical promotion from services/bayn/src/strategy/execution-model/passive-entry.ts and docs/bayn/etf-noise-area-activation.md (deterministic 5-opportunity NBBO replay; dev CPCV/DSR and return correlations N/A).',
  },
  {
    experiment_id: 'ALPHA-6',
    experiment_date: '2026-11-27',
    hypothesis:
      'Orthogonal ETF Pillar 3 (Wave 10D): 34 preregistered credit rotation, non-equity TSMOM, and sector-reversal trials against F4 and B0.',
    universe: [
      'SPY',
      'SHY',
      'IEF',
      'TLT',
      'TIP',
      'HYG',
      'LQD',
      'GLD',
      'DBC',
      'XLK',
      'XLF',
      'XLE',
      'XLI',
      'XLV',
      'XLP',
      'XLY',
      'XLU',
      'XLB',
      'XLRE',
      'XLC',
    ],
    compute_target: 'galactic-cpu',
    dev_cpcv_pbo: null,
    dev_dsr: null,
    corr_vs_b0: 0.0764,
    corr_vs_macro_v3: null,
    verdict: 'NO_PROMOTION',
    holdout_cost_surface: {
      '10bp': {
        b_long_21_holdout_corr_vs_b0: 0.0764,
        b_long_21_holdout_corr_vs_f4: 0.6465,
        b_long_21_holdout_dsr: 0.77207,
        b_long_21_holdout_excess_pp: 19.8,
        b_long_21_holdout_sharpe: 1.626,
        c_rev_21_holdout_ex_top10_pp: -9.87,
      },
      '2bp': {
        b_long_21_holdout_corr_vs_b0: 0.0694,
        b_long_21_holdout_corr_vs_f4: 0.6474,
        b_long_21_holdout_dsr: 0.80876,
        b_long_21_holdout_excess_pp: 20.99,
        b_long_21_holdout_sharpe: 1.68,
        c_rev_21_holdout_ex_top10_pp: -7.82,
      },
      '5bp': {
        b_long_21_holdout_corr_vs_b0: 0.0722,
        b_long_21_holdout_corr_vs_f4: 0.6471,
        b_long_21_holdout_dsr: 0.79615,
        b_long_21_holdout_excess_pp: 20.54,
        b_long_21_holdout_sharpe: 1.66,
        c_rev_21_holdout_ex_top10_pp: -8.59,
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: '8d87db056dcd0562db91e36da8a88a7e4caecda70fc459d160f9ad779767e2c4',
    git_commit: '5f603389b87e56f5a41aea87a7e24f1a336fea7d',
    notes:
      'NO_PROMOTION (docs/bayn/evidence/2026-11-27-10yr-orthogonal-pillar3/README.md): 0/5 frozen finalists cleared 0.95 Holdout DSR or paired F4 lift. dev_cpcv_pbo, dev_dsr, and corr_vs_macro_v3 are null (not computed in Wave 10D); B/long/21 10bp Holdout DSR=0.77207, Holdout corr_vs_f4=+0.6465 (Full +0.5327), Holdout corr_vs_b0=+0.0764 (Full +0.0322).',
  },
  {
    experiment_id: 'ALPHA-7',
    experiment_date: '2026-11-27',
    hypothesis:
      '10-year SP100 clean cross-sectional factors (Wave 4I): 85 candidates (445 cumulative DSR trials) across 52w-high, quality trend, BAB, and neutral books.',
    universe: ['SP100_137_EQUITIES', '27_ETFS'],
    compute_target: 'galactic-cpu',
    dev_cpcv_pbo: null,
    dev_dsr: null,
    corr_vs_b0: null,
    corr_vs_macro_v3: null,
    verdict: 'NO_PROMOTION',
    holdout_cost_surface: {
      '10bp': {
        equity_vs_etf_sleeve_holdout_corr: 0.4675,
        etf_trend_holdout_dsr: 0.094,
        etf_trend_holdout_excess_usd: 16363,
        quality_plus_etf_holdout_dsr: 0.078,
        quality_plus_etf_holdout_excess_usd: 13777,
        quality_plus_etf_holdout_sharpe: 0.598,
      },
      '20bp': {
        etf_trend_holdout_excess_usd: 16071,
        quality_plus_etf_holdout_excess_usd: 13214,
      },
      '2bp': {
        etf_trend_holdout_excess_usd: 16595,
        quality_plus_etf_holdout_excess_usd: 14227,
      },
      '5bp': {
        etf_trend_holdout_excess_usd: 16508,
        quality_plus_etf_holdout_excess_usd: 14058,
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: '9d51410ef0d563e315fc6fcace8836a4adc6ffc63a5d529cf2bebe82a0e1847d',
    git_commit: '87cc50131822672c547efa3016fffc7b65436c14',
    notes:
      'NO_PROMOTION (docs/bayn/evidence/2026-11-27-10yr-sp100-clean-factors/README.md): 0/85 cleared dev vetoes; dollar/sector-neutral books lost vs SHY; Quality+25% ETF turned negative ex-top-10 days. dev_cpcv_pbo, dev_dsr, corr_vs_b0, and corr_vs_macro_v3 are null (not measured in Wave 4I); 10bp Holdout quality_plus_etf_dsr=0.078, etf_trend_dsr=0.094, and equity-vs-ETF sleeve SHY-excess corr=0.7613 (Train) / 0.4961 (Val) / 0.4675 (Holdout).',
  },
  {
    experiment_id: 'ALPHA-8',
    experiment_date: '2026-11-27',
    hypothesis:
      'Calendar-event overnight H4 (Wave 18C), next-open RSI2 ETF pullback (Wave 19R), and intraday VWAP/volatility regimes (Wave 19S).',
    universe: ['SPY', 'QQQ', 'IWM', 'SMH', 'XLK', 'XLF', 'XLE', 'XLI'],
    compute_target: 'galactic-cpu',
    dev_cpcv_pbo: null,
    dev_dsr: null,
    corr_vs_b0: -0.013,
    corr_vs_macro_v3: null,
    verdict: 'NO_PROMOTION',
    holdout_cost_surface: {
      '0bp': {
        h4_full_cagr: 0.0326,
        h4_full_sharpe: 0.96,
        h4_holdout_dsr: 0.41453,
        h4_holdout_return: 0.0951,
        h4_holdout_sharpe: 0.698,
      },
      '10bp': {
        h4_full_cagr: -0.0276,
        h4_full_sharpe: -0.808,
        h4_holdout_corr_vs_b0: -0.013,
        h4_holdout_corr_vs_f4: 0.339,
        h4_holdout_corr_vs_o1: 0.305,
        h4_holdout_dsr: 0.00039,
        h4_holdout_return: -0.0858,
        h4_holdout_sharpe: -0.643,
      },
      '2bp': {
        h4_full_cagr: 0.0203,
        h4_full_sharpe: 0.608,
        h4_holdout_dsr: 0.24718,
        h4_holdout_return: 0.0563,
        h4_holdout_sharpe: 0.431,
      },
      '5bp': {
        h4_full_cagr: 0.002,
        h4_full_sharpe: 0.077,
        h4_holdout_dsr: 0.06156,
        h4_holdout_return: 0.0006,
        h4_holdout_sharpe: 0.028,
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: '085a51d876144c1a0d89d68cc0f44dc3033b25d3c0808c975f54df5bdc4a00f3',
    git_commit: '3cd36cf5c2425bf90dc191fc45e9cc4b320fad55',
    notes:
      'NO_PROMOTION (docs/bayn/evidence/2026-11-27-10yr-event-calendar-overnight-etf/report.md, 2026-11-27-10yr-etf-mean-reversion/report.md, 2026-11-27-10yr-intraday-vwap-regime/report.md): H4 broke even at 5.34 bp RT with 10bp Holdout corr_vs_f4=+0.339, corr_vs_o1=+0.305, corr_vs_b0=-0.013 (Full -0.016); RSI2-10 failed 0.30 F4 cap (5bp Holdout corr_vs_f4=+0.316); VWAP fades negative at 0 bp. dev_cpcv_pbo, dev_dsr, and corr_vs_macro_v3 are null (not measured in Waves 18C/19R/19S).',
  },
  {
    experiment_id: 'ALPHA-9',
    experiment_date: '2026-11-28',
    hypothesis:
      '62-symbol 10yr 5m SIP intraday/daily reversal, sector-hedged 1d PEAD drift, and B0 conditioning (ALPHA9-C1/C2) on Colab L4 GPU.',
    universe: ['SIP_62_SYMBOLS_46_TECH_16_ETFS'],
    compute_target: 'colab-l4-gpu',
    dev_cpcv_pbo: 0.2,
    dev_dsr: null,
    corr_vs_b0: -0.01,
    corr_vs_macro_v3: null,
    verdict: 'NO_PROMOTION',
    holdout_cost_surface: {
      '10bp': {
        pead_1d_z3_h5_20_net_sharpe: 0.7,
        pead_1d_z3_pbo: 0.2,
        reversal_1d_3d_gross_sharpe_max: -0.55,
        reversal_1d_3d_gross_sharpe_min: -0.73,
      },
      '5bp': {
        baseline_100mv3_50b0_cagr: 0.1735,
        baseline_100mv3_50b0_max_drawdown: 0.0418,
        baseline_100mv3_50b0_sharpe: 2.112,
        baseline_50mv3_50b0_cagr: 0.1132,
        baseline_50mv3_50b0_calmar: 4.73,
        baseline_50mv3_50b0_max_drawdown: 0.024,
        baseline_50mv3_50b0_sharpe: 1.924,
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: 'bcdbef3656a66569f0455a6a1251ab0bc8f18da93a2bb0c352096a5c700e8448',
    git_commit: '8bd2a8471ab7cf82bf51a0fa8311bf1c9b5335b1',
    notes:
      '62-symbol 10yr 5m SIP archive on Colab L4 GPU. Verified sealed 2024-2026 5bp baseline 50% Macro V3 + 50% B0 (CAGR +11.32%, Sharpe +1.924, MaxDD 2.40%, Calmar 4.73) and 100% Macro V3 + 50% B0 (CAGR +17.35%, Sharpe +2.112, MaxDD 4.18%). 1d-3d reversal was gross-negative (-0.55..-0.73); sector-hedged 1d PEAD drift (|z|>=3.0, H=5-20d) hit corr_vs_b0=-0.01, PBO@10bp=0.200, +0.70 net Sharpe at 10bp + borrow on 46 tech stocks; B0 conditioning (ALPHA9-C1/C2) cut MaxDD -0.77%..-5.84% but missed +0.15 Sharpe lift at 2/5 bp.',
  },
  {
    experiment_id: 'ALPHA-10',
    experiment_date: '2026-11-28',
    hypothesis:
      '137 multi-sector S&P 100 equities across 11 GICS sectors: rolling PCA K=8 residualization vs 2-factor SPY+Sector residuals and next-open EOD (close-vwap)/vwap reversal.',
    universe: ['SP100_137_EQUITIES_11_GICS_SECTORS'],
    compute_target: 'galactic-cpu',
    dev_cpcv_pbo: null,
    dev_dsr: null,
    corr_vs_b0: 0.066,
    corr_vs_macro_v3: 0.07,
    verdict: 'NO_PROMOTION',
    holdout_cost_surface: {
      dev_only: {
        max_abs_corr_vs_b0_and_macro_v3_max: 0.07,
        max_abs_corr_vs_b0_and_macro_v3_min: 0.066,
        pca_k8_dev_net_sharpe: 0.5,
        sealed_holdout_status: 'not_promoted_below_dev_sharpe_gate',
        spy_sector_2factor_dev_net_sharpe: 0.046,
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: 'f8019daacebc503b250d2d2aa996f9745a22a120fa602e397f2db0aab8d4b89a',
    git_commit: '8bd2a8471ab7cf82bf51a0fa8311bf1c9b5335b1',
    notes:
      '137 multi-sector S&P 100 equities across 11 GICS sectors. Proved true orthogonality (max|rho|=0.066..0.070 vs B0/Macro V3) and rolling PCA K=8 beat 2-factor SPY+Sector residuals by 10x (+0.500 vs +0.046 dev net Sharpe); proved 1-day execution lag (next-open) killed EOD (close-vwap)/vwap reversal by missing 15:50 ET -> next-open.',
  },
  {
    experiment_id: 'ALPHA-11',
    experiment_date: '2026-11-28',
    hypothesis: 'Quotes archive microstructure audit and dev-only IV60 portfolio allocator across live Bayn sleeves.',
    universe: ['BAYN_LIVE_SLEEVES', 'QUOTES_1M_SPREADS_AUDIT'],
    compute_target: 'galactic-cpu',
    dev_cpcv_pbo: 0.133,
    dev_dsr: null,
    corr_vs_b0: null,
    corr_vs_macro_v3: null,
    verdict: 'NO_PROMOTION',
    holdout_cost_surface: {
      '2bp_dev': {
        baseline_dev_sharpe: 1.209,
        iv60_allocator_dev_sharpe: 1.301,
        sealed_holdout_status: 'untouched',
      },
      '5bp_dev': {
        b0_short_legs_requiring_margin: 810,
        baseline_dev_sharpe: 0.844,
        iv60_allocator_dev_sharpe: 0.923,
        sealed_holdout_status: 'untouched',
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: 'fe36bb84e75eed4a6d7d50e13149e61a48f79bb24ee6bccbfe81bba37ed816c3',
    git_commit: '8bd2a8471ab7cf82bf51a0fa8311bf1c9b5335b1',
    notes:
      "Sealed holdout untouched. Proved quotes_1m_spreads_20260824_20261125.tsv.gz is IEX 1m summaries (not timestamped sub-minute SIP NBBO ticks) and dev-only IV60 allocator hit PBO=0.133 (1.209 -> 1.301 @ 2bp, 0.844 -> 0.923 @ 5bp) while surfacing B0's 810 short legs requiring margin.",
  },
  {
    experiment_id: 'ALPHA-13',
    experiment_date: '2026-11-28',
    hypothesis:
      'Exogenous CBOE vol-term (VIX/VIX3M/VIX9D/SKEW), FRED credit/curve (BAA10Y/T10Y2Y), and SP100 cross-sectional dispersion/correlation regimes as (13A) Macro V3 + B0 overlay and (13B) low-turnover orthogonal Sleeve #3.',
    universe: [
      'SP100_138_EQUITIES',
      '30_MACRO_SECTOR_ETFS',
      'CBOE_VIX_VIX3M_VIX9D_SKEW',
      'FRED_BAA10Y_T10Y2Y_T10Y3M_DTB3',
    ],
    compute_target: 'colab-l4-gpu',
    dev_cpcv_pbo: 0.333,
    dev_dsr: 0.888,
    corr_vs_b0: 0.002,
    corr_vs_macro_v3: 0.084,
    verdict: 'NO_PROMOTION',
    holdout_cost_surface: {
      dev_13a_ramp_vt_s3_100_50: {
        '10bp_sharpe': 1.288,
        '15bp_sharpe': 1.266,
        '25bp_sharpe': 1.186,
        '2bp_sharpe': 1.368,
        '5bp_cagr': 0.0786,
        '5bp_max_drawdown': 0.0556,
        '5bp_sharpe': 1.345,
        annual_turnover: 2.25,
        cpcv_pbo_5bp: 0.333,
      },
      dev_13b_best_ortho_comp_r21: {
        '10bp_sharpe': 0.516,
        '15bp_sharpe': 0.434,
        '25bp_sharpe': 0.27,
        '2bp_sharpe': 0.647,
        '5bp_cagr': 0.0154,
        '5bp_max_drawdown': 0.0425,
        '5bp_sharpe': 0.598,
        annual_turnover: 2.12,
        cpcv_pbo_5bp: 0.733,
        dev_dsr_5bp: 0.888,
      },
      dev_13b_sp100_ls_rmom126_r21: {
        '10bp_sharpe': 0.415,
        '15bp_sharpe': 0.362,
        '25bp_sharpe': 0.257,
        '2bp_sharpe': 0.499,
        '5bp_sharpe': 0.467,
        annual_turnover: 5.52,
        cpcv_pbo_5bp: 0.133,
      },
      sealed_holdout: {
        dev_finalists_passing_gate: 0,
        looks_consumed: 0,
        status: 'untouched',
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: '910f3a716c160a774bd994733a3f8b5a862fa62b5965fb0fd301beb82cf67317',
    git_commit: '8bd2a8471ab7cf82bf51a0fa8311bf1c9b5335b1',
    notes:
      'Sealed holdout (2024-01-02..2026-11-25) UNTOUCHED (0 looks consumed; 0/1,337 dev candidates cleared dev CPCV gate). Colab L4 + Triton 3.8.0 benchmarks: garman_klass_vol 35.6x (1.81ms), stock_dispersion_regime 21.4x (6.26ms), batched_cpcv_portfolio_eval 2.2x (662.3ms). 13A VIX/VIX3M ramp cut 100%MV3+50%B0 MaxDD -32.5% (8.25%->5.56%) but PBO=0.333 (100% of 8yr dev lift came from March 2020 COVID while hurting 2016/2018/2019). 13B orthogonal books (|rB0|=0.002, |rMV3|=0.084, TO 2.1-6.7x) topped out at +0.598..+0.617 dev net Sharpe @ 5bp + 50bp/yr borrow (13B-2B SP100 LS hit PBO=0.133 but SR=+0.467 < 0.80). Full report: services/bayn/research/experiments/reports/alpha13-exogenous-regime.md.',
  },
  {
    experiment_id: 'ALPHA-14',
    experiment_date: '2026-11-28',
    hypothesis:
      'Low-turnover cash-or-crypto momentum and causal multi-horizon ridge or residual-gated equity forecasting can add orthogonal net alpha.',
    universe: ['10_SPOT_CRYPTO', '137_SP100_STOCKS', '27_LIQUID_ETFS'],
    compute_target: 'galactic-arm64-cpu',
    dev_cpcv_pbo: 0.5333333333333333,
    dev_dsr: 0.3569487440333763,
    corr_vs_b0: -0.013145892128246257,
    corr_vs_macro_v3: 0.10972781166042182,
    verdict: 'NO_PROMOTION',
    holdout_cost_surface: {
      not_run: {
        opening_count: 0,
        status: 'no_frozen_cuda_dev_finalist',
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: 'e16dcd84abfa05ead0c0e606e41c78c992859eaa24187babd0ed0e3aa7bb1961',
    git_commit: 'a26b9076f77ba64a6e4b193a1ce1f76dc9b2523b',
    notes:
      'Headline dev fields are 14A diagnostic C42-2-12 at 25 bp with 0.389 Sharpe. 14B PBO 0.533; etf-gated-1 led at 10 bp with -0.020 Sharpe and 0.166 DSR. CPU only, no sealed evaluation or observed live cost calibration. Full metrics: experiments/receipts/alpha14-development-cpu.json.',
  },
  {
    experiment_id: 'ALPHA-12',
    experiment_date: '2026-11-28',
    hypothesis:
      'Survivor-neutral stock-vs-stock L/S PCA K=8 PEAD (H1-LS#1) on 137 S&P 100 daily equities (W=126, K=8, |z|>=3.5, vol>=2.5, H=15, equal_dollar) using price+volume shock proxies.',
    universe: ['SP100_137_EQUITIES_11_GICS_SECTORS'],
    compute_target: 'galactic-cpu',
    dev_cpcv_pbo: null,
    dev_dsr: null,
    corr_vs_b0: 0.019,
    corr_vs_macro_v3: -0.014,
    verdict: 'NO_PROMOTION',
    holdout_cost_surface: {
      '10bp': {
        cagr: 0.0704,
        dev_cpcv_positive_splits: 20,
        dev_cpcv_total_splits: 20,
        dev_net_sharpe: 0.847,
        lift_50_50_b0_mv3_from: 1.924,
        lift_50_50_b0_mv3_sharpe: 0.176,
        lift_50_50_b0_mv3_to: 2.1,
        max_drawdown: 0.0888,
        net_sharpe: 0.873,
        rt_turnover: 18.2,
        short_borrow_annual_rate: 0.005,
      },
      '2bp': {
        net_sharpe: 1.049,
        short_borrow_annual_rate: 0.005,
      },
      '5bp': {
        net_sharpe: 0.983,
        short_borrow_annual_rate: 0.005,
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: '759d43592e84243872e28934536e0639c3ceb9ef51551f49c65e0fd1683dbf93',
    git_commit: '943c72a8d5852595afc820abab31604620eeebeb',
    notes:
      'Proven stationary research breakthrough (H1-LS#1): survivor-neutral stock-vs-stock L/S PCA K=8 PEAD (W=126, K=8, |z|>=3.5, vol>=2.5, H=15, equal_dollar) positive in 20/20 CPCV splits (+0.847 dev net Sharpe @ 10bp RT + 50bp/yr borrow) and single-shot sealed holdout (2024-2026) +0.873 net Sharpe @ 10bp (+0.983 @ 5bp, +1.049 @ 2bp), +7.04% CAGR, 8.88% MaxDD, 18.2x RT TO, rho_B0=+0.019, rho_MacroV3=-0.014, lifting 50/50 B0+Macro V3 holdout Sharpe by +0.176 (1.924->2.100). Long-only S&P 100 vs sector ETFs failed survivorship (+1.838 dev -> -0.220 holdout). Recorded as research baseline (below 1.10 @ 5bp / 1.00 @ 10bp live promotion gate) to ground ALPHA-15.',
  },
  {
    experiment_id: 'ALPHA-15',
    experiment_date: '2026-11-28',
    hypothesis:
      'Event-verified SEC EDGAR (8-K Item 2.02 + 10-Q/10-K, >=16:00 ET causal alignment) PCA K=8 PEAD with surprise+volume+GK-vol scaling, linear decay, survivor-neutral Frazzini-Lamont EAP, and Garleanu-Pedersen turnover control across 138 S&P 100 equities.',
    universe: ['SP100_138_EQUITIES_11_GICS_SECTORS', 'SEC_EDGAR_8K202_10Q_10K_2014_2026'],
    compute_target: 'colab-l4-gpu+galactic-cpu',
    dev_cpcv_pbo: 0.05,
    dev_dsr: 0.7811,
    corr_vs_b0: 0.0721,
    corr_vs_macro_v3: 0.0531,
    verdict: 'NO_PROMOTION',
    holdout_cost_surface: {
      '10bp': {
        cagr: -0.0133,
        dev_cagr: 0.0638,
        dev_cpcv_positive_splits: 20,
        dev_sharpe: 0.958,
        lift_50_50_b0_mv3_sharpe: -0.286,
        max_drawdown: 0.2089,
        sharpe: -0.088,
      },
      '15bp': {
        cagr: -0.0331,
        dev_sharpe: 0.719,
        max_drawdown: 0.2278,
        sharpe: -0.295,
      },
      '25bp': {
        cagr: -0.0715,
        dev_sharpe: 0.241,
        max_drawdown: 0.2804,
        sharpe: -0.708,
      },
      '2bp': {
        cagr: 0.0191,
        dev_sharpe: 1.338,
        max_drawdown: 0.1796,
        sharpe: 0.243,
      },
      '5bp': {
        annual_one_way_turnover: 20.24,
        annual_short_borrow_drag: 0.00311,
        cagr: 0.0068,
        dev_cagr: 0.0809,
        dev_cpcv_positive_splits: 20,
        dev_sharpe: 1.195,
        lift_50_50_b0_mv3_sharpe: -0.259,
        max_drawdown: 0.1895,
        sharpe: 0.119,
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: '994585f0e721a69f7f8171ac377ea02613a053b14b3b9299d28a578ee17b6525',
    git_commit: '943c72a8d5852595afc820abab31604620eeebeb',
    notes:
      'Single-shot sealed holdout (2024-01-02..2026-11-25, 729d, 1 look) for pre-registered W63K8|edgar_all|z_vol_scaled|linear|z3.5|v2.5|H15|ntb0.005 (sha256=5b99f82281e361af). Dev (2016-2023, 20 CPCV splits) confirmed EDGAR verification (non-earnings SR=+0.080/PBO=0.750 vs blind ALPHA-12 +0.740 vs edgar_all +1.195 @ 5bp, +0.958 @ 10bp, PBO=0.050, DSR=0.781, 20/20); EAP hit +1.065 @ 2bp (39.9x TO -> -0.370 @ 10bp). Colab L4: GK Triton 26.1x, PCA eigh 14.3x, CPCV 411 cands/s. Holdout stayed orthogonal (rB0=+0.072, rMV3=+0.053) with +0.883 SR in 2024, but decayed in 2025 (+0.024) and 2026 (-0.650) while unconditional gp_no_trade_band=0.005 accumulated stale dust (131.3/138 names, 1.243x gross), yielding +0.119 @ 5bp / -0.088 @ 10bp (-0.259 lift on 50/50 B0+Macro V3). Report: experiments/reports/alpha15-edgar-pead.md.',
  },
  {
    experiment_id: 'ALPHA-16',
    experiment_date: '2026-11-28',
    hypothesis:
      '8-yr 5m SIP Lou-Polk-Skouras overnight/intraday tug-of-war (16A) + depth-2 Levy-area path signatures, multi-scale rough vol, causal lead-lag graph & walk-forward RFF-Ridge (16B).',
    universe: ['SIP_27_CONT_EQUITIES', 'SIP_62_SYMBOLS_8YR_5M_ARCHIVE'],
    compute_target: 'colab-l4-gpu+galactic-cpu',
    dev_cpcv_pbo: 0.1,
    dev_dsr: 0.119,
    corr_vs_b0: -0.021,
    corr_vs_macro_v3: -0.032,
    verdict: 'NO_PROMOTION',
    holdout_cost_surface: {
      dev_16a_tug_of_war_cc: {
        '10bp_sharpe': 0.732,
        '5bp_sharpe': 0.746,
        annual_turnover: 1.45,
        cpcv20_pbo_5bp: 0.65,
        intraday_gross_sharpe_w126: -0.849,
        overnight_gross_sharpe_w126: 1.091,
      },
      dev_16b_comp3_stress: {
        u24_ex_mega3_5bp_sharpe: 0.648,
        u26_ex_mstr_10bp_sharpe: 0.481,
        u26_ex_mstr_5bp_sharpe: 0.596,
        u27_gp50_10bp_sharpe: 0.898,
        u27_gp50_5bp_sharpe: 1.005,
        u27_invvol_10bp_sharpe: 0.366,
        u27_invvol_5bp_sharpe: 0.481,
      },
      dev_16b_lead_lag: {
        '10bp_sharpe': 0.848,
        '15bp_sharpe': 0.707,
        '25bp_sharpe': 0.423,
        '2bp_sharpe': 1.073,
        '5bp_sharpe': 0.989,
        annual_turnover: 10.22,
        cpcv20_pbo_5bp: 0.2,
        pos_splits_20: 20,
      },
      dev_16b_levy_area: {
        '10bp_sharpe': 0.695,
        '15bp_sharpe': 0.637,
        '25bp_sharpe': 0.523,
        '2bp_sharpe': 0.786,
        '5bp_sharpe': 0.752,
        annual_turnover: 4.92,
        cpcv20_pbo_5bp: 0.1,
        pos_splits_20: 19,
      },
      dev_16b_rff_ridge: {
        '10bp_sharpe': 0.141,
        '5bp_sharpe': 0.207,
        annual_turnover: 4.2,
        cpcv20_pbo_5bp: 0.55,
      },
      dev_16b_rough_vol: {
        '10bp_sharpe': 0.765,
        '15bp_sharpe': 0.682,
        '25bp_sharpe': 0.516,
        '2bp_sharpe': 0.896,
        '5bp_sharpe': 0.847,
        annual_turnover: 6.41,
        cpcv20_pbo_10bp: 0.2,
        pos_splits_20: 19,
      },
      sealed_holdout: {
        dev_finalists_passing_gate: 0,
        looks_consumed: 0,
        status: 'untouched',
      },
    },
    artifact_s3_uri: null,
    artifact_sha256: '9337ff0eb0720c95eeb365e67a129f84e66d42a007493d4a010e1360a9604102',
    git_commit: '943c72a8d5852595afc820abab31604620eeebeb',
    notes:
      'Sealed holdout (2024-01-02..2026-11-25) UNTOUCHED (0 looks consumed). Colab L4 (CUDA 13.0, PyTorch 2.14.1, Triton 3.8.0) benchmarks: rough_vol 30.13x (3.51ms, diff 2.53e-17), RFF-Ridge P=512/1024/2048 1.33x/1.86x/2.36x (diff <9e-17), levy_area 1.20x (345.5ms). 16A replicated Lou-Polk-Skouras (+1.091 overnight vs -0.849 intraday gross SR) but close-to-close cancelled (PBO20=0.650, SR@5=+0.746). 16B standalone orthogonal books: LevyArea (PBO20=0.100, SR@5=+0.752), RoughVol (PBO20=0.200@10bp, SR@5=+0.847), LeadLag (PBO20=0.200, SR@5=+0.989), RFF-Ridge (SR@5=+0.207, PBO20=0.550). 3-pillar EW composite hit +1.005 @5bp on U27 equal-notional but dropped to +0.596 ex-MSTR and +0.481 inverse-GK20 vol, failing gate. Report: services/bayn/research/experiments/reports/alpha16-intraday-signatures-graph.md.',
  },
]

const seededResearchExperimentsJson = JSON.stringify(seededResearchExperiments)

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`CREATE TABLE IF NOT EXISTS public.research_experiments (
    experiment_id text PRIMARY KEY,
    experiment_date date NOT NULL,
    hypothesis text NOT NULL,
    universe text[] NOT NULL,
    compute_target text NOT NULL,
    dev_cpcv_pbo double precision,
    dev_dsr double precision,
    corr_vs_b0 double precision,
    corr_vs_macro_v3 double precision,
    verdict text NOT NULL CHECK (verdict IN ('PROMOTED', 'NO_PROMOTION', 'RUNNING')),
    holdout_cost_surface jsonb NOT NULL DEFAULT '{}'::jsonb,
    artifact_s3_uri text,
    artifact_sha256 text NOT NULL CHECK (artifact_sha256 ~ '^[0-9a-f]{64}$'),
    git_commit text NOT NULL CHECK (git_commit ~ '^[0-9a-f]{7,40}$'),
    notes text,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`

  yield* sql`CREATE INDEX IF NOT EXISTS research_experiments_verdict_date_idx
    ON public.research_experiments (verdict, experiment_date DESC, experiment_id)`

  yield* sql`CREATE INDEX IF NOT EXISTS research_experiments_recorded_at_idx
    ON public.research_experiments (recorded_at DESC, experiment_id)`

  yield* sql`CREATE OR REPLACE FUNCTION public.upsert_research_experiment(
    p_experiment_id text,
    p_experiment_date date,
    p_hypothesis text,
    p_universe text[],
    p_compute_target text,
    p_dev_cpcv_pbo double precision,
    p_dev_dsr double precision,
    p_corr_vs_b0 double precision,
    p_corr_vs_macro_v3 double precision,
    p_verdict text,
    p_holdout_cost_surface jsonb,
    p_artifact_s3_uri text,
    p_artifact_sha256 text,
    p_git_commit text,
    p_notes text
  ) RETURNS void
  LANGUAGE sql
  SET search_path = pg_catalog, public
  AS $fn$
    INSERT INTO public.research_experiments (
      experiment_id,
      experiment_date,
      hypothesis,
      universe,
      compute_target,
      dev_cpcv_pbo,
      dev_dsr,
      corr_vs_b0,
      corr_vs_macro_v3,
      verdict,
      holdout_cost_surface,
      artifact_s3_uri,
      artifact_sha256,
      git_commit,
      notes,
      recorded_at,
      updated_at
    )
    VALUES (
      p_experiment_id,
      p_experiment_date,
      p_hypothesis,
      p_universe,
      p_compute_target,
      p_dev_cpcv_pbo,
      p_dev_dsr,
      p_corr_vs_b0,
      p_corr_vs_macro_v3,
      p_verdict,
      p_holdout_cost_surface,
      p_artifact_s3_uri,
      p_artifact_sha256,
      p_git_commit,
      p_notes,
      now(),
      now()
    )
    ON CONFLICT (experiment_id) DO UPDATE SET
      experiment_date = EXCLUDED.experiment_date,
      hypothesis = EXCLUDED.hypothesis,
      universe = EXCLUDED.universe,
      compute_target = EXCLUDED.compute_target,
      dev_cpcv_pbo = EXCLUDED.dev_cpcv_pbo,
      dev_dsr = EXCLUDED.dev_dsr,
      corr_vs_b0 = EXCLUDED.corr_vs_b0,
      corr_vs_macro_v3 = EXCLUDED.corr_vs_macro_v3,
      verdict = EXCLUDED.verdict,
      holdout_cost_surface = EXCLUDED.holdout_cost_surface,
      artifact_s3_uri = CASE
        WHEN EXCLUDED.artifact_s3_uri IS NOT NULL THEN EXCLUDED.artifact_s3_uri
        WHEN EXCLUDED.artifact_sha256 = public.research_experiments.artifact_sha256
          THEN public.research_experiments.artifact_s3_uri
        ELSE NULL
      END,
      artifact_sha256 = EXCLUDED.artifact_sha256,
      git_commit = EXCLUDED.git_commit,
      notes = EXCLUDED.notes,
      updated_at = now()
  $fn$`

  yield* sql`REVOKE ALL ON FUNCTION public.upsert_research_experiment(
    text, date, text, text[], text, double precision, double precision,
    double precision, double precision, text, jsonb, text, text, text, text
  ) FROM PUBLIC`

  yield* sql`INSERT INTO public.research_experiments (
      experiment_id,
      experiment_date,
      hypothesis,
      universe,
      compute_target,
      dev_cpcv_pbo,
      dev_dsr,
      corr_vs_b0,
      corr_vs_macro_v3,
      verdict,
      holdout_cost_surface,
      artifact_s3_uri,
      artifact_sha256,
      git_commit,
      notes,
      recorded_at,
      updated_at
    )
    SELECT
      r.experiment_id,
      r.experiment_date,
      r.hypothesis,
      ARRAY(SELECT jsonb_array_elements_text(r.universe)),
      r.compute_target,
      r.dev_cpcv_pbo,
      r.dev_dsr,
      r.corr_vs_b0,
      r.corr_vs_macro_v3,
      r.verdict,
      r.holdout_cost_surface,
      r.artifact_s3_uri,
      r.artifact_sha256,
      r.git_commit,
      r.notes,
      (r.experiment_date::timestamp AT TIME ZONE 'UTC'),
      (r.experiment_date::timestamp AT TIME ZONE 'UTC')
    FROM jsonb_to_recordset(${seededResearchExperimentsJson}::jsonb) AS r(
      experiment_id text,
      experiment_date date,
      hypothesis text,
      universe jsonb,
      compute_target text,
      dev_cpcv_pbo double precision,
      dev_dsr double precision,
      corr_vs_b0 double precision,
      corr_vs_macro_v3 double precision,
      verdict text,
      holdout_cost_surface jsonb,
      artifact_s3_uri text,
      artifact_sha256 text,
      git_commit text,
      notes text
    )
    ON CONFLICT (experiment_id) DO NOTHING`

  // CNPG owns the login; disposable databases intentionally do not have it.
  yield* sql`DO $migration$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayn_audit_ro') THEN
        GRANT USAGE ON SCHEMA public TO bayn_audit_ro;
        GRANT SELECT ON TABLE public.research_experiments TO bayn_audit_ro;
      END IF;
    END $migration$`
})
