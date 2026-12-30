# Lab development microVM

`codex-turin` is a persistent lab workstation on Turin with 8 vCPUs and 64 GiB RAM.
The Argo Application `devbox` owns its StatefulSet using `kata-dragonball`.
The Kubernetes namespace remains `codex-devbox` to preserve the existing 500 GiB
raw-block PVC, access Secret, and LAN SSH address.

Scheduling also requires `runtime.proompteng.ai/kata-dragonball-persistent-block=ready`.
Apply that capability only after the patched r5 agent passes Dragonball disk
initialization and a new-Pod persistence check. The general Dragonball runtime
label alone does not prove persistent block support.

Dragonball runs the development image directly through inline virtio-fs. The Kata
agent mounts the persistent ext4 disk at `/persist`. The entrypoint binds persistent
home, Nix store, Docker and containerd data, and workstation metadata before starting systemd as
PID 1. SSH host keys and machine identity also survive Pod replacement. The
container is privileged inside its guest so systemd, Docker, Nix, and Codex's Linux
sandbox can work. No host directories, containerd socket, or Kubernetes service
account credential are exposed to the devbox.

Nix initialization runs once per image registration digest. A completed seed
mounts the existing store on later boots without scanning it or importing the
database again. Image upgrades copy missing store paths and use Nix's
`--register-validity --hash-given` operation to register only unknown paths.
The completion receipt is written after registration and the toolchain GC root
succeed. Interrupted copies and imports retry; a missing database or toolchain
also invalidates the receipt. User-installed packages remain in the store.

Readiness uses the guest's internal HTTP endpoint on port 8080. It requires setup
to finish and both SSH and Docker to be active. The LAN Service exposes only SSH.
Systemd delegates cgroup v2 subtrees for Docker; the installed Kata agent cannot
add `kubectl exec` processes to that non-leaf cgroup. Use SSH for administration.
HTTP probes avoid that exec limitation while checking the same guest services.
Preparation retries after five seconds if a startup step fails. Codex can finish
starting its daemon after the CLI's readiness deadline; a retry recognizes the
running daemon and completes setup. The HTTP endpoint stays unready until setup
succeeds. Failed attempts remain in the journal.
Preparation starts independently of SSH and Docker. Their initial failures cannot
leave preparation permanently blocked by a failed systemd dependency job. Nix and
the user manager are wanted dependencies; command failures retry instead of
preventing the preparation command from running. Readiness still requires setup,
SSH, and Docker to succeed.
Docker and containerd data both use the ext4 disk because overlayfs snapshots
cannot use the image's virtio-fs filesystem as their writable backing store.

## Deliver an image

The `Codex devbox` workflow builds and exercises one development image on both
native architectures, then publishes a signed immutable index. The release receipt
must upload successfully before the Kargo discovery tag is exposed. Publication
uses the shared Docker retry helper and the registry's
[shared upload budget](../../argocd/applications/registry/README.md).

Builds use Docker's native image store instead of exporting and reloading the
whole image through a separate BuildKit container. Validated main builds publish
an inline cache at `cache-amd64` and `cache-arm64`. PRs can read those caches but
cannot replace them. Cache tags are excluded from Kargo discovery. Main releases
finish publishing when newer commits arrive; superseded PR builds are cancelled.
Boot files and the source revision are applied after dependency installation, so
boot-only changes reuse the Nix, Rust, workspace dependency, and browser layers.
Codex version changes reuse those layers too. The dependency installer itself
remains an input to its installation layer.
Build commands use the runner Pod's network. Its 1400-byte MTU avoids the nested
Docker bridge's 1500-byte MTU, which can stall HTTPS artifact downloads.
Both Nix build steps mount the CI cache configuration read-only through BuildKit.
They use signed Attic substitutions first, then `cache.nixos.org` for upstream
packages, with the existing `ATTIC_PUBLIC_KEY` repository variable. The registry
layer cache does not configure Nix inside a rebuilt layer. The cache configuration
is available only during those build steps; the workstation image retains its own
runtime Nix configuration without the cluster-internal Attic endpoint.

The `devbox` Warehouse and Stage bind the image to its source commit and successful
workflow run. Kargo updates `argocd/applications/devbox` on `kargo/devbox`; the
`devbox` Application follows that branch. The source template on `main` retains an
inert unpublished image reference. Image updates replace the Pod, so schedule
updates when running development commands can be interrupted.

The `devbox-initialize` Job alone carries the disk initialization token. The
patched Kata agent creates ext4 only on a new, blank device. A matching consumed
token on an existing ext4 disk only checks the filesystem; missing ext4 after token
consumption is rejected. Normal workstation Pods omit the token and cannot format
a missing or damaged filesystem. The PVC and namespace are protected against Argo
pruning and Application deletion.

## Migrate the existing workstation

Install the migration hold before merging the rename. The root manifest enables
automatic pruning even when the live root has been paused. Keep the existing
namespace, PVC UID, access Secret, and Service address throughout:

1. Confirm root automatic sync is disabled before the merge. Record its original
   setting if a pause is needed. Add a temporary `ignoreApplicationDifferences`
   rule to `platform`, scoped by name to `codex-devbox`, for `/metadata/finalizers`,
   `/spec/syncPolicy/automated`, and the `argocd.argoproj.io/skip-reconcile`
   annotation. This prevents ApplicationSet from undoing the migration hold.
2. Set that annotation to `true`, disable the old Application's automatic sync,
   terminate its pending operation, and remove its resource-deletion finalizer.
   Scale its StatefulSet to zero and wait for the old Pod to terminate. Recheck
   that the hold survives ApplicationSet reconciliation before merging.
3. After the reviewed merge, sync the Kargo configuration and only the `platform`
   ApplicationSet from the root Application. The committed ApplicationSet replaces
   the old entry with `devbox`. The old Application now has no deletion finalizer
   and leaves its workloads intact. Remove the temporary ignore rule after the
   old entry is absent from the live ApplicationSet.
4. Let Kargo discover the successfully published image and promote it to `kargo/devbox`. Verify the
   generated revision, image digest, and `kata-dragonball` runtime before Argo sync.
   If the Application was recreated after promotion, re-promote the same Freight.
5. The new initializer checks the retained ext4 disk using its original provisioning token.
   Verify the PVC UID and SSH identity before and after replacement.
6. After the workstation passes development and persistence checks, delete the old
   completed `codex-turin-initialize` Job, orphaned release ConfigMaps, obsolete
   controller revisions, and old `codex-devbox` delivery objects. Delete only the
   retired `/persist/roots` extraction cache after checking it has no mounts.
   Preserve `/persist/home`, `/persist/nix`, `/persist/docker`, `/persist/ssh`,
   `/persist/machine`, `/persist/containerd`, and `/persist/metadata`.
   Restore the root's original automatic-sync setting if it was paused for migration.

The old launcher, rootfs image subscription, archive extraction, chroot exec
wrapper, and root-generation pruning are removed. Rollback uses a previously
verified Dragonball image through Kargo; the broken old runtime is not a fallback.

## Restore the Codex tools

New devbox images include the pinned pstack skills, working agreement,
native subagent support and diagnostic commands. The image build checks both
upstream archive digests before extraction, generates a per-file manifest
and verifies skill discovery using a disposable Codex home. Boot refreshes
the managed commands. Existing instructions, configuration and skill
bundles stay in place. The current persistent disk survives pod replacement.

On another Linux workstation with Python 3.11+, Codex, curl and GNU tar,
run these commands as the intended user from a reviewed checkout.

```bash
python3 services/devbox/workstation/install.py
export PATH="$HOME/.local/bin:$PATH"
pstack-doctor
python3 -m unittest discover -s ~/.local/share/pstack/p0 -p checks.py
```

The installer targets `~/.codex`. It refuses to overwrite a different
pstack bundle. Back up any previous bundle outside skill discovery before
switching versions. New homes use `[agents]` with `enabled = true`.
On an existing home, check the effective setting with `pstack-doctor` and
compare personal instructions to [agreement.md](workstation/agreement.md).
Explicit reseeding replaces the previous unedited single-agent agreement at
the end of the source instructions. Personal edits remain in place.
The optional `--online` diagnostic checks GitHub, the Agents Shell deployment
and the upstream release. Use [Agents Shell trajectories](../../docs/agents/agents-shell-activity.md#inspect-trajectories)
to investigate production failures.

To run the local exercises, use `pstack-eval prepare --seed 7381` and
complete the generated `brief.md`. Run `pstack-eval grade DIR --seed 7381`
on that directory. Grade only trusted work. The grader runs the submitted
Python code as the local user. It checks decisions, file preservation and
a regression test against both the original and repaired implementation.

The image and installer contain no personal memory, login state, access
tokens, exercise answers or audit records. Follow the personal seed process
below separately. To recover from an image regression, promote the prior
reviewed devbox image through Kargo and retain the persistent disk.

## Install the personal environment

After merge, copy `dns.py` and `devices/nuc/pihole/pihole.toml` from that committed
revision to the NUC. Run `sudo python3 dns.py pihole.toml --apply` there, then verify
`dig @100.100.244.148 codex-turin.k8s.proompteng.ai` returns `100.100.244.183`.
The helper updates only the devbox host record and restarts Pi-hole once if needed.
Reapplying is a no-op. To change or roll back the address, commit the intended
record and rerun the same helper; other host records and Pi-hole settings are preserved.

After the GitOps rollout succeeds, verify the SSH host key against the key read
through the Kubernetes control channel. Add the concrete alias to the Mac's SSH
configuration before any wildcard `IdentityAgent` rule. This lets Codex reconnect
with the authorized local key without prompting through 1Password.

```sshconfig
Host codex-turin codex-turin.k8s.proompteng.ai
  HostName codex-turin.k8s.proompteng.ai
  User codex
  IdentityFile ~/.ssh/id_ed25519
  IdentityAgent none
  IdentitiesOnly yes
  BatchMode yes
  AddressFamily inet
  StrictHostKeyChecking yes
  ConnectTimeout 10
```

Run the private seed transfer after the owner approves the credential destinations:

```bash
python3 services/devbox/seed.py codex-turin --github-auth --kube-context galactic-lan
```

The seed copies the host's user skills, memories, instructions, selected model
settings, and Git identity. Credential flags are opt-in. GitHub credentials travel
over SSH on standard input. Kubernetes transfer includes only the selected context.
The reusable images and Git repository never contain this personal state.
Codex authentication uses the desktop's supported remote sign-in flow.

Add `codex-turin` in the desktop app's Connections settings and open
`/home/codex/src/lab`.
The image contains the version-pinned official standalone Codex installation under
the user's persistent home. It can bootstrap the daemon without a device login.
The build downloads `install.sh` from that version's official `openai/codex`
GitHub release and verifies its pinned SHA-256 before execution. Update
`CODEX_VERSION` and `CODEX_INSTALLER_SHA256` together from the release asset metadata.
The upstream installer verifies the selected platform package's checksum and
reported version; the mutable website installer URL is not a build dependency.
On boot, the image refreshes its managed standalone package and command links while
preserving personal configuration, skills, memories, credentials, and workspaces.
The first-boot service initializes the daemon, clones the source revision used to
build the image, installs workspace dependencies, and checks the repository toolchain.
Existing checkouts are preserved.
`devbox-install-deps` first materializes the frozen dependency graph without scripts.
It then uses `npm rebuild` for the exact installed package versions reported by
`bun pm ls --all --trusted`, followed by Bun's normal workspace postinstall pass.
Each rebuild runs from the package's physical store entry so npm treats it as an
installed dependency. Running at the workspace root would treat Bun's symlinks as
linked source packages and run their package-author `prepare` scripts.
This keeps native build helpers available throughout compilation. A forced Bun
reinstall can remove `node-gyp` while a grammar's install script is using it.
The isolated dependency layout, Bun lockfile, and existing script trust policy
are preserved. An empty trusted list skips rebuilding, and an unrecognized list,
missing store entry, or failed native build stops setup.

## Verify development and persistence

```bash
ssh codex-turin devbox-verify
ssh codex-turin 'codex app-server daemon version; git -C ~/src/lab status --short --branch'
kubectl --context galactic-lan -n codex-devbox get pod codex-turin-0 -o wide
```

Run a real Codex desktop task against that remote checkout. Record the Pod's runtime
class, CPU and memory limits, image ID, and PVC UID. Before a requested restart,
write a marker in the persistent home. After restart, verify its contents, the PVC
UID, skills, memories, GitHub identity, Kubernetes identity, and daemon connection.

GitOps changes to `spec.replicas` stop and start the devbox without deleting storage.
Additional instances can use the same reviewed manifests through the Kubernetes
API, with their own namespace, disk, SSH identity, address, and initialization token.
Never reuse the existing disk's initialization Job or token for another workspace.
