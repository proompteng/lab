#!/bin/sh

set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname "$0")" && pwd)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

sh "$SCRIPT_DIR/fetch-upstream.sh" "$WORK_DIR"

sh "$SCRIPT_DIR/apply-upstream-patches.sh" "$WORK_DIR"

test ! -e "$WORK_DIR/frontend/src/lib/k8s/api/authError.ts"
if grep -R -n -E "handleClusterAuthError|navigate\\(createRouteURL\\('login'" "$WORK_DIR/frontend/src/lib/k8s/api"; then
  echo "unexpected frontend auth redirect hook present in patched upstream tree" >&2
  exit 1
fi

if ! grep -Fq "window.open(url, '_blank')" "$WORK_DIR/frontend/src/components/oidcauth/OauthPopup.tsx"; then
  echo "expected OIDC sign-in to open in a new tab without popup window features" >&2
  exit 1
fi

cd "$WORK_DIR/backend"
go test ./cmd ./pkg/auth
