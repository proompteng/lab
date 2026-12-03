# Bayn study evidence

This directory retains reports, preregistrations, compact receipts, and inputs used as test fixtures.
Bulky generated results, equity series, and frozen trial tables use `*.artifact.json` references to private
`s3://agents-artifacts/bayn-research-results/docs-evidence/<study-id>/` objects. The object key includes the SHA-256
of the original file, not the hash of the reference. `gitRevision` pins the original Git blob at its original
`filename` in the study directory. `frozenSourceRevisions` and `freezeSha256` record the study's original bindings
where available.

## Download reviewed evidence

From the repository root, use the approved Agents artifact endpoint and bucket (`AGENTS_ARTIFACTS_ENDPOINT` and
`AGENTS_ARTIFACTS_BUCKET`) and the existing mounted `agents-artifacts` AWS credentials. Supply a reviewed reference
and a new output path outside the checkout:

```sh
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
bun services/bayn/tools/research-lib/evidence-artifact.ts \
  docs/bayn/evidence/2026-11-27-etf-canary-macro-v2/results.artifact.json "$scratch/results.json"
```

The downloader checks the content-addressed key, byte count, and SHA-256 before writing the file. It does not
overwrite an existing file. A missing, inaccessible, or mismatched object fails the download. The command reads
only the named study artifact; it does not open source data or run a replay. Use the downloaded file for inspection
or byte comparisons, not the reference JSON. Keep both the downloaded bytes and credentials out of Git.

Historical runners that require a published freeze still need the original Git revision and tracked file. The
reference does not replace that publication check. Downloading evidence does not grant access to sealed data or
authorize a new score.
