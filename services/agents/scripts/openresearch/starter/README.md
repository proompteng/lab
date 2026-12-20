# OpenResearch Turin GPU starter seed

Standalone git seed for native `alphaXiv/OpenResearch` v0.2.32 (`67fde0c`) using `--backend k8s` on node `turin` (`NVIDIA RTX PRO 6000 Blackwell Max-Q`, compute capability `12.0`, host driver `580.178.04`).

## Files

- `.orx/k8s.yaml` defines the single-pod Kubernetes Job manifest with `{{ORX_RUN}}` templating and `ORX_SCRIPT` staging.
- `verify_gpu.py` runs a deterministic `256x256` FP32 CUDA matmul check against a CPU FP64 reference and prints JSON to stdout.
- `test_starter.py` checks the manifest contract, `ORX_SCRIPT` staging flow, `kubectl create --dry-run=client`, and `verify_gpu.py` behavior without using a GPU.
- `README.md` documents setup, runtime choices, and experiment discipline.

## Start a project

1. Copy every file from this directory, including the `.orx` dotfile directory, into a new git repository.
2. Commit all copied files before running an experiment. OpenResearch reads `.orx/k8s.yaml` from the committed revision through `git::file_at`.
3. Configure the experiment run command as `python3 verify_gpu.py`.
4. Launch the run with `orx exp run <expId> --backend k8s`.

Do not set `metadata.namespace` or `generateName` in `.orx/k8s.yaml`. OpenResearch injects the target namespace, run labels, `ORX_SCRIPT`, `PYTHONUNBUFFERED=1`, `PYTHONIOENCODING=utf-8`, and an optional `orx-env` Secret reference. It also omits `activeDeadlineSeconds` here so `--timeout` patches the deadline starting when the `run` container starts rather than when the Job is created.

## Runtime profile and image choice

The manifest targets `turin` with one time-sliced `nvidia.com/gpu` request and limit, `runtimeClassName: nvidia`, and tolerations for both `node-role.kubernetes.io/control-plane` and `nvidia.com/gpu`.

The pinned image is `docker.io/pytorch/pytorch:2.9.1-cuda12.8-cudnn9-runtime@sha256:7b324d212a4450795b49edba9949b7cdc72429148a64e974334bfe5774d51385`. It is already cached on `turin` at 4.45 GB, ships PyTorch `2.9.1` with CUDA `12.8.1` for Blackwell (`sm_120`), and runs natively on the host R580 LTS driver (`cuda.runtime` `13.0`). By contrast, `vllm/vllm-openai:v0.35.0` builds against CUDA `13.2.1` and requires `VLLM_ENABLE_CUDA_COMPATIBILITY=1` forward-compat libraries on this driver, and carries a 10 GB serving image footprint.

The pod satisfies Kubernetes Pod Security Admission `restricted`:

- `runAsNonRoot: true`, `runAsUser: 65532`, `runAsGroup: 65532`, and `fsGroup: 65532`
- `seccompProfile.type: RuntimeDefault`
- `allowPrivilegeEscalation: false`
- `capabilities.drop: [ALL]`
- `readOnlyRootFilesystem: true`
- `automountServiceAccountToken: false` and `enableServiceLinks: false`
- `restartPolicy: Never` and `backoffLimit: 0`

OpenResearch stages the committed source snapshot by copying a tar archive to `/tmp/orx-source/source.tar.part` with `kubectl cp`, renaming it to `/tmp/orx-source/source.tar`, and creating `/tmp/orx-source/source.tar.ready` via `kubectl exec`. The container command `["bash", "-c", "eval \"$ORX_SCRIPT\""]` waits for that marker, runs `mkdir -p repo`, extracts with `tar -xf /tmp/orx-source/source.tar -C repo`, changes into `repo`, and runs `python3 verify_gpu.py`. Writable `emptyDir` mounts at `/tmp`, `/workspace` (`workingDir`), and `/dev/shm` let UID `65532` perform that staging cleanly under a read-only root filesystem.

Flamingo shares the physical `turin` GPU with time-sliced jobs. Keep probes and experiments bounded in VRAM and host memory (`8Gi` request, `16Gi` limit).

## Replace the smoke test with an experiment

Replace `python3 verify_gpu.py` with your experiment entry point while keeping `.orx/k8s.yaml` unchanged unless resource bounds or the pinned image must change. Structure optimization work around three gates:

1. Parent baseline. Commit a reproducible parent script on a clean branch. Record one primary metric, fixed random seed, explicit compute budget, software versions, and structured JSON output before changing the algorithm.
2. Independent replication. Treat a single improved run as provisional. Rerun the exact winning commit in a fresh pod and runtime (separate seed or clean execution) to confirm the gain exceeds noise. Keep failed and contradictory runs recorded rather than deleting them.
3. Frozen unseen evaluation. Separate development and tuning data from a frozen unseen evaluation split. Lock code and hyperparameters before touching the unseen split, and evaluate the candidate alongside the parent on that split. Promote a candidate to the new parent only when both the replicated development gain and the frozen unseen evaluation pass.

## Local validation

Run the unit and contract tests without a GPU or cluster writes:

```bash
PYTHONDONTWRITEBYTECODE=1 pytest -v -o cache_dir=/tmp/orx-pytest-cache test_starter.py
```

Validate the rendered Job schema with client-side dry run:

```bash
sed 's/{{ORX_RUN}}/0123456789/g' .orx/k8s.yaml \
  | kubectl create --dry-run=client -n orx-test -f - -o json \
  | jq -r '.kind + "/" + .metadata.name'
```
