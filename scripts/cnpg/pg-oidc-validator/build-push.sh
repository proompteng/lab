#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE_REPO="${IMAGE_REPO:-registry.ide-newton.ts.net/lab/pg-oidc-validator}"
IMAGE_TAG="${IMAGE_TAG:-1.1.0-pg18.7-trixie}"
PLATFORMS="${PLATFORMS:-linux/amd64,linux/arm64}"
BUILDER="${BUILDER:-desktop-linux}"

docker buildx build \
  --builder "${BUILDER}" \
  --platform "${PLATFORMS}" \
  --provenance=false \
  --sbom=false \
  --tag "${IMAGE_REPO}:${IMAGE_TAG}" \
  --push \
  "${SCRIPT_DIR}"

docker buildx imagetools inspect "${IMAGE_REPO}:${IMAGE_TAG}"
