import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workstation"))
import install


def fixture(folder):
    root = folder / "pstack"
    root.mkdir()
    (root / "SKILL.md").write_text("fixture")
    return root


class Workstation(unittest.TestCase):
    def test_persistent_home_has_relocatable_tools_and_keeps_edits(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(install, "bundle", fixture),
        ):
            image = Path(tmp) / "image"
            home = Path(tmp) / "home"
            (image / ".codex/packages/standalone").mkdir(parents=True)
            install.install(image)
            pin = json.loads((image / ".local/share/pstack/p0/pin.json").read_text())
            self.assertEqual(list(pin["files"]), ["SKILL.md"])
            seed = ["bash", install.HERE.parent / "seed-home.sh", image, home]
            subprocess.run(seed, check=True)
            self.assertIn("enabled = false", (home / ".codex/config.toml").read_text())
            self.assertEqual(
                (home / ".codex/AGENTS.md").read_bytes(),
                (install.HERE / "agreement.md").read_bytes(),
            )
            for name in install.COMMANDS:
                command = home / ".local/bin" / name
                self.assertTrue(command.resolve().is_relative_to(home))
                subprocess.run([command, "--help"], check=True, capture_output=True)
            config = home / ".codex/config.toml"
            config.write_text('model = "personal"\n')
            subprocess.run(seed, check=True)
            install.install(home)
            self.assertEqual(config.read_text(), 'model = "personal"\n')
            skill = home / ".codex/skills/pstack/SKILL.md"
            skill.write_text("edited")
            with self.assertRaisesRegex(ValueError, "Existing skills differ"):
                install.install(home)
            self.assertEqual(skill.read_text(), "edited")

    def test_archive_mismatch_stops_before_install(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(install.subprocess, "run"),
        ):
            home = Path(tmp)
            (home / "source.tar.gz").write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "integrity"):
                install.fetch(home, "org/repo", "revision", "bad")
