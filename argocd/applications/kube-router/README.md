# kube-router NetworkPolicy controller

This manual Argo CD application runs kube-router v2.12.1 only as a Kubernetes NetworkPolicy controller. Flannel remains
the CNI and kube-proxy remains the nftables service proxy. Routing, service proxying, load-balancer allocation, CNI
installation, and IPv6 are explicitly disabled.

The image is pinned to the multi-architecture index
`sha256:42e2ba1d1b112c472d7762086967a03c8cb64491ca5fcaa84611d6599d3bd23b`. Its expected Linux platform manifests are:

- amd64: `sha256:136cbadf90cb0114d8b929dbc9c8cc5538dc4d974d43cf4bdb792e49acd255be`
- arm64: `sha256:bc0534aec8ec0a70019df12dfd8f56265b1f05ee8bd8119c60f9ffe9a3cdf874`

## Activation safety

The application is manual. Sync wave `-3` retains rollout allow-all policies in agents, argocd, bilig, kafka, media,
pgadmin, synthesis and torghut. The Agents policy excludes the catalog sync pod, the memory gateway, AgentRun pods, and the
observability query proxy so their own allowlists take effect. The Synthesis policy also excludes AgentRun pods.
Bayn retains an inert policy whose selector must match no Pods.
Hermes and the reviewed policy sets listed in the rollout runbook keep their restrictive policies enforced.
Tengri, Relay, GlitchTip, and Jangar are checked only when they contain live NetworkPolicies.
Those namespaces receive no allow-all policy during activation.

The bounded wave `-2` hook validates the complete live namespace set, each retained safety policy and the
exact source-derived fingerprints of all enforced policy sets. Any mismatch stops the sync before the
DaemonSet is applied at wave `0`. CI validates the same fingerprints whenever their source files change.

The safety policies use `Prune=false`. Do not remove them as part of controller activation or rollback. Replace them only
through namespace-specific policy tests that prove all required ingress and egress before enforcement.

Follow [the production rollout runbook](../../../docs/runbooks/kube-router-network-policy-rollout.md) for activation,
live enforcement proof, workload comparison, and cleanup. The emergency cleanup overlay is intentionally excluded from
the production kustomization.

The completed PostgreSQL and ClickHouse upgrade test namespaces are retired.
Their fixture manifests remain in Git, but the live coverage gate no longer
requires those namespaces or their policies.
