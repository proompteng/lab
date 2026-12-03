# ALPHA-67 · Repaired Pure ETF close recovery

**Decision** `NO_PROMOTION`. The repaired Pure ETF development replay closed flat with exact reconciliation and lost **$23.61** after fees. The original paired comparison remains ineligible for economic qualification.

| Evidence                       | Recovered observation                         |
| ------------------------------ | --------------------------------------------- |
| Closing reconciliation         | Exact at 21:00:00.094 UTC, zero discrepancies |
| Closing cash and equity        | $9,976.39 on $10,000 starting capital         |
| Positions and orders at close  | Zero positions, zero working orders           |
| Executions                     | Two QQQ fills, 15 shares each                 |
| Gross P&L and fees             | −$23.55 gross, $0.06 fees                     |
| Saved passes                   | 96,333, zero failures or valuation failures   |
| Previously failing checkpoints | Eight unbound no-candidate observations       |

At the eight checkpoints that failed in the original candidate, the repaired engine retained the existing held-position decisions and left the new empty attempts unbound. The replay and deployed image bind the same Bayn runtime source tree.

The saved QQQ buy and sell quantities and prices exactly match the original candidate. Under the retained 2023 tariff and the declared zero incremental market-data charge, the repaired Pure ETF result remains **$25.99 below** the frozen control diagnostic of +$2.38. The control had two failed passes, and neither arm has original receive timing. The sealed holdout was untouched.

Node exhausted its approximately 4 GB JavaScript heap after closing reconciliation and exited with code 134. The native terminal report was absent. The independent recovery verifies every saved gzip journal record, compares the final flat ledger against the isolated PostgreSQL fills, closes the cash calculation, and checks the original matched fill signatures. The exact allocation that exhausted the heap is unverified.

The [evidence index](evidence-index.json) identifies the private recovery archive, original candidate and control artifacts, and the recovered evidence SHA-256. Restoring the recovery archive and using the pinned original candidate archive reproduces the result byte for byte.
