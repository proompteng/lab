# ALPHA-19: Cost-aware deep statistical arbitrage and return seasonalities

**Status: `NO_PROMOTION`.** The required Colab L4 run is blocked at provisioning. The sealed
holdout (`2024-01-02..2026-11-25`) has not been opened: **0 looks**, no holdout Sharpe or marginal
lift, and no capital or deployment change. Local CPU evidence is diagnostic only.

## Hypothesis and prior evidence

The study tests whether training on **net portfolio Sharpe**, rather than a return-prediction
loss, improves a rolling PCA residual book. It also tests whether lagged calendar-month residual
returns add information to a short path of daily residuals.

- [Guijarro-Ordonez, Pelger and Zanotti, _Management Science_](https://doi.org/10.1287/mnsc.2022.03132),
  published online in December 2025, motivate learning portfolio allocations from residual paths
  with trading frictions in the objective. ALPHA-19 uses a smaller network and a different daily
  universe and execution convention. It is not a replication of their Sharpe estimates.
- [Heston and Sadka (2008)](https://doi.org/10.1016/j.jfineco.2007.02.003) motivate the 12-month
  anniversaries. [Keloharju, Linnainmaa and Nyberg (2016)](https://doi.org/10.1111/jofi.12398)
  and [their 2021 follow-up](https://doi.org/10.1016/j.jfineco.2020.07.009) motivate contrasting
  same-month and other-month returns. ALPHA-19 applies both ideas to PCA residuals, not raw returns.
- [Avellaneda and Lee (2010)](https://doi.org/10.1080/14697680903124632) motivates the OU s-score
  benchmark. The second OU benchmark discounts fast-decaying forecasts and trades partially
  toward the aim, following [Gârleanu and Pedersen (2013)](https://doi.org/10.1111/jofi.12080).
  These are daily stock-only implementations, not reproductions of either paper's full portfolio.

The [Bayn ledger](../ledger.jsonl) records the relevant controls. ALPHA-10's K=8 PCA book earned
0.500 dev Sharpe versus 0.046 for the two-factor book, with absolute B0 and Macro V3 correlations
of 0.066 and 0.070. ALPHA-13B's orthogonal composite reached 0.598 at 5 bp but had PBO 0.733.
ALPHA-16's 27-stock RFF-ridge earned 0.207 with PBO 0.550; its separate composite dropped from
1.005 to 0.596 ex-MSTR and 0.481 under inverse GK20. ALPHA-19 therefore uses inverse GK20 in every
book and repeats the replay after removing the largest one and three ex-ante risk contributors.
Auto Ontology was ready and listed Bayn analyses, but its glossary and coverage checks had no
experiment or replay-series matches. No live aggregate was used as a development price or return input.

## Data and admission

- Verified the [registered S3 manifest, tape and calendar hashes](../../../tools/research/etf/pure-etf-dual-horizon-data.ts)
  before packing the Alpaca SIP `adjustment=all` OHLC bars. The development cube contains 2,012 NYSE
  sessions (`2016-01-04..2023-12-29`) and 138 S&P 100 equities across 11 GICS sectors. The local adapter
  drops out-of-range rows before decoding OHLC; it does not load the sealed calendar or sealed intraday tape.
- The archive has 276,943 observed stock-days out of 277,656. LIN first appears on `2018-10-31`;
  no bars are backfilled. MMC is present in the development tape. Use the registered RTX blackout
  (`2020-03-31..2020-04-05`) for features, with zero RTX allocation at the first affected open.
  The book trades only eligible stocks against stocks. The archive roster is retrospective and does
  not establish point-in-time index membership or coverage of all delistings.
- B0 uses the verified Wave 6A replay and Macro V3 uses the cash replay driven by the registered F4
  signals. At the 5 and 10 bp study tiers, B0 uses 5 and 10 bp **round-trip** charges, while Macro V3
  and the candidate use 5 and 10 bp **per-side** charges. Full-calendar baseline Sharpes are
  `0.583651 / -0.052337` for B0 and `1.068713 / 1.046320` for Macro V3. Correlations match the
  candidate's terminal-mark date to the reference return date. These are historical replays, not live fills.
- Packed data SHA-256: `a689b0af8fccea8ff74dc5fb72e17665cb1294306ed229f32d291b4c13283507`
  (3.2 MiB). The local loader checked every date and asserted `max_date <= 2023-12-29`. A second
  check in the Colab entry point rejects any later date and requires NVIDIA L4 with PyTorch
  `2.14.1+cu130`.

## What was registered

[Registration commit](https://github.com/proompteng/lab/commit/e85d77a53062006a4dac6cd9a099cd6b5c409200),
before the full forward run. Only `w126-k8-seasonal-tc10-s19` may earn a sealed look. The 18 seasonal
trials cross PCA windows `126/252`, factor counts `5/8/10`, and seeds `19/73/191`. Six matched
K=8/W=126 ablations remove the seasonal channels or the 10 bp transaction term from the training
loss, one per seed. The zero-transaction-cost ablation retains borrow in training and pays every
cost in evaluation. Four untrained comparators use K=8/W=126: anniversary, seasonal reversal,
OU s-score, and OU with dynamic partial adjustment. All 28 paths use the same evaluation dates.

- Fit PCA to the previous W close returns, then project the current return. Use the last 21
  cumulative residual observations as the temporal path. The calendar head sees completed
  residual months at lags 12, 24, 36, 48 and 60 plus the other-month mean and the contrast, with a
  presence channel for each. An incomplete stock-month contributes no monthly observation.
  The standalone benchmarks use the available anniversary mean and the same-month minus
  other-month contrast. They refresh at calendar-month boundaries, while risk and hedges refresh daily.
- A shared eight-channel 1D CNN, temporal attention, and residual gate emit stock scores. Optimize
  net annualized Sharpe over contiguous batches with four AdamW passes, dropout, and an L2
  penalty on weights. Average scores across the last 42 sessions and re-project into the current
  dollar- and PCA-neutral space with inverse trailing GK20 volatility (5% annualized floor).
  Uniform scaling caps single positions at 3% and gross exposure at 100% without reintroducing
  factor exposure. Ex-top-1/3 rank `abs(weight) * GK20` on each decision date, remove those names,
  and re-project before replay. The stress test does not pick a name from full-period realized P&L.
- Decide at close `t`, trade at open `t+1`, and mark to open `t+2`. Charge per-side bps on the
  L1 trade versus prior holdings drifted to the current open. Accrue 50 bp/year on short
  notional by calendar days. One-way turnover is half the L1 trade, annualized at 252 sessions.
  Reject unquoted executions and terminal marks for nonzero positions. The replay assumes
  fractional positions and does not estimate availability of locates, bid/ask fills or market impact.
- Hold 312 sessions for feature and benchmark warm-up, then reserve 252 initial fit decisions.
  For each of 20 disjoint expanding test blocks, fit from scratch on the earlier prefix only.
  The last training label is marked at least 25 complete sessions before the first test decision
  (20 purge plus 5 embargo). The first scored decision is `2018-05-09`; the first terminal mark is
  `2018-05-11` and the last is `2023-12-29`. Earlier sessions are history, not backfilled predictions.
- Apply all `C(6,3) = 20` purged CPCV partitions to the **already out-of-sample** stitched returns.
  The complement ranks candidates for [PBO](https://www.davidhbailey.com/dhbpapers/backtest-prob.pdf);
  it never provides training rows, even if a complement includes later dates. The 5 and 10 bp ranks
  cover all 28 candidates. The [DSR](https://doi.org/10.3905/jpm.2014.40.5.094) uses the 5 bp daily
  return path, trial Sharpe dispersion, and all 28 trials; it does not adjust for serial dependence
  or the earlier ALPHA program. DSR is reported as a probability, not a Sharpe value.

## Development evidence

Colab advertised a standard L4 as eligible but returned `Precondition check failed.` on allocation
and retries spaced more than 45 seconds apart. The standard T4 fallback also returned that error.
A same-name retry with a different request ID hit a gateway reservation, not a live runtime.
The run-scoped L4 ID returned `Requested entity was not found.`; the final owned-runtime list did
not contain the L4 or the T4 probe. No runtime or session was created, so there was nothing to
delete. **No data was uploaded.** L4 Sharpe, seed stability, CUDA parity and timing are unmeasured.
The provisioning unblocker is a successful standard L4 allocation for the same Colab identity;
the API did not say whether quota or capacity prevented it. Before allocating, also confirm an
approved file bridge for the owned session. The Agents gateway [redacts runtime connection
information](https://github.com/proompteng/lab/blob/e85d77a53062006a4dac6cd9a099cd6b5c409200/services/agents/src/colab-mcp/policy.ts#L307-L346)
and [does not expose file-transfer RPCs](https://github.com/proompteng/lab/blob/e85d77a53062006a4dac6cd9a099cd6b5c409200/services/agents/src/colab-mcp/upstream.ts#L15-L25).
No upload or download was attempted. Do not inline input bytes in a code cell or move the input
to another destination to work around the gateway.

### Local CPU diagnostic, not a GPU result

PyTorch `2.10.0+cpu` on Galactic executed all 480 neural fits (24 configurations × 20 forward
blocks), every deterministic comparator and all 20 CPCV partitions. Each worker fit one fold
from the same admitted panel and seed. The study replayed their frozen per-fold parameters using
the same inference, cost and rank functions as the L4 entry point. There are 1,419 OOS decisions.
All Sharpe values below are net of 50 bp/year short borrow and the indicated per-side charge.

| CPU diagnostic                                   |      2 bp |      5 bp |     10 bp |     15 bp |     25 bp | 1W TO/yr |
| ------------------------------------------------ | --------: | --------: | --------: | --------: | --------: | -------: |
| Registered K8/W126 seasonal, seed 19             | -0.152761 | -0.435330 | -0.905705 | -1.374970 | -2.308387 | 11.3320x |
| Same config, seed 73                             | -0.808108 | -1.136424 | -1.682916 | -2.228000 | -3.311540 | 14.1961x |
| Same config, seed 191                            | -1.389244 | -1.649269 | -2.082178 | -2.514369 | -3.375972 | 12.0228x |
| Registered ex-top-1                              | -0.190807 | -0.518270 | -1.062947 | -1.605584 | -2.681696 | 13.0691x |
| Registered ex-top-3                              | -0.392148 | -0.777728 | -1.418343 | -2.055384 | -3.314082 | 15.6338x |
| Residual-only, seed 19                           | +0.805332 | +0.534373 | +0.082952 | -0.368070 | -1.268102 | 11.2976x |
| Seasonal without transaction term, seed 19       | +0.127723 | -0.156449 | -0.629552 | -1.101627 | -2.040956 | 11.6728x |
| Best seasonal 5 bp diagnostic (K5/W126, seed 19) | +0.605807 | +0.350921 | -0.073996 | -0.498763 | -1.346529 | 10.7795x |
| Anniversary                                      | -0.511885 | -0.850059 | -1.398657 | -1.919276 | -2.847261 | 14.3580x |
| Seasonal reversal                                | -0.484401 | -0.822132 | -1.370002 | -1.889843 | -2.815999 | 14.3911x |
| OU s-score                                       | -0.357930 | -1.148442 | -2.463376 | -3.771795 | -6.354437 | 35.8556x |
| OU + dynamic trading                             | +0.356016 | +0.067595 | -0.413207 | -0.893967 | -1.854597 | 11.9621x |

The registered variant had **5/20** and **2/20** positive CPCV splits at 5 and 10 bp, and **7/20**
positive chronological blocks at both costs. CPCV PBO was **0.00** at both tiers across all 28
paths; this assesses selection ranks, not absolute returns. The registered 5 bp DSR probability was
**0.0000184003044449** (daily Sharpe hurdle 0.082268). Its B0 and Macro V3 correlations were
**+0.054882 / +0.019865** at 5 bp and **+0.054601 / +0.019237** at 10 bp. The base book held 90.68%
mean gross and incurred 22.68 bp/year of borrow drag.

No CPU variant met both Sharpe floors. The residual-only seed-19 diagnostic beat the candidate
with seasonal channels, but it still earned only +0.082952 at 10 bp and traded 11.2976x/year.
Adding the transaction term reduced turnover for the three matched seasonal seeds, but did not
improve Sharpe uniformly. The two standalone seasonal books traded more than 14x/year; daily
re-hedging and monthly signal changes did not deliver the proposed low-turnover benchmark.
Partial adjustment reduced OU turnover from 35.8556x to 11.9621x but did not make it viable at 10 bp.
These comparisons do not justify tuning the registered candidate or opening the holdout.

The real-archive perturbation preserved all prefix bits of the registered PCA residuals and
loadings, seasonal channels, trained parameters and inference weights. Training labels and day
counts also matched bit-for-bit. The regression test separately poisons labels outside the
train slice and verifies that altered future prices do change weights after the cut. Across all
base books the maximum absolute dollar/PCA exposure was `1.17e-14 / 8.30e-16`; the maximum
single target weight was 3.00%. The [receipt](../receipts/alpha19-deep-statarb-cost-aware.json)
retains the diagnostic grid, fold boundaries and official L4 nulls.

## Holdout decision

No checkpoint is registered for the holdout. The nomination gates require measured L4 results:
`SR@5bp >= 1.00`, `SR@10bp >= 0.85`, `PBO < 0.25`, `DSR > 0`, at least 16/20 positive CPCV splits,
absolute correlations to B0 and Macro V3 `< 0.20`, and one-way turnover `<= 10x/yr`. Ex-top-1 and
all three seeds must meet the Sharpe, turnover and correlation bars; ex-top-3 is a separate diagnostic.
All runs apply inverse GK20, the execution lag and the exact cost surface.

Only a qualifying frozen source/configuration and checkpoint SHA-256 may be scored once, locally on
Galactic. Promotion requires `SR@5bp >= 1.10`, `SR@10bp >= 1.00`, both absolute correlations `< 0.20`,
and a positive marginal Sharpe lift over the matched 50/50 B0 + Macro V3 replay (`1.924` at 5 bp,
`1.471` at 10 bp). None of those metrics has been measured for ALPHA-19. CPU results, another seed,
or a stronger diagnostic configuration cannot authorize opening the sealed data.

## Reproduce the development run

Use the read-only archive identity on Galactic and the study revision above. Prepare an isolated
Python environment with the Bayn research package, its development tools, and CPU PyTorch.
Do not install CUDA wheels on Galactic for the packing step.

<details>
<summary>Local archive adapter and packed-input check</summary>

Run from the repository root:

```sh
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cat > "$work/prepare.ts" <<'TS'
import { Effect, Result } from "effect";
import { countArchiveLines, withS3Archive } from "@/tools/research-lib/s3-archive";
import { receipts, tapeReceipt } from "@/tools/research/etf/pure-etf-dual-horizon-data";
import { loadDevelopment, withArchive } from "@/tools/noise-area-study-data";
import { baskets, capital, createReplay, netAt, prepare, splits } from "@/tools/noise-area-study-replay";
import { base, verifyBaseline } from "@/tools/research-10yr-qqq-smh-conditioning";
import { Profile, universe as macroUniverse } from "@/src/strategy/macro-etf-core/policy";
import { replayMacroEtfCoreSignals } from "@/src/strategy/macro-etf-core/signals";
import { closeEvidence } from "@/tools/research/macro-etf-core/macro-etf-core-dual-horizon-data";
import { start } from "@/tools/multi-account-daily-sleeves/walk-forward";
import { replayCashV3 } from "@/tools/multi-account-daily-sleeves/walk-forward-v3";
import { normalizeResearchCalendar, requireAlignedSessions } from "@/tools/research-lib/calendar";

const { daily, macro } = receipts.datasets, c = receipts.calendars.blind;
const cutoff = "2023-12-29";
const getDev = withS3Archive(async a => {
  const m = await a.readJson(daily.prefix+"/MANIFEST.json", daily.manifestSha256);
  await a.readJson(macro.prefix+"/MANIFEST.json", macro.manifestSha256);
  const calendar = normalizeResearchCalendar({
    query: {start: "2016-01-04", end: cutoff},
    response: await a.readJson(c.prefix+"/"+c.name, c.sha256)
  });
  const symbols = Object.values(m.sectorMap).flat().sort();
  if (symbols.length !== 138 || new Set(symbols).size !== 138 || Object.keys(m.sectorMap).length !== 11) throw Error("SP100 roster mismatch");
  const roster = new Set([...symbols, ...macroUniverse]);
  const days = new Map(calendar.map(x=>[x.date,new Map()]));
  for (const source of [daily,macro]) {
    const rows = await a.readGzip(tapeReceipt(source),countArchiveLines(l=>{
      const tab = l.indexOf("\t"), date = l.slice(tab+1,tab+11);
      if (date>cutoff) return;
      const [sym,stamp,o,h,lw,cl,v,vw,...extra] = l.split("\t");
      if (!roster.has(sym)) return;
      const day=days.get(date), [open,high,low,close]=[o,h,lw,cl].map(Number);
      if (!day || day.has(sym) || extra.length || !/^\d{4}-\d\d-\d\dT0[45]:00:00Z$/.test(stamp) ||
        ![o,h,lw,cl,v,vw].every(x=>x?.trim() && Number.isFinite(+x) && +x>0) ||
        high<Math.max(open,close) || low>Math.min(open,close)) throw Error("Invalid OHLC: "+sym+" "+date);
      day.set(sym,{open,high,low,close});
    }));
    if (rows!==source.rows) throw Error("Invalid archive row count");
  }
  return {calendar, symbols, days};
});
const dev=await Effect.runPromise(getDev);
const b0=await Effect.runPromise(withArchive(async ar=>{
  const loaded=await loadDevelopment(ar);
  return Array.from(prepare(loaded.days,baskets.B0),d=>({date:d.date,...createReplay(d)(base)}));
}));
requireAlignedSessions(dev.calendar,b0);
verifyBaseline(b0.slice(0,splits.train.count),"train");
verifyBaseline(b0.slice(splits.train.count),"validation");
const frames=dev.calendar.map(({date,openMs,minutes})=>({
  date, openAt:openMs, closeAt:openMs+minutes*60000,
  bars:new Map(macroUniverse.flatMap(s=>dev.days.get(date).has(s)?[[s,dev.days.get(date).get(s)]]:[]))
}));
const f4 = new Map(Result.getOrThrow(replayMacroEtfCoreSignals({
  schema:"bayn.macro-etf-core-policy.v1",profile:Profile.F4
},closeEvidence(frames))).map(x=>[x.executionDate,x.weights]));
const baseline = [5,10].map(bp=>replayCashV3(frames,frames.map(x=>({...x,f4:f4.get(x.date),o1:undefined})),bp)
 .map((x,i,a)=>{
   const prev=a[i-1]??start, net=netAt(b0[i],bp);
   if (net===null) throw Error("Unresolved B0 exit");
   return [net/capital,(x.f4+x.o1)/(prev.f4+prev.o1)-1];
 }));
const dates=frames.map(x=>x.date);
if (dates.length!==2012 || dates[0]!=="2016-01-04" || dates.at(-1)!==cutoff) throw Error("Calendar mismatch");
const bars=dates.map(d=>dev.symbols.map(s=>{
  const x=dev.days.get(d).get(s);
  return x ? [x.open,x.high,x.low,x.close] : [null,null,null,null];
}));
await Bun.write(Bun.argv[2],Bun.gzipSync(JSON.stringify({dates,symbols:dev.symbols,bars,baseline})));
console.log(JSON.stringify({dates:[dates[0],dates.at(-1)],symbols:dev.symbols.length,sessions:dates.length}));
TS
(cd services/bayn && bun --tsconfig-override tsconfig.json "$work/prepare.ts" "$work/dev.json.gz")
module=bayn_research.models.deep_statarb_cost_aware
uv run --directory services/bayn/research --extra dev python -m "$module" pack "$work/dev.json.gz" "$work/dev.npz"
uv run --directory services/bayn/research --extra dev python -c \
  'import sys; from pathlib import Path; from bayn_research.models.deep_statarb_cost_aware import load_dev; assert max(load_dev(Path(sys.argv[1])).dates) <= "2023-12-29"' \
  "$work/dev.npz"
printf '%s  %s\n' a689b0af8fccea8ff74dc5fb72e17665cb1294306ed229f32d291b4c13283507 "$work/dev.npz" | sha256sum -c -
git archive --format=zip --output="$work/research.zip" \
  "e85d77a53062006a4dac6cd9a099cd6b5c409200:services/bayn/research/src" bayn_research
```

The packer uses the canonical cutoff even if Python assertions are disabled. Verify the SHA-256
in this report before transferring the panel. Keep only this packed panel and the Python source
bundle for transfer, never the original archive or the local baseline replay inputs.

</details>

1. Confirm an approved file bridge, then create only your named `bayn-alpha19-l4` standard L4
   runtime and session. Verify the hardware and PyTorch build. After checking the local maximum
   date and pack digest, send only `dev.npz` and `research.zip` to the owned runtime.
2. In the session, run this cell. It checks the panel and model digests before starting the study.
   The module checks the input dates again and requires the registered L4 environment.

   ```python
   import hashlib
   import os
   import subprocess
   import sys
   from pathlib import Path
   from zipfile import ZipFile

   root = Path("/content")
   panel = root / "dev.npz"
   package = root / "alpha19"
   panel_sha = "a689b0af8fccea8ff74dc5fb72e17665cb1294306ed229f32d291b4c13283507"
   model_sha = "aa349d7369b4b665aff176374dc945ff782fa7640a46617ae4587631b94b50c0"
   if hashlib.sha256(panel.read_bytes()).hexdigest() != panel_sha:
       raise ValueError("Unregistered ALPHA-19 panel")
   with ZipFile(root / "research.zip") as source:
       model = source.read("bayn_research/models/deep_statarb_cost_aware.py")
       if hashlib.sha256(model).hexdigest() != model_sha:
           raise ValueError("Unregistered ALPHA-19 model source")
       source.extractall(package)
   env = dict(os.environ, PYTHONPATH=str(package), OPENBLAS_NUM_THREADS="1", CUBLAS_WORKSPACE_CONFIG=":4096:8")
   subprocess.run(
       [sys.executable, "-m", "bayn_research.models.deep_statarb_cost_aware", "develop",
        str(panel), str(root / "dev-result.json")],
       env=env,
       check=True,
   )
   ```

3. Retrieve any dev result and a matching checkpoint only if it exists. On success or failure,
   delete only your runtime ID and check its absence with `list_runtimes`. Keep the sealed archive
   closed unless the L4 result passes every predeclared gate. Never send any holdout input to Colab.

To reproduce the **non-admitting CPU diagnostic**, call `develop(load_dev(path), torch.device("cpu"))`
in Python with PyTorch `2.10.0+cpu`, one Torch and BLAS thread, and deterministic algorithms enabled.
The scoring functions are identical. The diagnostic measured here ran its independent fits on 24
local workers and replayed their outputs in the original order; the serial call also fits all folds.
It does not write a promotion checkpoint.
