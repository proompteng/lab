"""Local launcher/installer/provisioning regression tests for Factorio Space Age."""

import http.server
import json
import os
import re
import socketserver
import subprocess
import tarfile
import tempfile
import threading
import unittest
from pathlib import Path

SOURCE = Path(__file__).resolve().parent


def make_fake_factorio_tarball(dest: Path, version: str) -> None:
    """Create a minimal factorio-headless tar.xz with Space Age DLC directories."""
    with tempfile.TemporaryDirectory() as stage:
        top = Path(stage) / "factorio"
        binary = top / "bin/x64/factorio"
        binary.parent.mkdir(parents=True)
        binary.write_text(
            "#!/usr/bin/env bash\n"
            "set -eu\n"
            f'if [[ "${{1:-}}" == "--version" ]]; then printf "Version: {version} (build 1, linux64, headless)\\n"; exit 0; fi\n'
            'printf "ARGS:%s\\n" "$*"\n'
            'prev=""\n'
            'for arg in "$@"; do\n'
            '  if [[ "$prev" == "--create" ]]; then mkdir -p "$(dirname "$arg")"; printf "save-%s" "$arg" > "$arg"; fi\n'
            '  prev="$arg"\n'
            "done\n"
        )
        binary.chmod(0o755)
        for dlc in ("base", "elevated-rails", "quality", "space-age"):
            (top / "data" / dlc).mkdir(parents=True)
        (top / "data/map-gen-settings.example.json").write_text('{"seed": null}\n')
        (top / "data/map-settings.example.json").write_text('{"difficulty_settings": {}}\n')
        with tarfile.open(dest, "w:xz") as tf:
            tf.add(top, arcname="factorio")


class FactorioTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name).resolve() / "server"
        self.root.mkdir()
        self.http_root = Path(self.directory.name).resolve() / "http"
        self.http_root.mkdir()

        # Serve fake release metadata and tarballs over loopback HTTP.
        (self.http_root / "latest-releases").write_text(
            json.dumps({
                "experimental": {"headless": "2.1.30"},
                "stable": {"headless": "2.1.28"},
            })
        )
        for ver in ("2.1.28", "2.1.30"):
            dl = self.http_root / "get-download" / ver / "headless" / "linux64"
            dl.parent.mkdir(parents=True, exist_ok=True)
            make_fake_factorio_tarball(dl, ver)

        http_dir = str(self.http_root)

        class Handler(http.server.SimpleHTTPRequestHandler):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, directory=http_dir, **kwargs)

            def log_message(self, format, *args):
                pass

        self.httpd = socketserver.TCPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.httpd.shutdown)
        self.addCleanup(self.httpd.server_close)

    def _http_env(self) -> dict[str, str]:
        return {
            **os.environ,
            "FACTORIO_RELEASES_URL": f"http://127.0.0.1:{self.port}/latest-releases",
            "FACTORIO_DOWNLOAD_BASE": f"http://127.0.0.1:{self.port}/get-download",
        }

    def _rendered_install(self) -> str:
        install = (SOURCE / "install.sh").read_text()
        launcher = (SOURCE / "start.sh").read_text()
        return install.replace(
            "__FACTORIO_LAUNCHER__",
            f"cat <<'__LAUNCH__' > \"$HOME/start-factorio.sh\"\n{launcher}\n__LAUNCH__",
        )

    def test_install_enables_space_age_and_preserves_configs_and_save(self):
        script = self._rendered_install().replace("export HOME=/mnt/server", f"export HOME={self.root}")
        env = self._http_env()

        first = subprocess.run(["bash", "-c", script], env=env, text=True, capture_output=True, check=True, timeout=15)
        self.assertIn("Factorio 2.1.28 (Space Age) installed.", first.stdout)

        settings = json.loads((self.root / "data/server-settings.json").read_text())
        self.assertFalse(settings["visibility"]["public"])
        self.assertTrue(settings["visibility"]["lan"])
        self.assertTrue(settings["auto_pause"])
        self.assertTrue(settings["non_blocking_saving"])
        self.assertRegex(settings["game_password"], r"^[a-f0-9]{32}$")

        mod_list = json.loads((self.root / "mods/mod-list.json").read_text())
        self.assertEqual(
            [m["name"] for m in mod_list["mods"] if m["enabled"]],
            ["base", "elevated-rails", "quality", "space-age"],
        )
        self.assertTrue((self.root / "saves/gamesave.zip").is_file())

        initial_settings = (self.root / "data/server-settings.json").read_bytes()
        (self.root / "saves/gamesave.zip").write_bytes(b"owner-progress-save")
        (self.root / "mods/mod-list.json").write_text('{"mods":[{"name":"base","enabled":true}]}\n')

        # Second install upgrades/reinstalls binary without overwriting settings, mods, or save.
        second = subprocess.run(
            ["bash", "-c", script],
            env={**env, "FACTORIO_VERSION": "experimental"},
            text=True,
            capture_output=True,
            check=True,
            timeout=15,
        )
        self.assertIn("Factorio 2.1.30 (Space Age) installed.", second.stdout)
        self.assertEqual((self.root / "data/server-settings.json").read_bytes(), initial_settings)
        self.assertEqual((self.root / "saves/gamesave.zip").read_bytes(), b"owner-progress-save")
        self.assertIn('"base"', (self.root / "mods/mod-list.json").read_text())

        # A zero-byte server-settings.json (e.g. created by a failed preflight) is repopulated.
        (self.root / "data/server-settings.json").write_bytes(b"")
        third = subprocess.run(["bash", "-c", script], env=env, text=True, capture_output=True, check=True, timeout=15)
        self.assertIn("Factorio 2.1.28 (Space Age) installed.", third.stdout)
        repopulated = json.loads((self.root / "data/server-settings.json").read_text())
        self.assertRegex(repopulated["game_password"], r"^[a-f0-9]{32}$")

    def test_start_auto_updates_when_newer_and_falls_back_on_api_error(self):
        script = self._rendered_install().replace("export HOME=/mnt/server", f"export HOME={self.root}")
        env = self._http_env()
        subprocess.run(["bash", "-c", script], env=env, check=True, capture_output=True, timeout=15)

        # Up to date: skips download and launches cleanly.
        run1 = subprocess.run(
            ["bash", str(self.root / "start-factorio.sh")],
            cwd=self.root,
            env={**env, "SERVER_PORT": "34197", "AUTO_UPDATE": "1"},
            text=True,
            capture_output=True,
            check=True,
            timeout=15,
        )
        self.assertIn("Factorio 2.1.28 is already up to date.", run1.stdout)
        self.assertIn("--port 34197 --bind 0.0.0.0", run1.stdout)
        self.assertIn(f"--start-server {self.root}/saves/gamesave.zip", run1.stdout)

        # Newer version available on experimental channel: updates cleanly while keeping save.
        (self.root / "saves/gamesave.zip").write_bytes(b"keep-save")
        run2 = subprocess.run(
            ["bash", str(self.root / "start-factorio.sh")],
            cwd=self.root,
            env={**env, "FACTORIO_VERSION": "experimental", "AUTO_UPDATE": "1"},
            text=True,
            capture_output=True,
            check=True,
            timeout=15,
        )
        self.assertIn("Updating Factorio (2.1.28 -> 2.1.30)", run2.stdout)
        self.assertIn("Updated Factorio to 2.1.30.", run2.stdout)
        self.assertEqual((self.root / "saves/gamesave.zip").read_bytes(), b"keep-save")

        # Release API failure still starts installed build gracefully.
        run3 = subprocess.run(
            ["bash", str(self.root / "start-factorio.sh")],
            cwd=self.root,
            env={**env, "FACTORIO_RELEASES_URL": f"http://127.0.0.1:{self.port}/missing", "AUTO_UPDATE": "1"},
            text=True,
            capture_output=True,
            check=True,
            timeout=15,
        )
        self.assertIn("could not check Factorio release version", run3.stderr)
        self.assertIn("--start-server", run3.stdout)

    def test_start_rejects_invalid_save_name(self):
        result = subprocess.run(
            ["bash", str(SOURCE / "start.sh")],
            cwd=self.root,
            env={**os.environ, "SAVE_NAME": "../escape", "AUTO_UPDATE": "0"},
            text=True,
            capture_output=True,
            timeout=5,
        )
        self.assertEqual(result.returncode, 64)

    def test_provision_defaults_and_schedule(self):
        provision = (SOURCE / "provision.php").read_text()
        self.assertIn("@sha256:", provision)
        self.assertIn("'galactic-factorio'", provision)
        self.assertIn("->where('port', 34197)", provision)
        self.assertIn("'AUTO_UPDATE' => '1'", provision)
        self.assertIn("'Daily Factorio update check'", provision)
        self.assertIn("'only_when_online' => true", provision)
        self.assertIn("'payload' => 'restart'", provision)
        self.assertTrue(re.search(r"runtimeImage\s*=\s*'[^']+@sha256:[a-f0-9]{64}'", provision))


if __name__ == "__main__":
    unittest.main()
