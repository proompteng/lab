# Torghut

This directory contains the Argo CD application resources for the `torghut` namespace.

## Active runtime

The shared Alpaca publisher `torghut-ws` runs in the `bayn` namespace so the provider credential stays with its owner. One subscription per market feed supplies the existing Kafka topics to all strategies. The publisher can reach Alpaca only through the market-data listener on the Bayn egress proxy. Each strategy keeps its private broker account for orders and fills. The SIP shadow deployment remains parked until its existing entitlement and capacity checks pass.

This application retains `torghut-ws`, the `market-data-archive` Flink job, the live `torghut-ta` Flink job,
ClickHouse and Keeper, notebooks, and their observability resources. Bayn consumes verified Kafka raw and feature
streams and owns its PostgreSQL database and ledger in the `bayn` namespace.

The Torghut API, simulation API, TA simulation job, Torghut PostgreSQL cluster, Torghut TigerBeetle cluster,
and LLM guardrails exporter are retired. Their database migration and CA-reflector hooks, reconciliation
CronJobs, simulation workflows and analysis templates, API exposure, and API scrape are also retired.
The trading scheduler remains absent. Notebooks retain ClickHouse access; PostgreSQL and trading-status
views refer to retired services and are unavailable.

Kargo uses the Torghut image revision to select the shared source commit. It updates the notebook, Signal,
TA, market-data archive and WebSocket workloads. Inactive manifests are outside the promotion and render
paths. Restoring any of them requires a separate reviewed plan. Keep the shared Argo Application and namespace.

See [runtime retirement and recovery](runtime-retirement.md) for the removal scope, storage checkpoints,
rollout order, and recovery constraints. The post-deploy workflow verifies absence of the retired workloads,
then verifies both retained Flink jobs, checkpoints, websocket/Kafka flow, and TA freshness. It observes the
Kargo-owned rollout and does not contact the retired API endpoints.

Kargo's `kargo-http-smoke` verification checks that the TA HTTP response contains `RUNNING`; it can succeed while
the previous job still serves during a handover. The separate `torghut-post-deploy-verify` workflow binds its
pipeline and telemetry evidence to the verified generated Git revision. After the existing pipeline and market-data
checks, it verifies Alloy's current Deployment/ReplicaSet/Pod, promoted image, resources, rollout digest and mounted
config hash. A restart or OOM retained by the current Pod during that Argo operation fails acceptance, even if the
Pod is Ready again. A collector identity change within the observation window also fails; transient read failures
cannot erase that identity. This snapshot does not reconstruct termination history for already deleted Pods.

This cluster reports the immutable OCI index pull reference in container `imageID`; the verifier matches its digest
to the promoted image. The separate container `image` status field is a config digest and is not used as a pull
reference. A future runtime reporting child-manifest `imageID` digests will fail closed until a verified
index-to-child mapping is added; the verifier does not assume those digest types are interchangeable.

The telemetry check derives expected TaskManager counts and images from the promoted manifests and binds every
target to a current ready worker's owner, UID and IP. Both successful scrapes and native Flink metrics must reach
Mimir within three configured scrape intervals and advance across a two-interval observation window. Old targets,
empty results and stale readiness cannot satisfy it. Remote-write delivery must advance without dropped samples
across the observation window. A collector started during the operation must also have no earlier drops. For a reused
collector, cumulative drops before the first observation cannot be assigned to this rollout and remain unproven;
normal nonzero queues and recovered retries are recorded and allowed when their delivery timestamps stay current.
This is a bounded delivery check, not a market latency or profitability SLO. It uses the runner's existing read/exec
access and Mimir endpoint, adds no credentials or permissions, and retains sanitized evidence with the pipeline
artifact. Its five-minute convergence budget leaves the existing rollout and market-data retry budgets unchanged.

## Latest IEX observations for Bayn

The websocket producer also polls IEX latest quotes and trades for
`AMD,AVGO,COHR,CRDO,LITE,MRVL,MU,SNDK,WDC`. The configured interval is two seconds after each pass, with a ten-second
maximum provider event age. The admitted WebSocket baseline remains 16 bars, seven quotes and seven trades.

The reviewed configuration arms a [same-session diagnostic qualification](../../../services/dorvud/README.md#same-session-iex-subscription-qualification)
of the nine missing quote/trade memberships. Extra WebSocket frames never enter Kafka or ordinary freshness tracking;
REST remains their sole admitted source. A complete acknowledgement and a usable regular-session observation window,
followed by verified baseline restoration, are required evidence. Neither an existing single-connection limit nor
after-hours silence establishes whether the full 48-membership target is entitled. The normal single-replica Recreate
rollout has a restart gap; no additional provider connection or credential is introduced.

Verify that the deployed TA consumer contains the `source=rest_latest` trade exclusion before activating this
configuration. The exclusion was introduced in source `0f48bef14941942e4bf67f05f15777916db79d76`. Check the actual
consumer image, restored Flink state and a completed checkpoint. Keep compatible exclusions during rollback because
disabling polling does not remove retained samples.

During a regular session, verify acknowledged provider timestamps for all nine symbols, their Kafka records and
usable Bayn snapshots. After-hours HTTP success or readiness does not prove regular-session coverage or profitability.
See the [producer contract](../../../services/dorvud/README.md#latest-quote-and-trade-observations) for sample semantics,
failure handling and archive provenance limits.

## Recovering a failed stateful TA upgrade

When the Flink operator reports a missing JobManager and unavailable HA metadata, an ordinary image update cannot
complete a stateful upgrade. Use the operator's explicit savepoint redeployment through reviewed GitOps:

1. Read `status.jobStatus.upgradeSavepointPath` and retained checkpoint metadata. Select the newest complete,
   compatible checkpoint or savepoint and verify its `_metadata` and referenced files through the existing storage
   identity. Preserve the selected state files.
2. Verify that the replacement TA image preserves the saved operator IDs, including generated Kafka sink Writer
   and Committer operators. Do not enable `allowNonRestoredState` to bypass incompatible state.
3. Set `spec.job.initialSavepointPath` to that verified path and increment `spec.job.savepointRedeployNonce`. Leave
   `upgradeMode: savepoint` in place. Publish the change through the normal matching-image Kargo promotion.
4. Check the actual Flink job reaches `RUNNING`, restores the selected state, and completes a new checkpoint.
   Confirm raw/feature output and archive progress independently of Kargo or Argo status.

Nonce `4` selects externalized checkpoint `chk-150416` from job `6f91a7e6fde64b66a48634f7ad7c19ba`, completed
before the November 7 outage left its JobManager without a running job. Its 357,287-byte `_metadata` was read
through the existing checkpoint identity on 2026-11-07; SHA-256 is
`d25ef2e958088b93c927de6510e0abf743e47fb1e9f816bdf38df2580c12d47c`.
Flink's native metadata reader found 43 operator states and 18 external files; all files were present with the
recorded sizes. Resolve relative state handles with that reader rather than treating embedded URI strings as active files.
Keep `TA_FEATURE_RESTORE_TOPOLOGY=ROLLING_FEATURES` and all restoration IDs. Kafka sources resume their saved
offsets; existing at-least-once sink semantics still apply when records are replayed. Do not select the older nonce-2
bootstrap savepoint for an ordinary restart.

Once restored, keep the nonce stable;
ordinary subsequent upgrades resume using the operator's checkpoint/savepoint lifecycle. Increment it only for a
new explicitly selected recovery. The operator does not support automatic rollback after this redeployment: if
restoration fails, retain the saved data, repair the state compatibility, and deliver another reviewed recovery.

Both retained pipelines enable `kubernetes.operator.job.restart.failed`, allowing the existing operator to recover
terminal failures from successful checkpoint state after a dependency outage. This does not skip state, permit
non-restored operators, or change the savepoint upgrade mode. Verify actual restoration and new completed checkpoints.

Alloy labels producer logs from Kubernetes discovery with `namespace`, `pod`, `container` and `service` before
forwarding them to Loki. Query `{namespace="torghut",service="torghut-ta"}` or the exact GlitchTip server and event
timestamp. A healthy Alloy Pod alone does not prove these labels or log delivery; verify current records for the
forwarder and both Flink process types after deployment.

Alloy scrapes `torghut-ta-metrics` and `market-data-archive-metrics`. The signal pipeline alerts distinguish missing
scrapes, a reachable JobManager without a running job, and stalled or missing checkpoints. Each routes to the existing
critical email receiver. A Ready JobManager alone is insufficient; check the Flink REST job state and checkpoint age.

The separate `torghut-ta-taskmanager-metrics` and `market-data-archive-taskmanager-metrics` Services select the
corresponding TaskManager Pods. Existing Alloy endpoint discovery scrapes each Pod's named `metrics` port every
30 seconds, preserving `pod`, `namespace` and `service` labels. These targets expose Kafka source lag, pending records,
watermarks and task backpressure; JobManager metrics alone do not expose that pipeline work. The existing JobManager
Services remain separate so running-job and checkpoint monitoring retain their original targets.

Alloy requests 256 MiB and has a 512 MiB memory limit to accommodate these targets and Flink handover. On
2026-11-21, the first four TA and eight archive targets added 41,717 post-relabel samples per 30-second scrape.
Collector working set rose from 139.7 MiB to 225.7 MiB, and the collector was OOM-killed at 06:08:09 UTC during
handover under its former 256 MiB limit. The larger budget provides room for overlapping scrape state while
preserving the full metric content. After rollout, verify peak collector memory, restart count, remote-write
failed/retried samples and queue recovery alongside target coverage and Mimir ingestion; a successful Kargo
promotion alone does not establish collector capacity.

After promotion through `torghut-release:torghut` to `kargo/torghut`, verify that
`count by (service) (up{job="torghut",namespace="torghut",service=~".*-taskmanager-metrics"} == 1)` matches each
deployment's running TaskManager count. Check `flink_taskmanager_job_task_operator_pendingRecords` and
`flink_taskmanager_job_task_backPressuredTimeMsPerSecond` for the active jobs. A missing series is unobserved, not
zero backlog; Kafka consumer lag can be `NaN` on idle or unassigned source subtasks. Alloy discovers these Services
without restarting the collector or changing network permissions. Normal cohort promotion still updates its image
metadata and follows the existing workload rollout and Flink checkpoint procedures.

The behavior is documented in the
[deployed operator's recovery contract](https://github.com/apache/flink-kubernetes-operator/blob/79d730bab4d8403f3a447fb027f879f5cbdc59ad/docs/content/docs/custom-resource/job-management.md#redeploy-using-the-savepointredeploynonce).

## ClickHouse archive capacity

Each ClickHouse replica requests a 200 GiB `rook-ceph-block` data volume. The technical-feature backfill exhausted
the former 50 GiB volumes: ClickHouse rejected inserts with `NOT_ENOUGH_SPACE`, and the archive's JDBC failures
restarted Flink workers. Capacity must cover retained source data, full indicator lineage, and temporary merge parts.
The expansion uses the existing Ceph pool and preserves both PVC names, data, replication, and quorum enforcement.

Deliver the volume-template change through matching-image Kargo promotion and Argo reconciliation. Let the
ClickHouse operator reconcile the existing claims and any required replica rollout; do not delete PVCs or tables.
Verify both PVCs' requested and actual capacity, mounted filesystem space, both active replicas, completed archive
checkpoints, and advancing feature rows. A green Argo application alone does not prove storage recovery.

Expanded volumes cannot be shrunk in place. If application configuration is rolled back, retain the 200 GiB storage
request and existing data. Further recovery must preserve the claims and use the operator's normal reconciliation.
See [Altinity's persistent-storage behavior](https://altinity.com/blog/whats-new-in-altinity-clickhouse-operator).

## Retired workloads

The scheduler, trading APIs, migration job, simulations and one-time Knative cleanup have been retired.
Use the [recovery record](runtime-retirement.md#recovery) to identify preserved volumes, backups and
checkpoint prefixes. The [historical instructions](https://github.com/proompteng/lab/blob/2fc1227aea32936692b839b5921b51fca2a27933/argocd/applications/torghut/README.md#historical-procedures)
describe a deployment that no longer exists. They must not be used on the retained pipelines.
