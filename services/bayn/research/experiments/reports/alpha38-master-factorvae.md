# ALPHA-38: MASTER + FactorVAE and differentiable Kelly

**Blocked before GPU allocation. No promotion.** The complete development panel and CUDA runner are
ready. The Colab bridge confirmed Pro+ eligibility for all seven registered GPU specifications, but
none could be provisioned. No model training, inference, CPCV scoring, bootstrap, or live checkpoint
parity was measured. CPU training was not substituted. Sealed looks: **0**.

## What ALPHA-38 tests

The [preregistered primary](alpha38-preregistration.md) tests whether 42-session, ETF-guided stock
attention and a causal factor prior can improve net log growth next to B0 and Macro V3. Unlike computing
a signal first and charging trading costs after choosing weights, this model differentiates through
the same risk budget, partial rebalance, and L1 turnover term it uses to form targets. The selected
family, five seeds, held-out split design, and inference method were fixed before requesting a GPU.
The posterior may use matured labels in training only; inference does not receive labels or call it.

The registered panel has 2,012 sessions, 2016-01-04 through 2023-12-29, 138 US equity columns, and 30
ETF state columns. ETF target weights are zero. The universe follows
[TradingScope.lean](../../../formal/Bayn/TradingScope.lean); no crypto series or sealed data entered
the experiment panel. The RTX merger gap remained missing from March 31 through April 3, 2020.
Point-in-time CompanyFacts values are released only after their filing date and missing accounting
values are identified as such. The development pack SHA-256 is
`760b6df6b3a7d7253a9f726e4b5dbe78360cc665004b7c725768856134d2e2d6`;
the admitted projection SHA-256 is `8357875d4c18d959d756157d1f6b07e71950f572843e842fc98b11ef3da4cd82`.

## Observed Colab allocation

| Order | Runtime specification | Result on the completed attempt |
| ----: | --------------------- | ------------------------------- |
|     1 | H100 / STANDARD       | `FAILED_PRECONDITION`           |
|     2 | G4 / STANDARD         | `FAILED_PRECONDITION`           |
|     3 | A100 / HIGHMEM        | `FAILED_PRECONDITION`           |
|     4 | A100 / STANDARD       | `FAILED_PRECONDITION`           |
|     5 | L4 / STANDARD         | `FAILED_PRECONDITION`           |
|     6 | T4 / HIGHMEM          | `FAILED_PRECONDITION`           |
|     7 | T4 / STANDARD         | `FAILED_PRECONDITION`           |

An earlier attempt reached the gateway's `colab_runtime_limit_reached` error on the A100 High Memory
request. The completed attempt obtained a definitive provider rejection for every listed GPU. The
scoped inventory was empty after each attempt and in a fresh follow-up. No session or runtime was
created, so no delete operation was needed. The requested lease was 60 minutes; the 180 KiB paced
payload was staged locally, not transferred. Device name, VRAM, CUDA versions, GPU duration, and
checkpoint digests are unmeasured. Eligibility alone did not establish capacity for this run.

| Evidence                                                                                    | State                        |
| ------------------------------------------------------------------------------------------- | ---------------------------- |
| Canonical net results at 0/2/5/10/15 bp; PBO, DSR, correlations, and portfolio stresses     | Not run                      |
| Live 20-fold CUDA CPCV; 20,000-draw stationary bootstrap, White RC, and Hansen SPA          | Not run                      |
| Recursive Discovery and Shadow Meta-Allocator on the actual candidate paths                 | Not run                      |
| Local data-boundary, RTX masking, posterior separation, neutrality, and future-shock checks | Passed                       |
| Formal CLI interface with synthetic candidate inputs, including real-roster rejection       | Passed; not ALPHA-38 scoring |
| Live checkpoint restore parity                                                              | Not run                      |
| Sealed holdout                                                                              | Unopened, zero looks         |

The current Auto Ontology catalog advertised read-only tools; the ALPHA-38 glossary search returned
no term and the structured question timed out. The checked-in [ontology proposal](alpha38-ontology-delta.json)
does not write to the catalog. The memory bridge did not advertise `record_research_experiment`.
No unmeasured result was written to the research database.

## Evidence and rerun

The [allocation receipt](s3://agents-artifacts/bayn-research-experiments/alpha38/6661ffd084627e23e54c56b7f6db668577ae5cbd467614814552ada5906f1cce.json)
and [preregistered source bundle](s3://agents-artifacts/bayn-research-experiments/alpha38/6c02899e2fb7c79532eaf175eede44ff49b406c098330415b206521a145a90a3.bundle)
matched SHA-256 on private S3 readback. They are not canonical performance artifacts. The bundle
retains the exact attempted source commit `8d32348b5d12c3d4f4c4c9c111a56b2cfd2d65e3`, whose tree is
identical to the [published source](https://github.com/proompteng/lab/tree/e59358a52568c10433e2c1ce277df27230dab73b).
No dataset or model weights are stored in Git.

On the authorized runner, obtain the registered development pack and the SHA-pinned SP100 sector
manifest. Use the existing point-in-time collector, then run against a new private work directory.
Use the current PyTorch GPU environment for the live job; the local preparation and accounting are
not substitutes for CUDA training.

```sh
# Run from services/bayn/research with the research package, Bun, and PyTorch installed.
bayn-playground context --format json
bayn-playground dev-pack
python -m bayn_research.data.xbrl_payout "$SECTOR_MANIFEST" "$FACTS"
python -m bayn_research.experiments.run_alpha38 prepare "$PACK" "$SECTOR_MANIFEST" "$FACTS" "$WORK"
python -m bayn_research.experiments.run_alpha38 colab "$WORK"
python -m bayn_research.experiments.run_alpha38 formal "$WORK"
python -m bayn_research.experiments.run_alpha38 publish "$WORK"
```

Continue once the same authorized Colab identity can provision a dedicated GPU. The runner must
return validated GPU results and verified cleanup before publishing canonical, formal, or checkpoint
artifacts. No output grants authority or permission to open the sealed data.
