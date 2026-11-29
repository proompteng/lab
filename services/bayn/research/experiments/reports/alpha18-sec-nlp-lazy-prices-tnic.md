# ALPHA-18: SEC filing changes, text-network momentum, and XBRL quality

**Decision: NO_PROMOTION.** The implementation and Galactic input checks are separate from strategy qualification. No sealed look was consumed. The receipt distinguishes an unavailable GPU evaluation from an evaluated candidate that failed a gate.

## Research design

| Pillar | Registered signal                                                                                                                                                                                                                                                                                                                                                | Reference                                                                                                                                                                                                                                                                                                               |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 18A    | Pair-local TF-IDF cosine and Jaccard; separately, dense cosine and the change in FinBERT positive-minus-negative probability. Long high similarity/improving sentiment and short low similarity/deteriorating sentiment, subject to neutrality. Compare 10-K to prior-year 10-K and 10-Q to the prior fiscal quarter and same quarter last year where available. | [Cohen, Malloy & Nguyen, _Lazy Prices_, JF 2020](https://dash.harvard.edu/entities/publication/576a041c-19c4-47d8-b28d-2a5ef079f54f); [Araci, _FinBERT_](https://arxiv.org/abs/1908.10063)                                                                                                                              |
| 18B    | For each stock, similarity-weighted 21- or 63-session trailing return of its mutual top-eight positive-cosine peers in other GICS sectors, minus its own trailing return. Rebuild the graph on accepted 10-K changes; missing, expired, and same-sector descriptions supply no edges.                                                                            | [Hoberg & Phillips, _Text-Based Industry Momentum_, JFQA 2018](https://www.cambridge.org/core/journals/journal-of-financial-and-quantitative-analysis/article/textbased-industry-momentum/6E04891A7AD30C24C21CBDE37EC06BF4). The paper uses SIC and product text; ALPHA-18 uses GICS and frozen transformer embeddings. |
| 18C    | Quarterly gross profit / assets, negative accruals `-(net income - operating cash flow) / assets`, sequential change in ROA, and seasonal net-income SUE. At least two components must be present.                                                                                                                                                               | [Novy-Marx, _The Other Side of Value_, JFE 2013](https://doi.org/10.1016/j.jfineco.2013.01.003); [Sloan, _Do Stock Prices Fully Reflect Information in Accruals and Cash Flows About Future Earnings?_, TAR 1996](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=2598)                                             |

ALPHA-15 supplied the parser, filing-session alignment, and CIK corrections: `MMC` maps to `MRSH` / `0000062709`; include predecessor BlackRock `0001364742` and Exxon `0000034088`. The [prior report](alpha15-edgar-pead.md) also identified stale positions caused by a no-trade band. ALPHA-18 forces `exit_zero_targets=True`; an expired or replaced filing does not keep its old position between reviews.

The Auto Ontology gateway was ready for `agents` and `bayn`. Its catalog question found neither an EDGAR/Company Facts research tape nor a historical SIP tape. The closest entry was the intraday alpha baseline preparation record, not a price or filing dataset. The [ontology delta](alpha18-ontology-delta.json) is a proposal only. It does not add a live relation or change the catalog seed.

## Input and lookahead controls

- **Market:** The registered S3 SIP daily tape and dev-only 5-minute tape, authenticated by the SHA-256s and row-count contracts in `pure-etf-dual-horizon-data.ts` and `noise-area-study-data.ts`. The frozen 138-name sector map includes MMC. The registered B0 replay charges 5 and 10 bp round trip. The Macro V3 replay and ALPHA-18 cost surface use basis points per side. This preserves the published combined baseline rather than doubling the B0 fee. B0 is a benchmark, not an ETF leg in the stock book. During Galactic export, the combined daily object is authenticated end to end; post-cutoff rows are discarded before decoding prices. No sealed intraday tape or sealed calendar is opened in dev.
- **EDGAR text:** [SEC submission history and primary documents](https://www.sec.gov/search-filings/edgar-application-programming-interfaces). One shared six-per-second requester sets `ProomptengLabResearch research@proompteng.ai`. It reads raw documents in memory and strips hidden inline XBRL, scripts, and styles. The lexical comparison reads the full cleaned body plus extractable MD&A and Risk Factors. IDF fits only the two admitted documents, not other filings. Annual Item 1 business text is a separate input for the graph. EDGAR timestamps use New York time and the verified session calendar. Acceptance at or after 16:00 ET, or 13:00 ET on a half-day, rolls forward. Unknown acceptance time also rolls forward. A Q1 cannot compare to a nonexistent Q4 10-Q.
- **XBRL:** Company Facts enters by `filed`, never by fiscal-period `end` or frame. The date-only release first becomes usable on the next session. Only periodic USD US-GAAP observations qualify. Accession vintages can revise later snapshots, not earlier ones. Same-day conflicts at the chosen tag priority are excluded. Comparable quarterly flows use direct values or subtract the prior filed YTD balance from the same fiscal-year start. Gross Profit is a fallback for unavailable matching revenue and cost tags. SUE scales seasonal changes using earlier seasonal changes; it does not use analyst forecasts. Missing accounting evidence is not zero.
- **Dense path:** Frozen [ProsusAI/finbert, revision 4556d130](https://huggingface.co/ProsusAI/finbert/tree/4556d13015211d73dccd3fdd39d39232506f3e43), FP16 on L4, fixed 32 × 256-token batches with up to three spaced chunks per section. Masked mean pooling gives unit vectors. FinBERT sentiment is `P(positive) - P(negative)`. The body is sampled for dense inference, not for lexical counts. No model fit, vocabulary fit, or embeddings normalization uses a cross-time corpus.
- **Limits:** The study is conditional on the verified retrospective roster and fixed sector map, not historical S&P membership or time-stamped GICS reclassifications. Stock-vs-stock construction removes the ETF comparison asymmetry, not survivorship bias. The frozen pretrained model is a retrospective feature extractor, not a model that was available to trade in 2016. Company Facts exposes accession vintages, not a historical snapshot of what its API served on every date. A name without comparable filings, tags, continuous prices, or reciprocal peers can have no signal. The published RTX corporate-action gap is excluded with a prior lagged close-out; the [distribution had been announced on March 11, 2020](https://investors.rtx.com/news-releases/news-release-details/united-technologies-board-directors-approves-separation-carrier).

## Portfolio and preregistered tests

The [implementation](../../src/bayn_research/models/sec_nlp_lazy_prices.py) registers 19 candidates before reading ALPHA-18 returns: lexical, dense plus sentiment, and their equal blend at 21/63/126 filing-session holds; TNIC at both momentum windows and two cadences; XBRL quality at both cadences; and A+B, A+C, B+C, and A+B+C. Each combo requires all its constituent pillars. Features are centered cross-sectional ranks and are sorted into upper/lower thirds inside each GICS sector.

The optimizer starts from a signed unit-risk aim using strictly trailing GK20 volatility. It projects in risk coordinates against sector and rolling PCA constraints, removes sign reversals, and caps individual weights at 5%. Sector totals, net dollars, and trailing 126-session PCA exposures are zero at execution targets. Exact equal per-name risk is not generally feasible with these constraints. Holdings drift between reviews. The signal observed at session `t` executes at the close of `t+1`; it earns no `t` or `t+1` return. The three staggered phases average realized returns and charged turnover without assuming internal crosses.

CPCV uses six groups, three test groups, 20 splits, a 20-session purge, and a five-session embargo. Splits score fixed, causal daily payoff paths; they do not fit across split boundaries or relaunch holdings at each block. PBO uses the entire registered family. DSR deflates over all registered trials using [Bailey and López de Prado](https://davidhbailey.com/dhbpapers/deflated-sharpe.pdf). Fees are 2/5/10/15/25 bp per side on drifted traded notional plus 50 bp/year on held short notional. One-way turnover is half L1, annualized at 252 sessions. The concentration test reruns the finalist's peer graph, ranks, PCA, risk sizing, and portfolio after removing the largest one and three realized squared stock P&L contributors.

**Dev gate:** At least 1.00 Sharpe at 5 bp and 0.85 at 10 bp, PBO below 0.25, DSR above zero, at least 16 of 20 positive test splits, absolute correlation below 0.20 to each baseline, and one-way turnover no greater than 8× per year. Check both relevant price tiers. The one selected finalist must keep both dev Sharpe floors without its top contributor. No CPU diagnostic, subset, comparison to a baseline threshold alone, or missing GPU telemetry can clear qualification.

**Holdout gate:** An exact SHA-256 binds the finalist, registered protocol, study source, and dev packet. Only then may Galactic claim the exclusive score lock and open the verified `2024-01-02..2026-11-25` inputs. Keep the lock after an interrupted attempt. Require Sharpe of at least 1.10/1.00 at 5/10 bp, absolute correlation below 0.20 to both exact baselines, and positive lift at both costs over the verified 50/50 B0 + Macro V3 baseline of 1.924/1.471. The fixed test blend is 37.5% B0, 37.5% Macro V3, and 25% ALPHA-18.

## Development evidence

**Colab L4: FinBERT smoke passed; full run blocked at file transfer.** Earlier allocation attempts returned `Precondition check failed.` A later attempt allocated the owned `bayn-alpha18-l4` runtime and session. The live `get_runtime` response omitted `connectionInfo`, as the [gateway policy](../../../../agents/src/colab-mcp/policy.ts) requires. The verified Galactic packet was not transferred. The smoke test fetched only pinned public source and two AAPL 10-K filings, accepted on [2022-10-27](https://www.sec.gov/Archives/edgar/data/320193/000032019322000108/aapl-20220924.htm) and [2023-11-02](https://www.sec.gov/Archives/edgar/data/320193/000032019323000106/aapl-20230930.htm). It fetched no market data, submission indexes, or Company Facts payloads.

The pinned FP16 encoder ran on `NVIDIA L4` with PyTorch `2.14.1+cu130` and CUDA `13.0`. The probe capped each extracted section at its first 3,300 words. Appending the 2023 filing left the 2022 section vectors and sentiment scores bitwise unchanged. The warm, two-filing pass processed 8 sections and 6,096 tokens in 0.061926 seconds (98,440 tokens/s, including tokenization but excluding model load). This is a two-filing measurement, not full-roster throughput. Immediately after the smoke test, `delete_runtime` succeeded for `runtimes/run-649a63c918f5-bayn-alpha18-l4`; the scoped `list_runtimes` confirmed it was absent.

**Galactic input proof:** 2,012 sessions, 138 stocks. SEC returned 5,955 periodic filings (1,488 10-K and 4,467 10-Q). Of these, 4,374 aligned to a dev session and 1,581 supplied pre-sample history. There were 138 of 138 issuers with filings and 138 with facts, with zero ingestion errors. The corpus provided 1,345 annual YoY, 2,961 quarterly QoQ, and 4,050 same-quarter YoY comparisons. It also contained 1,384 annual Item 1 business sections, 1,413 annual and 4,237 quarterly MD&A sections, and 1,431 annual and 3,723 quarterly Risk Factors sections. The cutoff retained 113,803 Company Facts observations. Finite accounting coverage summed to 166,778 stock-days for gross profitability, 268,923 for accruals, 268,669 for ΔROA, and 265,773 for SUE.

The compact SEC cache was 23,464,645 bytes. Raw primary documents remained in memory. The Galactic packet's maximum date was `2023-12-29`.

| Verified dev reference        |      5 bp |     10 bp |
| ----------------------------- | --------: | --------: |
| B0, registered round-trip fee | +0.583651 | -0.052337 |
| Macro V3, fee per side        | +1.068713 | +1.046320 |
| 50/50 B0 + Macro V3           | +1.047819 | +0.478552 |

These are baseline replays, not ALPHA-18 returns. Passing twice the label to B0 would produce a different comparator: for example, `-0.052337` rather than `+0.583651` on the 5 bp row. The registered convention reproduces the ALPHA-15 dev mix rounded to 1.048 and 0.479. The sealed baseline values used by the gate were not re-evaluated.

**Causality checks:** All 138 real filing histories produced the same prefix when the calendar was cut at `2020-01-02`. Changing 39,121 XBRL observations first available after that cutoff left every quality prefix byte unchanged. A six-stock CPU diagnostic used 12 real annual descriptions and the verified SIP closes. Appending the six future descriptions left the six preceding FP32 FinBERT encodings and sentiments unchanged. TNIC graph hashes and both momentum windows matched bitwise through `2022-12-30`. This is a code-path diagnostic, not L4 telemetry or a performance result. The unit suite separately covers portfolio weights, exact cost arithmetic, and one-shot locking.

**Unmeasured:** ALPHA-18 Sharpe at all five tiers, turnover, CPCV/PBO/DSR, correlations, concentration stress, full-roster embedding throughput, and TNIC/CPCV speedups. No candidate was scored or frozen. `sealed_holdout.status = "untouched"`, `looks_consumed = 0`. See the [machine receipt](../receipts/alpha18-sec-nlp-lazy-prices-tnic.json). The ledger schema rejects extension fields, so the sealed state is under `holdout_cost_surface.sealed_holdout`.

| Identity                             | SHA-256                                                            |
| ------------------------------------ | ------------------------------------------------------------------ |
| Study source                         | `1e9bb0300715a4f0924d227af5abe07ab50e1d585c215bcab4e17897835efcac` |
| Registered protocol                  | `65f97074881967a25eb7dea106eef4fa9baf5eb48a40df585a5c48a5dec113f7` |
| Admitted market + compact SEC packet | `02c75899004bc4062b1fec570cf6302a66e47cc75efed62a67d5d91e049d037d` |

## Reproduce

On Galactic, use the verified SIP export below and the archived sector map, then prepare the dev-only SEC inputs. The collector resumes completed per-symbol compact files only within the same cutoff. Use a new output directory for a different cutoff and retain the packet digest, not the raw responses.

```sh
uv run --directory services/bayn/research --extra dev --with lxml==6.1.1 python -c '
import json
from pathlib import Path
from bayn_research.models.sec_nlp_lazy_prices import _data_digest, load_market, load_sec_inputs, prepare_sec_inputs
root = Path("/tmp/bayn-alpha18")
roster = json.loads((root / "roster.json").read_text())
prepare_sec_inputs(roster, root / "sec")
market = load_market(root / "market.json.gz")
print(load_sec_inputs(root / "sec", market.symbols).coverage)
print(_data_digest(root / "market.json.gz", root / "sec", market.symbols))
'
```

Upload only the verified dev packet and research source through an authorized Colab file transfer. Do not fetch SEC submission indexes or unfiltered Company Facts from Colab; those endpoints include later filings. On `bayn-alpha18-l4`, set `OPENBLAS_NUM_THREADS=1`, use PyTorch with CUDA and `transformers==4.57.3`, and run the following cell with the packet at `/content/alpha18` and the research package on `PYTHONPATH`. The trusted digest is the Galactic command's output, not a fresh digest computed from untrusted uploaded bytes.

```python
from pathlib import Path
from bayn_research.models.sec_nlp_lazy_prices import develop

root = Path("/content/alpha18")
result = develop(root / "market.json.gz", root / "sec", expected_inputs_sha256=galactic_digest)
```

Retain the returned aggregate metrics only. Delete this session and its owned runtime immediately after compute and confirm the scoped runtime listing no longer contains the returned runtime ID. The L4 path measures actual FinBERT chunks/tokens per second, cosine-matrix CPU/CUDA parity and elapsed time, and five interleaved CPU/CUDA timings of the same CPCV fold reductions. It also compares byte prefixes after changing future XBRL facts, document encodings, and prices on the same session grid. These measurements are not claimed when the runtime cannot be provisioned.

### Verified dev market export

Create `/tmp/bayn-alpha18` on Galactic, then run the following with `bun -e` from `services/bayn`. Use the existing read-only archive identity and Bayn workspace dependencies. The snippet writes the verified roster and dev packet. It has no sealed mode.

```ts
import { NodeRuntime } from '@effect/platform-node'
import { Effect, Result } from 'effect'
import { Profile, universe } from '@/src/strategy/macro-etf-core/policy'
import { replayMacroEtfCoreSignals } from '@/src/strategy/macro-etf-core/signals'
import { start } from '@/tools/multi-account-daily-sleeves/walk-forward'
import { replayCashV3 } from '@/tools/multi-account-daily-sleeves/walk-forward-v3'
import { loadDevelopment, sources, withArchive } from '@/tools/noise-area-study-data'
import { baskets, capital, createReplay, netAt, prepare, splits } from '@/tools/noise-area-study-replay'
import { base, verifyBaseline } from '@/tools/research-10yr-qqq-smh-conditioning'
import { normalizeResearchCalendar, requireAlignedSessions } from '@/tools/research-lib/calendar'
import { countArchiveLines, withS3Archive } from '@/tools/research-lib/s3-archive'
import { receipts, tapeReceipt } from '@/tools/research/etf/pure-etf-dual-horizon-data'
import { closeEvidence } from '@/tools/research/macro-etf-core/macro-etf-core-dual-horizon-data'
NodeRuntime.runMain(
  Effect.gen(function* () {
    const first = '2016-01-04',
      last = '2023-12-29'
    const { daily, macro } = receipts.datasets
    const { calendar, b0 } = yield* withArchive(async (a) => {
      const dev = await loadDevelopment(a)
      const calendar = normalizeResearchCalendar({
        query: { start: first, end: last },
        response: await a.json(sources.development.calendar, sources.development.calendarSha256),
      })
      const b0 = [...prepare(dev.days, baskets.B0)].map((day) => ({ date: day.date, ...createReplay(day)(base) }))
      requireAlignedSessions(calendar, b0)
      verifyBaseline(b0.slice(0, splits.train.count), 'train')
      verifyBaseline(b0.slice(splits.train.count), 'validation')
      return { calendar, b0 }
    })
    const roster = yield* withS3Archive(async (a) => {
      const r = (await a.readJson(daily.prefix + '/MANIFEST.json', daily.manifestSha256)) as {
        sectorMap: Record<string, string[]>
      }
      return r.sectorMap
    })
    yield* Effect.promise(() => Bun.write('/tmp/bayn-alpha18/roster.json', JSON.stringify(roster)))
    const sectors = Object.fromEntries(Object.entries(roster).flatMap(([s, ss]) => ss.map((sym) => [sym, s])))
    const symbols = Object.keys(sectors).sort(),
      days = new Map(calendar.map((d) => [d.date, new Map<string, number[]>()]))
    const grid = yield* withS3Archive(async (a) => {
      for (const receipt of [daily, macro]) {
        await a.readJson(receipt.prefix + '/MANIFEST.json', receipt.manifestSha256)
        const n = await a.readGzip(
          tapeReceipt(receipt),
          countArchiveLines((line) => {
            const a = line.indexOf('\t'),
              b = line.indexOf('\t', a + 1),
              date = line.slice(a + 1, a + 11)
            if (date < first || date > last) return
            const day = days.get(date),
              symbol = line.slice(0, a)
            const v = line
              .slice(b + 1)
              .split('\t')
              .map(Number)
            if (
              !day ||
              day.has(symbol) ||
              v.length !== 6 ||
              v.some((x) => !Number.isFinite(x) || x <= 0) ||
              v[1] < Math.max(v[0], v[3]) ||
              v[2] > Math.min(v[0], v[3])
            )
              throw Error('Invalid dev row ' + symbol + '/' + date)
            day.set(symbol, v)
          }),
        )
        if (n !== receipt.rows) throw Error('Wrong SIP row count')
      }
      const frames = calendar.map(({ date, openMs, minutes }) => ({
        date,
        openAt: openMs,
        closeAt: openMs + minutes * 60_000,
        bars: new Map(
          universe.flatMap((s) => {
            const bar = days.get(date)?.get(s)
            if (
              !bar &&
              !((s === 'XLC' && date < '2018-06-19') || (s === 'XLRE' && ['2016-01-25', '2016-02-16'].includes(date)))
            )
              throw Error('Macro gap ' + date + '/' + s)
            return bar ? [[s, { open: bar[0], high: bar[1], low: bar[2], close: bar[3] }]] : []
          }),
        ),
      }))
      const f4 = new Map(
        Result.getOrThrow(
          replayMacroEtfCoreSignals(
            { schema: 'bayn.macro-etf-core-policy.v1', profile: Profile.F4 },
            closeEvidence(frames),
          ),
        ).map(({ executionDate, weights }) => [executionDate, weights]),
      )
      const baselines = Object.fromEntries(
        [5, 10].map((bp) => {
          const path = replayCashV3(
            frames,
            frames.map(({ date, bars }) => ({ date, bars, f4: f4.get(date), o1: undefined })),
            bp,
          )
          return [
            bp,
            path.map(({ f4, o1 }, i) => {
              const prior = path[i - 1] ?? start,
                b = netAt(b0[i], bp)
              if (b === null) throw Error('Invalid B0 daily return')
              return [b / capital, (f4 + o1) / (prior.f4 + prior.o1) - 1]
            }),
          ]
        }),
      )
      return {
        dates: calendar.map((d) => d.date),
        minutes: calendar.map((d) => d.minutes),
        symbols,
        sectors: symbols.map((s) => sectors[s]),
        ohlc: calendar.map(({ date }) => symbols.map((s) => days.get(date)?.get(s)?.slice(0, 4) ?? null)),
        baselines,
      }
    })
    yield* Effect.promise(() => Bun.write('/tmp/bayn-alpha18/market.json.gz', Bun.gzipSync(JSON.stringify(grid))))
    console.log(grid.dates.length, grid.dates[0], grid.dates.at(-1), grid.symbols.length)
  }),
)
```

The sealed scorer takes a local SIP-export callback and does not invoke it without a hashed, dev-qualified finalist and an exclusive lock. If qualification succeeds, the callback must verify the registered sealed S3 receipts, append the sealed calendar and B0 replay, verify its baseline, and write the combined packet in the same format. The scorer then prepares SEC evidence on Galactic. Never call the callback ahead of the lock or transfer its output to Colab.
