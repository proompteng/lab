#!/usr/bin/env bash
# Bootstrap local passwordless PostgreSQL 18+ OAuth CLI access over Tailscale:
#   1. Exports all CNPG public cluster CAs from ConfigMap/pgadmin/cnpg-ca-bundle
#      into ~/.config/pg/cnpg-ca-bundle.crt (zero private keys).
#   2. Generates ~/.pg_service.conf (0600) for every CNPG Cluster in the cluster.
#   3. Installs the clickable ?code=XXXX-XXXX psql wrapper at ~/.local/bin/psql.
set -euo pipefail

KUBE_CONTEXT="${KUBE_CONTEXT:-galactic-tailscale}"
OIDC_ISSUER="${OIDC_ISSUER:-https://auth.proompteng.ai/realms/platform}"
OIDC_CLIENT_ID="${OIDC_CLIENT_ID:-postgres-cli}"
OIDC_SCOPE="${OIDC_SCOPE:-openid email}"
PG_USER="${PG_USER:-greg}"
CA_PATH="${HOME}/.config/pg/cnpg-ca-bundle.crt"
SERVICE_CONF="${HOME}/.pg_service.conf"
INSTALL_WRAPPER=1

usage() {
  cat <<EOF
Usage: $(basename "$0") [--context <kube-context>] [--no-wrapper]

Options:
  --context <name>   kubectl context (default: ${KUBE_CONTEXT})
  --no-wrapper       skip installing ~/.local/bin/psql clickable-link wrapper
  -h, --help         show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --context)
      KUBE_CONTEXT="$2"
      shift 2
      ;;
    --no-wrapper)
      INSTALL_WRAPPER=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# 1. Verify libpq / psql >= 18 is installed
real_psql=""
for candidate in /opt/homebrew/opt/libpq/bin/psql /usr/local/opt/libpq/bin/psql "$(command -v psql 2>/dev/null || true)"; do
  if [[ -n "$candidate" && -x "$candidate" ]]; then
    ver="$("$candidate" --version 2>/dev/null | sed -nE 's/.* ([0-9]+)\..*/\1/p' | head -n1)"
    if [[ -n "$ver" && "$ver" -ge 18 ]]; then
      real_psql="$candidate"
      break
    fi
  fi
done
if [[ -z "$real_psql" ]]; then
  echo "ERROR: PostgreSQL 18+ libpq/psql is required (macOS: brew install libpq)." >&2
  exit 1
fi
echo "Using psql: $real_psql ($("$real_psql" --version))"

# 2. Export public CNPG CA bundle (no private keys)
mkdir -p "$(dirname "$CA_PATH")"
kubectl --context "$KUBE_CONTEXT" -n pgadmin get configmap cnpg-ca-bundle \
  -o jsonpath='{.data.ca-bundle\.crt}' > "${CA_PATH}.tmp"
if ! grep -q "BEGIN CERTIFICATE" "${CA_PATH}.tmp"; then
  rm -f "${CA_PATH}.tmp"
  echo "ERROR: ConfigMap pgadmin/cnpg-ca-bundle did not contain PEM certificates." >&2
  exit 1
fi
if grep -q "PRIVATE KEY" "${CA_PATH}.tmp"; then
  rm -f "${CA_PATH}.tmp"
  echo "ERROR: Refusing to write bundle containing private key material." >&2
  exit 1
fi
chmod 0644 "${CA_PATH}.tmp"
mv "${CA_PATH}.tmp" "$CA_PATH"
cert_count="$(grep -c "BEGIN CERTIFICATE" "$CA_PATH")"
echo "Wrote $CA_PATH ($cert_count public CA certificates)"

# 3. Discover all CNPG Clusters and render ~/.pg_service.conf
clusters_json="$(kubectl --context "$KUBE_CONTEXT" get clusters.postgresql.cnpg.io -A -o json)"
python3 - "$clusters_json" "$SERVICE_CONF" "$CA_PATH" "$PG_USER" "$OIDC_ISSUER" "$OIDC_CLIENT_ID" "$OIDC_SCOPE" <<'PY'
import json, os, sys

clusters = json.loads(sys.argv[1]).get("items", [])
service_conf, ca_path, pg_user, issuer, client_id, scope = sys.argv[2:8]

SERVICE_ALIASES = {
    ("agents", "agents-db-next"): "agents",
    ("agents", "agents-hindsight-db"): "hindsight",
    ("spire-server", "spire-db"): "spire",
}

lines = [
    "# Managed by scripts/cnpg/setup-local-psql.sh — passwordless PostgreSQL 18+ OAuth over Tailscale.",
    "# Connect with: psql service=<name>",
    "",
]

def sort_key(item):
    meta = item.get("metadata", {})
    return (meta.get("namespace", ""), meta.get("name", ""))

seen = set()
count = 0
for item in sorted(clusters, key=sort_key):
    meta = item.get("metadata", {})
    ns = meta.get("namespace", "")
    name = meta.get("name", "")
    spec = item.get("spec", {})
    initdb = (spec.get("bootstrap") or {}).get("initdb") or {}
    dbname = initdb.get("database") or ns
    svc = SERVICE_ALIASES.get((ns, name), ns)
    if svc in seen:
        svc = f"{ns}-{name}"
    seen.add(svc)
    host = f"{name}-rw.{ns}.svc.cluster.local"
    lines.extend([
        f"[{svc}]",
        f"host={host}",
        "port=5432",
        f"dbname={dbname}",
        f"user={pg_user}",
        "sslmode=verify-full",
        f"sslrootcert={ca_path}",
        f"oauth_issuer={issuer}",
        f"oauth_client_id={client_id}",
        f"oauth_scope={scope}",
        "",
    ])
    count += 1

tmp = f"{service_conf}.tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    fh.write("\n".join(lines))
os.chmod(tmp, 0o600)
os.replace(tmp, service_conf)
print(f"Wrote {service_conf} ({count} services, mode 0600)")
PY

# 4. Install clickable ?code= wrapper into ~/.local/bin/psql
if [[ "$INSTALL_WRAPPER" -eq 1 ]]; then
  mkdir -p "${HOME}/.local/bin"
  install -m 0755 "${SCRIPT_DIR}/psql-oauth" "${HOME}/.local/bin/psql"
  echo "Installed clickable OAuth psql wrapper at ${HOME}/.local/bin/psql"
  case ":$PATH:" in
    *":${HOME}/.local/bin:"*) ;;
    *)
      echo "NOTE: Add ${HOME}/.local/bin ahead of libpq in your PATH (e.g. export PATH=\"\$HOME/.local/bin:\$PATH\")."
      ;;
  esac
fi

echo "Done. Test with: psql service=bayn"
