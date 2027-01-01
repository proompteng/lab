{ pkgs, lib, repoRoot, repoRevision ? "dirty", bun, nodejs, ciToolchain }:
let
  relay = import ../packages/relay.nix { inherit pkgs lib repoRoot; };
  validation = import ./opencode-validation-tools.nix { inherit pkgs; };
  developmentCli = import ./opencode-cli.nix {
    inherit pkgs lib;
    version = "2.4.2";
  };
  researchCli = import ./opencode-cli.nix {
    inherit pkgs lib;
    version = "2.1.3";
  };
  antigravityCli = import ./antigravity-cli.nix { inherit pkgs; };
  dependencySource = import ./bun-workspace-deps-source.nix { inherit lib repoRoot; };
  depsHash = import ./bayn-deps-hash.nix;
  researchRoot = import ./bayn-runtime-root.nix {
    inherit pkgs lib repoRoot dependencySource depsHash bun nodejs;
    sourcePaths = [
      "services/bayn/package.json"
      "services/bayn/tsconfig.json"
      "services/bayn/src/event-loop-yield.ts"
      "services/bayn/src/hash.ts"
      "services/bayn/src/immutable-evidence.ts"
      "services/bayn/src/instruments.ts"
      "services/bayn/src/internal-brand.ts"
      "services/bayn/src/jev/instructions-contract.ts"
      "services/bayn/src/opencode-command.ts"
      "services/bayn/src/opencode/configuration.ts"
      "services/bayn/src/opencode/gateway.ts"
      "services/bayn/src/opencode/server.integration.test.ts"
      "services/bayn/src/opencode/server.ts"
      "services/bayn/src/proxy-http.ts"
      "services/bayn/src/proxy-url.ts"
      "services/bayn/src/quantity.ts"
      "services/bayn/src/research-inference/client.ts"
      "services/bayn/src/research-inference/contract.ts"
      "services/bayn/src/research-inference/test-support.ts"
      "services/bayn/src/research-inference/verify.ts"
      "services/bayn/src/schemas.ts"
      "services/bayn/tools/ci/test-native-process-diagnostics.ts"
    ];
    buildCommands = [
      ''
        opencode_test_tmpdir="$TMPDIR"
        # ARC scratch disks can stall the test's SQLite startup during a journal commit.
        if [ -w /dev/shm ]; then
          opencode_test_tmpdir=/dev/shm
        fi
        TMPDIR="$opencode_test_tmpdir" BAYN_TEST_OPENCODE_BINARY=${researchCli}/bin/opencode \
          bun test services/bayn/src/opencode/server.integration.test.ts
      ''
      "bun build services/bayn/src/opencode-command.ts --target=node --format=esm --packages=bundle --outfile=research.js"
    ];
    runtimeInstallPhase = ''
      mkdir -p "$out/app/opencode" "$out/usr/bin"
      ln -s ${pkgs.coreutils}/bin/env "$out/usr/bin/env"
      ln -s ${researchCli}/bin/opencode "$out/app/opencode/opencode"
      cp "$TMPDIR/work/research.js" "$out/app/opencode/research.js"
      printf '{"type":"module"}\n' > "$out/app/opencode/package.json"
    '';
  };
  openresearch = import ./openresearch-cli.nix { inherit pkgs; };
  tools = pkgs.buildEnv {
    name = "opencode-development-tools";
    paths = [ relay ciToolchain developmentCli antigravityCli openresearch nodejs bun pkgs.bashInteractive pkgs.openssh pkgs.gnutar pkgs.gzip pkgs.unzip pkgs.sqlite pkgs.tini pkgs.stdenv.cc pkgs.cmake pkgs.rustc pkgs.cargo pkgs.rustfmt pkgs.clippy pkgs.ruff pkgs.lua5_4 pkgs.protobuf validation.promtool validation.alloy ];
    pathsToLink = [ "/bin" ];
    ignoreCollisions = true;
  };
  start = pkgs.writeShellScriptBin "opencode-server" (builtins.readFile (repoRoot + "/services/opencode/start.sh"));
  root = pkgs.runCommand "opencode-root" { } ''
    mkdir -p "$out/usr/bin"
    ln -s ${pkgs.coreutils}/bin/env "$out/usr/bin/env"
    mkdir -p "$out/etc"
    printf 'opencode:x:65532:65532:OpenCode:/var/lib/opencode:/bin/bash\n' > "$out/etc/passwd"
    printf 'opencode:x:65532:\n' > "$out/etc/group"
  '';
in pkgs.dockerTools.buildLayeredImage {
  name = "opencode";
  tag = "latest";
  maxLayers = 64;
  includeNixDB = true;
  contents = [ tools start researchRoot root pkgs.cacert ];
  extraCommands = ''
    mkdir -p tmp workspace var/lib/opencode etc/nix nix/store \
      nix/var/log/nix/drvs nix/var/nix/profiles/per-user/opencode \
      nix/var/nix/gcroots/per-user/opencode nix/var/nix/temproots
    cat > etc/nix/nix.conf <<'CONF'
    experimental-features = nix-command flakes
    build-users-group =
    sandbox = false
    CONF
    chmod 1777 tmp
    chmod 1775 nix/store
    chmod -R u+rwX nix/var
  '';
  fakeRootCommands = ''
    chown 65532:65532 workspace var/lib/opencode nix/store
    chown -R 65532:65532 nix/var
  '';
  config = {
    User = "65532:65532";
    WorkingDir = "/workspace";
    Entrypoint = [ "${pkgs.tini}/bin/tini" "--" ];
    Cmd = [ "${start}/bin/opencode-server" ];
    Env = [
      "PATH=${tools}/bin:/bin"
      "HOME=/var/lib/opencode"
      "USER=opencode"
      "NIX_REMOTE=local"
      "XDG_DATA_HOME=/var/lib/opencode/data"
      "XDG_CONFIG_HOME=/var/lib/opencode/config"
      "XDG_STATE_HOME=/var/lib/opencode/state"
      "XDG_CACHE_HOME=/var/lib/opencode/cache"
      "TMPDIR=/tmp"
      "SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
      "NIX_SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
      "OPENCODE_CODE_REVISION=${repoRevision}"
    ];
    ExposedPorts."4096/tcp" = { };
    Labels."org.opencontainers.image.revision" = repoRevision;
  };
}
