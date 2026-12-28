{
  pkgs,
  lib,
  repoRoot,
  repoRevision ? "dirty",
  bun,
  nodejs,
  research ? false,
}:

let
  frozenControl = import ./bayn-frozen-control.nix { inherit pkgs lib bun nodejs; };
  imageName = if research then "bayn-research" else "bayn";
  imageRepository = "registry.ide-newton.ts.net/lab/${imageName}";
  runtimeEntrypoints = if research then [
    "src/restate/restate-research-server.ts"
    "src/inference-cost-command.ts"
    "src/forward-performance-command.ts"
    "src/forward-performance-verification-worker.ts"
    "src/system-assessment-command.ts"
    "src/research-command.ts"
    "src/jev-evaluation-command.ts"
    "src/native-arrival-export-command.ts"
    "src/jev-study-export-command.ts"
    "tools/research/equities/equity-edge-screen.ts"
    "tools/multi-account-daily-sleeves/restate-daily-sleeves-server.ts"
    "tools/reports/scorecard/bayn-daily-scorecard.ts"
  ] else [
    "src/decision-construction-worker.ts"
    "src/index.ts"
    "src/forward-performance-command.ts"
    "src/forward-performance-verification-worker.ts"
    "src/control-opening-command.ts"
    "src/restate/restate-execution-server.ts"
    "src/restate/restate-execution-activate.ts"
    "src/market-data/streaming/market-projection-worker.ts"
    "src/inference-cost-command.ts"
    "src/streaming-diagnostics-command.ts"
    "src/glitchtip-smoke-command.ts"
    "src/jev-rehearsal-command.ts"
    "src/valkey-command.ts"
  ];
  runtimeCommands = map (entrypoint: lib.removeSuffix ".ts" (builtins.baseNameOf entrypoint)) runtimeEntrypoints ++ [
    # Qualification verifies the replay executable against the actual trading image digest.
    "backtest-command"
  ] ++ lib.optionals research [
    "control-study-command"
    "frozen-control-command"
  ];
  bundledEntrypoints = runtimeEntrypoints;
  helpCommands = builtins.filter (command: builtins.elem command runtimeCommands) [
    "backtest-command"
    "research-command"
    "system-assessment-command"
    "jev-evaluation-command"
    "frozen-control-command"
    "control-study-command"
    "native-arrival-export-command"
    "jev-study-export-command"
    "equity-edge-screen"
    "bayn-daily-scorecard"
    "control-opening-command"
    "valkey-command"
  ];
  # SHA-256 identity for bayn.candidate-chart-entry.behavior.v1, verified by the production executable.
  strategyBehaviorHash = "76f0e134e622ada19cb1b087d83da60b54a36d33c86c6c0eee2642ee3fbd3e67";
  # Canonical hash of the compiled bayn.jev.protocol.v59 document.
  strategyParameterHash = "e43431d317651d08b12cca7eea5b574910208163f952bc5584f98cb70dfdae72";
  strategyName = "jev";
  # Canonical bayn.strategy-protocol.v1 identity: name, behavior, parameters, and parameter schema.
  strategyProtocolHash = "f6b0f64f33020871a350e2e053285d614e4d85f695616bf78362b6578673d452";
  # Canonical existing sandbox risk envelope (bayn.execution-risk-policy.v7, V7_2.5X_CAPPED) for the build-contract sentinel.
  # This records availability; runtime separately selects and verifies the account-bound activation policy.
  executionRiskPolicyHash = "c073e713f357c757a4cbaf86e85a04d9a3473dabf7cb46b6e1465f41c03d198a";
  forwardPerformanceCommand = pkgs.writeShellScriptBin "bayn-forward-performance" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/forward-performance-command.js" "$@"
  '';
  inferenceCostCommand = pkgs.writeShellScriptBin "bayn-inference-cost" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/inference-cost-command.js" "$@"
  '';
  systemAssessmentCommand = pkgs.writeShellScriptBin "bayn-system-assessment" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/system-assessment-command.js" "$@"
  '';
  researchCommand = pkgs.writeShellScriptBin "bayn-research" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/research-command.js" "$@"
  '';
  evaluationCommand = pkgs.writeShellScriptBin "bayn-jev-evaluate" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/jev-evaluation-command.js" "$@"
  '';
  backtestCommand = pkgs.writeShellScriptBin "bayn-backtest" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/backtest-command.js" "$@"
  '';
  frozenControlCommand = pkgs.writeShellScriptBin "bayn-frozen-control-backtest" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/frozen-control-command.js" "$@"
  '';
  controlCommand = pkgs.writeShellScriptBin "bayn-control-study" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/control-study-command.js" "$@"
  '';
  controlOpeningCommand = pkgs.writeShellScriptBin "bayn-control-opening" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/control-opening-command.js" "$@"
  '';
  nativeArrivalExportCommand = pkgs.writeShellScriptBin "bayn-native-arrival-export" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/native-arrival-export-command.js" "$@"
  '';
  studyExportCommand = pkgs.writeShellScriptBin "bayn-jev-study-export" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/jev-study-export-command.js" "$@"
  '';
  equityEdgeScreenCommand = pkgs.writeShellScriptBin "bayn-equity-edge-screen" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    exec "$root/bin/node" "$root/app/services/bayn/dist/equity-edge-screen.js" "$@"
  '';
  gepaPython = pkgs.python312.withPackages (ps: [
    ps.boto3
    (ps.buildPythonPackage {
      pname = "gepa";
      version = "0.1.4";
      pyproject = true;
      src = pkgs.fetchurl {
        name = "8f287de942f41a6d1e0e7e5b2d576247c4bedee9.tar.gz";
        url = "https://codeload.github.com/gepa-ai/gepa/tar.gz/8f287de942f41a6d1e0e7e5b2d576247c4bedee9";
        hash = "sha256-9OiI0NGMGhPYoUw4KPhZYZd+oAG9qLyr0TkdkY3oDDM=";
      };
      build-system = [ ps.setuptools ps.wheel ps.build ];
      pythonImportsCheck = [ "gepa.optimize_anything" ];
      doCheck = false;
    })
  ]);
  gepaCommand = pkgs.writeShellScriptBin "bayn-gepa" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    export PATH="$root/bin:$PATH"
    exec ${gepaPython}/bin/python "$root/app/services/bayn/gepa/runner.py" "$@"
  '';
  gepaNativeCommand = pkgs.writeShellScriptBin "bayn-gepa-native" ''
    set -eu
    root="''${BAYN_IMAGE_ROOT:-}"
    export PATH="$root/bin:$PATH"
    exec ${gepaPython}/bin/python "$root/app/services/bayn/gepa/native.py" "$@"
  '';
  buildDefine = name: value: "--define ${name}=${lib.escapeShellArg (builtins.toJSON value)}";
  buildDefines = lib.concatStringsSep " " [
    (buildDefine "__BAYN_BUILD_SOURCE_REVISION__" repoRevision)
    (buildDefine "__BAYN_BUILD_IMAGE_REPOSITORY__" imageRepository)
    (buildDefine "__BAYN_BUILD_STRATEGY_BEHAVIOR_HASH__" strategyBehaviorHash)
    (buildDefine "__BAYN_BUILD_STRATEGY_PARAMETER_HASH__" strategyParameterHash)
    (buildDefine "__BAYN_BUILD_STRATEGY_NAME__" strategyName)
    (buildDefine "__BAYN_BUILD_STRATEGY_PROTOCOL_HASH__" strategyProtocolHash)
    (buildDefine "__BAYN_BUILD_EXECUTION_RISK_POLICY_HASH__" executionRiskPolicyHash)
  ];
  dependencySource = import ./bun-workspace-deps-source.nix { inherit lib repoRoot; };
  depsHash = import ./bayn-deps-hash.nix;
  buildCommands = [
    ''
      bayn_build_logs="$TMPDIR/bayn-build-logs"
      mkdir -p "$bayn_build_logs" services/bayn/dist

      # Ensure the Effect tsgo binary is executable once before concurrent typechecks.
      find node_modules/.bun -path '*/@effect/tsgo-*/lib/tsc*' -type f ! -name '*.json' -exec chmod +x {} + 2>/dev/null || true

      bayn_verify_bundle_contains() {
        local entrypoint="$1"
        shift
        node -e '
          const fs = require("node:fs");
          const path = require("node:path");
          const [entry, ...needles] = process.argv.slice(1);
          const root = path.dirname(path.resolve(entry));
          const visited = new Set();
          const stack = [path.resolve(entry)];
          const importRe = /(?:^|[\s;])(?:import|export)\s*(?:[^"'\''();]*?\s+from\s*)?["'\''](\.[^"'\'']+\.js)["'\'']/gm;
          const chunks = [];
          while (stack.length > 0) {
            const file = stack.pop();
            if (visited.has(file)) continue;
            if (!fs.existsSync(file)) {
              console.error(`Missing imported bundle chunk: ${file}`);
              process.exit(1);
            }
            visited.add(file);
            const text = fs.readFileSync(file, "utf8");
            chunks.push(text);
            importRe.lastIndex = 0;
            for (let match = importRe.exec(text); match !== null; match = importRe.exec(text)) {
              const target = path.resolve(path.dirname(file), match[1]);
              if (!target.startsWith(root + path.sep) && target !== path.resolve(entry)) {
                console.error(`Bundle chunk escapes dist root: ${target}`);
                process.exit(1);
              }
              stack.push(target);
            }
          }
          for (const needle of needles) {
            if (!chunks.some((text) => text.includes(needle))) {
              console.error(`Bundle closure for ${entry} is missing expected string: ${needle}`);
              process.exit(1);
            }
          }
        ' "$entrypoint" "$@"
      }

      bayn_build_and_verify_bundles() {
        set -eo pipefail

        (
          bun --cwd=services/bayn build ${lib.concatStringsSep " " bundledEntrypoints} --target=node --splitting --external tigerbeetle-node --external @platformatic/kafka --entry-naming '[name].js' --chunk-naming 'chunks/[name]-[hash].js' --outdir=dist ${buildDefines}
        ) >"$bayn_build_logs/bun-build.log" 2>&1 &
        pid_main=$!

        (
          bun --cwd=services/bayn build src/verify-build-contract.ts --target=node --external tigerbeetle-node --external @platformatic/kafka --entry-naming '[name].js' --outdir=dist ${buildDefines}
        ) >"$bayn_build_logs/verify-build-contract.log" 2>&1 &
        pid_contract=$!

        (
          bun services/bayn/tools/jev/record-jev-compiler-dependencies.ts --output services/bayn/dist/backtest-command.js --source ${lib.escapeShellArg repoRevision} ${buildDefines}
        ) >"$bayn_build_logs/jev-compiler-deps.log" 2>&1 &
        pid_jev=$!

        ${lib.optionalString research ''
        # Stage historical dependencies outside /nix/store so Bun __filename metadata cannot retain them in the image closure.
        (
          set -eo pipefail
          mkdir -p "$TMPDIR/frozen-control-deps"
          cp -R ${frozenControl.dependencies}/. "$TMPDIR/frozen-control-deps/"
          bun services/bayn/tools/control/compile-frozen-control.ts --frozen-source ${frozenControl.source}/services/bayn --dependencies "$TMPDIR/frozen-control-deps/services/bayn" --revision ${lib.escapeShellArg repoRevision} --output services/bayn/dist/frozen-control-command.js
        ) >"$bayn_build_logs/frozen-control.log" 2>&1 &
        pid_frozen=$!
        ''}

        bundle_status=0
        if ! wait "$pid_main"; then
          echo "Bayn bundle build failed: main entrypoints" >&2
          bundle_status=1
        fi
        if ! wait "$pid_contract"; then
          echo "Bayn bundle build failed: verify-build-contract" >&2
          bundle_status=1
        fi
        if ! wait "$pid_jev"; then
          echo "Bayn bundle build failed: record-jev-compiler-dependencies" >&2
          bundle_status=1
        fi
        ${lib.optionalString research ''
        if ! wait "$pid_frozen"; then
          echo "Bayn bundle build failed: compile-frozen-control" >&2
          bundle_status=1
        fi
        ''}
        cat "$bayn_build_logs/bun-build.log" "$bayn_build_logs/verify-build-contract.log" "$bayn_build_logs/jev-compiler-deps.log" ${lib.optionalString research "\"$bayn_build_logs/frozen-control.log\""}
        if [ "$bundle_status" -ne 0 ]; then
          return "$bundle_status"
        fi

        node services/bayn/dist/verify-build-contract.js
        node --check services/bayn/dist/forward-performance-verification-worker.js
        if [ -d services/bayn/dist/chunks ]; then
          for chunk_file in services/bayn/dist/chunks/*.js; do
            [ -f "$chunk_file" ] || continue
            node --check "$chunk_file"
          done
        fi
        bayn_verify_bundle_contains services/bayn/dist/forward-performance-command.js ${lib.escapeShellArg repoRevision}
        grep -Fq -- ${lib.escapeShellArg strategyName} services/bayn/dist/verify-build-contract.js
        grep -Fq -- ${lib.escapeShellArg strategyProtocolHash} services/bayn/dist/verify-build-contract.js
        grep -Fq -- ${lib.escapeShellArg executionRiskPolicyHash} services/bayn/dist/verify-build-contract.js
        rm services/bayn/dist/verify-build-contract.js

        help_status=0
        help_pids=()
        help_names=()
        for help_cmd in ${lib.concatStringsSep " " helpCommands}; do
          node "services/bayn/dist/$help_cmd.js" --help >"$bayn_build_logs/help-$help_cmd.log" 2>&1 &
          help_pids+=("$!")
          help_names+=("$help_cmd")
          if [ "''${#help_pids[@]}" -ge 4 ]; then
            if ! wait "''${help_pids[0]}"; then
              echo "Bayn help check failed: ''${help_names[0]}" >&2
              cat "$bayn_build_logs/help-''${help_names[0]}.log" >&2
              help_status=1
            fi
            help_pids=("''${help_pids[@]:1}")
            help_names=("''${help_names[@]:1}")
          fi
        done
        for idx in "''${!help_pids[@]}"; do
          if ! wait "''${help_pids[$idx]}"; then
            echo "Bayn help check failed: ''${help_names[$idx]}" >&2
            cat "$bayn_build_logs/help-''${help_names[$idx]}.log" >&2
            help_status=1
          fi
        done
        if [ "$help_status" -ne 0 ]; then
          return "$help_status"
        fi

        ${if research then ''
        bayn_verify_bundle_contains services/bayn/dist/restate-research-server.js ${lib.escapeShellArg repoRevision}
        bayn_verify_bundle_contains services/bayn/dist/restate-daily-sleeves-server.js ${lib.escapeShellArg repoRevision}
        '' else ''
        node --check services/bayn/dist/market-projection-worker.js
        node --check services/bayn/dist/decision-construction-worker.js
        bayn_verify_bundle_contains services/bayn/dist/index.js ${lib.escapeShellArg repoRevision} ${lib.escapeShellArg strategyBehaviorHash} ${lib.escapeShellArg strategyParameterHash}
        bayn_verify_bundle_contains services/bayn/dist/restate-execution-server.js ${lib.escapeShellArg repoRevision}
        bayn_verify_bundle_contains services/bayn/dist/restate-execution-activate.js ${lib.escapeShellArg repoRevision}
        ''}
      }

      (bun --cwd=services/bayn run tsc:all) >"$bayn_build_logs/tsc-all.log" 2>&1 &
      pid_tsc_all=$!
      (bun --cwd=services/bayn run tsc:production) >"$bayn_build_logs/tsc-production.log" 2>&1 &
      pid_tsc_prod=$!
      # Retained request hashes include PNG deflate bytes. Verify them with the exact production Node/zlib build.
      (PATH=${nodejs}/bin:$PATH bun --cwd=services/bayn run test:production-runtime) >"$bayn_build_logs/production-runtime.log" 2>&1 &
      pid_prod_rt=$!
      (bayn_build_and_verify_bundles) >"$bayn_build_logs/bundles.log" 2>&1 &
      pid_bundles=$!

      bayn_build_status=0
      if ! wait "$pid_tsc_all"; then
        echo "Bayn build step failed: tsc:all" >&2
        bayn_build_status=1
      fi
      if ! wait "$pid_tsc_prod"; then
        echo "Bayn build step failed: tsc:production" >&2
        bayn_build_status=1
      fi
      if ! wait "$pid_prod_rt"; then
        echo "Bayn build step failed: test:production-runtime" >&2
        bayn_build_status=1
      fi
      if ! wait "$pid_bundles"; then
        echo "Bayn build step failed: bundles-and-checks" >&2
        bayn_build_status=1
      fi
      for step_log in tsc-all tsc-production production-runtime bundles; do
        cat "$bayn_build_logs/$step_log.log"
      done
      if [ "$bayn_build_status" -ne 0 ]; then
        exit "$bayn_build_status"
      fi
    ''
  ];
  runtimeInstallPhase = ''
    mkdir -p "$out/app/services/bayn/dist"
    for command in ${lib.concatStringsSep " " runtimeCommands}; do
      cp "$TMPDIR/work/services/bayn/dist/$command.js" "$out/app/services/bayn/dist/"
    done
    if [ -d "$TMPDIR/work/services/bayn/dist/chunks" ]; then
      cp -R "$TMPDIR/work/services/bayn/dist/chunks" "$out/app/services/bayn/dist/chunks"
    fi
    cp "$TMPDIR/work/services/bayn/dist/jev-compiler-dependencies.json" "$out/app/services/bayn/dist/jev-compiler-dependencies.json"
    ${lib.optionalString research ''
    cp "$TMPDIR/work/services/bayn/dist/frozen-control-compiler.json" "$out/app/services/bayn/dist/frozen-control-compiler.json"
    mkdir -p "$out/app/services/bayn/gepa"
    cp "$TMPDIR/work/services/bayn/gepa/runner.py" "$TMPDIR/work/services/bayn/gepa/native.py" "$out/app/services/bayn/gepa/"
    ''}
    cp "$TMPDIR/work/services/bayn/package.json" "$out/app/services/bayn/package.json"
  '';
  runtimeRoot = import ./bayn-runtime-root.nix {
    inherit
      pkgs
      lib
      repoRoot
      dependencySource
      depsHash
      bun
      nodejs
      buildCommands
      runtimeInstallPhase
      ;
    separateRuntimeDeps = true;
    disallowedReferences = lib.optionals research [
      frozenControl.dependencies
    ];
  };
in
import ./bun-workspace-service.nix {
  inherit
    pkgs
    lib
    bun
    nodejs
    depsHash
    runtimeRoot
    ;
  repoRoot = dependencySource;
  serviceName = "bayn";
  inherit imageName;
  packageName = "@proompteng/bayn";
  # Bayn's fixed-output dependency closure is intentionally isolated from TypeScript source-tree topology.
  # Refreshed once after dependencySource became a manifest/lock/patch-only file set. Source-only tree changes
  # can no longer perturb these architecture-specific dependency outputs.
  installFilters = [
    "@proompteng/bayn"
  ];
  sourcePaths = [ ];
  command = [
    "node"
    (if research then "dist/restate-research-server.js" else "dist/index.js")
  ];
  workingDir = "/app/services/bayn";
  maxLayers = 26;
  includeBunRuntime = false;
  extraContents = [
    nodejs
    pkgs.cacert
    inferenceCostCommand
    forwardPerformanceCommand
  ] ++ lib.optionals (!research) [ controlOpeningCommand ] ++ lib.optionals research [
    systemAssessmentCommand
    researchCommand
    gepaCommand
    gepaNativeCommand
    bun
    pkgs.git
    evaluationCommand
    backtestCommand
    frozenControlCommand
    controlCommand
    nativeArrivalExportCommand
    studyExportCommand
    equityEdgeScreenCommand
    gepaPython
    pkgs.go-containerregistry
  ];
  exposedPorts = {
    "8080/tcp" = { };
    "9080/tcp" = { };
  };
  labels = {
    "org.opencontainers.image.revision" = repoRevision;
    "proompteng.ai/bayn.strategy-behavior-hash" = strategyBehaviorHash;
    "proompteng.ai/bayn.strategy-parameter-hash" = strategyParameterHash;
    "proompteng.ai/bayn.strategy-name" = strategyName;
    "proompteng.ai/bayn.strategy-protocol-hash" = strategyProtocolHash;
    "proompteng.ai/bayn.execution-risk-policy-hash" = executionRiskPolicyHash;
  };
}
