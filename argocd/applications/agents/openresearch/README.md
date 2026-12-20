# Shared OpenResearch

The cluster runs the unmodified [OpenResearch release](https://github.com/alphaXiv/OpenResearch) with `orx up`. Its dashboard, API and terminal use the upstream private network mode. Project files and the native database persist on the `research-workspace` volume. No HTTP gateway, Ingress, Kubernetes credentials or GPU devices are attached to the dashboard.

The Tailscale LoadBalancer forwards TCP 443 directly to the application on 4791. The existing `tag:private` grant limits connections to the owner. OpenResearch has no dashboard login. Keep the dedicated proxy pod selector and the private tag in place. Use the numeric Tailscale IPv4 address with explicit HTTP over the encrypted tailnet. OpenResearch rejects DNS hostnames.

```sh
ip=$(kubectl --context galactic-tailscale -n openresearch get svc openresearch-private -o jsonpath='{.status.loadBalancer.ingress[?(@.ip)].ip}')
printf 'http://%s:443/\n' "$ip"
```

For local browser features requiring a secure context, use the existing Kubernetes connection over Tailscale from the owner's Mac. Leave port 4791 free for the local app. Forward the native dashboard and the internal evidence endpoint in separate terminals.

```sh
kubectl --context galactic-tailscale -n openresearch port-forward --address 127.0.0.1 deployment/openresearch 4792:4791
kubectl --context galactic-tailscale -n openresearch port-forward --address 127.0.0.1 deployment/openresearch-library 4793:8080
```

Open [the cluster workspace](http://127.0.0.1:4792/). A forwarding session ends when its pod is replaced. Kubernetes authorization controls forwarding. Local processes on the Mac can access forwarded ports. The separate evidence service exposes MCP and a health check only. AgentRun providers and standalone services can share results without terminal access.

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

Ship through the Agents image pipeline and Kargo. Kustomize copies the promoted runner and shell digests. After Argo CD sync, check the dashboard HTML, `/api/health`, `/api/projects`, static assets and a project terminal through the tunnel. Verify read and append from authorized clients. Use a reviewed revert to restore the preceding workload revision. Retain both volumes and the namespace. Recover each database from a consistent volume snapshot with its sole writer stopped.

Run `uv run --no-project --with pytest --with pyyaml python -B -m pytest -p no:cacheprovider` for local coverage. The GPU starter tests use synthetic inputs and strict kubeconform validation. They do not establish GPU availability.
