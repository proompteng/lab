{
  pkgs,
  lib,
  nodejs,
  bun,
  go,
  helm,
  kustomize,
  kubeconform,
  shellcheck,
  yq,
}:

let
  tools = [
    (import ./openresearch-cli.nix { inherit pkgs; })
    nodejs
    bun
    go
    helm
    kustomize
    kubeconform
    shellcheck
    pkgs.jq
    yq
  ];

  toolchain = pkgs.buildEnv {
    name = "hermes-lab-toolchain";
    paths = tools;
    pathsToLink = [ "/bin" ];
  };

  exaWheel = pkgs.fetchurl {
    url = "https://files.pythonhosted.org/packages/d6/cf/6164cba916906fd0adfdcb42591a2d12a5fc187c5641a2d97ab97b88798a/exa_py-2.26.0-py3-none-any.whl";
    sha256 = "010f9774642debce0b95ef6a69f4e9a36c3e9160f024f9f3d43ac6d0c98ee58f";
  };

  pythonDependencies =
    pkgs.runCommand "hermes-python-dependencies"
      {
        nativeBuildInputs = [ pkgs.unzip ];
      }
      ''
        mkdir -p "$out/python"
        unzip -q ${exaWheel} -d "$out/python"
      '';
in
pkgs.dockerTools.buildLayeredImage {
  name = "registry.ide-newton.ts.net/lab/hermes-toolchain";
  tag = "nix";
  created = "1970-01-01T00:00:01Z";
  maxLayers = 32;
  contents = [
    toolchain
    pythonDependencies
    pkgs.cacert
  ];
  config = {
    Cmd = [
      "node"
      "--version"
    ];
    Env = [
      "PATH=${lib.makeBinPath tools}"
      "SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
    ];
    Labels = {
      "org.opencontainers.image.title" = "hermes-lab-toolchain";
      "org.opencontainers.image.description" =
        "Curated Lab development and validation toolchain for Hermes";
      "org.opencontainers.image.source" = "https://github.com/proompteng/lab";
      "proompteng.ai/toolchain.bun" = lib.getVersion bun;
      "proompteng.ai/toolchain.go" = lib.getVersion go;
      "proompteng.ai/toolchain.helm" = lib.getVersion helm;
      "proompteng.ai/toolchain.jq" = lib.getVersion pkgs.jq;
      "proompteng.ai/toolchain.kubeconform" = lib.getVersion kubeconform;
      "proompteng.ai/toolchain.kustomize" = lib.getVersion kustomize;
      "proompteng.ai/toolchain.node" = lib.getVersion nodejs;
      "proompteng.ai/toolchain.shellcheck" = lib.getVersion shellcheck;
      "proompteng.ai/toolchain.yq" = lib.getVersion yq;
      "proompteng.ai/toolchain.exa-py" = "2.26.0";
    };
    User = "10000:10000";
  };
}
