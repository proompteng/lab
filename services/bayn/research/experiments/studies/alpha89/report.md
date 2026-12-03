# ALPHA-89 · Two concurrent positions under the same gross cap

**Decision** `NO_PROMOTION`. Two $1,000 positions increased the number of closes but reduced completed dollar turnover in all 16 paired 5 and 10 bp tests. The two-position arm lost money in every block at those costs.

The replay kept the ALPHA-87 numerical IEX candidate at every decision and used the same signed cap, SIP execution, eligible stop prints, bracket, delay, borrow assumption, and costs. It compared one $2,000 position, one $1,000 position, and up to two $1,000 positions in distinct symbols. Each order reserved capacity until the modeled result was known. The two-position arm stayed within the original $2,000 allocation. At both depth assumptions the results were identical.

| Polling phase | Full-size closes | Two-position closes | Full-size turnover | Two-position turnover | Full-size net at 5 bp | Small control net at 5 bp | Two-position net at 5 bp |
| ------------- | ---------------: | ------------------: | -----------------: | --------------------: | --------------------: | ------------------------: | -----------------------: |
| 0 seconds     |               70 |                 108 |        $270,937.91 |           $202,886.89 |              -$131.45 |                   -$65.07 |                 -$110.93 |
| 1 second      |               68 |                 112 |        $263,729.90 |           $210,918.81 |               -$81.72 |                   -$39.34 |                 -$107.17 |

At 10 bp per side, the two-position arm lost $212.38 and $212.63 respectively. It closed every opened position. The two-position arm was missing at least one open-position mark for 1,657–2,747 seconds per block, so complete drawdown could not be measured. The phases are two alignments of the same five development dates.

Colab used a Tesla T4 and reproduced the previously recorded baseline in all 60 date, phase, cost, and displayed-depth cells. Exact inputs, evaluated code, GPU receipt, results, and the block-level comparison were archived with byte-for-byte readback. No native Jev inference was run, no sealed data was used, and no Paper strategy was changed.
