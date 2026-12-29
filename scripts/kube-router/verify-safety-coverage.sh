#!/usr/bin/env bash
set -euo pipefail

repo_root=$(git rev-parse --show-toplevel)
safety_manifest="$repo_root/argocd/applications/kube-router/safety-policies.yaml"

desired_namespaces=$(
  {
    yq eval-all --no-doc --unwrapScalar 'select(.kind == "NetworkPolicy") | .metadata.namespace' "$safety_manifest"
    printf '%s\n' hermes atuin buzz codex-devbox froussard keycloak observability ofz opencode paperless pelican proompteng restate rook-ceph saigak temporal
    if kubectl -n kube-system get namespace tengri >/dev/null 2>&1 &&
      kubectl -n tengri get networkpolicies.networking.k8s.io -o json |
        jq -e '.items | length > 0' >/dev/null; then
      printf '%s\n' tengri
    fi
    if kubectl -n kube-system get namespace relay >/dev/null 2>&1 &&
      kubectl -n relay get networkpolicies.networking.k8s.io -o json |
        jq -e '.items | length > 0' >/dev/null; then
      printf '%s\n' relay
    fi
    if kubectl -n kube-system get namespace aranzal >/dev/null 2>&1 &&
      kubectl -n aranzal get networkpolicies.networking.k8s.io -o json |
        jq -e '.items | length > 0' >/dev/null; then
      printf '%s\n' aranzal
    fi
    if kubectl -n kube-system get namespace glitchtip >/dev/null 2>&1 &&
      kubectl -n glitchtip get networkpolicies.networking.k8s.io -o json |
        jq -e '.items | length > 0' >/dev/null; then
      printf '%s\n' glitchtip
    fi
    if kubectl -n kube-system get namespace jangar >/dev/null 2>&1 &&
      kubectl -n jangar get networkpolicies.networking.k8s.io -o json |
        jq -e '.items | length > 0' >/dev/null; then
      printf '%s\n' jangar
    fi
    if kubectl -n kube-system get namespace openresearch >/dev/null 2>&1 &&
      kubectl -n openresearch get networkpolicies.networking.k8s.io -o json |
        jq -e '.items | length > 0' >/dev/null; then
      printf '%s\n' openresearch
    fi
    if kubectl -n kube-system get namespace traefik >/dev/null 2>&1 &&
      kubectl -n traefik get networkpolicies.networking.k8s.io -o json |
        jq -e '.items | length > 0' >/dev/null; then
      printf '%s\n' traefik
    fi
  } | sort -u
)
actual_namespaces=$(
  kubectl -n kube-system get networkpolicies.networking.k8s.io --all-namespaces -o json |
    jq -r '.items[].metadata.namespace' |
    sort -u |
    while IFS= read -r ns; do
      if [[ "$(kubectl -n kube-system get namespace "$ns" -o jsonpath='{.metadata.labels.network-policy\.proompteng\.ai/externally-managed}' 2>/dev/null || true)" != "true" ]]; then
        printf '%s\n' "$ns"
      fi
    done
)

if [[ "$actual_namespaces" != "$desired_namespaces" ]]; then
  echo 'NetworkPolicy namespace coverage changed; update and revalidate the kube-router safety policies.' >&2
  diff -u <(printf '%s\n' "$desired_namespaces") <(printf '%s\n' "$actual_namespaces") >&2 || true
  exit 1
fi

printf 'Safety coverage matches live NetworkPolicy namespaces:\n%s\n' "$desired_namespaces"
