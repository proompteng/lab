import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workstation"))
import install

sys.path.insert(0, str(install.HERE.parent))
import seed as personal_seed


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
            self.assertIn("enabled = true", (home / ".codex/config.toml").read_text())
            self.assertEqual(
                (home / ".codex/AGENTS.md").read_bytes(),
                (install.HERE / "agreement.md").read_bytes(),
            )
            guidance = (home / ".codex/AGENTS.md").read_text()
            self.assertIn("native Codex subagents", guidance)
            self.assertNotIn("Never launch subagents", guidance)
            self.assertNotIn("A required independent review", guidance)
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

    def test_reseed_replaces_only_the_previous_managed_agreement(self):
        agreement = (install.HERE / "agreement.md").read_text().strip()
        prior = agreement.replace(
            "Label self-review accurately.",
            "Label self-review accurately.\n"
            "A required independent review stays pending until an eligible reviewer acts.",
        )
        previous = prior.replace(
            "Use native Codex subagents for independent work when permitted.\n"
            "Label self-review accurately.",
            "Work alone. Never launch subagents or delegate to other models. Do the work\n"
            "and any optional review passes sequentially. Label self-review accurately.",
        )
        personal = "Keep my local preferences."
        original = personal + "\n\n" + previous
        expected = personal + "\n\n" + agreement
        for source in (personal, original, personal + "\n\n" + prior, expected):
            self.assertEqual(personal_seed.merge_guidance(source, agreement), expected)
        custom = original.replace("Work alone.", "My personal policy.")
        self.assertTrue(personal_seed.merge_guidance(custom, agreement).startswith(custom))

    def test_archive_mismatch_stops_before_install(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.object(install.subprocess, "run"),
        ):
            home = Path(tmp)
            (home / "source.tar.gz").write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "integrity"):
                install.fetch(home, "org/repo", "revision", "bad")
