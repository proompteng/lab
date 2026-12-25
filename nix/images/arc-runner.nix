{
  pkgs,
  lib,
  ciToolchain,
}:

let
  imageRoot = pkgs.buildEnv {
    name = "lab-arc-runner-root";
    paths = [
      ciToolchain
      pkgs.bash
      pkgs.cacert
      pkgs.coreutils
      pkgs.findutils
      pkgs.gawk
    ];
    pathsToLink = [ "/bin" ];
    ignoreCollisions = true;
  };
in
pkgs.dockerTools.buildLayeredImageWithNixDb {
  name = "registry.ide-newton.ts.net/lab/arc-runner";
  tag = "nix";
  contents = [ imageRoot ];
  uid = 1001;
  gid = 1001;
  created = "1970-01-01T00:00:01Z";
  extraCommands = ''
    mkdir -p \
      etc/nix \
      home/runner/.cache \
      nix/ci-toolchain \
      nix/store \
      nix/var/log/nix/drvs \
      nix/var/nix/db \
      nix/var/nix/gcroots/per-user/runner \
      nix/var/nix/profiles/per-user/runner \
      nix/var/nix/temproots \
      nix/var/nix/userpool \
      tmp \
      var/tmp
    ln -s ${imageRoot}/bin nix/ci-toolchain/bin
    ln -s ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt nix/ci-toolchain/ca-bundle.crt
    cat > etc/nix/nix.conf <<'EOF'
    experimental-features = nix-command flakes
    fallback = true
    build-users-group =
    EOF
    chmod 0755 nix nix/ci-toolchain nix/store nix/var nix/var/log nix/var/log/nix nix/var/log/nix/drvs
    chmod -R u+rwX,go+rX nix/var/nix
    chmod 1777 tmp var/tmp
  '';
  fakeRootCommands = ''
    chown 1001:1001 ./nix ./nix/ci-toolchain ./nix/store ./nix/var ./nix/var/log ./nix/var/log/nix ./nix/var/log/nix/drvs ./home ./home/runner ./home/runner/.cache
    chown -R 1001:1001 ./nix/var/nix
  '';
  config = {
    Cmd = [ "/bin/bash" ];
    Env = [
      "PATH=/nix/ci-toolchain/bin:/bin"
      "HOME=/home/runner"
      "USER=runner"
      "LAB_ARC_RUNNER_TOOLCHAIN=1"
      "NIX_PAGER=cat"
      "SSL_CERT_FILE=/nix/ci-toolchain/ca-bundle.crt"
      "NIX_SSL_CERT_FILE=/nix/ci-toolchain/ca-bundle.crt"
    ];
    Labels = {
      "org.opencontainers.image.title" = "lab-arc-runner";
      "org.opencontainers.image.description" = "Lab Nix CI toolchain seed image for GitHub Actions ARC runners";
      "org.opencontainers.image.source" = "https://github.com/proompteng/lab";
      "proompteng.ai/nix-package-attr" = "arc-runner-image";
    };
    User = "1001:1001";
    WorkingDir = "/home/runner";
  };
}
