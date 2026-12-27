#!/usr/bin/env bash
set -euo pipefail

# Dispatch default Bayn research invocations to the baked Nix Python/Ruff closure
# when the checkout manifest and lock match the image and no explicit environment
# or non-baked extra (such as gpu or hf) is requested. All other invocations fall
# through to real uv unchanged.
if [[ $# -ge 1 && ($1 == run || $1 == sync) && -z ${VIRTUAL_ENV:-}${UV_PROJECT_ENVIRONMENT:-}${UV_PYTHON:-} ]]; then
  subcmd=$1
  work_dir=""
  project_dir=""
  matched=1
  idx=2
  args=("$@")
  n=$#

  while ((idx <= n)); do
    arg=${args[idx - 1]}
    case "$arg" in
      --directory | -C)
        if ((idx + 1 > n)) || [[ -n "$work_dir" || -n "$project_dir" ]]; then
          matched=0
          break
        fi
        work_dir=${args[idx]}
        ((idx += 2))
        ;;
      --directory=*)
        if [[ -n "$work_dir" || -n "$project_dir" ]]; then
          matched=0
          break
        fi
        work_dir=${arg#--directory=}
        ((idx += 1))
        ;;
      --project)
        if ((idx + 1 > n)) || [[ -n "$work_dir" || -n "$project_dir" ]]; then
          matched=0
          break
        fi
        project_dir=${args[idx]}
        ((idx += 2))
        ;;
      --project=*)
        if [[ -n "$work_dir" || -n "$project_dir" ]]; then
          matched=0
          break
        fi
        project_dir=${arg#--project=}
        ((idx += 1))
        ;;
      --extra)
        if ((idx + 1 > n)) || [[ ${args[idx]} != dev ]]; then
          matched=0
          break
        fi
        ((idx += 2))
        ;;
      --extra=dev)
        ((idx += 1))
        ;;
      --locked | --frozen | --offline | --no-sync | --quiet | -q)
        ((idx += 1))
        ;;
      --)
        ((idx += 1))
        break
        ;;
      -*)
        matched=0
        break
        ;;
      *)
        break
        ;;
    esac
  done

  if ((matched == 1)); then
    target_dir=${work_dir:-${project_dir:-.}}
    if project=$(@coreutils@/realpath -e -- "$target_dir" 2>/dev/null) &&
      [[ "$project" == */services/bayn/research ]] &&
      [[ ! -e "$project/.venv" && ! -e "$project/uv.toml" && ! -e "$project/.python-version" ]] &&
      @diffutils@/cmp -s "$project/pyproject.toml" @inputs@/pyproject.toml &&
      @diffutils@/cmp -s "$project/uv.lock" @inputs@/uv.lock; then
      if [[ "$subcmd" == sync ]]; then
        if ((idx > n)); then
          exit 0
        fi
      elif ((idx <= n)); then
        cmd=("${args[@]:idx - 1}")
        case "${cmd[0]}" in
          bayn-playground | python | python3 | pytest | ruff)
            if [[ -n "$work_dir" ]]; then
              cd -- "$project"
            fi
            shared_torch="${AGENTRUN_SHARED_CACHE_DIR:-/var/cache/agents-shared}/uv-torch-cpu"
            torch_site=""
            if [[ -f "$shared_torch/.key" && -d "$shared_torch/site-packages" && $(< "$shared_torch/.key") == "@torch_cache_key@" ]]; then
              torch_site=$(@coreutils@/realpath -e -- "$shared_torch/site-packages" 2>/dev/null || true)
            fi
            export PATH="@python@:@ruff@:$PATH"
            export PYTHONPATH="$project/src${PYTHONPATH:+:$PYTHONPATH}${torch_site:+:$torch_site}"
            if [[ ${cmd[0]} == bayn-playground ]]; then
              exec python -m bayn_research.playground.cli "${cmd[@]:1}"
            fi
            exec "${cmd[@]}"
            ;;
        esac
      fi
    fi
  fi
fi

exec @uv@ "$@"
