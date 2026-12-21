#!/usr/bin/env bash
set -euo pipefail

smoke() (
  local temporary
  temporary="$(mktemp -d)"
  trap 'rm -rf "$temporary"' EXIT
  test -x /usr/bin/env
  for command in bun node codex orx python3 uv ruff git gh jq rg apply_patch openssl uuidgen buf cargo rustc rustfmt clippy-driver cc cmake protoc initdb postgres spicedb agentrun-chromium tini kubectl; do
    command -v "$command" >/dev/null
  done
  test -x /usr/local/bin/agent-runner
  /usr/bin/env node --version
  codex --version
  local pstack=/opt/agents-shell/pstack
  local skills=("$pstack"/skills/*/SKILL.md)
  test "${#skills[@]}" -eq 60
  local skill
  for skill in "${skills[@]}"; do
    if [[ ! -f "$skill" || -L "$skill" ]]; then
      echo "Codex requires a regular skill file at $skill" >&2
      exit 1
    fi
  done
  grep -Fq '## Running pstack in Codex' "$pstack/skills/poteto-mode/SKILL.md"
  test -x "$pstack/skills/poteto-mode/scripts/watch-pr/watch-pr"
  orx --version
  ps -axo pid=,ppid= > /dev/null
  orx skill orx-lit-review > "$temporary/guide.md"
  grep -q '^name: orx-lit-review$' "$temporary/guide.md"
  ORX_DATA_DIR="$temporary/orx" orx projects --json | jq -e 'length == 0'
  test -s "$temporary/orx/orx.db"
  buf --version
  cargo --version
  rustc --version
  rustfmt --version
  postgres --version
  spicedb version
  tini --version
  kubectl version --client
  uv venv --no-project --no-python-downloads --python "$(command -v python3)" "$temporary/wheel-venv"
  "$temporary/wheel-venv/bin/python" - <<'PY'
from ctypes import CDLL
CDLL('libstdc++.so.6')
CDLL('libz.so.1')
print('PASS: uv virtualenv can load scientific wheel runtime libraries')
PY
  uuidgen | python3 -c 'import sys, uuid; uuid.UUID(sys.stdin.read().strip())'
  (
    cd "$temporary"
    apply_patch <<'PATCH'
*** Begin Patch
*** Add File: patch-smoke.txt
+agentrun-patch-ok
*** End Patch
PATCH
    grep -Fx agentrun-patch-ok patch-smoke.txt
  )
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=agentrun-smoke \
    -keyout "$temporary/key.pem" -out "$temporary/certificate.pem" 2>/dev/null
  printf 'fn main() { println!("agentrun-rust-ok"); }\n' > "$temporary/main.rs"
  rustc "$temporary/main.rs" -o "$temporary/rust-smoke"
  "$temporary/rust-smoke" | grep -Fx agentrun-rust-ok
  agentrun-chromium --headless --no-sandbox --disable-gpu --disable-dev-shm-usage \
    --screenshot="$temporary/screenshot.png" 'data:text/html,<h1>AgentRun browser acceptance</h1>'
  python3 - "$temporary/screenshot.png" <<'PY'
import pathlib, sys
image = pathlib.Path(sys.argv[1]).read_bytes()
assert image.startswith(b'\x89PNG\r\n\x1a\n') and len(image) > 1000
print('PASS: browser rendered a PNG')
PY
  python3 - "$temporary" <<'PY'
import json, os, pathlib, signal, subprocess, sys, time

tmp = pathlib.Path(sys.argv[1])
def spec(name, args, status_path=None):
    path = tmp / f'{name}.json'
    payload = {'schemaVersion': 'agents.proompteng.ai/runner/v1', 'provider': name,
               'adapter': {'type': 'exec', 'exec': {'binary': sys.executable, 'argsTemplate': args}}}
    if status_path:
        payload['artifacts'] = {'statusPath': str(status_path)}
    path.write_text(json.dumps(payload))
    return str(path)

# Direct non-PID-1 invocation bypasses tini and preserves exit code.
direct = subprocess.run(['/usr/local/bin/agent-runner', spec('direct', ['-c', 'raise SystemExit(7)'])],
                        capture_output=True, text=True, timeout=15, check=False)
assert direct.returncode == 7 and direct.stderr.strip() == '', (direct.returncode, direct.stderr)

# Real tini reaps an orphaned grandchild while agent-runner stays alive and preserves exit code.
(tmp / 'grand.py').write_text(
    'import json, os, pathlib, sys, time\n'
    'm, p = int(sys.argv[1]), pathlib.Path(sys.argv[2])\n'
    'e = time.monotonic() + 2\n'
    'while os.getppid() == m and time.monotonic() < e: time.sleep(0.01)\n'
    't = p.with_suffix(".tmp"); t.write_text(json.dumps({"pid": os.getpid(), "ppid": os.getppid()})); t.replace(p)\n'
)
(tmp / 'mid.py').write_text(
    'import os, subprocess, sys\n'
    'subprocess.Popen([sys.executable, sys.argv[1], str(os.getpid()), sys.argv[2]], '
    'stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n'
)
(tmp / 'child.py').write_text(
    'import json, os, pathlib, subprocess, sys, time\n'
    'mid, grand, info = sys.argv[1], sys.argv[2], pathlib.Path(sys.argv[3])\n'
    'exp = int(os.environ["EXPECTED_REAPER_PID"])\n'
    'subprocess.run([sys.executable, mid, grand, str(info)], check=True, '
    'stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n'
    'e = time.monotonic() + 3\n'
    'while not info.exists() and time.monotonic() < e: time.sleep(0.01)\n'
    'd = json.loads(info.read_text())\n'
    'assert d["ppid"] == exp, (exp, d)\n'
    'proc = pathlib.Path(f"/proc/{d[\'pid\']}")\n'
    'e = time.monotonic() + 3\n'
    'while proc.exists() and time.monotonic() < e: time.sleep(0.01)\n'
    'assert not proc.exists(), f"orphan zombie not reaped: {d}"\n'
    'raise SystemExit(7)\n'
)
reap = subprocess.run(
    ['bash', '-c', 'export EXPECTED_REAPER_PID=$$; exec tini -s -- /usr/local/bin/agent-runner "$1"', '_',
     spec('reap', [str(tmp / 'child.py'), str(tmp / 'mid.py'), str(tmp / 'grand.py'), str(tmp / 'orphan.json')])],
    timeout=15, check=False,
)
assert reap.returncode == 7, reap.returncode

# Real tini forwards SIGTERM to agent-runner, which persists cancelled status and exits 143.
ready, status_path = tmp / 'term.pid', tmp / 'term-status.json'
term_code = (
    'import os, pathlib, sys, time; p = pathlib.Path(sys.argv[1]); t = p.with_suffix(".tmp"); '
    't.write_text(str(os.getpid())); t.replace(p); time.sleep(30)'
)
proc = subprocess.Popen(['tini', '-s', '--', '/usr/local/bin/agent-runner', spec('term', ['-c', term_code, str(ready)], status_path)])
e = time.monotonic() + 5
while not ready.exists() and proc.poll() is None and time.monotonic() < e: time.sleep(0.01)
assert ready.exists(), f'term child did not start (rc={proc.poll()})'
child_pid = int(ready.read_text())
proc.send_signal(signal.SIGTERM)
assert proc.wait(timeout=10) == 143
status = json.loads(status_path.read_text())
assert status['status'] == 'cancelled' and status['signal'] == 'SIGTERM' and status['exitCode'] == 143, status
e = time.monotonic() + 3
while pathlib.Path(f'/proc/{child_pid}').exists() and time.monotonic() < e: time.sleep(0.01)
assert not pathlib.Path(f'/proc/{child_pid}').exists(), f'child {child_pid} still exists'
print('PASS: tini reaped orphaned descendant, preserved exit code, and forwarded SIGTERM to agent-runner')
PY
  printf 'PASS: AgentRun toolchain smoke\n'
)

if [[ "${1:-}" == --smoke ]]; then
  smoke
  exit
fi

repository="${1:-/workspace/lab}"
output="${2:-/workspace/.agent/acceptance}"
mkdir -p "$output"
output="$(cd "$output" && pwd)"
rm -f "$output/result.json"
cd "$repository"
smoke 2>&1 | tee "$output/toolchain.log"
buf lint --path proto/proompteng/authz --path proto/proompteng/relay 2>&1 | tee "$output/contracts.log"
bun install --frozen-lockfile --ignore-scripts \
  --filter @proompteng/source --filter landing --filter @proompteng/design
# shellcheck disable=SC2016
bun -e '
  import { createRequire } from "node:module";
  const require = createRequire(process.cwd() + "/apps/landing/package.json");
  const version = require("@playwright/test/package.json").version;
  if (version !== process.env.AGENTRUN_PLAYWRIGHT_VERSION)
    throw new Error(`Runner Playwright ${process.env.AGENTRUN_PLAYWRIGHT_VERSION} differs from checkout ${version}`);
'
PLATFORM_UI_SCREENSHOT_DIR="$output/screenshots" \
  bun test apps/landing/src/components/platform/admin-portal.e2e.test.ts 2>&1 | tee "$output/browser.log"
bash services/ofz/test-control.sh platform 2>&1 | tee "$output/platform.log"
bash services/ofz/test-policy.sh 2>&1 | tee "$output/policy.log"
bash services/ofz/qualify-platform.sh 2>&1 | tee "$output/qualification.log"
python3 - "$output" <<'PY'
import json, pathlib, sys
output = pathlib.Path(sys.argv[1])
screenshots = sorted(str(p.relative_to(output)) for p in output.glob('screenshots/*.png'))
assert screenshots, 'Browser acceptance did not retain any screenshots'
(output / 'result.json').write_text(json.dumps({'status': 'passed', 'checks': ['toolchain', 'contracts', 'browser', 'platform', 'policy', 'qualification'], 'screenshots': screenshots}, indent=2) + '\n')
print('PASS: fresh-image acceptance, including real Ofz fixtures and screenshots')
PY
