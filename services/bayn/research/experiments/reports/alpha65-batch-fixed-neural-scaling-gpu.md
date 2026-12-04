# ALPHA-65: Partition-invariant K=4 neural scaling

**Execution status:** **Blocked before CUDA allocation.** Colab returned `FAILED_PRECONDITION` for
H100, G4, A100 HighMem, A100 Standard and L4, in that order. After the bounded retry was stopped,
`list_runtimes` was empty. No model was trained or scored, and there are no ALPHA-65 CPCV, correlation,
capacity, utilization or MetaAllocator lift results. The pre-execution receipt does not reserve a row in
the immutable experiment ledger.

[Preregistration](../preregistrations/alpha65.json) · [Pre-execution receipt](alpha65-preexecution.json) ·
[Ontology proposal](alpha65-ontology-delta.json)

## What the study tests

ALPHA-65 holds the review calendar, all 20 purged/embargoed CPCV folds, 10 next-open phases, seeds (42, 217, 441, 809,
1301), and ALPHA-58 risk layer fixed. The control uses ALPHA-58's frozen residual/tug/original-vintage XBRL recipe.
The three arms trained by the new objective share features and optimizer settings. Only the cross-sectional
architecture changes: an 80,769-parameter two-block SwiGLU MLP, a 660,521-parameter four-block FiLM ResNet, and a
2,405,545-parameter four-layer attention transformer with sector embeddings, macro FiLM and residual gates.
This compares fixed architectures and capacities; it does not isolate parameter count from architecture.

The score at decision (t) forms a projected tranche. The blended book uses the tranches at (t,t-1,t-2,t-3),
then reapplies dollar/SPY/Macro V3 neutrality, sector and name risk caps, and the gross and volatility limits.
To price the opening trade at (t), the evaluator also needs the previous blended book, which includes (t-4).
Targets are fractions of post-cost NAV, so earlier fees scale the previous portfolio's dollars but cancel when
expressing its carried holdings as fractions of current NAV. Trade cost is 5 bp times actual L1 traded NAV
plus 10 bp times the sum of squared per-name traded NAV fractions. The opening cost solve, drifted marks,
calendar-day short borrow and daily log-growth then match the same continuous accounting rule.

Each training window restores four leading decisions and scores the next 16. The rolling fit crop may use
unscored causal context; decisions across true purged/embargoed or quote-ineligible gaps do not supply training
history. The last partial core is masked. The regression compares 32 scored decisions as one path and as two
overlapping windows. It checks per-decision return, turnover, cost and loss, and independently marks shares and
cash with scalar bisection for fees. The tolerances are (10^{-12}) (float64) and (10^{-5}) (float32).
Resetting the second window changes its first trade in the regression.

## What was verified before CUDA

- The archived 2016-01-04 through 2023-12-29 tape admits 2,012 US equity sessions, 1,457 review sessions and 138 stocks.
  All 138 original-vintage filing files match the ALPHA-58 input receipt; rebuilding the calendar-bound panel yields
  `d1955c9bbd3ebe90206b15ed99c5915a3eb68f76b5dabfce8e37a908c6dda958`. The archived daily lineage is
  `a332cf6c5e61e4c46a5a675b63380a9f3679c8ac44bcf3e78af12dee5f05195b`. The combined daily file was not opened:
  the runner reads only the authenticated equity/ETF slice and original-vintage files.
- Host preflight verified feature and risk prefixes for separate stock-price, SPY, Macro V3 and original-XBRL shocks
  at each preregistered quartile, and checked the full and 20 fold fit calendars. This did not fit a neural model
  or verify CUDA target prefixes.
- The archived 5 bp controls reproduced the exact MetaAllocator terminal wealth: `125952800434` micros for
  B0 + Macro V3, `126625864271` with ALPHA-50, and `126897202348` with ALPHA-58. These are reference checks,
  not results of ALPHA-65. A separate synthetic candidate matrix verified that recursive discovery consumes both
  turnover arrays, reports the structured gates and annualizes the submitted turnover exactly.
- The private execution packet, pre-execution receipt and original Git source bundle passed SHA-256 readback.
  The packet's Git commit witness and preregistration and panel hashes were checked again after download.

The runner does not allow CPU training, a T4 fallback, crypto or sealed evaluation. Research stays `OBSERVE`.

## Reproduce

Run from the repository root with the approved archive and Colab identities. The packet and formal output contain
private inputs and receipts; do not add them to Git.

```sh
umask 077
W=$(mktemp -d)
study() {
  module="$1"
  shift
  uv run --directory services/bayn/research python -m "bayn_research.experiments.$module" "$@"
}
study run_alpha65 prepare "$W/inputs"
study run_alpha65 register "$W/registry"
study alpha65_formal stage "$W/inputs" "$W/registry" "$W/preexecution.json"
study run_alpha65 gpu "$W/inputs" "$W/cuda"
study alpha65_formal evaluate "$W/inputs" "$W/cuda" "$W/registry" "$W/formal"
study alpha65_formal publish "$W/inputs" "$W/cuda" "$W/registry" "$W/formal" "$W/artifacts.json"
```

The SHA-pinned execution packet retains the original Git commit witness. The
[review source commit](https://github.com/proompteng/lab/commit/98f80849912b4065dace78eac9cbdf0aa7f44813) has
the identical Git tree; publishing through the authenticated GitHub connector changed the commit metadata.
