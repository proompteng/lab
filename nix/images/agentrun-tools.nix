{ pkgs, lib }:

let
  playwrightVersion = "1.59.1";
  platform = {
    x86_64-linux = {
      browserUrl = "https://storage.googleapis.com/chrome-for-testing-public/147.0.7727.15/linux64/chrome-headless-shell-linux64.zip";
      browserHash = "sha256-z3ec1UhvP8Whi+pKxgYCahZnrhbvruFa9RvTrTrgEJI=";
      spicedbArch = "amd64";
      spicedbHash = "sha256-LczggUm0MkSP5NAJPmMMNgE0womsgko0swI6y+KPTGE=";
    };
    aarch64-linux = {
      browserUrl = "https://cdn.playwright.dev/dbazure/download/playwright/builds/chromium/1217/chromium-headless-shell-linux-arm64.zip";
      browserHash = "sha256-bbcEHYonMJO48senM4dmxtEquwbNAlP8kf7rtx7NRjU=";
      spicedbArch = "arm64";
      spicedbHash = "sha256-2mGu7yVp03I2USzl6C76x5bpEogog4NHJoc7cN+xQOY=";
    };
  }.${pkgs.stdenv.hostPlatform.system};

  fontConfig = pkgs.makeFontsConf {
    fontDirectories = [ pkgs.dejavu_fonts pkgs.liberation_ttf pkgs.noto-fonts-color-emoji ];
  };

  browser = pkgs.stdenv.mkDerivation {
    pname = "agentrun-chromium-headless-shell";
    version = "147.0.7727.15";
    src = pkgs.fetchurl { url = platform.browserUrl; hash = platform.browserHash; };
    nativeBuildInputs = [ pkgs.unzip pkgs.autoPatchelfHook pkgs.makeWrapper ];
    buildInputs = with pkgs; [
      glib nss nspr dbus at-spi2-core cups libdrm expat libxkbcommon
      xorg.libX11 xorg.libXcomposite xorg.libXdamage xorg.libXext xorg.libXfixes
      xorg.libXrandr xorg.libxcb xorg.libxshmfence libgbm pango cairo alsa-lib
      systemd fontconfig freetype vulkan-loader stdenv.cc.cc.lib
    ];
    unpackPhase = ''unzip -q "$src" -d browser'';
    dontBuild = true;
    installPhase = ''
      target="$out/opt/playwright-browsers/chromium_headless_shell-1217"
      mkdir -p "$target" "$out/bin"
      cp -R browser/* "$target/"
      executable="$(find "$target" -type f \( -name headless_shell -o -name chrome-headless-shell \) | head -n 1)"
      test -n "$executable"
      chmod +x "$executable"
      makeWrapper "$executable" "$out/bin/agentrun-chromium" \
        --set FONTCONFIG_FILE ${fontConfig}
      touch "$target/INSTALLATION_COMPLETE"
    '';
    doInstallCheck = true;
    installCheckPhase = ''
      "$out/bin/agentrun-chromium" --headless --no-sandbox --disable-gpu \
        --disable-dev-shm-usage --dump-dom 'data:text/html,<title>agentrun-browser-ok</title>' \
        | grep -F agentrun-browser-ok
    '';
  };

  spicedb = pkgs.stdenvNoCC.mkDerivation rec {
    pname = "agentrun-spicedb";
    version = "1.57.1";
    src = pkgs.fetchurl {
      url = "https://github.com/authzed/spicedb/releases/download/v${version}/spicedb_${version}_linux_${platform.spicedbArch}.tar.gz";
      hash = platform.spicedbHash;
    };
    sourceRoot = ".";
    dontBuild = true;
    installPhase = ''
      install -Dm755 spicedb "$out/bin/spicedb"
      "$out/bin/spicedb" version | grep -F "${version}"
    '';
  };

  postgres = pkgs.postgresql_18.overrideAttrs (_: {
    version = "18.6";
    src = pkgs.fetchurl {
      url = "https://ftp.postgresql.org/pub/source/v18.6/postgresql-18.6.tar.bz2";
      hash = "sha256-VVYQwk1T5DFtpbfT/CXCedloVtXg4j7jCMMoxfqIHZ8=";
    };
  });
in
{
  inherit browser fontConfig postgres spicedb playwrightVersion;
  baynResearchPackages = ps: with ps; [
    boto3 hypothesis jsonschema pytest psycopg scipy scikit-learn statsmodels
  ];

  # Nix pins the image closure. Ordinary uv still uses its lock on another
  # checkout, with GPU extras, or when asked to manage a project environment.
  baynUv = { repoRoot, python }: pkgs.runCommand "agentrun-bayn-uv" { } ''
    manifest=${repoRoot + "/services/bayn/research/pyproject.toml"}
    lock=${repoRoot + "/services/bayn/research/uv.lock"}
    ${python}/bin/python - "$manifest" "${pkgs.ruff.version}" <<'PY'
    import sys
    import tomllib
    from importlib.metadata import version
    from packaging.requirements import Requirement

    import boto3, hypothesis, jsonschema, mcp, numpy, psycopg, pyarrow, pytest, scipy, sklearn, statsmodels

    with open(sys.argv[1], "rb") as handle:
        project = tomllib.load(handle)["project"]
    for spec in project["dependencies"] + project["optional-dependencies"]["dev"]:
        req = Requirement(spec)
        actual = sys.argv[2] if req.name == "ruff" else version(req.name)
        if actual not in req.specifier:
            raise SystemExit(f"{req.name} {actual} does not satisfy {req.specifier}")
    PY

    torch_cache_key="$(${python}/bin/python - "$lock" <<'PY'
    import sys
    import tomllib

    with open(sys.argv[1], "rb") as handle:
        data = tomllib.load(handle)
    versions = [
        pkg["version"]
        for pkg in data.get("package", [])
        if pkg.get("name") == "torch" and isinstance(pkg.get("version"), str)
    ]
    if not versions:
        raise SystemExit("torch version missing from uv.lock")
    print(f"{sys.version_info.major}.{sys.version_info.minor} {versions[0]} cpu")
    PY
    )"

    mkdir -p "$out/bin" "$out/share"
    cp "$manifest" "$out/share/pyproject.toml"
    cp "$lock" "$out/share/uv.lock"
    substitute ${./agentrun-bayn-uv.sh} "$out/bin/uv" \
      --replace-fail '#!/usr/bin/env bash' "#!${pkgs.bash}/bin/bash" \
      --replace-fail @uv@ "${pkgs.uv}/bin/uv" \
      --replace-fail @python@ "${python}/bin" \
      --replace-fail @ruff@ "${pkgs.ruff}/bin" \
      --replace-fail @coreutils@ "${pkgs.coreutils}/bin" \
      --replace-fail @diffutils@ "${pkgs.diffutils}/bin" \
      --replace-fail @inputs@ "$out/share" \
      --replace-fail @torch_cache_key@ "$torch_cache_key"
    chmod +x "$out/bin/uv"
  '';
  contents = with pkgs; [
    browser postgres spicedb openssl util-linux ripgrep ruff buf rustc cargo rustfmt clippy
    stdenv.cc pkg-config cmake protobuf gnumake gnugrep gnused gnutar gzip unzip
    file which
  ];
}
