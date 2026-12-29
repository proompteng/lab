# Kargo deployment automation

This repository uses Kargo as the single image-promotion authority. Git remains the complete desired-state authority:
source, workload configuration, and Kargo resources are reviewed in Git. Kargo owns the release decision after an image
has been published; it directly manages a deployment branch and does not open a second pull request to rewrite a SHA or
digest in the source repository.

The cluster installation is pinned to Kargo v1.12.9. Keep Warehouse, Freight, Stage, and
promotion-step fields aligned with that pinned version when enrolling an application. The Warehouse webhook rejects
unknown subscription fields. Use `constraint` for image subscriptions and `semverConstraint` for chart and Git subscriptions.

## Operator UI

The Kargo API serves its UI at `https://kargo.ide-newton.ts.net` through a private Tailscale Ingress. Authenticate with
the existing Argo Dex SSO identity. Kargo's built-in admin account and API Secret management are disabled; credentials
and delivery resources remain declarative GitOps inputs. The UI is an operator view of Warehouse, Freight, Stage,
Promotion, and Argo state. Normal application upgrades remain automatic and must not be replaced with UI-driven image
selection or manifest edits. Manual Argo synchronization within an authorized rollout follows the same committed
desired state and promotion gates described below.

Kargo completes the OIDC authorization-code exchange in the browser. The public Argo Dex route therefore attaches the
`kargo-dex-cors` Traefik middleware, which permits only the Kargo Tailscale origin and handles token-endpoint preflight
requests. Argo CD's Dex wrapper owns the generated `web` configuration and does not preserve `web.allowedOrigins` from
`dex.config`; do not move this policy back into `argocd-cm`.

The CLI uses the same SSO provider:

```bash
kargo login https://kargo.ide-newton.ts.net --sso
```

## Artifact eligibility

Repo-owned builders publish an immutable Kargo alias only after the final multi-architecture OCI index succeeds. The
default alias is `kargo-sha-<40>`. Applications that retain a build receipt use
`kargo-sha-<40>-run-<github-run-id>` so a new run for the same source commit never attempts to move an immutable tag.
Every platform image carries `org.opencontainers.image.created` set to the source commit's RFC3339 time and
`org.opencontainers.image.revision` set to the full source commit SHA. The final OCI index repeats the source and
revision as OCI annotations. Receipt-bearing indexes also record the real `ai.proompteng.github-actions-run-id` and
the admitted `ai.proompteng.github-actions-build-conclusion`; the builder rejects a run-qualified tag whose annotations
are absent or disagree. Kargo exposes those annotations through `imageFrom(...).Annotations`. Applications with
retained build receipts must read them from the selected Freight image and must not substitute a Freight name or
invented conclusion. Repo-owned Warehouses select only their immutable alias shape; they ignore legacy `sha-*` tags
and mutable `latest`, so failed or pre-migration builds cannot create Freight. These tags are builder/Warehouse
implementation details: operators and agents do not create, retag, or manually select them.

`analysis` and `bilig` are the explicit external-publisher exceptions. The `analysis` Warehouse watches the publisher's
mutable `latest` discovery pointer with `imageSelectionStrategy: Digest`; its Freight and generated manifests pin the
immutable digest. The `bilig` Warehouse uses `NewestBuild` over the publisher's bare 40-hex tag. Neither external image
uses the repo-owned `kargo-sha-<40>` contract, and operators do not retag or manually select either publisher's tags.

## Normal production path

Automatic image publication follows runtime source, dependency and image-definition inputs. Changes confined to CI
orchestration, image publishing, cache uploads, timing reports or Kargo control resources run workflow and script
validation on pull requests and main without rebuilding service images or starting unrelated service test matrices.
ARC runner and OpenCode still rebuild when their embedded CI tools change. Existing manual workflow dispatch remains
available for publication diagnostics.

Restate publication watches its Docker build context and application manifests. Its runtime has no Bun dependency,
so the root lockfile, script helpers and shared ApplicationSet do not create a new Restate image or roll its retained
members. The Warehouse watches the same owned paths as the publisher.

App dependency-closure checks recompute both native fixed-output hashes when dependency inputs change. App UI source
edits reuse the qualified dependency closure. A failed or cancelled closure check blocks publication; an unnecessary
closure check can be skipped without blocking the image build.

Native Nix image jobs retry transient cache downloads up to three times and fail if substitution still fails.
Cache failures do not trigger compiler or toolchain builds from source. Each image has one 45-minute build deadline;
compile failures and timeouts are not retried as a second full build. Build timings and logs retain the failing phase.

After a successful main-branch image publication, CI uploads the image derivation's existing build outputs and dependency
paths to Attic with `cache-push --build`. This includes build-time dependencies that are absent from the compressed image's
runtime references. Derivation files are excluded. Final image revisions retain their provenance while unchanged compiled
outputs remain reusable across commits. Upload failures are recorded and alerted through CI observability.

`product-nix-images.yml` builds and publishes App, Docs, Proompteng, and Synthesis images only from `main`.
Pull requests retain the owning application build and validation jobs, plus App's native dependency-closure checks.
They do not create unused product image archives or PR registry caches.

Ofz, Tengri, Nanoagent and Proompteng form one release cohort in the `ofz` Warehouse. All four immutable images
must name the same source commit and publish the same `ai.proompteng.tengri-schema` fingerprint. Ofz retains its
successful run-qualified build receipt; Tengri and Nanoagent retain their paired native qualification gate. The three
production workflows watch the same cohort inputs, including Landing's resolved Bun dependencies, so a component
change cannot strand a partially built release. An unrelated Bun lockfile edit only runs input planning.
The four component READMEs are excluded from publication triggers. A push with a changed runtime input still
publishes the full cohort.

Tengri and Nanoagent build on native GitHub-hosted Linux runners. Each build hands an OCI archive with its
provenance and SBOM to the private publisher. The publisher imports all four architecture images, verifies
the paired guest boot checksums and source labels, and signs the indexes before exposing Kargo aliases.

The `ofz` Stage promotes first. Its Argo sync must finish the checksum-bound `migrate-runtime` hook and the healthy
Ofz rollout before Freight is verified. The `tengri` Stage accepts only that verified upstream Freight, and
`proompteng` accepts the same Freight only after Tengri is verified. Both consumers use `MatchUpstream` and cannot
promote directly from the Warehouse. A failed migration therefore prevents either consumer from rolling out.
The BFF, controller and supervisor independently verify the installed migration checksums before serving.
The retired per-consumer Warehouses are removed; existing Freight has no Warehouse owner reference and remains
subject to the existing retention policy.

Every application image follows this transaction:

1. Merge the reviewed source pull request to `main`.
2. The existing `main` build workflow runs its tests, completes the final multi-architecture build, and publishes the
   eligible immutable artifact described above. A mutable `latest` tag or legacy `sha-*` tag is not a Kargo input.
3. The Kargo Warehouse observes the published image and creates a Freight containing the exact image digest.
4. The application's exact automatic promotion policy selects that Freight and promotes the matching Kargo Stage.
5. The Stage copies the exact source commit, writes the full image digest and companion build/provenance metadata, and
   directly commits and pushes `kargo/<stage>` with no pull request. The Argo CD Application tracks that branch. Kargo
   waits for Argo sync and health.
6. The application rollout and service-specific live checks prove the result. A retained post-deploy workflow listens
   to its exact `kargo/<stage>` branch and manifest paths, because the generated Kargo commit—not the earlier `main`
   merge—is the deployed revision. `workflow_dispatch` may run the same verifier diagnostically; it is not a promotion
   or recovery fallback.

Torghut's five-image release takes its source commit from the immutable images. Its Warehouse requires every image
to share the same eligible tag, each tag to match its OCI revision annotation, and every source annotation to name
this repository. The Stage checks out that exact revision. It has no separate path-filtered Git subscription:
an atomic stack push can build its final commit while the last commit touching Torghut's paths is an earlier stack
member. Equating those different identities would strand a complete release. Configuration changes under the
Torghut application paths remain inputs to all five existing main-only image workflows, so their next release
includes the configuration from the built source. This uses Kargo's
[image subscriptions and matching-image criteria](https://docs.kargo.io/user-guide/how-to-guides/working-with-warehouses).

Bayn's trading workloads consume `lab/bayn`; its research worker consumes `lab/bayn-research`;
its verified account feed consumes `lab/bayn-broker-feed`, built from Dorvud's WebSocket module with the dedicated
`BrokerFeedMain` entrypoint. All three images use the existing `bayn-release/bayn` Warehouse and Stage. Publication
withholds every discovery alias until all three images pass validation with the same source revision and successful
build-run receipt.
The dedicated Bayn model image, Warehouse and Stage are retired. Shared Flamingo serving remains independent,
with its pinned serving identity verified by research receipts.

An authorized rollout includes manual Argo CD syncs of reviewed, committed desired state without another approval.
Verify the target, exact revision, live diff, and required CI before syncing. Limit root/ApplicationSet syncs to the
affected resources. For Kargo-managed applications, verify the eligible image, selected Freight, and the authorized
Stage's generated `kargo/<stage>` commit. Sync only that commit and preserve Kargo metadata and existing automation
and retention settings.
Scope expansion, unrequested destructive pruning, and credential or permission changes still require approval.

There is no Image Updater, SHA-manifest bump, release branch, deployment PR, release automerge, or direct `kubectl`
deployment in this path. A failed build, Warehouse, Freight, Stage, Argo, or rollout gate blocks the transaction at
that gate; an Argo sync must not bypass it.

Kargo's per-application `<project>-release` Projects, Warehouses, Freight records, Stages, promotion policies, and `kargo/<stage>` branches
are the promotion record. The ApplicationSet points each Kargo-managed Application at its Kargo branch and must not
overwrite that branch or its managed deployment metadata. If an Application is recreated, re-promote its current
Freight so Kargo reconstructs the branch and Argo follows it; do not recreate a digest bump pull request. An explicitly
authorized break-glass direct deployment is an incident action, not a normal release path.

Bayn tests, operating guides, standalone `tools/research-*.ts` studies, and the
research archive pointer use pull-request validation. Publication uses shipped code and configuration
paths, including packaged research commands, to avoid unnecessary execution-controller reactivation.

Bayn uses phase-scoped concurrency on `main`: newer main pushes cancel superseded planning, validation, and platform
image-build work, while an active `publish-cohort` job finishes without cancellation. A surviving push compares its exact
source revision with the last successful `publish-cohort` job on `main`, not with the preceding push. A successful
dependency-only no-op does not advance that baseline. If the available history contains no verified cohort, the run builds
the full cohort rather than risking a skipped release. A failure to read history fails the planner.

If a test-only correction fixes a failed Bayn publication, `bayn-build-push.yml` supports explicit recovery on `main`:
`gh workflow run bayn-build-push.yml --ref main -f expected_main_sha=<full-reviewed-main-commit>`.
The checked-out event commit must equal that expected commit and current remote `main`, both before validation and
before cohort discovery. A wrong ref, moved main, missing revision, or failed source read fails closed; it does not
switch revisions or reuse the earlier run's validation. Recovery runs the same complete Bayn and broker validation,
three immutable multi-architecture builds, receipt checks and artifact retention before making the cohort discoverable.
The existing main-only publishing permissions and Kargo/Argo promotion path are unchanged. This publisher recovery
does not make diagnostic post-deploy or qualification workflows a promotion fallback.

Bayn follows this same path through `bayn-release/bayn` and `kargo/bayn`. Its Warehouse selects the newest eligible
main-published cohort with matching source and run receipts. The trading image owns the exact source revision used
for checkout, runtime bindings and activation lineage, so a newer unpublished main commit cannot hold a completed release.
Its Stage updates the public service, execution worker, and activation hook to the trading digest, updates research
workloads to the research digest, updates the broker feed digest and verified source revision, and carries the
existing authored research request into the new build lineage.
The separate `bayn-release` workflow and promotion holds have been removed.
The native hook and trading runtime enforce account, strategy, capital grant, reconciliation, and order-risk contracts.
Bayn resolves environment positions by name and converts each `findIndex` result to a string in `yaml-parse`.
Kargo v1.11.4 returns a Go `int` for a bare index, which its promotion-state deep copy rejects before persistence.

## Application enrollment

For a new image-backed application:

1. Make the `main` build publish the verified `kargo-sha-<40>` artifact only after its final multi-architecture index
   succeeds, with the required OCI labels. Do not add a deployment PR job or a workflow that edits an Argo manifest
   after publication. For external `analysis`, keep `latest` as a `Digest`-strategy discovery pointer and pin the
   immutable digest in Freight/manifests; for external `bilig`, retain the bare 40-hex `NewestBuild` contract.
2. Add one Kargo Warehouse for the image and one Stage with the exact Git branch, digest, and build/provenance update
   contract. Add an exact automatic policy for that Stage; do not use a broad selector that can promote unrelated
   artifacts.
3. Add `kargo.akuity.io/authorized-stage: <project>-release:<stage>` to the target Argo Application. If one Application
   consumes several images, authorize each corresponding Stage.
4. Configure Kargo to update the source files consumed by the Application's configured renderer (Kustomize, Helm,
   Lovely, or another approved renderer). Validate the rendered output against the promoted digest; the renderer is an
   implementation detail, not a second promotion authority.
5. Configure the ApplicationSet to track `kargo/<stage>` and preserve Kargo-managed deployment metadata. Keep the
   repository manifest on `main` as the reviewed source/configuration baseline; the Kargo branch is generated promotion
   state, not a second review boundary.
6. Prove one complete transaction: published immutable image -> Warehouse -> Freight -> Stage promotion -> Argo
   `Synced`/`Healthy` -> workload rollout -> application-specific live check.
7. If the application retains a post-deploy workflow, trigger it from the exact generated `kargo/<stage>` branch and
   the files the Stage writes. Do not trigger deployment proof from `main`, where the promoted digest does not yet
   exist.

## Evidence

Run these read-only checks from an authenticated cluster client. Replace placeholders with the exact resource names;
always provide an explicit namespace:

```bash
set -euo pipefail

# Kargo promotion record
kubectl -n <project>-release get project,warehouse,freight,stage
kubectl -n <project>-release get warehouse/<warehouse> -o yaml
kubectl -n <project>-release get freight/<freight> -o yaml
kubectl -n <project>-release get stage/<stage> -o yaml

# Argo result, Kargo branch, and the image selected by the Application
kubectl -n argocd get application/<application> -o jsonpath='{.status.sync.status}{"\n"}{.status.health.status}{"\n"}'
kubectl -n argocd get application/<application> -o jsonpath='{.spec.source.targetRevision}{"\n"}{.status.sync.revision}{"\n"}'

# Workload result (use the resource kind owned by the application)
kubectl -n <workload-namespace> rollout status deployment/<deployment> --timeout=5m
kubectl -n <workload-namespace> get pods -l app.kubernetes.io/instance=<application> -o wide
```

The evidence must identify the promoted digest and show that the running workload reports the same image ID (allowing
for a platform child digest when a multi-architecture index is used). `Synced`/`Healthy` alone is not rollout or live
application proof. The service's current runbook supplies endpoint, readiness, and domain-specific checks.

Distinguish these states in incident notes and delivery records: merged, built, published, Freight created, promoted,
Argo synced/healthy, rollout ready, and live application verified. “Merged” or “built” is not “deployed.”

## Recovery

Open the app's `${project}-release` Project in [Kargo](https://kargo.ide-newton.ts.net), then open the Stage details
using the details icon on its card. Select **Freight History**, choose a previously proven Freight, and click
**Promote**. Check the confirmation's image digests and source revision, then confirm **Promote**. Wait for the
Promotion, Argo reconciliation, and smoke verification to succeed before accepting the rollback.

A successful manual promotion of older Freight creates an origin-scoped automatic-promotion hold. The Stage's
**Resume** action releases that hold and restores automatic selection; it can immediately select newer eligible
Freight. Inspect the candidate first. A failed rollback does not establish a successful hold. The OSS installation
does not perform automatic rollback; that feature requires Kargo Enterprise.

Projects use dedicated release namespaces; application workload namespaces do not move. Ofz, Tengri and Proompteng
share `ofz-release` because their ordered Stages consume one four-image Freight. Torghut and its Webull feed share
`torghut-release`. Other apps have independent
Projects, credentials, automatic policies and Freight histories. Stage names and `kargo/<stage>` branches stay stable.

Every Stage runs an Argo Rollouts AnalysisRun after promotion. HTTP checks make read-only requests to the app's
existing endpoint; the native gRPC services and Temporal worker check the selected image and workload readiness.
The runner checks its published toolchain, and Oirat checks its Discord-ready signal. These smoke checks supplement
existing application verifiers. A failed check leaves Freight unverified and blocks downstream cohort Stages.

During the namespace migration, promotion reconciliation is briefly disabled through the Kargo chart's
`controller.enabled` setting. Copy Freight, terminal Promotion records and Stage histories while it is disabled;
never import historical Promotions into a running controller. Verify the copied data before pruning `lab-delivery`,
then restore the controller after the new Git-owned resources and credentials reconcile. Retain the migration
snapshot outside Git. Kubernetes creation timestamps change when records move; original timestamps are retained in
`delivery.proompteng.ai/original-created-at`, and Promotion start/finish times remain intact.

For a failed promotion, inspect the Kargo Stage, Freight, Kargo branch, and Argo Application in the namespaces above and
fix the source-owned failure. Re-promote a previously proven Freight through Kargo for a targeted rollback; Kargo will
rewrite/push the branch and Argo will reconcile it. Do not edit a live Deployment, run `argocd app sync`, or create a
manifest-bump PR. If direct deployment is unavoidable, record explicit break-glass authorization and the incident
evidence, then restore Kargo control through Git/configuration afterward.

Historical release-branch and Image Updater documents are not current operating instructions; consult Git history when
auditing an old transaction.

The standalone `opencode` Application uses `lab/opencode`, Warehouse/Stage
`opencode`, and `kargo/opencode`. Its personal development server and isolated
Bayn research gateway consume the same promoted immutable image. Bayn workers
remain on `lab/bayn`; research receipts record both worker and gateway source
revisions. The [OpenCode migration contract](../services/opencode/README.md)
requires offline state verification before the new research gateway can start.
