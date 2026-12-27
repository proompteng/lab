import json
import os
import signal
import subprocess


def inspect_codex():
    proc = subprocess.Popen(
        ["codex", "app-server"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        stderr=subprocess.DEVNULL,
    )

    def rpc(method, params, i=None):
        msg = {"method": method, "params": params}
        if i is not None:
            msg["id"] = i
        print(json.dumps(msg), file=proc.stdin, flush=True)
        if i is None:
            return
        for line in proc.stdout:
            data = json.loads(line)
            if data.get("id") == i:
                if "error" in data:
                    raise RuntimeError(data["error"]["code"])
                return data["result"]
        raise RuntimeError("no Codex reply")

    def expired(*_):
        raise TimeoutError("Codex did not reply within 15 seconds")

    handler = signal.signal(signal.SIGALRM, expired)
    signal.alarm(15)
    try:
        rpc(
            "initialize",
            {"clientInfo": {"name": "local-inspection", "version": "1"}},
            1,
        )
        rpc("initialized", {})
        entry = rpc("skills/list", {"cwds": [os.getcwd()], "forceReload": True}, 2)[
            "data"
        ][0]
        config = rpc("config/read", {"cwd": os.getcwd(), "includeLayers": False}, 3)
        return entry, config
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, handler)
        proc.stdin.close()
        proc.stdout.close()
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
