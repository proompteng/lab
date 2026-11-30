# ALPHA-67 Pure ETF and frozen B0 modeled pair

**Decision** `NO_PROMOTION`.

Run both policies on December 5, 2023 with $10,000 of simulated opening capital and the same declared execution assumptions. Use the original frozen B0 strategy and writer and its 16-symbol input universe. Preserve each policy's source input and feature contract. The two input streams contained 3,413,601 identically ordered raw market events for overlapping symbols. Their historical live arrival times were unavailable.

| Arm       | Terminal status | Fills | Native fees | Native net | Net at common 2023 tariff |
| --------- | --------------- | ----: | ----------: | ---------: | ------------------------: |
| Pure ETF  | INCOMPLETE      |     2 |       $0.06 |    -$23.61 |                   -$23.61 |
| Frozen B0 | INCOMPLETE      |     2 |       $0.04 |      $2.36 |                     $2.38 |

The matched fixed-fill tariff difference was -$25.99 for Pure ETF minus frozen B0. Both terminal ledgers were flat and reconciled exactly. The common tariff keeps the fills fixed and applies the dated broker fees. The comparison uses a common zero incremental market-data charge and excludes inference spending because neither strategy dispatched it.

Frozen B0 recorded two market-data failures near its first eligible decisions. Its qualified P&L field remained empty. Captured Kafka timing is required by the registered control contract. One modeled development session cannot establish prospective net growth. The candidate recorded eight durable decision contract failures at subsequent half-hour checkpoints. A second candidate replay reproduced both fill quantities, both prices, and net P&L with a different entry quote offset. The replay measures the economics of the fills it actually modeled. The sealed holdout was untouched.

The private evidence index binds the native ledgers, complete pass histories, priced-fill audit, execution build and source alignment.
