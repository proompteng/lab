#!/usr/bin/env bash
set -euo pipefail

# Dispatch only the default research invocation. Explicit environments and all
# other uv options retain their documented semantics.
if [[ $# -ge 4 && $1 == run && $2 == --directory && -z ${VIRTUAL_ENV:-}${UV_PROJECT_ENVIRONMENT:-}${UV_PYTHON:-} ]]; then
  if project=$(@coreutils@/realpath -e -- "$3") && [[ "$project" == */services/bayn/research ]] &&
    [[ ! -e "$project/.venv" && ! -e "$project/uv.toml" && ! -e "$project/.python-version" ]] &&
    @diffutils@/cmp -s "$project/pyproject.toml" @inputs@/pyproject.toml &&
    @diffutils@/cmp -s "$project/uv.lock" @inputs@/uv.lock; then
    args=("${@:4}")
    if [[ ${args[0]} == --extra && ${args[1]:-} == dev && ${#args[@]} -ge 3 ]]; then
      args=("${args[@]:2}")
    fi
    case "${args[0]}" in
      bayn-playground | python | python3 | pytest | ruff)
        cd -- "$project"
        export PATH="@python@:@ruff@:$PATH"
        export PYTHONPATH="$project/src${PYTHONPATH:+:$PYTHONPATH}"
        if [[ ${args[0]} == bayn-playground ]]; then
          exec python -m bayn_research.playground.cli "${args[@]:1}"
        fi
        exec "${args[@]}"
        ;;
    esac
  fi
fi

exec @uv@ "$@"
