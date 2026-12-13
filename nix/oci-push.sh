#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage: oci-push --image <registry/repo> --tag <tag> --tar <nix-image-tar> \
  --source-sha <full commit sha> --source-timestamp <RFC3339 timestamp> [--latest-tag <tag>]

Pushes a Nix-built dockerTools image tarball to an OCI registry without Docker.
EOF
}

image=""
tag=""
tar_path=""
latest_tag=""
source_sha=""
source_timestamp=""

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --image)
      image="${2:-}"
      shift 2
      ;;
    --tag)
      tag="${2:-}"
      shift 2
      ;;
    --tar)
      tar_path="${2:-}"
      shift 2
      ;;
    --latest-tag)
      latest_tag="${2:-}"
      shift 2
      ;;
    --source-sha)
      source_sha="${2:-}"
      shift 2
      ;;
    --source-timestamp)
      source_timestamp="${2:-}"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage
      exit 2
      ;;
  esac
done

if [[ -z "${image}" || -z "${tag}" || -z "${tar_path}" || -z "${source_sha}" || -z "${source_timestamp}" ]]; then
  usage
  exit 2
fi

if [[ ! "${source_sha}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Source commit SHA must be a full lowercase 40-hex commit SHA: ${source_sha}" >&2
  exit 2
fi

if [[ ! "${source_timestamp}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$ ]]; then
  echo "Source commit timestamp must be RFC3339: ${source_timestamp}" >&2
  exit 2
fi

if ! git cat-file -e "${source_sha}^{commit}" 2>/dev/null; then
  echo "Source commit is not present in the checkout: ${source_sha}" >&2
  exit 1
fi

if [[ ! -f "${tar_path}" ]]; then
  echo "Nix image tar path must be a file: ${tar_path}" >&2
  exit 1
fi

resolved_tar_path="$(readlink -f "${tar_path}")"
if [[ "${resolved_tar_path}" != /nix/store/* ]]; then
  echo "Refusing to push a non-Nix-store image tar: ${resolved_tar_path}" >&2
  exit 1
fi

if [[ "${image}" != registry.ide-newton.ts.net/lab/* ]]; then
  echo "Refusing to push outside lab registry namespace: ${image}" >&2
  exit 1
fi

policy_json="$(mktemp)"
attempt_stderr="$(mktemp)"
trap 'rm -f "${policy_json}" "${attempt_stderr}"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cat > "${policy_json}" <<'EOF'
{
  "default": [
    {
      "type": "insecureAcceptAnything"
    }
  ]
}
EOF

# registry-cleanup freezes HAProxy writes (POST/PUT/PATCH/DELETE) with HTTP 405
# HTML for at most ~4 minutes. Retry only confirmed lab-registry write-gate 405s
# with bounded backoff (330s total sleep across 7 retries) within job timeouts.
readonly -a write_freeze_retry_delays=(15 30 45 60 60 60 60)

is_lab_registry_write_freeze() {
  local stderr_file="$1"
  local line
  local skopeo_pattern='(writing blob:|writing manifest:).*StatusCode: 405, \\?"<html><body><h1>405 Method Not Allowed</h1>'
  local crane_pattern='(POST|PUT|PATCH) https?://registry\.ide-newton\.ts\.net/v2/lab/.*unexpected status code 405 Method Not Allowed: <html><body><h1>405 Method Not Allowed</h1>'
  while IFS= read -r line || [[ -n "${line}" ]]; do
    if [[ "${line}" =~ ${skopeo_pattern} || "${line}" =~ ${crane_pattern} ]]; then
      return 0
    fi
  done < "${stderr_file}"
  return 1
}

run_lab_registry_write() {
  local operation="$1"
  shift
  local max_attempts=$(( ${#write_freeze_retry_delays[@]} + 1 ))
  local attempt=1
  local status delay
  while true; do
    : > "${attempt_stderr}"
    set +e
    "$@" 2>"${attempt_stderr}"
    status=$?
    set -e
    if [[ "${status}" -eq 0 ]]; then
      cat "${attempt_stderr}" >&2
      return 0
    fi
    if [[ "${attempt}" -ge "${max_attempts}" || "${status}" -ne 1 ]] || ! is_lab_registry_write_freeze "${attempt_stderr}"; then
      cat "${attempt_stderr}" >&2
      return "${status}"
    fi
    delay="${write_freeze_retry_delays[$((attempt - 1))]}"
    echo "Lab registry write gate active (HTTP 405) during ${operation} (attempt ${attempt}/${max_attempts}); retrying in ${delay}s." >&2
    sleep "${delay}"
    attempt=$((attempt + 1))
  done
}

reference="${image}:${tag}"
echo "Pushing Nix-built OCI image tar to ${reference}."
# The lab registry deliberately admits one shaped bulk writer. Keep each publisher
# to one layer so concurrent releases queue images fairly instead of six layers each.
# dockerTools archives contain uncompressed layers; precompute their destination
# digests so Skopeo can skip blobs already present instead of uploading them again.
run_lab_registry_write "push ${reference}" \
  skopeo --policy "${policy_json}" copy --dest-precompute-digests \
    --image-parallel-copies 1 --format oci \
    "docker-archive:${resolved_tar_path}" "docker://${reference}"

echo "Stamping ${reference} with source commit provenance."
run_lab_registry_write "stamp ${reference}" \
  crane mutate "${reference}" \
    --label "org.opencontainers.image.created=${source_timestamp}" \
    --label "org.opencontainers.image.revision=${source_sha}" \
    --tag "${reference}" >/dev/null

config="$(crane config "${reference}")"
jq -e \
  --arg source_timestamp "${source_timestamp}" \
  --arg source_sha "${source_sha}" \
  '.config.Labels["org.opencontainers.image.created"] == $source_timestamp and
   .config.Labels["org.opencontainers.image.revision"] == $source_sha' \
  <<<"${config}" >/dev/null

if [[ -n "${latest_tag}" ]]; then
  latest_reference="${image}:${latest_tag}"
  echo "Tagging ${reference} as ${latest_reference}."
  run_lab_registry_write "tag ${latest_reference}" \
    crane tag "${reference}" "${latest_tag}"
fi

digest="$(crane digest "${reference}")"
echo "Pushed ${reference}@${digest}."

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    echo "image=${image}"
    echo "tag=${tag}"
    echo "digest=${digest}"
    echo "reference=${image}@${digest}"
  } >> "${GITHUB_OUTPUT}"
fi
