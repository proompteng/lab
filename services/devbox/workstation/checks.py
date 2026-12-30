import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


class Doctor(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.root = self.home / "skills/pstack"
        shutil.copytree(
            Path(os.getenv("CODEX_HOME", Path.home() / ".codex")) / "skills/pstack",
            self.root,
        )
        (self.home / "config.toml").write_text("[agents]\nenabled=true\n")

    def verify(self, code, marker):
        p = subprocess.run(
            [HERE / "doctor.py"],
            env={**os.environ, "CODEX_HOME": str(self.home)},
            cwd=self.home,
            check=False,
            capture_output=True,
            text=True,
            timeout=18,
        )
        self.assertEqual(p.returncode, code, p.stderr + p.stdout)
        self.assertIn(marker, p.stdout)

    def test_rerun(self):
        self.verify(0, "dispatch enabled")
        self.verify(0, "PASS")

    def test_change(self):
        (self.root / "skills/reflect/SKILL.md").write_text("invalid")
        self.verify(1, "file drift: skills/reflect/SKILL.md")

    def test_remove_mapping(self):
        (self.root / "skills/poteto-mode/references/codex-tools.md").unlink()
        self.verify(1, "file drift:")

    def test_extra(self):
        shutil.copytree(self.root / "skills/reflect", self.root / "skills/extra")
        self.verify(1, "file drift:")

    def test_duplicate(self):
        shutil.copytree(
            self.root / "skills/reflect", self.home / "skills/another/pstack/reflect"
        )
        self.verify(1, "pstack:reflect")

    def test_agents(self):
        (self.home / "config.toml").write_text("[agents]\nenabled=false\n")
        self.verify(1, "dispatch")
