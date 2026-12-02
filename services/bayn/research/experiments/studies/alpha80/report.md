# ALPHA-80 quote persistence against signed flow

**The frozen sleeve failed its development gates.** The supervisor ran the exact bundle on NVIDIA L4 CUDA.
Liquidation marks were too sparse, some exits went unpriced, and the matched-control gates failed. The decision
applies to this rule and source. Complete net P&L is unknown.

## Mechanism and comparison

Fleeting locks and depleted quotes in consolidated NBBO can inflate estimates of sub-millisecond clustering.
ALPHA-80 adapts the persistence idea to a single venue, Nasdaq BX. The rule waits for the local best bid and offer
to remain unchanged for at least 1 ms on the modeled receive clock before it can act. [Lee (2026)](https://arxiv.org/abs/2610.36317)

Long and short use mirrored conditions. Compare both touch prices to their values one second earlier. A durable
upward migration against robust selling is a long hypothesis; a downward migration against robust buying is a short
hypothesis. Printable executions at a displayed pre-event touch identify the opposite resting side. Hidden,
price-improved and off-touch prints are unknown, and the direction has to survive assigning all unknown shares against
it. Crosses and nonprintable fragments do not enter signed flow. Breaks reverse an in-window print only after the
break is observed. The raw-quote, flow-only, persistence-only and cash controls are frozen alongside the candidate.

- [ALPHA-69](../alpha69/report.md) sought a long semiconductor lag against sector and market factors; quotes were a
  post-signal gap check. This test has no bars, relative factor or gap ranking.
- [ALPHA-72](../alpha72/report.md) stopped at missing common trade/quote ordering in separate historical SIP endpoints.
  The BX file supplies native sequence and referenced executions, but not original Bayn receive times.
- [ALPHA-76](../alpha76/report.md) followed buying pressure and positive queue imbalance at a nearly flat midpoint.
  ALPHA-80 requires a price migration **against** the flow and tests both directions, without a queue-imbalance signal.
- [ALPHA-77](../alpha77/report.md) fitted a long-only selector on one-second features. ALPHA-80 has no training or
  threshold search, and compares a causal 1 ms filter against the same rule without the wait.
- [ALPHA-78](../alpha78/report.md) tested a same-price bid-depth refill after a stock-specific drop and sold after
  120 seconds. ALPHA-80 requires both prices to migrate and holds for 30 seconds; displayed size limits fills,
  not direction.

## Verified source boundary

[Official Nasdaq BX files](https://emi.nasdaq.com/ITCH/Nasdaq%20BX%20ITCH/) and the
[ITCH specification](https://nasdaqtrader.com/content/technicalsupport/specifications/dataproducts/NQTVITCHSpecification.pdf)
define the source. The full compressed files matched the official lengths; ETags matched the download responses.
The last file resumed with a verified `206` byte range after full GET timed out. The published checksum link for
`20190530.BX_ITCH_50.gz.md5sum` returned HTTP 404. The private manifest contains SHA-256 computed over each complete
download, gzip validation, ordered reconstruction hashes, and the code and rules hashes. All sessions reached the
final message marker. No selected symbol had a broken trade; a synthetic regression exercises a break that arrives
after a trade and verifies that it does not rewrite the past.

| Partition  | Session    | Sequenced frames | Selected book/flow rows | Signed prints | Unknown prints |
| ---------- | ---------- | ---------------: | ----------------------: | ------------: | -------------: |
| Diagnostic | 2019-05-30 |       36,458,117 |                 286,719 |        10,377 |          4,470 |
| Diagnostic | 2019-07-30 |       28,734,686 |                 168,992 |         8,120 |          4,012 |
| Diagnostic | 2019-08-30 |       33,966,990 |                 485,303 |        10,454 |          3,718 |
| Evaluation | 2019-10-30 |       29,935,874 |                 209,398 |         8,737 |          4,552 |
| Evaluation | 2019-12-30 |       29,156,757 |                 327,697 |        13,153 |          2,601 |
| Evaluation | 2020-01-30 |       53,268,643 |                 492,150 |        16,287 |          4,981 |

The archive supplies exchange event timestamps and file order. The frozen replay uses a venue prefix clock in
sequence order and models 1 ms and 10 ms of inbound latency. Entry prices use the venue clock at the delayed
attempt. Event times stayed ordered in all six decoded streams. The replay covers the seven registered stocks
and six development dates. Sealed holdout looks were zero.

## Frozen execution and acceptance

See [preregistration](preregistration.json) for the exact windows and gates. All arms share exogenous minute slots and
the same 50 ms, 1 s and 3 s routing delays, all-or-none touch execution, 10% depth haircut, freshness, risk and fee
rules. Entry uses a one-cent IOC limit around the original touch. Short entries require an unrestricted Reg SHO state;
actual locates, fees, routing, queue position and impact are unobserved. The replay charges 0, 2 and 5 bp per side
in addition to crossing the spread and prorates short borrow. Missing liquidation is not zero P&L. The receipt
separates independently simulated portfolios from intent matches by date, slot, symbol and direction, made before
pricing. Simulated drawdown uses liquidation touch marks with explicit coverage. No Jev or broker calls are needed.

## Supervisor-verified CUDA result

The connected NVIDIA L4 completed all six frozen dates with 28 causal prefix checks per session (168 in total).
The 2019-10-30 repeat was stable. The supervisor reported `go=false` and CUDA receipt SHA-256
`6fb3da34935fe3def4fd1c8e074d775d9398f7915a66dd34e53cab6a9faf1d59`.
The digest and outputs below are supervisor-verified; the full receipt bytes were not in the configured artifact
destination and were not independently read back by this AgentRun.

| Evaluation entry delay | Liquidation-mark coverage | Required coverage | Closed round trips |
| ---------------------- | ------------------------: | ----------------: | -----------------: |
| 1 s (primary)          |                    46.38% |               95% |                 19 |
| 3 s (stress)           |                    38.25% |               95% |                 14 |

Neither delay can meet the minimum of 12 closed round trips on each side: even the pooled counts are below 24.
Unpriced exits make complete net P&L unavailable for the affected cases. The supervisor reported failed
matched-control gates, but did not supply the dollar deltas, modeled entry-fill fractions, turnover, or drawdown.
The delay summary does not break out the 2 and 5 bp per side stresses. No missing values are treated as zero,
and sparse liquidation marks cannot establish the drawdown limit.

## Reproduction and tool outcomes

The baked Bayn runner listed owned runtimes before attempting creation. The first four requests returned
`FAILED_PRECONDITION`, an in-flight fifth request was cancelled, and the later targeted L4 and T4 requests each
returned `FAILED_PRECONDITION`. The T4 response text was `Precondition check failed.` The final owned-runtime list
was empty. The CUDA result above comes from the supervisor's connected L4, not from one of those requests.
This AgentRun used no CPU economic fallback and opened no sealed data.

The private evidence index locates the frozen inputs, archived source bundle and supervisor summary. The source
bundle and summary passed SHA-256 readback. [Evidence index](evidence-index.json)
The archived invocation for an authorized, caller-owned CUDA runtime is:

```sh
python run_frozen.py 05e6dff4665623ed8316ed7c438ead3c780e848f8ff638616dff0331b208f4be
```

The launcher requires CUDA and checks the exact source and program bytes. It evaluates 432,000 cuts per
symbol and date, runs 28 causal prefix checks per date, repeats 2019-10-30 for determinism, and evaluates the
frozen comparison matrix. It writes `cuda-receipt.json` and prints its SHA-256.
