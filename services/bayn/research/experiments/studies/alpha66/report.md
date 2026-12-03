# ALPHA-66 Intraday training history selection

**Decision** `NO_PROMOTION`.

Chalvatzis's November 17, 2026 preprint found that the training history associated with the best equity rank correlation varied by forecast horizon. We tested that idea with the same four-feature ridge model and six selected training months in both arms. The comparator used the six latest complete months. The candidate sampled six of the latest twelve with a six-month recency half-life. Each monthly refit used only prior months. [Paper](https://arxiv.org/html/2611.23126v1#S5)

The frozen pilot used 753 development sessions from 2021 through 2023, ten liquid U.S. stocks, SPY-relative inputs and targets, and 36 monthly test folds. It evaluated one possible long every 30 minutes after the opening half hour, entered five minutes after the decision, and used a 5-, 15-, or 30-minute hold. It fixed the primary endpoint at 15 minutes and charged 5 bp per executed side. Two origins had incomplete input features, and all selected trades had a modeled entry and exit price.

| Horizon | Contiguous mean daily log bp | Recency mean daily log bp | Paired change |
| ------- | ---------------------------: | ------------------------: | ------------: |
| 5 min   |                      -112.85 |                   -113.35 |         -0.50 |
| 15 min  |                       -97.57 |                   -100.93 |         -3.36 |
| 30 min  |                       -89.99 |                    -90.09 |         -0.10 |

The 90% paired five-session block interval at the primary endpoint was **−9.15 to +2.26 log bp per day**. The candidate's absolute interval was **−110.20 to −91.84 log bp per day**. The primary paired increment totaled +550 bp in 2021, −2,963 bp in 2022, and −119 bp in 2023. Recency changed 4,113 primary decisions, producing 8,281 trades versus the comparator's 8,214. Its estimated break-even incremental cost was 0.41 bp per side. Both arms had negative cumulative log growth at 2, 5 and 10 bp per side at every measured horizon.

The fixed roster and next-bar opens make this an execution-price proxy. The experiment establishes a rejection of this implementation under the modeled costs. It supplies no broker fill, queue, capacity, allocated market-data cost, or frozen native B0 evidence. OBSERVE authority and the sealed holdout remained intact.

The local NumPy run completed 90,000 paired resamples across block lengths of three, five and ten sessions. Colab reported T4 unavailability. The L4 request produced no connected session or result, and the session manager showed zero active runtimes. The Colab notebook contains only derived development-day returns and the bootstrap code.
