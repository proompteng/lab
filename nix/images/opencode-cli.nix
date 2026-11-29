{ pkgs, lib, version }:
let
  hashes = {
    "2.1.3" = {
      x86_64-linux = "sha512-WVO7TebdgAcPnoOQ390ny3oyqpCH5MpPU76lHXml3G/wJz6QLxjzsQW2Lrabiewg046yAeKlf+1nPPZElF1qPw==";
      aarch64-linux = "sha512-Two8nCzLbQC5jZc5oAeize3hCPKSawa/tCm2N7s6EIqeEcdPU7VAQNYiyEkrC4UhDJk91EpplsizPg8XmHCdmA==";
    };
    "2.4.2" = {
      x86_64-linux = "sha512-ixF2h06p99LEAreP0DRTqX2IgBLkKNbnRNNrBk0a40k48SVx3l0YxcJOHdoujiXWm97K4LjWXQ7fCS0nHw2lXA==";
      aarch64-linux = "sha512-OCK0FwedJUQyY2oafpnSau6Fmd9KkLvkq6f2h2Lh6DFiRSh6FIutbbBicQbgJVlzgWJxG9B33sjmE4TBuw/xYQ==";
    };
  };
  system = pkgs.stdenv.hostPlatform.system;
  architecture = {
    x86_64-linux = "x64";
    aarch64-linux = "arm64";
  }.${system};
in
pkgs.stdenv.mkDerivation {
  pname = "opencode";
  inherit version;
  src = pkgs.fetchurl {
    url = "https://registry.npmjs.org/@opencode/cli-linux-${architecture}/-/cli-linux-${architecture}-${version}.tgz";
    hash = hashes.${version}.${system};
  };
  sourceRoot = "package";
  nativeBuildInputs = [ pkgs.autoPatchelfHook ];
  buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.openssl pkgs.zlib ];
  dontBuild = true;
  # Stripping removes the appended Bun application payload.
  dontStrip = true;
  installPhase = ''
    runHook preInstall
    install -Dm755 bin/opencode "$out/bin/opencode"
    runHook postInstall
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    export XDG_DATA_HOME="$TMPDIR/opencode-data"
    export XDG_CONFIG_HOME="$TMPDIR/opencode-config"
    export XDG_CACHE_HOME="$TMPDIR/opencode-cache"
    export XDG_STATE_HOME="$TMPDIR/opencode-state"
    opencode_version="$("$out/bin/opencode" --version)"
    printf '%s\n' "$opencode_version"
    test "$opencode_version" = "opencode v${version}"
  '';
  meta = {
    license = lib.licenses.mit;
    platforms = [ "x86_64-linux" "aarch64-linux" ];
  };
}
