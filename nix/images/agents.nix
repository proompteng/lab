{
  pkgs,
  lib,
  repoRoot,
  bun,
  nodejs,
  exact,
}:

let
  kubectl = exact.kubectl or pkgs.kubectl;
  yq = exact.yq or pkgs.yq;
  pythonPackages = pkgs.python312Packages;
  antigravityCli = import ./antigravity-cli.nix { inherit pkgs; };
  openaiCodexCli = import ./openai-codex-cli.nix { inherit pkgs; };
  runnerTools = import ./agentrun-tools.nix { inherit pkgs lib; };
  pstackVersion = "0.9.159";
  pstackCommit = "6d25df69f0baf6600807d82975d75139f3b1ab92";

  pstackArchive = pkgs.fetchurl {
    url = "https://github.com/michael-denyer/pstack-claude/archive/${pstackCommit}.tar.gz";
    hash = "sha256-dtC7o5ombOIT+Zbow5730fShruncV/YJMZzXVTEXotY=";
  };

  pstackBundle = pkgs.stdenvNoCC.mkDerivation {
    pname = "agents-shell-pstack";
    version = pstackVersion;
    src = pstackArchive;
    sourceRoot = "pstack-claude-${pstackCommit}";
    dontConfigure = true;
    dontBuild = true;
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/opt/agents-shell"
      cp -R plugins/pstack "$out/opt/agents-shell/pstack"
      test -f "$out/opt/agents-shell/pstack/skills/poteto-mode/SKILL.md"
      test -f "$out/opt/agents-shell/pstack/skills/poteto-mode/references/codex-tools.md"
      test "$(find "$out/opt/agents-shell/pstack/skills" -mindepth 1 -maxdepth 1 -type d -exec test -f '{}/SKILL.md' ';' -print | wc -l)" = 68
      runHook postInstall
    '';
  };

  mkPyWheel =
    {
      pname,
      pypiPname ? pname,
      version,
      hash,
      url ? null,
      dist ? "py3",
      python ? "py3",
      propagatedBuildInputs ? [ ],
      pythonImportsCheck ? [ ],
    }:
    pythonPackages.buildPythonPackage {
      inherit
        pname
        version
        propagatedBuildInputs
        pythonImportsCheck
        ;
      format = "wheel";
      src =
        if url == null then
          pkgs.fetchPypi {
            pname = pypiPname;
            inherit version dist python hash;
            format = "wheel";
          }
        else
          pkgs.fetchurl { inherit url hash; };
      doCheck = false;
    };

  dotenv = mkPyWheel {
    pname = "dotenv";
    version = "0.9.9";
    url = "https://files.pythonhosted.org/packages/b2/b7/545d2c10c1fc15e48653c91efde329a790f2eecfbbf2bd16003b5db2bab0/dotenv-0.9.9-py2.py3-none-any.whl";
    hash = "sha256-Kc90oIezHa/bWkRrbX4Ry86O0nQVQOIznGn775LJTOk=";
    python = "py2.py3";
    propagatedBuildInputs = [ pythonPackages."python-dotenv" ];
    pythonImportsCheck = [ "dotenv" ];
  };

  pyluach = mkPyWheel {
    pname = "pyluach";
    version = "2.3.0";
    hash = "sha256-RJe3Ma71lQiwedv18AvFv0MprEUJCmzTe1qDdW8Oaas=";
    pythonImportsCheck = [ "pyluach" ];
  };

  exchangeCalendars = mkPyWheel {
    pname = "exchange-calendars";
    pypiPname = "exchange_calendars";
    version = "4.13.2";
    hash = "sha256-/Foq0NYbXDplOaMGHNTLtVxZ9KkDRVzseSbkt5iRmZY=";
    propagatedBuildInputs = [
      pythonPackages."korean-lunar-calendar"
      pythonPackages.numpy
      pythonPackages.pandas
      pyluach
      pythonPackages.toolz
      pythonPackages.tzdata
    ];
    pythonImportsCheck = [ "exchange_calendars" ];
  };

  pandasTaClassic = mkPyWheel {
    pname = "pandas-ta-classic";
    pypiPname = "pandas_ta_classic";
    version = "0.6.52";
    hash = "sha256-U5Vt3olpuKGsHNp+5RTHS0r2XYAjhzU4FIFKwuHZSeI=";
    propagatedBuildInputs = [
      pythonPackages.numpy
      pythonPackages.pandas
    ];
    pythonImportsCheck = [ "pandas_ta_classic" ];
  };

  alpacaPy = mkPyWheel {
    pname = "alpaca-py";
    pypiPname = "alpaca_py";
    version = "0.43.5";
    hash = "sha256-C0ysm3Q4UTEPGfapqoT1fd+VrnW2ATUDlXRqiT9Uoto=";
    propagatedBuildInputs = [
      pythonPackages.msgpack
      pythonPackages.pandas
      pythonPackages.pydantic
      pythonPackages.pytz
      pythonPackages.requests
      pythonPackages."sseclient-py"
      pythonPackages.websockets
    ];
    pythonImportsCheck = [ "alpaca" ];
  };

  beartype = mkPyWheel {
    pname = "beartype";
    version = "0.22.2";
    hash = "sha256-Egd6/jUo66XFuAH4FnEvf/BvbaVQmZTHlWHim0i87bg=";
    pythonImportsCheck = [ "beartype" ];
  };

  mcpSdk = mkPyWheel {
    pname = "mcp";
    version = "1.19.0";
    hash = "sha256-9ZB/4cAWclX5FnGPN20F8JqDCiFTJ6PM3V7IpRny5XI=";
    propagatedBuildInputs = [
      pythonPackages.anyio
      pythonPackages.httpx
      pythonPackages."httpx-sse"
      pythonPackages.jsonschema
      pythonPackages.pydantic
      pythonPackages."pydantic-settings"
      pythonPackages."python-multipart"
      pythonPackages."sse-starlette"
      pythonPackages.starlette
      pythonPackages.uvicorn
    ];
    pythonImportsCheck = [ "mcp" ];
  };

  pyKeyValueShared = mkPyWheel {
    pname = "py-key-value-shared";
    pypiPname = "py_key_value_shared";
    version = "0.3.0";
    hash = "sha256-Ww77p+vKCLsVix6Tr8LwfTC49AwvwSziSkwNhPQvkpg=";
    propagatedBuildInputs = [
      beartype
      pythonPackages."typing-extensions"
    ];
    pythonImportsCheck = [ "key_value.shared" ];
  };

  pyKeyValueAio = mkPyWheel {
    pname = "py-key-value-aio";
    pypiPname = "py_key_value_aio";
    version = "0.3.0";
    hash = "sha256-HHgZFXZgeL/WCNqnaf77l+ZdHXN0aj37ZARg4yIHG2Q=";
    propagatedBuildInputs = [
      pyKeyValueShared
      beartype
      pythonPackages.cachetools
      pythonPackages.diskcache
      pythonPackages.pathvalidate
    ];
    pythonImportsCheck = [ "key_value.aio" ];
  };

  fastmcp = mkPyWheel {
    pname = "fastmcp";
    version = "2.13.2";
    hash = "sha256-MAxZ65cMI1u50FdYgzIpIuTy4kaKPUXpDL/Wsjt74kU=";
    propagatedBuildInputs = [
      dotenv
      mcpSdk
      pyKeyValueAio
      pythonPackages.authlib
      pythonPackages.cyclopts
      pythonPackages."email-validator"
      pythonPackages.exceptiongroup
      pythonPackages."openapi-pydantic"
      pythonPackages."jsonschema-path"
      pythonPackages.platformdirs
      pythonPackages.pydantic
      pythonPackages.pyperclip
      pythonPackages.rich
      pythonPackages.uvicorn
      pythonPackages.websockets
    ];
    pythonImportsCheck = [ "fastmcp" ];
  };

  alpacaMcpServer = mkPyWheel {
    pname = "alpaca-mcp-server";
    pypiPname = "alpaca_mcp_server";
    version = "2.0.1";
    hash = "sha256-XjcoNwD8EZmeirHnpLNdlFQle3QCx01MMBryAkIp3gU=";
    propagatedBuildInputs = [
      pythonPackages.click
      fastmcp
      pythonPackages.httpx
      pythonPackages."python-dotenv"
    ];
    pythonImportsCheck = [ "alpaca_mcp_server" ];
  };

  runnerPython = pkgs.python312.withPackages (
    ps: [
      alpacaMcpServer
      alpacaPy
      ps.duckdb
      exchangeCalendars
      ps.httpx
      ps.numpy
      ps.orjson
      ps.pandas
      pandasTaClassic
      ps.polars
      ps.pyarrow
      ps.pydantic
      ps.tenacity
    ] ++ runnerTools.baynResearchPackages ps
  );

  runnerUv = runnerTools.baynUv { inherit repoRoot; python = runnerPython; };

  atuinArch = pkgs.stdenv.hostPlatform.parsed.cpu.name;
  atuinCli = pkgs.stdenvNoCC.mkDerivation {
    pname = "atuin";
    version = "18.28.0";
    src = pkgs.fetchurl {
      url = "https://github.com/atuinsh/atuin/releases/download/v18.28.0/atuin-${atuinArch}-unknown-linux-musl.tar.gz";
      sha256 = {
        x86_64 = "f497f5c9af88c45f2015683330d292939ede572283f86b11bf97102d221e0119";
        aarch64 = "8848770807b2a9916d644ab84353f6f897b00ed5f9607d9c06b00d24d48621ba";
      }.${atuinArch};
    };
    dontConfigure = true;
    dontBuild = true;
    installPhase = ''install -Dm755 atuin "$out/bin/atuin"'';
  };

  natsCliVersion = "0.4.0";
  natsCliArch =
    {
      x86_64-linux = {
        arch = "amd64";
        hash = "sha256-jb1DfIJrlT29dDLPiQ7yK6PDPczD3OXnGz6NBVQnhJw=";
      };
      aarch64-linux = {
        arch = "arm64";
        hash = "sha256-nODIpmU81pfQsyaH/LU7WcE6KtemreevitihwPc1eoc=";
      };
    }
    .${pkgs.stdenv.hostPlatform.system}
      or (throw "NATS CLI is not packaged for ${pkgs.stdenv.hostPlatform.system}");

  natsCli = pkgs.stdenvNoCC.mkDerivation {
    pname = "nats";
    version = natsCliVersion;

    src = pkgs.fetchurl {
      url = "https://github.com/nats-io/natscli/releases/download/v${natsCliVersion}/nats-${natsCliVersion}-linux-${natsCliArch.arch}.zip";
      hash = natsCliArch.hash;
    };

    nativeBuildInputs = [ pkgs.unzip ];
    sourceRoot = ".";
    dontConfigure = true;
    dontBuild = true;

    installPhase = ''
      runHook preInstall
      install -Dm755 nats-${natsCliVersion}-linux-${natsCliArch.arch}/nats "$out/bin/nats"
      runHook postInstall
    '';
  };

  depsHash = {
    x86_64-linux = "sha256-Jat2pjadiRJouGDqiILhGApJIcs5HLqpRqqu0840+IU=";
    aarch64-linux = "sha256-SoQ2TEctR4yop5hc9gHBe7j8vp+tNhKNeA4KIfoFfCc=";
  };

  installFilters = [
    "@proompteng/agent-contracts"
    "@proompteng/agents"
    "@proompteng/codex"
    "@proompteng/cx-tools"
    "@proompteng/otel"
    "@proompteng/temporal-bun-sdk"
  ];

  # Package only the sync CLI's WASM parser and its dependency, not the scripts workspace.
  # Keep the archive hashes aligned with bun.lock. Zod is already in the Agents runtime.
  libpgQueryVersion = (lib.importJSON (repoRoot + "/packages/scripts/package.json")).dependencies.libpg-query;
  libpgQueryArchive = pkgs.fetchurl {
    url = "https://registry.npmjs.org/libpg-query/-/libpg-query-${libpgQueryVersion}.tgz";
    hash = "sha512-JHoTTsuDC85VBQj74iUo61+k74dNU/ef/s3nTPnld7wX+jPUq8oNrAPi1g+CNtj0TK8YoRTQn9ROPGN4/RGVsQ==";
  };
  pgsqlTypesArchive = pkgs.fetchurl {
    url = "https://registry.npmjs.org/@pgsql/types/-/types-18.0.0.tgz";
    hash = "sha512-jtAY4JU7jdVYZ/Vv3zlZqVP+FRWZokyCLKPPCnAApiaJAElpyyiMC3HRiquBu29kSrVs+rkqZD50SUIb/zyEGw==";
  };

  serviceSourcePaths = [
    "charts/agents/crds"
    "docs/agents/ontology/agents-knowledge.json"
    "packages/agent-contracts"
    "packages/codex"
    "packages/cx-tools"
    "packages/otel"
    "packages/scripts/src/agents"
    "packages/temporal-bun-sdk"
    "services/agents"
  ];

  runnerSourcePaths = [
    "packages/agent-contracts/src/command-history.ts"
    "packages/codex"
    "packages/otel"
    "services/agents/package.json"
    "services/agents/scripts/codex"
    "services/agents/scripts/codex-config-container.toml"
    "services/agents/scripts/apply_patch.py"
    "services/agents/src/auto-ontology-mcp"
    "services/agents/src/colab-mcp/bridge.ts"
    "services/agents/src/colab-mcp/config.ts"
    "services/agents/src/memory-mcp/config.ts"
    "services/agents/src/linear-mcp/bridge-auth.ts"
    "services/agents/src/linear-mcp/config.ts"
    "services/agents/src/linear-mcp/contract.ts"
    "services/agents/src/runner"
    "services/agents/src/runner-artifacts.ts"
    "services/agents/src/runner-result.ts"
    "services/agents/src/runner-redact.ts"
    "services/agents/src/runner-status.ts"
    "services/agents/src/runner-telemetry.ts"
    "services/agents/src/server/primitives.ts"
    "services/agents/src/server/retry-after.ts"
    "services/agents/src/steering/schema.ts"
    "services/agents/src/workspace-cache.ts"
    "services/agents/src/artifact-storage.ts"
    "services/agents/tsconfig.json"
  ];

  runtimeSourceFilter = rel: _type:
    !(lib.hasPrefix "services/agents/Dockerfile" rel
      || lib.hasPrefix "services/agents/agentctl/" rel
      || lib.hasInfix "/__snapshots__/" rel
      || lib.hasInfix "/__tests__/" rel
      || lib.hasInfix "/tests/" rel
      || lib.hasSuffix ".md" rel
      || lib.hasSuffix ".mdx" rel
      || lib.hasSuffix ".snap" rel
      || lib.hasSuffix ".spec.ts" rel
      || lib.hasSuffix ".spec.tsx" rel
      || lib.hasSuffix ".test.ts" rel
      || lib.hasSuffix ".test.tsx" rel);

  serviceRuntimeSourceFilter = rel: type:
    runtimeSourceFilter rel type
    && !(lib.hasPrefix "services/agents/scripts/codex/" rel
      || rel == "services/agents/scripts/runner-acceptance.sh"
      || lib.hasPrefix "services/agents/src/runner/" rel);

  serviceBuildCommands = [
    "patchShebangs --build node_modules"
    "bun --cwd=packages/agent-contracts run build"
    "bun --cwd=packages/codex run build"
    "bun --cwd=packages/otel run build"
    "bun --cwd=packages/temporal-bun-sdk run build"
    "bun --cwd=packages/cx-tools run build"
    "bun --cwd=services/agents run tsc"
    "bun --cwd=services/agents run build"
  ];

  runnerBuildCommands = [
    "patchShebangs --build node_modules"
    "bun --cwd=packages/codex run build"
    "bun --cwd=packages/otel run build"
    ''mkdir -p "$TMPDIR/agents-runner"''
    ''bun build services/agents/scripts/codex/agent-runner.ts --target bun --outfile "$TMPDIR/agents-runner/agent-runner.js"''
    ''bun build services/agents/scripts/codex/auto-ontology-mcp-bridge.ts --target bun --outfile "$TMPDIR/agents-runner/auto-ontology-mcp-bridge.js"''
    ''bun build services/agents/scripts/codex/memory-mcp-bridge.ts --target bun --outfile "$TMPDIR/agents-runner/memory-mcp-bridge.js"''
    ''bun build services/agents/scripts/codex/colab-mcp-bridge.ts --target bun --outfile "$TMPDIR/agents-runner/colab-mcp-bridge.js"''
    ''bun build services/agents/scripts/codex/linear-mcp-bridge.ts --target bun --outfile "$TMPDIR/agents-runner/linear-mcp-bridge.js"''
    ''bun build services/agents/scripts/codex/fake-app-server.ts --target bun --outfile "$TMPDIR/agents-runner/fake-app-server.js"''
  ];

  runtimeInstallPhase = ''
    mkdir -p "$out/app/packages" "$out/app/services/agents"

    copyWorkspaceNodeModules() {
      local source_path="$1"
      local target_path="$2"

      if [ -d "$source_path" ]; then
        rm -rf "$target_path"
        mkdir -p "$target_path"
        cp -R "$source_path/." "$target_path/"
      fi
    }

    linkBunIsolatedPackage() {
      local package_name="$1"
      local package_version="$2"
      local target_path="$3"
      local package_path
      local relative_package_path

      package_path="$out/app/node_modules/.bun/$package_name@$package_version/node_modules/$package_name"
      if [ ! -d "$package_path" ]; then
        echo "Bun isolated package not found in runtime image: $package_name@$package_version" >&2
        exit 1
      fi
      relative_package_path="$(realpath --relative-to="$(dirname "$target_path")" "$package_path")"

      rm -rf "$target_path"
      mkdir -p "$(dirname "$target_path")"
      ln -s "$relative_package_path" "$target_path"
    }

    cp -R "$TMPDIR/work/node_modules" "$out/app/node_modules"
    for package in agent-contracts codex cx-tools otel temporal-bun-sdk; do
      cp -R "$TMPDIR/work/packages/$package" "$out/app/packages/$package"
      copyWorkspaceNodeModules "$TMPDIR/work/packages/$package/node_modules" "$out/app/packages/$package/node_modules"
    done

    cp "$TMPDIR/work/services/agents/package.json" "$out/app/services/agents/package.json"
    cp -R "$TMPDIR/work/services/agents/src" "$out/app/services/agents/src"
    cp -R "$TMPDIR/work/services/agents/scripts" "$out/app/services/agents/scripts"
    cp -R "$TMPDIR/work/services/agents/.output" "$out/app/services/agents/.output"
    copyWorkspaceNodeModules "$TMPDIR/work/services/agents/node_modules" "$out/app/services/agents/node_modules"

    syncDir="$out/app/services/agents/scripts/auto-ontology-sync"
    mkdir -p "$syncDir/node_modules/libpg-query" "$syncDir/node_modules/@pgsql/types"
    tar -xzf ${libpgQueryArchive} --strip-components=1 -C "$syncDir/node_modules/libpg-query"
    tar -xzf ${pgsqlTypesArchive} --strip-components=1 -C "$syncDir/node_modules/@pgsql/types"
    bun build "$TMPDIR/work/packages/scripts/src/agents/sync-auto-ontology-bundle.ts" --target bun \
      --external libpg-query --external zod --outfile "$syncDir/sync-auto-ontology-bundle.js"
    bun --no-install "$syncDir/sync-auto-ontology-bundle.js" \
      --bundle "$TMPDIR/work/docs/agents/ontology/agents-knowledge.json" --mode dry-run

    chmod +x \
      "$out/app/services/agents/scripts/agents-shell-entrypoint.sh" \
      "$out/app/services/agents/scripts/install-agents-shell-pstack.sh"
    mkdir -p "$out/app/packages/agent-contracts/node_modules"
    contracts_effect_version="$(bun -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).dependencies.effect)' "$out/app/packages/agent-contracts/package.json")"
    linkBunIsolatedPackage "effect" "$contracts_effect_version" "$out/app/packages/agent-contracts/node_modules/effect"
    bun -e 'const fs = require("node:fs"); const root = process.argv[1]; const expected = JSON.parse(fs.readFileSync(root + "/package.json", "utf8")).dependencies.effect; const actual = JSON.parse(fs.readFileSync(root + "/node_modules/effect/package.json", "utf8")).version; if (actual !== expected) throw new Error("agent-contracts Effect runtime mismatch")' "$out/app/packages/agent-contracts"
    bun "$out/app/packages/temporal-bun-sdk/scripts/verify-promise-consumer.ts" \
      "$out/app/services/agents" --compiled
    bun "$out/app/services/agents/scripts/verify-built-server.ts" "$out/app/services/agents"
  '';

  scriptWrapper =
    name: target:
    pkgs.writeShellScriptBin name ''
      exec ${bun}/bin/bun ${target} "$@"
    '';

  cxTools = [
    (scriptWrapper "codex-nats-publish" "/app/packages/cx-tools/dist/codex-nats-publish.js")
    (scriptWrapper "codex-nats-soak" "/app/packages/cx-tools/dist/codex-nats-soak.js")
    (scriptWrapper "cx-codex-run" "/app/packages/cx-tools/dist/cx-codex-run.js")
    (scriptWrapper "cx-workflow-cancel" "/app/packages/cx-tools/dist/cx-workflow-cancel.js")
    (scriptWrapper "cx-workflow-query" "/app/packages/cx-tools/dist/cx-workflow-query.js")
    (scriptWrapper "cx-workflow-signal" "/app/packages/cx-tools/dist/cx-workflow-signal.js")
    (scriptWrapper "cx-workflow-start" "/app/packages/cx-tools/dist/cx-workflow-start.js")
  ];

  applyPatch = pkgs.writeShellScriptBin "apply_patch" ''
    exec ${pkgs.python3}/bin/python3 /app/services/agents/scripts/apply_patch.py "$@"
  '';

  runnerAcceptance = pkgs.writeShellScriptBin "agentrun-acceptance" (
    builtins.readFile (repoRoot + "/services/agents/scripts/runner-acceptance.sh")
  );

  commonContents = [
    kubectl
    nodejs
    pkgs.bash
    pkgs.curl
    pkgs.git
    pkgs.jq
    natsCli
    yq
  ] ++ cxTools;

  # Repo-installed CLI shims commonly use #!/usr/bin/env. Nix store PATH entries alone
  # do not provide the absolute interpreter path required by the kernel.
  agentsShellInterpreterCompat = pkgs.runCommand "agents-shell-interpreter-compat" { } ''
    mkdir -p "$out/usr/bin"
    ln -s ${pkgs.coreutils}/bin/env "$out/usr/bin/env"
    "$out/usr/bin/env" --version >/dev/null
  '';

  # uv-managed Python and other manylinux executables request the FHS glibc interpreter.
  runnerDynamicLinker = pkgs.stdenv.cc.bintools.dynamicLinker;
  runnerLinkerDir = if pkgs.stdenv.hostPlatform.isx86_64 then "lib64" else "lib";
  runnerInterpreterCompat = pkgs.runCommand "agentrun-interpreter-compat" { } ''
    mkdir -p "$out/${runnerLinkerDir}"
    ln -s ${runnerDynamicLinker} "$out/${runnerLinkerDir}/${builtins.baseNameOf runnerDynamicLinker}"
  '';

  runnerIdentity = pkgs.runCommand "agentrun-fixture-identity" { } ''
    mkdir -p "$out/etc"
    printf 'root:x:0:0:root:/root:/bin/bash\nnobody:x:65534:65534:Disposable fixture:/tmp:/bin/sh\n' > "$out/etc/passwd"
    printf 'root:x:0:\nnobody:x:65534:\n' > "$out/etc/group"
  '';

  agentsShellIdentity = pkgs.runCommand "agents-shell-identity" { } ''
    mkdir -p "$out/etc"
    printf 'agents-shell:x:1000:1000:Agent Shell:/workspace/.agents-shell/home:/bin/bash\n' > "$out/etc/passwd"
    printf 'agents-shell:x:1000:\n' > "$out/etc/group"
  '';

  agentsShellContents = commonContents ++ [
    agentsShellIdentity
    exact.talosctl
    exact.omnictl
    pkgs.ipmitool
    agentsShellInterpreterCompat
    applyPatch
    pstackBundle
    pkgs.gh
    pkgs.openssh
    pkgs.procps
    pkgs.python3
    pkgs.ripgrep
    pkgs.tini
    pkgs.uv
    pkgs.wget
  ];

  runnerRuntimeContents = runnerTools.contents ++ [
    runnerAcceptance
    agentsShellInterpreterCompat
    runnerInterpreterCompat
    runnerIdentity
    applyPatch
    bun
    nodejs
    antigravityCli
    openaiCodexCli
    pstackBundle
    pkgs.bash
    pkgs.cacert
    pkgs.coreutils
    pkgs.curl
    pkgs.gh
    pkgs.git
    pkgs.jq
    pkgs.openssh
    pkgs.tini
    runnerUv
    runnerPython
  ];

  # Control-plane, controller, and shell images contain the same compiled Agents
  # workspace. Realize that workspace once and keep each final OCI image thin.
  agentsRuntimeRoot = import ./bun-workspace-service.nix {
    inherit
      pkgs
      lib
      repoRoot
      bun
      nodejs
      depsHash
      installFilters
      runtimeInstallPhase
      ;
    sourcePaths = serviceSourcePaths;
    runtimeSourceFilter = serviceRuntimeSourceFilter;
    buildCommands = serviceBuildCommands;
    depsName = "agents-controller";
    packageName = "@proompteng/agents";
    serviceName = "agents";
    imageName = "agents-runtime-root";
    dependencyClosure = "bunCache";
    command = [ ];
    returnRuntimeRoot = true;
  };

  mkImage =
    {
      serviceName,
      imageName,
      command,
      env,
      extraContents ? commonContents,
      exposedPorts ? { },
    }:
    import ./bun-workspace-service.nix {
      inherit
        pkgs
        lib
        repoRoot
        bun
        nodejs
        depsHash
        installFilters
        runtimeInstallPhase
        command
        env
        extraContents
        exposedPorts
        ;
      sourcePaths = serviceSourcePaths;
      runtimeSourceFilter = serviceRuntimeSourceFilter;
      buildCommands = serviceBuildCommands;
      depsName = "agents-controller";
      packageName = "@proompteng/agents";
      inherit serviceName imageName;
      dependencyClosure = "bunCache";
      runtimeRoot = agentsRuntimeRoot;
      workingDir = "/app/services/agents";
    };

  runnerRuntimeInstallPhase = ''
    mkdir -p \
      "$out/app/node_modules/@proompteng/codex" \
      "$out/app/services/agents/scripts/codex" \
      "$out/app/services/agents/scripts" \
      "$out/root/.codex" \
      "$out/root/.gemini/antigravity-cli" \
      "$out/workspace" \
      "$out/usr/bin" \
      "$out/usr/local/bin"

    cp "$TMPDIR/work/packages/codex/package.json" "$out/app/node_modules/@proompteng/codex/package.json"
    cp -R "$TMPDIR/work/packages/codex/dist" "$out/app/node_modules/@proompteng/codex/dist"
    cp "$TMPDIR/agents-runner/agent-runner.js" "$out/app/services/agents/scripts/codex/agent-runner.js"
    cp "$TMPDIR/agents-runner/auto-ontology-mcp-bridge.js" "$out/app/services/agents/scripts/codex/auto-ontology-mcp-bridge.js"
    cp "$TMPDIR/agents-runner/memory-mcp-bridge.js" "$out/app/services/agents/scripts/codex/memory-mcp-bridge.js"
    cp "$TMPDIR/agents-runner/colab-mcp-bridge.js" "$out/app/services/agents/scripts/codex/colab-mcp-bridge.js"
    cp "$TMPDIR/agents-runner/linear-mcp-bridge.js" "$out/app/services/agents/scripts/codex/linear-mcp-bridge.js"
    cp "$TMPDIR/agents-runner/fake-app-server.js" "$out/app/services/agents/scripts/codex/fake-app-server.js"
    cp "$TMPDIR/work/services/agents/scripts/codex-config-container.toml" "$out/root/.codex/config.toml"
    cp "$TMPDIR/work/services/agents/scripts/apply_patch.py" "$out/app/services/agents/scripts/apply_patch.py"
    printf '{}\n' > "$out/root/.codex/auth.json"
    printf '%s\n' unspecified > "$out/root/.codex/auth.checksum"

    substitute "$TMPDIR/work/services/agents/scripts/codex/agent-runner.sh" "$out/usr/local/bin/agent-runner" \
      --replace-fail '#!/usr/bin/env bash' "#!${pkgs.bash}/bin/bash" \
      --replace-fail '@tini@' "${pkgs.tini}/bin/tini" \
      --replace-fail '@bun@' "${bun}/bin/bun" \
      --replace-fail '@entrypoint@' '/app/services/agents/scripts/codex/agent-runner.js'
    cat > "$out/usr/local/bin/agents-fake-codex-app-server" <<'EOF'
    #!${pkgs.bash}/bin/bash
    exec ${bun}/bin/bun /app/services/agents/scripts/codex/fake-app-server.js "$@"
    EOF
    cat > "$out/usr/local/bin/linear-mcp-bridge" <<'EOF'
    #!${pkgs.bash}/bin/bash
    exec ${bun}/bin/bun /app/services/agents/scripts/codex/linear-mcp-bridge.js "$@"
    EOF
    cat > "$out/usr/local/bin/auto-ontology-mcp-bridge" <<'EOF'
    #!${pkgs.bash}/bin/bash
    exec ${bun}/bin/bun /app/services/agents/scripts/codex/auto-ontology-mcp-bridge.js "$@"
    EOF
    cat > "$out/usr/local/bin/agents-memory-mcp-bridge" <<'EOF'
    #!${pkgs.bash}/bin/bash
    exec ${bun}/bin/bun /app/services/agents/scripts/codex/memory-mcp-bridge.js "$@"
    EOF
    cat > "$out/usr/local/bin/colab-mcp-bridge" <<'EOF'
    #!${pkgs.bash}/bin/bash
    exec ${bun}/bin/bun /app/services/agents/scripts/codex/colab-mcp-bridge.js "$@"
    EOF
    ln -s ${antigravityCli}/bin/agy "$out/usr/local/bin/agy"
    ln -s ${antigravityCli}/bin/agy "$out/usr/bin/agy"
    ln -s ${openaiCodexCli}/bin/codex "$out/usr/local/bin/codex"
    ln -s ${openaiCodexCli}/bin/codex "$out/usr/bin/codex"
    ln -s ${runnerPython}/bin/alpaca-mcp-server "$out/usr/local/bin/alpaca-mcp-server"
    chmod +x \
      "$out/usr/local/bin/agent-runner" \
      "$out/usr/local/bin/auto-ontology-mcp-bridge" \
      "$out/usr/local/bin/agents-memory-mcp-bridge" \
      "$out/usr/local/bin/colab-mcp-bridge" \
      "$out/usr/local/bin/linear-mcp-bridge" \
      "$out/usr/local/bin/agents-fake-codex-app-server" \
      "$out/app/services/agents/scripts/codex/agent-runner.js" \
      "$out/app/services/agents/scripts/codex/auto-ontology-mcp-bridge.js" \
      "$out/app/services/agents/scripts/codex/memory-mcp-bridge.js" \
      "$out/app/services/agents/scripts/codex/colab-mcp-bridge.js" \
      "$out/app/services/agents/scripts/codex/linear-mcp-bridge.js" \
      "$out/app/services/agents/scripts/codex/fake-app-server.js"

    ${pkgs.bash}/bin/bash -n "$out/usr/local/bin/agent-runner"
    ${pkgs.tini}/bin/tini --version >/dev/null

    tini_subreaper="$TMPDIR/tini-subreaper"
    cat > "$tini_subreaper" <<EOF
    #!${pkgs.bash}/bin/bash
    printf 'called\n' > "$TMPDIR/tini-called"
    exec ${pkgs.tini}/bin/tini -s "\$@"
    EOF
    chmod +x "$tini_subreaper"
    substitute "$TMPDIR/work/services/agents/scripts/codex/agent-runner.sh" "$TMPDIR/agent-runner-check" \
      --replace-fail '#!/usr/bin/env bash' "#!${pkgs.bash}/bin/bash" \
      --replace-fail '@tini@' "$tini_subreaper" \
      --replace-fail '@bun@' "${bun}/bin/bun" \
      --replace-fail '@entrypoint@' "$out/app/services/agents/scripts/codex/agent-runner.js"
    chmod +x "$TMPDIR/agent-runner-check"

    fake_server="$TMPDIR/agents-fake-codex-app-server"
    cat > "$fake_server" <<EOF
    #!${pkgs.bash}/bin/bash
    exec ${bun}/bin/bun "$out/app/services/agents/scripts/codex/fake-app-server.js" "\$@"
    EOF
    chmod +x "$fake_server"
    printf '%s\n' \
      '{"implementation":{"text":"Write `/tmp/agents-runner-smoke/result.md` and respond OK."},"goal":{"objective":"image smoke"}}' \
      > "$TMPDIR/agent-runner-run.json"
    printf '%s\n' \
      '{"schemaVersion":"agents.proompteng.ai/runner/v1","provider":"image-smoke","payloads":{"eventFilePath":"'"$TMPDIR"'/agent-runner-run.json"},"artifacts":{"statusPath":"'"$TMPDIR"'/agent-runner-status.json","logPath":"'"$TMPDIR"'/agent-runner.log"},"providerSpec":{"outputArtifacts":[{"name":"smoke-result","path":"/tmp/agents-runner-smoke/result.md"}]},"adapter":{"type":"codex-app-server","codex":{"binaryPath":"'"$fake_server"'","model":"agents-fake-codex-app-server","effort":"low","sandbox":"danger-full-access","approval":"never","prompt":"Write `/tmp/agents-runner-smoke/result.md` and respond OK.","goal":{"objective":"image smoke"}}}}' \
      > "$TMPDIR/agent-runner-smoke.json"
    ${pkgs.bash}/bin/bash -c 'source "$1" && agent_runner_exec 1 "$2"' _ "$TMPDIR/agent-runner-check" "$TMPDIR/agent-runner-smoke.json"
    test -s /tmp/agents-runner-smoke/result.md
    rm -f /tmp/agents-runner-smoke/result.md

    cat > "$TMPDIR/verify-runner-init.mjs" <<'JS'
    import { spawn, spawnSync } from 'node:child_process'
    import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'

    const [launcher, bashBin, bunBin, dir] = process.argv.slice(2)
    const tiniMarker = join(dir, 'tini-called')
    const waitUntil = async (pred, timeoutMs, message) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (pred()) return
        await Bun.sleep(15)
      }
      throw new Error(message)
    }

    rmSync(tiniMarker, { force: true })
    const directSpec = join(dir, 'direct-spec.json')
    writeFileSync(directSpec, JSON.stringify({
      schemaVersion: 'agents.proompteng.ai/runner/v1',
      provider: 'direct-check',
      adapter: { type: 'exec', exec: { binary: bunBin, argsTemplate: ['-e', 'process.exit(7)'] } },
    }))
    const direct = spawnSync(launcher, [directSpec], { encoding: 'utf8' })
    if (direct.status !== 7 || direct.stderr.trim() !== '' || existsSync(tiniMarker)) {
      throw new Error('direct launcher check failed: status=' + direct.status + ' marker=' + existsSync(tiniMarker) + ' stderr=' + direct.stderr)
    }

    const orphanInfo = join(dir, 'orphan.json')
    const grandchildScript = join(dir, 'orphan-grandchild.mjs')
    const midScript = join(dir, 'orphan-mid.mjs')
    const childScript = join(dir, 'orphan-child.mjs')
    writeFileSync(grandchildScript, [
      "import { renameSync, writeFileSync } from 'node:fs'",
      'const midPid = Number(process.argv[2])',
      'const infoPath = process.argv[3]',
      'const deadline = Date.now() + 2000',
      'while (process.ppid === midPid && Date.now() < deadline) Bun.sleepSync(10)',
      "writeFileSync(infoPath + '.tmp', JSON.stringify({ pid: process.pid, ppid: process.ppid }))",
      "renameSync(infoPath + '.tmp', infoPath)",
    ].join('\n'))
    writeFileSync(midScript, [
      "import { spawn } from 'node:child_process'",
      "const child = spawn(process.argv[2], [process.argv[3], String(process.pid), process.argv[4]], { stdio: 'ignore' })",
      'if (!child.pid) process.exit(2)',
      'child.unref()',
      'process.exit(0)',
    ].join('\n'))
    writeFileSync(childScript, [
      "import { spawnSync } from 'node:child_process'",
      "import { existsSync, readFileSync } from 'node:fs'",
      'const [bunPath, midPath, grandPath, infoPath] = process.argv.slice(2)',
      'const expected = Number(process.env.EXPECTED_REAPER_PID)',
      "const mid = spawnSync(bunPath, [midPath, bunPath, grandPath, infoPath], { stdio: 'ignore' })",
      "if (mid.status !== 0) throw new Error('mid failed: ' + mid.status)",
      'const wait = (pred, ms, msg) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return; Bun.sleepSync(15) } throw new Error(msg) }',
      "wait(() => existsSync(infoPath), 3000, 'orphan info not written')",
      "const data = JSON.parse(readFileSync(infoPath, 'utf8'))",
      "if (data.ppid !== expected) throw new Error('expected orphan ppid ' + expected + ', got ' + JSON.stringify(data))",
      "wait(() => !existsSync('/proc/' + data.pid), 3000, 'orphan zombie not reaped: ' + data.pid)",
      'process.exit(7)',
    ].join('\n'))
    const reapSpec = join(dir, 'reap-spec.json')
    writeFileSync(reapSpec, JSON.stringify({
      schemaVersion: 'agents.proompteng.ai/runner/v1',
      provider: 'reap-check',
      adapter: { type: 'exec', exec: { binary: bunBin, argsTemplate: [childScript, bunBin, midScript, grandchildScript, orphanInfo] } },
    }))
    const reap = spawnSync(
      bashBin,
      ['-c', 'export EXPECTED_REAPER_PID=$$; source "$1" && agent_runner_exec 1 "$2"', '_', launcher, reapSpec],
      { encoding: 'utf8' },
    )
    if (reap.status !== 7 || !existsSync(tiniMarker)) {
      throw new Error('reap check failed: status=' + reap.status + ' marker=' + existsSync(tiniMarker) + ' stderr=' + reap.stderr)
    }

    const termReady = join(dir, 'term.pid')
    const termStatus = join(dir, 'term-status.json')
    const termChild = join(dir, 'term-child.mjs')
    writeFileSync(termChild, [
      "import { renameSync, writeFileSync } from 'node:fs'",
      "writeFileSync(process.argv[2] + '.tmp', String(process.pid))",
      "renameSync(process.argv[2] + '.tmp', process.argv[2])",
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    const termSpec = join(dir, 'term-spec.json')
    writeFileSync(termSpec, JSON.stringify({
      schemaVersion: 'agents.proompteng.ai/runner/v1',
      provider: 'term-check',
      artifacts: { statusPath: termStatus },
      adapter: { type: 'exec', exec: { binary: bunBin, argsTemplate: [termChild, termReady] } },
    }))
    const proc = spawn(
      bashBin,
      ['-c', 'source "$1" && agent_runner_exec 1 "$2"', '_', launcher, termSpec],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let termStderr = ''
    proc.stderr.on('data', (chunk) => { termStderr += chunk.toString() })
    await waitUntil(() => existsSync(termReady) || proc.exitCode !== null, 5000, 'term child did not start: ' + termStderr)
    if (proc.exitCode !== null) {
      throw new Error('term runner exited before ready: code=' + proc.exitCode + ' stderr=' + termStderr)
    }
    const termChildPid = Number(readFileSync(termReady, 'utf8').trim())
    proc.kill('SIGTERM')
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('tini SIGTERM timed out: ' + termStderr)), 8000)
      proc.once('exit', (code, signal) => { clearTimeout(timer); resolve(signal ? -1 : code) })
    })
    if (exitCode !== 143) {
      throw new Error('expected SIGTERM exit 143, got ' + exitCode + ' stderr=' + termStderr)
    }
    const status = JSON.parse(readFileSync(termStatus, 'utf8'))
    if (status.status !== 'cancelled' || status.signal !== 'SIGTERM' || status.exitCode !== 143) {
      throw new Error('unexpected cancelled status: ' + JSON.stringify(status))
    }
    await waitUntil(() => !existsSync('/proc/' + termChildPid), 3000, 'term child still exists: ' + termChildPid)
    JS
    ${bun}/bin/bun "$TMPDIR/verify-runner-init.mjs" "$TMPDIR/agent-runner-check" "${pkgs.bash}/bin/bash" "${bun}/bin/bun" "$TMPDIR"
  '';

  mkRunnerImage =
    import ./bun-workspace-service.nix {
      inherit
        pkgs
        lib
        repoRoot
        bun
        nodejs
        depsHash
        installFilters
        ;
      sourcePaths = runnerSourcePaths;
      inherit runtimeSourceFilter;
      depsName = "agents-controller";
      packageName = "@proompteng/agents-codex-runner";
      serviceName = "agents-codex-runner";
      imageName = "agents-codex-runner";
      dependencyClosure = "bunCache";
      buildCommands = runnerBuildCommands;
      runtimeInstallPhase = runnerRuntimeInstallPhase;
      command = [ "bash" ];
      workingDir = "/workspace";
      extraContents = runnerRuntimeContents;
      runtimePathPrefix = [ "/usr/local/bin" ];
      env = [
        "WORKSPACE=/workspace"
        "WORKTREE=/workspace/lab"
        "GIT_TERMINAL_PROMPT=0"
        "AGENTS_AGY_BINARY=/usr/local/bin/agy"
        "AGY_CLI_DISABLE_AUTO_UPDATE=true"
        "AGENTS_CODEX_BINARY=/usr/local/bin/codex"
        "CODEX_BINARY=/usr/local/bin/codex"
        "BUN_INSTALL=/usr/local"
        "BUN_INSTALL_CACHE_DIR=/opt/bun/install/cache"
        "BUN_INSTALL_CACHE_SEED_DIR=/opt/bun/install/cache"
        "PLAYWRIGHT_BROWSERS_PATH=${runnerTools.browser}/opt/playwright-browsers"
        "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1"
        "AGENTRUN_PLAYWRIGHT_VERSION=${runnerTools.playwrightVersion}"
        "PLATFORM_UI_CHROMIUM=${runnerTools.browser}/bin/agentrun-chromium"
        "FONTCONFIG_FILE=${runnerTools.fontConfig}"
        "CC=${pkgs.stdenv.cc}/bin/cc"
        "CXX=${pkgs.stdenv.cc}/bin/c++"
        "LD_LIBRARY_PATH=${lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib pkgs.zlib ]}"
      ];
    };

  # Kind lifecycle smoke uses the real runner with a deterministic app-server,
  # without the production runner's development toolchain or workspace cache.
  mkSmokeRunnerImage =
    import ./bun-workspace-service.nix {
      inherit
        pkgs
        lib
        repoRoot
        bun
        nodejs
        depsHash
        installFilters
        runtimeSourceFilter
        ;
      sourcePaths = runnerSourcePaths;
      depsName = "agents-controller";
      packageName = "@proompteng/agents-smoke-runner";
      serviceName = "agents-smoke-runner";
      dependencyClosure = "bunCache";
      buildCommands = [
        "patchShebangs --build node_modules"
        "bun --cwd=packages/codex run build"
        ''bun build --target bun --outdir "$TMPDIR/smoke-runner" services/agents/scripts/codex/{agent-runner,fake-app-server}.ts''
      ];
      runtimeInstallPhase = ''
        mkdir -p "$out/app" "$out/workspace" "$out/usr/local/bin"
        cp "$TMPDIR/smoke-runner/"{agent-runner,fake-app-server}.js "$out/app/"

        cat > "$out/usr/local/bin/agent-runner" <<'EOF'
        #!/bin/sh
        exec ${bun}/bin/bun /app/agent-runner.js "$@"
        EOF
        cat > "$out/usr/local/bin/agents-fake-codex-app-server" <<'EOF'
        #!/bin/sh
        exec ${bun}/bin/bun /app/fake-app-server.js "$@"
        EOF
        chmod +x "$out/usr/local/bin/"{agent-runner,agents-fake-codex-app-server}
      '';
      command = [ "/usr/local/bin/agent-runner" ];
      workingDir = "/workspace";
    };
in
{
  "agents-control-plane-image" = mkImage {
    serviceName = "agents-control-plane";
    imageName = "agents-control-plane";
    command = [
      "bun"
      "run"
      "start"
    ];
    env = [
      "AGENTS_CONTROLLER_ENABLED=0"
      "AGENTS_ORCHESTRATION_CONTROLLER_ENABLED=0"
      "AGENTS_SUPPORTING_CONTROLLER_ENABLED=0"
      "AGENTS_AGENT_COMMS_SUBSCRIBER_DISABLED=true"
      "AGENTS_PRIMITIVES_RECONCILER=0"
      "AGENTS_SERVER_PROFILE=agents-control-plane"
      "AGENTS_RUNTIME_SERVICE=agents"
    ];
    exposedPorts = {
      "3000/tcp" = { };
    };
  };

  "agents-controller-image" = mkImage {
    serviceName = "agents-controller";
    imageName = "agents-controller";
    extraContents = commonContents ++ [ atuinCli ];
    command = [
      "bun"
      "run"
      "src/server/controller-entrypoint.ts"
    ];
    env = [
      "AGENTS_SERVER_PROFILE=agents-controllers"
      "AGENTS_CONTROL_PLANE_CACHE_ENABLED=0"
      "AGENTS_GRPC_ENABLED=0"
      "AGENTS_AGENT_COMMS_SUBSCRIBER_DISABLED=true"
      "AGENTS_RUNTIME_SERVICE=agents"
    ];
  };

  "agents-shell-image" = mkImage {
    serviceName = "agents-shell";
    imageName = "agents-shell";
    command = [
      "tini"
      "-g"
      "--"
      "bash"
      "./scripts/agents-shell-entrypoint.sh"
    ];
    env = [
      "AGENTS_SERVER_PROFILE=agents-shell"
      "AGENTS_GRPC_ENABLED=0"
      "AGENTS_AGENT_COMMS_SUBSCRIBER_DISABLED=true"
      "AGENTS_RUNTIME_SERVICE=agents-shell"
      "AGENTS_SHELL_WORKSPACE_ROOT=/workspace"
      "AGENTS_SHELL_AUDIT_LOG_PATH="
      "AGENTS_SHELL_RESOURCE=https://agents-shell.proompteng.ai"
      "AGENTS_SHELL_OAUTH_ISSUER=https://auth.proompteng.ai/realms/master"
      "AGENTS_SHELL_ALLOWED_K8S_NAMESPACES=agents"
      "HOME=/workspace/.agents-shell/home"
    ];
    extraContents = agentsShellContents;
    exposedPorts = {
      "3000/tcp" = { };
    };
  };

  "agents-codex-runner-image" = mkRunnerImage;
  "agentrun-bayn-uv" = runnerUv;
  "agents-smoke-runner-image" = mkSmokeRunnerImage;
  "ofz-fixture-tools" = import ./ofz-fixture-tools.nix { inherit pkgs lib runnerTools; };
}
