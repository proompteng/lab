# ALPHA-64 Pure ETF execution filter pilot

**NO_PROMOTION.** The two fixed filters failed to improve full-year paired log growth at the 5 bp per-side cost case. This was a development quote-markout pilot. The frozen Pure ETF strategy still needs a paired native execution evaluation for any candidate. The sealed holdout remained untouched.

## Method

Use the 250 regular exchange sessions from January 3 through December 29, 2023. The control is a one-position, long-only approximation of the Pure ETF v3 breakout on QQQ and SMH, with the SPY benchmark. Use the contemporaneous Alpaca IEX ask and displayed size for entry under the 25 bp entry collar. Mark a 30-minute exit to the latest eligible bid up to the scheduled flatten. Both touches incorporate the quoted spread. Charge another 0, 2, 5, 10 or 15 bp per executed side for sensitivity. The two fixed variants reject an entry when quoted spread exceeds 10 bp or the entry-side touch is over 5 bp adverse to the decision bar.

The code retains valued markouts and no-entry days on the same session calendar. There were 287 possible opportunities, 272 valued quote markouts, 14 outside the entry limit and one unresolved exit on December 14. Exclude the unresolved session from all arms. Compare paired daily log-growth differences across the full year and July through December, with 20,000 stationary bootstrap draws each at mean block lengths of three, five and ten sessions. The authenticated Colab runtime supplied a Tesla T4. Paired means matched on CPU and CUDA.

## Result

Additional fee and slippage sensitivity of 5 bp per executed side. The interval is the 90% stationary bootstrap interval for mean daily lift at block length five.

| Policy                    | Full-year net log growth | Full-year lift | Mean daily lift interval | Divergent sessions |
| ------------------------- | -----------------------: | -------------: | -----------------------: | -----------------: |
| Unfiltered breakout proxy |               −997.39 bp |      Reference |                          |                    |
| 10 bp spread gate         |             −1,005.70 bp |       −8.31 bp |  [−0.408, +0.359] bp/day |           7 of 249 |
| 5 bp adverse-touch gate   |             −1,025.63 bp |      −28.24 bp |  [−0.598, +0.364] bp/day |           7 of 249 |

July through December showed +19.75 and +23.18 bp lift, with four and two divergent sessions respectively. Both intervals crossed zero and both candidate paths lost money under the stated costs. No threshold was retuned. Assumptions include event-time, single-venue quotes, proxy entry and exit marks, long-only exposure and no actual feed-cost allocation. Native fill, protection, borrow and full-fee outcomes were outside this pilot.

## Reproduce

Verify the byte counts and SHA-256 digests in the [private evidence index](evidence-index.json). From the verified code archive, run `python3 build-colab-touch-notebook.py <private-pack.json> colab-touch-evaluation.py <private-output.ipynb>` and execute the resulting notebook on the authorized GPU. The evaluator verifies the pack digest before computing. Compare deterministic outputs with the archived result. GPU seconds vary by runtime.
