{ pkgs }:

let
  release = builtins.fromJSON (builtins.readFile ./openresearch.json);
  arch = pkgs.stdenv.hostPlatform.parsed.cpu.name;
  archive = "openresearch-cli-${arch}-unknown-linux-musl";
in
pkgs.stdenvNoCC.mkDerivation {
  pname = "openresearch-cli";
  inherit (release) version;
  src = pkgs.fetchurl {
    url = "https://github.com/alphaXiv/OpenResearch/releases/download/v${release.version}/${archive}.tar.gz";
    sha256 = release.sha256.${arch};
  };
  sourceRoot = archive;
  nativeBuildInputs = [ pkgs.makeWrapper ];
  dontConfigure = true;
  dontBuild = true;
  dontStrip = true;
  installPhase = ''
    runHook preInstall
    install -Dm755 orx "$out/libexec/orx"
    install -Dm644 LICENSE "$out/share/licenses/openresearch/LICENSE"
    makeWrapper "$out/libexec/orx" "$out/bin/orx" \
      --set ORX_TELEMETRY_ENV disabled \
      --set OPENRESEARCH_CLI_DISABLE_UPDATE 1
    export HOME="$TMPDIR/orx-home"
    mkdir -p "$HOME"
    "$out/bin/orx" install-skills --agent codex
    install -Dm644 "$HOME/.agents/skills/orx/SKILL.md" "$out/share/openresearch/orx/SKILL.md"
    runHook postInstall
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    test "$("$out/bin/orx" --version)" = "orx ${release.version}"
    "$out/bin/orx" skill orx-lit-review > "$TMPDIR/guide.md"
    grep -q '^name: orx-lit-review$' "$TMPDIR/guide.md"
    ORX_DATA_DIR="$TMPDIR/check" "$out/bin/orx" projects --json
    test -s "$TMPDIR/check/orx.db"
  '';
}
