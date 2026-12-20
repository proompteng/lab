#!/usr/bin/env bash
set -euo pipefail
umask 077
src=$(dirname "$0")
project="$HOME/collective"
if [[ ! -e "$project" ]]; then
  seed=$(mktemp -d "$HOME/starter.XXXXXXXX")
  mkdir -p "$seed/.orx"
  cp "$src/k8s.yaml" "$seed/.orx/"
  cp "$src/README.md" "$src/verify_gpu.py" "$seed/"
  git -C "$seed" init -q -b main
  git -C "$seed" add README.md verify_gpu.py .orx/k8s.yaml
  git -C "$seed" -c user.name=OpenResearch -c user.email=starter@localhost commit -qm "feat: seed collective research workspace"
  mv "$seed" "$project"
fi
git -C "$project" rev-parse --verify HEAD >/dev/null
orx compute configure k8s --context research --namespace openresearch-jobs
orx up --no-agent --no-browser --host 127.0.0.1 --port 4791 &
pid=$!
trap 'kill -TERM "$pid" 2>/dev/null || true' EXIT
trap 'exit 0' TERM INT
python3 - "$project" <<'PY'
import json, os, sys, time, urllib.request
url = "http://127.0.0.1:4791/api/projects"
path = sys.argv[1]
for _ in range(60):
    try:
        with urllib.request.urlopen(url, timeout=3) as response:
            projects = json.load(response)["projects"]
        break
    except OSError:
        time.sleep(1)
else:
    raise SystemExit("OpenResearch did not start")
if not any(os.path.realpath(p["path"]) == os.path.realpath(path) for p in projects):
    body = {"path":path, "name":"Collective research", "runCommand":"python3 verify_gpu.py", "githubSyncEnabled":False}
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(req, timeout=60) as response:
        json.load(response)
PY
wait "$pid"
