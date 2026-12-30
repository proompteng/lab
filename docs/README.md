# Repository Documentation

Status: Current index.

Start here when deciding which documentation to trust.

## Authority

- Documentation authority model: `documentation-authority.md`
- Root repo operating guidance: `../README.md`, `../AGENTS.md`

## Current Operational Maps

- Atlas code search: `atlas/README.md`
- Deployment automation: `release-automation.md` (Kargo is the image-promotion authority)
- GitHub Actions inventory and planned config-only promotions: [Workflow inventory](ci/workflow-inventory-and-fast-kargo-plan.md)
- Nix image transfer concurrency trial: [comparison and acceptance](runbooks/nix-substitution-concurrency-trial.md)
- Galactic upgrade compatibility, acceptance and recovery: [cluster stable upgrades](runbooks/cluster-stable-upgrades-2026-09.md)
- Repository cleanup backlog: `repository-cleanup-todo.md`
- App and service retention: [deprecation matrix](cleanup/apps-services-deprecation-matrix.md)
- Agents/Jangar: `agents/README.md`
- Agents/Jangar source-read state: `agents/current-source-state.md`
- Bayn: [runbooks, architecture, and evidence](bayn/README.md)
- Torghut: `torghut/README.md`
- Torghut source-read state: `torghut/current-source-state.md`
- Incidents: `incidents/README.md`
- Temporal Bun SDK docs: `temporal-bun-sdk/README.md`
- Secure action gateway: `secure-action-gateway/README.md`
- PostgreSQL passwordless OAuth (`psql` & `pgAdmin`): `postgres-oauth.md`

## Active Architecture Proposals

- Turin pod IP reclamation: [Tailscale proxy consolidation](cleanup/tailscale-proxy-ip-consolidation.md)
- Bayn Jev instruction research, native comparison and qualification: [GEPA and native Jev evaluation](bayn/jev-optimization.md)
- Bayn raw Kafka streams and Dorvud/Flink features: [streaming market data design](bayn/streaming-market-data-design.md)
- Tengri RAM-releasing creation and resume: [KVM and TAP lifecycle design](tengri/kvm-tap-design.md)
- Tengri cross-service authorization: [Ofz enterprise implementation plan](tengri/ofz-enterprise-authorization-plan.md)
- TypeScript Kubernetes manifest authoring: `cdk8s-manifest-authoring-design.md`

## Supporting And Historical Corpora

- Retained Agents implementation contracts: `agents/designs/README.md`
- Torghut design history: `torghut/design-system/README.md`
- Whitepaper research: `whitepapers/README.md`

Dated design files and research workups are context. They are not current production authority unless they explicitly
say so and point to live source, GitOps, runtime readback, and validation evidence.

Completed handoffs, rollout journals, retired investigations, and orphaned proposals belong in Git history rather than
the active documentation tree.
