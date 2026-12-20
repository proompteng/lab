# Shared OpenResearch

[OpenResearch](https://openresearch.ide-newton.ts.net/) runs the [upstream application](https://github.com/alphaXiv/OpenResearch) with `orx up`. Its web UI, project API and terminal share the same loopback server. The proxy only admits the owner through Tailscale. Native project files, settings and the OpenResearch database persist under `/workspace` on the `research-workspace` volume. The dashboard has no Kubernetes credentials or GPU access.

The separate agent evidence service exposes only MCP and a health check. AgentRun providers and standalone services can use it to compare results without terminal access. The owner can use `/mcp` on the same Tailscale host. Evidence in MCP does not create experiments in the native workspace.

## Work from the last result

Run these commands from this directory on an authorized AgentRun, Agent Shell, OpenCode or Hermes. On the owner's Mac omit `--cluster`. Open WebUI offers the same four tools through the OpenResearch Library connection.

```sh
python3 research.py --cluster history bayn --query execution
python3 research.py --cluster tools
python3 research.py --cluster search 'market impact'
python3 research.py --cluster paper 1706.03762
python3 research.py --cluster contribute - < /private/plan.json
```

Use a project ID per independent line of research. Search the history before allocating compute. Use a unique run ID and an attributable actor ID. The service treats these labels as claims. Keep credentials, signed URLs, private datasets and sealed results out of messages, logs and shared fields.

1. Use `start` to record the parent, competing explanation, change, minimum useful improvement, constraints, data version, settings and pinned commit. Duplicate protocols point at the first run. For Bayn, fix risk, sessions and costs before comparing entry signals. For latency work, fix load and output quality.
2. Use `finish` on that run with the measured result, cost, outcome, uncertainty, next step, private artifact URI and readback SHA-256. Record negative and contradictory evidence too. Preserve failed-run logs privately.
3. Use `reproduce` with a new run, an independent actor and the original candidate as parent. Run a clean checkout against the frozen plan. For predictions reserve a sealed split before tuning. Use `unseen` with a distinct dataset and the same parent. Each check gets its own `finish`.
4. An operator verifies independently authenticated run identities, clean execution, evidence hashes, the original criteria and limits, and split isolation. Record a private review artifact with a verified digest. Only the operator CLI in the library pod can accept a baseline. A failed or unfinished check or a changed baseline blocks acceptance. Promotion has no effect on deployed trading systems.

## Operator procedures

The library has no cluster credentials. Use a trusted local shell with the verified cluster context for administrative commands. For example, after inspecting the review artifact for a predictive candidate use

```sh
kubectl -n openresearch exec deploy/openresearch-library -- python3 -B /opt/research/operator_cli.py accept \
  "$project" "$candidate" "$replication" "$review_uri" "$review_sha256" --unseen "$unseen" \
  --verified-identities-artifacts-and-criteria --verified-frozen-unseen-split
```

To seed or refresh history, export only experiment_id, date, hypothesis, verdict, revision, artifact_s3_uri and artifact_sha256 from the read-only Bayn registry as JSON Lines. Replace capture paths with `sealed` and redact their hypotheses before export. Never export holdout metrics. Use metadata checks to map permitted S3 URIs to `listed`, `missing` or `mismatch` in a private JSON file. Use an empty object to mark all links unverified. Listing does not verify artifact bytes.

```sh
python3 operator_cli.py prepare "$registry" ../../../../services/bayn/research/src/bayn_research/harness/seed.jsonl "$metadata" > "$snapshot"
checksum=$(shasum -a 256 "$snapshot" | cut -d ' ' -f1)
kubectl -n openresearch exec -i deploy/openresearch-library -- python3 -B /opt/research/operator_cli.py import-history "$checksum" < "$snapshot"
```

The importer checks input bytes, records immutable snapshots, reads them back and cannot set a baseline. Correct bad references in the source and re-import. Keep all output in private artifact storage.

## Release and recovery

Ship through the Agents image pipeline and Kargo. Kustomize copies the promoted runner and shell digests. Verify the owner proxy, native dashboard, evidence API, NetworkPolicies and both volumes after Argo CD sync. Check the dashboard HTML, `/api/projects`, static assets and a terminal WebSocket from the owner account. Confirm Tailscale access as owner and denial for other identities. Verify read and append from authorized clients. Use a reviewed revert to restore the preceding workload revision. Retain both volumes and the namespace. Recover the database from a consistent volume snapshot with its sole writer stopped.

Run `python3 -B -m unittest test_library` and `uv run --no-project --with pytest --with pyyaml python -B -m pytest -p no:cacheprovider` for local coverage. The GPU tests use synthetic inputs and strict kubeconform validation. The separate owner rollout requires actual CUDA output for acceptance.
