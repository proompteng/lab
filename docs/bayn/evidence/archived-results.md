# Archived Bayn results

## November 27 research files

The private research bucket holds the 26 JSON files from the November 27 studies in one compressed tar file.
Use the approved research storage client to download it to private scratch space. Preserve the paths in the
bundle when comparing a result with the original study. The commands in those reports describe the study
revision. Use that revision in an isolated working directory for historical runners.

`s3://bayn-research-captures-b7849792-71db-4b29-99b6-6b8c76dda60a/captures/v1/research-evidence/2026-11-27/a210e1d55adbb5ac47e20f64f4011548a358fccce466d389406633190ee12bff.tar.gz`

Verify the archive before extracting any files. Set `bundle` to the downloaded file.

```sh
(
  set -eu
  printf '%s  %s\n' a210e1d55adbb5ac47e20f64f4011548a358fccce466d389406633190ee12bff "$bundle" | shasum -a 256 -c -
  tar -tzf "$bundle"
)
```

To recover one input, set `member` to its original repository path under `docs/bayn/evidence/`.
Run `tar -xOzf "$bundle" "$member"` and redirect the output to a private file outside the checkout.
Do not overwrite the original study inputs with newly generated results.

## Individual results

Retrieve files from the private `agents-artifacts` bucket using the approved S3 client. The filename is the
SHA-256 of the original file bytes. Verify it after download.

## 2026-11-26-alpha-cost-cohorts

`s3://agents-artifacts/bayn-research-results/archived-outputs/4751af6fbe68a78d44f9b2bb61d864bcc132732faed5d90f35f6a6d57b778391.json`

## 2026-11-26-alpha-replay

`s3://agents-artifacts/bayn-research-results/archived-outputs/2d1c694958e813f5b9affb38c950a3b37c9eba1d2a7e8149828b823e6301d192.json`

## 2026-11-26-alpha-v2-replay

`s3://agents-artifacts/bayn-research-results/archived-outputs/a7122e783030b971de4b0eda7cb571a7247ece2aeab62a909a72152178d9c8a4.json`

## 2026-11-27-10yr-etf-mean-reversion

`s3://agents-artifacts/bayn-research-results/archived-outputs/faeadfa71c86b5719838b22e05bacdc84085cc4ce8a16ee7c05f8428c3dd51c0.json`

## 2026-11-27-10yr-event-calendar-overnight-etf

`s3://agents-artifacts/bayn-research-results/archived-outputs/085a51d876144c1a0d89d68cc0f44dc3033b25d3c0808c975f54df5bdc4a00f3.json`

## 2026-11-27-10yr-intraday-voltarget-moc

`s3://agents-artifacts/bayn-research-results/archived-outputs/294659309b2f2e683f0b0ad9e09354e6ddbe64b5d66748f88cef5c8df5ceef8b.json`

## 2026-11-27-10yr-intraday-vwap-regime

`s3://agents-artifacts/bayn-research-results/archived-outputs/75eb94d09874965b50671fe5c8e327ce354907ca15e376ec6478b5ef55c208f0.json`

## 2026-11-27-10yr-pure-etf-dual-horizon

`s3://agents-artifacts/bayn-research-results/archived-outputs/89247137ab43e849c63a90d69603bcdb5f82d82cc5b31f7805565594d8e8148e.json`

## 2026-11-27-10yr-qqq-smh-conditioning

`s3://agents-artifacts/bayn-research-results/archived-outputs/46c2c58f6b987b1448fa372e8be40516c476fc5800b755e2bf0930a250f51533.json`

## 2026-11-27-etf-canary-macro-v2

`s3://agents-artifacts/bayn-research-results/archived-outputs/e51569162f01b5de5f7b03de4f09172dda48d4f4632c8053499aaf94ca869564.json`

## 2026-11-27-execution-microstructure

`s3://agents-artifacts/bayn-research-results/archived-outputs/0822e44cca556b6ba1f1ff48315605a1c41d479c51f8159fc971c3bf489edbd8.json`

## 2026-11-27-v2-l1-spread-baseline

`s3://agents-artifacts/bayn-research-results/archived-outputs/c173966d67bbb92ee25f3e33726df1129b7368f83bac8c5181c8f14bae51209f.json`

## 2026-10-07-hybrid-hf-v5

`s3://agents-artifacts/bayn-research-results/archived-outputs/78a70b3032f286054452225518fb199c3d61d506821e328131da02eadd376f31.csv`

## 2026-11-08-system-inventory

`s3://agents-artifacts/bayn-research-results/archived-outputs/665a3456a6e1bb892537d630cc3faaeec2f7f01f24bb9dbd3cbb7fdd295f2506.json`

## 2026-11-08-runtime-cleanup

`s3://agents-artifacts/bayn-research-results/archived-outputs/75a8a5b8e949d7672350d4f80084aeb1ecd7305da0ad93b5801f9a627b3372e7.json`
