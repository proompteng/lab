#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
script_src="${repo_root}/nix/images/agentrun-bayn-uv.sh"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "${tmp_dir}"' EXIT

mkdir -p \
  "${tmp_dir}/bin" \
  "${tmp_dir}/python-bin" \
  "${tmp_dir}/ruff-bin" \
  "${tmp_dir}/coreutils-bin" \
  "${tmp_dir}/diffutils-bin" \
  "${tmp_dir}/inputs" \
  "${tmp_dir}/repo/services/bayn/research/src"

printf 'name = "bayn-research"\n' > "${tmp_dir}/inputs/pyproject.toml"
printf 'version = 1\n' > "${tmp_dir}/inputs/uv.lock"
cp "${tmp_dir}/inputs/pyproject.toml" "${tmp_dir}/repo/services/bayn/research/pyproject.toml"
cp "${tmp_dir}/inputs/uv.lock" "${tmp_dir}/repo/services/bayn/research/uv.lock"

cat > "${tmp_dir}/coreutils-bin/realpath" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == -e ]]; then shift; fi
if [[ "${1:-}" == -- ]]; then shift; fi
python3 -c 'import os, sys; p = sys.argv[1]; assert os.path.exists(p); print(os.path.realpath(p))' "$1"
EOF

cat > "${tmp_dir}/diffutils-bin/cmp" <<'EOF'
#!/usr/bin/env bash
exec /usr/bin/cmp "$@"
EOF

cat > "${tmp_dir}/bin/real-uv" <<'EOF'
#!/usr/bin/env bash
printf 'FALLBACK_UV:%s\n' "$*"
EOF

for tool in python python3 pytest; do
  cat > "${tmp_dir}/python-bin/${tool}" <<EOF
#!/usr/bin/env bash
printf 'BAKED_%s:PWD=%s:PYTHONPATH=%s:ARGS=%s\n' "${tool}" "\$PWD" "\${PYTHONPATH:-}" "\$*"
EOF
done

cat > "${tmp_dir}/ruff-bin/ruff" <<'EOF'
#!/usr/bin/env bash
printf 'BAKED_ruff:PWD=%s:PYTHONPATH=%s:ARGS=%s\n' "$PWD" "${PYTHONPATH:-}" "$*"
EOF

chmod +x \
  "${tmp_dir}/coreutils-bin/realpath" \
  "${tmp_dir}/diffutils-bin/cmp" \
  "${tmp_dir}/bin/real-uv" \
  "${tmp_dir}/python-bin/"{python,python3,pytest} \
  "${tmp_dir}/ruff-bin/ruff"

wrapper="${tmp_dir}/bin/uv"
python3 - "${script_src}" "${wrapper}" "${tmp_dir}" <<'PY'
from pathlib import Path
import sys

src, dst, root = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
content = src.read_text()
for old, new in {
    "@uv@": f"{root}/bin/real-uv",
    "@python@": f"{root}/python-bin",
    "@ruff@": f"{root}/ruff-bin",
    "@coreutils@": f"{root}/coreutils-bin",
    "@diffutils@": f"{root}/diffutils-bin",
    "@inputs@": f"{root}/inputs",
    "@torch_cache_key@": "3.12 2.15.0 cpu",
}.items():
    assert old in content, f"missing placeholder {old}"
    content = content.replace(old, new)
dst.write_text(content)
dst.chmod(0o755)
PY

research_dir="$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "${tmp_dir}/repo/services/bayn/research")"
repo_dir="$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "${tmp_dir}/repo")"

assert_eq() {
  local label="$1" actual="$2" expected="$3"
  if [[ "${actual}" != "${expected}" ]]; then
    printf 'FAIL [%s]\n  expected: %s\n  actual:   %s\n' "${label}" "${expected}" "${actual}" >&2
    exit 1
  fi
}

unset VIRTUAL_ENV UV_PROJECT_ENVIRONMENT UV_PYTHON PYTHONPATH
export AGENTRUN_SHARED_CACHE_DIR="${tmp_dir}/empty-shared-cache"

# 1. Classic --directory + --extra dev from repo root
out="$(cd "${tmp_dir}/repo" && "${wrapper}" run --directory services/bayn/research --extra dev pytest tests -q)"
assert_eq "classic root run" "${out}" "BAKED_pytest:PWD=${research_dir}:PYTHONPATH=${research_dir}/src:ARGS=tests -q"

# 2. --locked before --extra dev and --directory=path
out="$(cd "${tmp_dir}/repo" && "${wrapper}" run --locked --extra=dev --frozen --no-sync --directory=services/bayn/research ruff check .)"
assert_eq "reordered flags run" "${out}" "BAKED_ruff:PWD=${research_dir}:PYTHONPATH=${research_dir}/src:ARGS=check ."

# 3. Invoked from inside services/bayn/research without --directory
out="$(cd "${research_dir}" && "${wrapper}" run --locked --extra dev python -m bayn_research.receipt_integrity)"
assert_eq "cwd inside research" "${out}" "BAKED_python:PWD=${research_dir}:PYTHONPATH=${research_dir}/src:ARGS=-m bayn_research.receipt_integrity"

# 3b. --project preserves caller working directory (unlike --directory / -C)
out="$(cd "${repo_dir}" && "${wrapper}" run --project services/bayn/research --extra dev pytest services/bayn/research/tests -q)"
assert_eq "project preserves cwd" "${out}" "BAKED_pytest:PWD=${repo_dir}:PYTHONPATH=${research_dir}/src:ARGS=services/bayn/research/tests -q"

# 3c. Combining --directory and --project falls through to real uv
out="$(cd "${repo_dir}" && "${wrapper}" run --directory services/bayn/research --project services/bayn/research pytest tests)"
assert_eq "mixed directory and project fallback" "${out}" "FALLBACK_UV:run --directory services/bayn/research --project services/bayn/research pytest tests"

# 4. bayn-playground dispatch with -- separator
out="$(cd "${tmp_dir}/repo" && "${wrapper}" run -q -C services/bayn/research -- bayn-playground context --format json)"
assert_eq "bayn-playground dispatch" "${out}" "BAKED_python:PWD=${research_dir}:PYTHONPATH=${research_dir}/src:ARGS=-m bayn_research.playground.cli context --format json"

# 5. uv sync --locked --extra dev becomes an instant no-op when lock matches
out="$(cd "${tmp_dir}/repo" && "${wrapper}" sync --directory services/bayn/research --locked --extra dev)"
assert_eq "sync no-op root" "${out}" ""

out="$(cd "${research_dir}" && "${wrapper}" sync --frozen --extra=dev)"
assert_eq "sync no-op cwd" "${out}" ""

# 6. --extra gpu MUST fall through to real uv (for both run and sync)
out="$(cd "${tmp_dir}/repo" && "${wrapper}" run --directory services/bayn/research --extra dev --extra gpu pytest tests)"
assert_eq "extra gpu run fallback" "${out}" "FALLBACK_UV:run --directory services/bayn/research --extra dev --extra gpu pytest tests"

out="$(cd "${tmp_dir}/repo" && "${wrapper}" sync --directory services/bayn/research --locked --extra dev --extra gpu)"
assert_eq "extra gpu sync fallback" "${out}" "FALLBACK_UV:sync --directory services/bayn/research --locked --extra dev --extra gpu"

# 7. Explicit VIRTUAL_ENV falls through to real uv
out="$(cd "${research_dir}" && VIRTUAL_ENV=/tmp/custom "${wrapper}" run --extra dev pytest tests)"
assert_eq "VIRTUAL_ENV fallback" "${out}" "FALLBACK_UV:run --extra dev pytest tests"

# 8. Local .venv falls through to real uv
mkdir "${research_dir}/.venv"
out="$(cd "${research_dir}" && "${wrapper}" run --extra dev pytest tests)"
assert_eq "local .venv fallback" "${out}" "FALLBACK_UV:run --extra dev pytest tests"
rmdir "${research_dir}/.venv"

# 9. Modified uv.lock falls through to real uv
printf 'version = 2\n' > "${research_dir}/uv.lock"
out="$(cd "${research_dir}" && "${wrapper}" run --extra dev pytest tests)"
assert_eq "modified uv.lock fallback" "${out}" "FALLBACK_UV:run --extra dev pytest tests"
cp "${tmp_dir}/inputs/uv.lock" "${research_dir}/uv.lock"

# 10. Matching node-local CPU torch cache appends resolved site-packages to PYTHONPATH
mkdir -p "${tmp_dir}/shared-cache/uv-torch-cpu.0/site-packages"
printf '3.12 2.15.0 cpu\n' > "${tmp_dir}/shared-cache/uv-torch-cpu.0/.key"
ln -sfn "uv-torch-cpu.0" "${tmp_dir}/shared-cache/uv-torch-cpu"
torch_site_real="$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "${tmp_dir}/shared-cache/uv-torch-cpu.0/site-packages")"
out="$(cd "${research_dir}" && AGENTRUN_SHARED_CACHE_DIR="${tmp_dir}/shared-cache" PYTHONPATH="/custom/lib" "${wrapper}" run --extra dev python -c "import torch")"
assert_eq "matching shared cpu torch cache" "${out}" "BAKED_python:PWD=${research_dir}:PYTHONPATH=${research_dir}/src:/custom/lib:${torch_site_real}:ARGS=-c import torch"

# 11. Mismatched shared CPU torch key is ignored cleanly
printf '3.12 2.14.0 cpu\n' > "${tmp_dir}/shared-cache/uv-torch-cpu.0/.key"
out="$(cd "${research_dir}" && AGENTRUN_SHARED_CACHE_DIR="${tmp_dir}/shared-cache" "${wrapper}" run --extra dev pytest tests)"
assert_eq "mismatched shared cpu torch key ignored" "${out}" "BAKED_pytest:PWD=${research_dir}:PYTHONPATH=${research_dir}/src:ARGS=tests"

printf 'PASS: agentrun-bayn-uv wrapper dispatch and fallback contract\n'
