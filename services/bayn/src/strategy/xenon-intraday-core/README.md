# `xenon-intraday-core` (`bayn.xenon-intraday-core-policy.v1`)

## Jev v57 PAPER

Jev v57 runs the frozen Xenon v2d two-phase signal on the existing Alpaca sandbox account.
The protocol rejects live brokers. The separate v2c morning variant remains available only for research.

The planner uses ten completed regular sessions from the IEX archive and completed bars from the current session.
It evaluates the opening signals at 09:32 and 10:00 ET and the afternoon signal at 12:31 ET on full days.
Each cycle owns one protected position. Subsequent legs require confirmed fills and protection for earlier legs.
The execution layer enforces the existing V7 account limits, a 5 bp entry collar, short eligibility and bid depth.
Bayn supplies the broker-required take-profit leg at 15% and retains the planner's protective stop and timed exits.
These execution rules can change fills and returns relative to the simulation.

## Historical results

The operator authorized a PAPER trial despite the negative January–March replay. The 243-session continuous
simulation averaged $201.72 net per day on fixed capital. The 10× benchmark was $347.15 per day.
The April–December results below start separately with no January–March state.

All values below are simulated net USD per session on fixed **$92,905.77** capital across all dates (idle days included). Every April–December 2026 session (`182` sessions) is **known research data**; the January–March 2026 (`61` sessions, 797,089 raw minute bars across 17 symbols) separate historical replay is now also known and cannot be reused as unseen evidence for revisions.

| Evaluation Window / Condition                                              |      Xenon v2d (`380d8c16`) |      Prism v4d (`ea2e80d0`) | Notes                             |
| -------------------------------------------------------------------------- | --------------------------: | --------------------------: | --------------------------------- |
| Jul 1 – Dec 18, 2026 (120d known research, v1 harness)                     |                  +$365.26/d |                  +$333.17/d | Original search window            |
| Apr 1 – Dec 18, 2026 (182d known research, v2 median depth)                |    +$276.76/d (`DD $3,615`) |    +$228.25/d (`DD $4,271`) | Reproduced bit-for-bit            |
| Apr 1 – Dec 18, 2026 (182d known research, SOR + 10 bp)                    |    +$354.40/d (`DD $3,905`) |    +$337.83/d (`DD $5,535`) | Known research window             |
| **Jan 2 – Mar 31, 2026 (61d separate historical replay, v2 median depth)** | **−$32.50/d (`DD $9,708`)** | **−$69.80/d (`DD $9,033`)** | **FAILED — rules out activation** |
| Jan 2 – Mar 31, 2026 (61d, SOR + 10 bp)                                    |                   −$49.76/d |                  −$112.43/d | FAILED                            |
| Jan 2 – Mar 31, 2026 (61d, SIP signals)                                    |                  −$113.03/d |                   −$63.54/d | FAILED                            |
| Jan 2 – Mar 31, 2026 (61d, 2× modeled costs)                               |                   −$94.46/d |                  −$105.56/d | FAILED                            |
| Jan 2 – Mar 31, 2026 (61d, strict v53 policy)                              |                   −$14.38/d |                   −$25.46/d | FAILED                            |
| Jan 2 – Mar 31, 2026 (61d, matched $2,500 DD scaling)                      |                    −$8.37/d |                   −$19.32/d | FAILED                            |

**Jan–Mar 2026 attribution (shared account):**

- **Xenon v2d:** 425 trades, +$1,797.59 gross − $3,235.41 modeled slippage − $544.39 fees = **−$1,982.20** (`F3` morning `+$2,708.58`, `F1` macro `−$2,247.94`, `P2` afternoon `−$2,442.84`; profitable in March only).
- **Prism v4d:** 303 trades, **−$4,257.68** (`W1B +$2,000.11`, `W1 −$2,398.70`, `W2 −$1,583.59`, `P2 −$2,275.50`; profitable in March only).
- **Additional known failed/weak gates (Apr–Dec 182d research window):**
  - `S0_STRICT_V53`: `+$83.78/d` (`DSR45 0.409` fail; max DD `$5,329`).
  - Track D execution stress failures: `lagged_iex_2x` (`+$212.21/d`, `DSR45 0.690` fail), `window_iex_1x` (`+$112.05/d`, `DSR45 0.386`, `DD $6,731`, `5/9` mo+), `window_sip_1x` (`+$97.58/d`, `DSR45 0.297`, `DD $6,959`, `6/9` mo+), and `window_iex_2x` (`+$39.07/d`, `DSR45 0.057`, `DD $10,173`, `4/9` mo+).
  - Track D `M100` DSR sub-criterion: `M100` was not reported in the archived Track D JSON (`dsr` computed `M1` and `M45` only), so `dsr_M100_ge_0_70` defaulted to `false` on both `lagged_iex_1x` (`+$308.38/d`, `DSR45 0.964`) and `lagged_sip_1x` (`+$288.64/d`, `DSR45 0.947`) despite passing the primary `M45 >= 0.80` Track D gate.
  - Breakeven ratchet sensitivity: `BE20` (`+$128.09/d`, `-53.7%`) and `BE30` (`+$156.15/d`, `-43.6%`), disabled via `breakevenRatchet: null`.
  - `#17471` pending-collateral allocator at `1xCash` (`+$208.46/d`, `-24.7%` vs `+$276.76/d` `MED` headline and below the `$347.15/d` 10× target).

## Python-to-TypeScript Parity Verification

- **Authentic 182-session golden planner parity (Apr 1 – Dec 18, 2026 real IEX/SIP research archive):** verified against the private golden archive retained at `s3://agents-artifacts/bayn-research-results/BAYN-JEV-20261220-XENON/6fe420d99a724150e624ba4d7218b487ecc092895477c760508bcb66fb60fb23.json.gz` (SHA-256 `6fe420d99a724150e624ba4d7218b487ecc092895477c760508bcb66fb60fb23`, excluded from public git) across all **910 recorded decision-minute callbacks per variant** (with open positions replayed from the frozen Python harness):
  - `v2d_2phase` (`380d8c16`): **1,810 orders** (`1,287` ENTER, `523` EXIT), **0 mismatches**, canonical order-stream SHA-256 `f0db2b174205115f4a064f01ab281410f2f1fd68d1509f16d87a02f65045bb48`.
  - `v2c_prenoon` (`2a6ca1bd`): **898 orders** (`822` ENTER, `76` EXIT), **0 mismatches**, canonical order-stream SHA-256 `aeaf965a59947a72a6675ecf939312bf2920447905201f07ed5ed9fe100fb402`.
  - Independent verification additionally confirmed identical orders across all **243 sessions** (182 Apr–Dec + 61 Jan–Mar) in both continuous and restored state.
  - Re-run locally with private archive (explicitly skipped in CI when `XENON_GOLDEN_182D_PATH` is unset; fails closed if a configured path is missing or its SHA-256 mismatches): `XENON_GOLDEN_182D_PATH=/path/to/6fe420d99a724150e624ba4d7218b487ecc092895477c760508bcb66fb60fb23.json.gz bun test src/strategy/xenon-intraday-core/xenon-intraday-core.test.ts`.
- **Synthetic 182-session multi-regime CI parity (zero market data; separately labeled):** deterministic `xorshift32(0x58454E4F)` CI suite exercising all 10 tags, half-days, and `hasPrevDay=false` continuity breaks (`v2d_2phase`: 1,780 orders, SHA-256 `b0224ce3fc1886f3872e0e80da802a8b3a2b3845d39ebcd8bd58ee4fe40055f9`; `v2c_prenoon`: 910 orders, SHA-256 `6bd187016c0849439e12c0e593d4340e3dcd6e3efc16f31ceae1dc3517725c41`).

## Implementation Contract & Known Differences vs Frozen Python Harness

- **Candidate universe & position boundary:** `XenonIntradayCorePlanner` enforces `policy.candidateSymbols` (17 equities, excluding `SPY`) on market rows AND open positions at the `onSessionStart` / `onBar` / `onSessionEnd` boundary; callers should supply strategy-owned positions, and non-allowlisted rows or holdings cannot alter candidate entries or trigger `P2_EXIT` liquidations.
- **Deterministic tie-breaking:** `rankNorm` uses deterministic ascending symbol-index tie-breaking (`np.argsort(..., kind='stable')` equivalent) rather than NumPy's platform-dependent default `quicksort`. Bar-0 rank ties occurred on 2026-08-26 (`AAPL`/`COHR`) and 2026-10-20 (`AMD`/`MRVL`), and deterministic tie-breaking did not change the replayed 182-session authentic order streams.
- **Bayn protective bracket adapter:** `planXenonProtectiveBracket` is a Bayn-specific `bigint` micros helper not present in the Python harness. It defaults `safetyTakeProfitPriceMicros` to `null` (matching frozen Python `target_price=None`) and quantizes entry limits inward (`DOWN` for LONG, `UP` for SHORT) so post-quantization entry offsets never exceed `maximumEntryLimitSlippageBps` (`10 bp`).
- **Caller contract (`decision.ts`):** Callers supply causally forward-filled minute bars paired with explicit validity masks, carry `nextSessionState` sequentially across decision minutes, persist end-of-day history via `onSessionEnd`, and own downstream execution semantics for `orderedSymbols`.
