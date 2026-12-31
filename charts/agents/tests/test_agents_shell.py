import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml

CHART = Path(__file__).resolve().parents[1]


def render(workspace, **variables):
    values = {
        "agentsShell": {
            "enabled": True,
            "env": {
                "vars": {
                    "AGENTS_SHELL_RESOURCE": "https://shell.example.org/mcp",
                    "AGENTS_SHELL_OAUTH_ISSUER": "https://id.example.org",
                    **variables,
                },
            },
            "workspace": workspace,
        },
    }
    result = subprocess.run(
        ["helm", "template", "agents", str(CHART), "--namespace", "agents", "-f", "-"],
        input=json.dumps(values),
        capture_output=True,
        text=True,
    )
    if result.returncode:
        raise ValueError(result.stderr)
    return [
        doc
        for doc in yaml.safe_load_all(result.stdout)
        if doc and doc["metadata"]["name"].startswith("agents-shell")
    ]


def environment(container):
    return {item["name"]: item["value"] for item in container["env"] if "value" in item}


class AgentsShellTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="shell-chart-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.checkout = self.root / "sources" / "product"
        self.seed = self.root / "seed"
        self.workspace = {
            "root": str(self.root),
            "repository": "example/product",
            "origin": str(self.seed),
            "checkoutPath": str(self.checkout),
            "baseBranch": "trunk",
        }

    def test_minimal_mounted_checkout(self):
        docs = render({**self.workspace, "existingClaim": "product-workspace"})
        self.assertFalse(any("Role" in doc["kind"] for doc in docs))
        self.assertFalse(any(doc["kind"] == "PersistentVolumeClaim" for doc in docs))
        pod = next(doc for doc in docs if doc["kind"] == "Deployment")["spec"][
            "template"
        ]["spec"]
        self.assertNotIn("initContainers", pod)
        self.assertFalse(pod["automountServiceAccountToken"])
        self.assertEqual(
            pod["volumes"],
            [
                {
                    "name": "workspace",
                    "persistentVolumeClaim": {"claimName": "product-workspace"},
                }
            ],
        )
        container = pod["containers"][0]
        self.assertEqual(container["volumeMounts"][0]["mountPath"], str(self.root))
        self.assertNotIn("secretKeyRef", json.dumps(container))
        env = environment(container)
        self.assertEqual(env["AGENTS_SHELL_INTEGRATIONS"], "")
        self.assertEqual(env["AGENTS_SHELL_REPOSITORY"], "example/product")
        self.assertEqual(env["AGENTS_SHELL_WORKSPACE_ROOT"], str(self.root))
        self.assertEqual(env["AGENTS_SHELL_CHECKOUT_PATH"], str(self.checkout))
        self.assertEqual(env["AGENTS_SHELL_ORIGIN"], str(self.seed))
        self.assertEqual(env["AGENTS_SHELL_REPO_BASE_BRANCH"], "trunk")
        self.assertNotIn("AGENTS_SHELL_GIT_USER_NAME", env)

    def test_production_mounts_the_ssd_workspace_and_ephemeral_ssd_scratch(self):
        apps = CHART.parents[1] / "argocd/applications"
        rendered = subprocess.check_output(
            ["kustomize", "build", "--enable-helm", str(apps / "agents")], text=True
        )
        docs = {
            (doc["kind"], doc["metadata"]["name"]): doc
            for doc in yaml.safe_load_all(rendered)
            if doc and doc["metadata"].get("namespace") == "agents"
        }
        deployment = docs["Deployment", "agents-shell"]["spec"]
        self.assertEqual(deployment["replicas"], 1)
        self.assertEqual(deployment["strategy"]["type"], "Recreate")
        pod = deployment["template"]["spec"]
        self.assertEqual(pod["nodeSelector"], {"network.proompteng.ai/100g": "true"})
        self.assertNotIn("initContainers", pod)
        container = next(c for c in pod["containers"] if c["name"] == "agents-shell")
        self.assertTrue(container["securityContext"]["readOnlyRootFilesystem"])
        env = environment(container)
        self.assertEqual(env["AGENTS_SHELL_WORKSPACE_ROOT"], "/workspace")
        self.assertEqual(env["AGENTS_SHELL_CHECKOUT_PATH"], "/workspace/lab")
        self.assertEqual(env["HOME"], "/workspace/.agents-shell/home")
        self.assertEqual(
            env["BUN_INSTALL_CACHE_DIR"], "/workspace/.agents-shell/bun-cache"
        )
        self.assertEqual(env["TMPDIR"], "/tmp")
        mounts = {
            mount["mountPath"]: mount["name"]
            for mount in container["volumeMounts"]
            if not mount.get("readOnly")
        }
        self.assertEqual(mounts, {"/workspace": "workspace", "/tmp": "scratch"})
        volumes = {v["name"]: v for v in pod["volumes"]}
        claim = "agents-shell-workspace-ssd"
        self.assertEqual(
            volumes["workspace"]["persistentVolumeClaim"], {"claimName": claim}
        )
        self.assertNotIn(("PersistentVolumeClaim", claim), docs)
        storage = subprocess.check_output(
            ["kustomize", "build", str(apps / "agents-workspace")], text=True
        )
        workspace = next(
            doc
            for doc in yaml.safe_load_all(storage)
            if doc
            and doc["kind"] == "PersistentVolumeClaim"
            and doc["metadata"]["name"] == claim
        )
        self.assertEqual(workspace["metadata"]["namespace"], "agents")
        self.assertEqual(workspace["spec"]["storageClassName"], "ssd")
        self.assertEqual(workspace["spec"]["accessModes"], ["ReadWriteOnce"])
        self.assertEqual(workspace["spec"]["resources"]["requests"]["storage"], "256Gi")
        self.assertEqual(
            workspace["metadata"]["annotations"]["argocd.argoproj.io/sync-options"],
            "Prune=false,Delete=false",
        )
        scratch = volumes["scratch"]["ephemeral"]["volumeClaimTemplate"]["spec"]
        self.assertEqual(scratch["storageClassName"], "ssd")
        self.assertEqual(scratch["accessModes"], ["ReadWriteOnce"])
        self.assertEqual(scratch["resources"]["requests"]["storage"], "64Gi")
        retained = docs["PersistentVolumeClaim", "agents-shell-workspace"]
        self.assertEqual(retained["spec"]["storageClassName"], "rook-ceph-block")
        self.assertEqual(retained["spec"]["resources"]["requests"]["storage"], "20Gi")
        self.assertEqual(
            retained["metadata"]["annotations"]["argocd.argoproj.io/sync-options"],
            "Prune=false,Delete=false",
        )

    def test_nested_bootstrap_preserves_dirty_files_and_rejects_origin_changes(self):
        docs = render({**self.workspace, "bootstrap": {"enabled": True}})
        claim = next(doc for doc in docs if doc["kind"] == "PersistentVolumeClaim")
        pod = next(doc for doc in docs if doc["kind"] == "Deployment")["spec"][
            "template"
        ]["spec"]
        self.assertEqual(
            pod["volumes"][0]["persistentVolumeClaim"]["claimName"],
            claim["metadata"]["name"],
        )
        init = pod["initContainers"][0]
        init_env = environment(init)
        self.assertEqual(init_env["GIT_DEPTH"], "0")
        runtime = environment(pod["containers"][0])
        self.assertEqual(
            init_env["GIT_BRANCH"], runtime["AGENTS_SHELL_REPO_BASE_BRANCH"]
        )
        self.assertEqual(
            init_env["GIT_TARGET_PATH"], runtime["AGENTS_SHELL_CHECKOUT_PATH"]
        )
        self.assertEqual(init_env["GIT_REPOSITORY"], runtime["AGENTS_SHELL_ORIGIN"])
        script = (
            init["args"][0]
            .replace("/tmp/git-home", str(self.root / "home"))
            .replace("/tmp/git-credentials", str(self.root / "credentials"))
        )

        def run(*args, **kwargs):
            return subprocess.run(
                args,
                cwd=self.root,
                text=True,
                capture_output=True,
                env={"PATH": os.environ["PATH"], "HOME": str(self.root), **init_env},
                **kwargs,
            )

        run("git", "init", "-b", "trunk", self.seed, check=True)
        run(
            "git",
            "-C",
            self.seed,
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=test@example.org",
            "commit",
            "--allow-empty",
            "-m",
            "initial",
            check=True,
        )
        run("bash", "-ec", script, check=True)
        branch = run("git", "-C", self.checkout, "branch", "--show-current", check=True)
        self.assertEqual(branch.stdout.strip(), "trunk")
        draft = self.checkout / "draft"
        draft.write_text("draft")
        run("git", "-C", self.checkout, "add", "draft", check=True)
        run("bash", "-ec", script, check=True)
        self.assertEqual(draft.read_text(), "draft")
        run(
            "git",
            "-C",
            self.checkout,
            "remote",
            "set-url",
            "origin",
            "different",
            check=True,
        )
        result = run("bash", "-ec", script)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("origin does not match", result.stderr)
        self.assertEqual(draft.read_text(), "draft")

    def test_missing_or_conflicting_workspace_settings_fail(self):
        with self.assertRaisesRegex(ValueError, "volumeMode"):
            render({**self.workspace, "volumeMode": "emptyDir"})
        with self.assertRaisesRegex(ValueError, "repository is required"):
            render({})
        with self.assertRaisesRegex(ValueError, "inside the absolute workspace root"):
            render({**self.workspace, "checkoutPath": "/elsewhere/product"})
        with self.assertRaisesRegex(ValueError, "through agentsShell.workspace"):
            render(self.workspace, AGENTS_SHELL_REPO_BASE_BRANCH="other")
