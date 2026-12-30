# Bayn Jev v49 paper entry repair

The [v47 strategy](v47-protocol-cutover.md) required separate 0.70 confirmations for the setup and the stop.
On the same chart, a valid stop outside support or resistance could fall short of that second threshold even
when the completed bars showed no touch since the structure formed.

## Entry decision

Version 49 uses the same chart and Jev requests. For each funded proposal it requires all of the following.

- Setup support is at least 0.70. Stop support is strictly above 0.50. Their arithmetic mean is at least 0.70.
  Bayn compares the decimal sum before ranking. These numbers describe structural agreement.
- The stop lies strictly below the support or base low for longs, or above the resistance high for shorts.
  A later completed bar touching the stop invalidates the proposal. The verified chart handoff supplies both facts.
- Deterministic target obstruction is absent. Missing evidence fails closed.

The original six inputs still determine rank. The ten-symbol universe, one-position cap, funding, quote,
cooldown, stop, BE30 and close rules are unchanged. Historical v47 decisions retain their original two
thresholds. The isolated v48 challenger has no execution authority.

## Release and recovery

The compiled parameter hash is `f798921adaf56442526402debbe3a72022e5f097d9c2af182b122f4b48f3ec94`.
The protocol hash is `25b8842766f47968a77b9780804f9510c7c7ff6d68fde885d990a862806897cd`. Verify both with
`bun services/bayn/tools/ci/verify-image-metadata.ts`.

1. Roll the code and unbound activation through CI, Kargo and Argo. Migration 248 requires flat, settled,
   reconciled state. It fences the exact previous paper generation. Other holds must be investigated.
2. Verify that both status replicas and the controller agree on clear OBSERVE for the promoted image.
   In a separate reviewed change, follow the [mandate rotation procedure](../../argocd/applications/bayn/README.md#research-mandate-rotation)
   for the same sandbox account and limits. Preserve the broker credentials.
3. Verify the hook, matching broker feed and controller, fresh reconciliation and PAPER authority. Check actual
   broker orders and fills separately. Use the same reviewed deactivation procedure for rollback.

## Replay evidence

The conditional replay checks candidate selection and quote feasibility. It cannot establish profitability.

- `s3://agents-artifacts/bayn-research-results/BAYN-INTRADAY-EXECUTION-20261214/1526806b0e96be4e659f1acf4ff8aa87d39a762b67f5b0f0266e0774d3755d70.zip`
- SHA-256 `1526806b0e96be4e659f1acf4ff8aa87d39a762b67f5b0f0266e0774d3755d70`
