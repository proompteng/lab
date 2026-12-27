# syntax=mirror.gcr.io/docker/dockerfile:1.20
FROM mirror.gcr.io/ubuntu:24.04
SHELL ["/bin/bash", "-euxo", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive container=kata
RUN apt-get update && apt-get install --yes --no-install-recommends \
    systemd systemd-sysv dbus-user-session openssh-server sudo locales \
    ca-certificates curl git git-lfs jq rsync xz-utils unzip bzip2 \
    build-essential pkg-config libssl-dev protobuf-compiler python3-venv \
    bubblewrap iproute2 iptables iputils-ping dnsutils util-linux \
    docker.io docker-buildx docker-compose-v2 nix-bin nix-setup-systemd && \
    rm -rf /var/lib/apt/lists/* && \
    if id ubuntu >/dev/null 2>&1; then userdel -r ubuntu; fi && \
    groupadd --gid 1000 codex && \
    useradd --uid 1000 --gid 1000 --groups sudo,docker,nix-users --create-home --shell /bin/bash codex && \
    printf 'codex ALL=(ALL) NOPASSWD:ALL\n' > /etc/sudoers.d/codex && \
    chmod 0440 /etc/sudoers.d/codex && \
    locale-gen en_US.UTF-8
COPY flake.nix flake.lock /opt/lab-toolchain/
COPY nix /opt/lab-toolchain/nix
RUN --mount=type=secret,id=nix-config,required=true \
    NIX_CONFIG="$(cat /run/secrets/nix-config)" && export NIX_CONFIG && \
    mkdir -p /etc/nix /opt/devbox && \
    printf 'experimental-features = nix-command flakes\nsandbox = false\ntrusted-users = root codex\n' > /etc/nix/nix.conf && \
    nix show-config 2>/dev/null | sed -n '/^substituters =/p; /^require-sigs =/p' && \
    NIX_REMOTE=local nix build --no-link --print-out-paths /opt/lab-toolchain#ciToolchain > /opt/devbox/toolchain-path && \
    ln -s "$(cat /opt/devbox/toolchain-path)" /opt/devbox/toolchain
ENV PATH=/opt/devbox/toolchain/bin:/home/codex/.local/bin:/opt/devbox/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENV RUSTUP_HOME=/opt/devbox/rustup CARGO_HOME=/opt/devbox/cargo
ARG RUST_VERSION=1.90.0
RUN case "$(dpkg --print-architecture)" in amd64) rust_arch=x86_64 ;; arm64) rust_arch=aarch64 ;; *) exit 1 ;; esac && \
    curl --fail --location --retry 3 "https://static.rust-lang.org/rustup/archive/1.28.2/${rust_arch}-unknown-linux-gnu/rustup-init" -o /tmp/rustup-init && \
    curl --fail --location --retry 3 "https://static.rust-lang.org/rustup/archive/1.28.2/${rust_arch}-unknown-linux-gnu/rustup-init.sha256" -o /tmp/rustup-init.sha256 && \
    cd /tmp && sha256sum --check rustup-init.sha256 && chmod +x rustup-init && \
    ./rustup-init -y --no-modify-path --profile minimal --default-toolchain "${RUST_VERSION}" --component rustfmt,clippy && \
    rm /tmp/rustup-init /tmp/rustup-init.sha256
COPY --exclude=services/devbox . /opt/lab-seed
COPY --chmod=0755 services/devbox/install-deps.sh /usr/local/bin/devbox-install-deps
WORKDIR /opt/lab-seed
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/devbox/playwright
RUN --mount=type=secret,id=nix-config,required=true \
    NIX_CONFIG="$(cat /run/secrets/nix-config)" && export NIX_CONFIG && \
    devbox-install-deps && \
    bunx --no-install playwright install --with-deps chromium && \
    NIX_REMOTE=local nix develop /opt/lab-toolchain --command toolchain-doctor && \
    NIX_REMOTE=local nix-store --dump-db > /opt/devbox/nix-registration && \
    rm -rf /root/.bun/install/cache /root/.npm /var/lib/apt/lists/*
ARG CODEX_VERSION=0.179.0
ARG CODEX_INSTALLER_SHA256=a1b306ce2341477eb7d1394055936020e2e1e2889ef02381b2265b57b37b991d
RUN curl --fail --location --retry 3 "https://github.com/openai/codex/releases/download/rust-v${CODEX_VERSION}/install.sh" -o /tmp/codex-install.sh && \
    printf '%s  %s\n' "${CODEX_INSTALLER_SHA256}" /tmp/codex-install.sh | sha256sum -c - && \
    runuser -u codex -- env CODEX_NON_INTERACTIVE=1 sh /tmp/codex-install.sh --release "${CODEX_VERSION}" && \
    rm /tmp/codex-install.sh
COPY services/devbox /opt/lab-seed/services/devbox
RUN runuser -u codex -- env HOME=/home/codex python3 services/devbox/workstation/install.py && \
    check_home="$(mktemp -d)" && \
    cp -a /home/codex/.codex/{config.toml,skills} "$check_home/" && \
    chown codex:codex "$check_home" && \
    runuser -u codex -- env HOME="$check_home" CODEX_HOME="$check_home" PATH="$PATH" /home/codex/.local/bin/pstack-doctor && \
    rm -r "$check_home"
COPY --chmod=0755 services/devbox/boot.sh /usr/local/bin/devbox-boot
COPY --chmod=0755 services/devbox/seed-home.sh /usr/local/bin/devbox-seed-home
COPY --chmod=0755 services/devbox/seed-nix.sh /usr/local/bin/devbox-seed-nix
COPY services/devbox/prepare.sh /usr/local/sbin/devbox-prepare
COPY services/devbox/verify.sh /usr/local/bin/devbox-verify
COPY services/devbox/profile.sh /etc/profile.d/devbox.sh
COPY services/devbox/health.py /usr/local/lib/devbox-health.py
COPY services/devbox/devbox-health.service /etc/systemd/system/devbox-health.service
COPY services/devbox/devbox-prepare.service /etc/systemd/system/devbox-prepare.service
RUN chmod 0755 /usr/local/sbin/devbox-prepare /usr/local/bin/devbox-verify && \
    sed -e '/^export /!d' -e 's/^export //' -e 's|\$HOME|/home/codex|g' /etc/profile.d/devbox.sh > /etc/environment && \
    mkdir -p /etc/ssh/sshd_config.d /etc/systemd/system/nix-daemon.service.d /var/lib/systemd/linger && \
    printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nAllowUsers codex\n' > /etc/ssh/sshd_config.d/devbox.conf && \
    printf '[Service]\nExecStart=\nExecStart=/opt/devbox/toolchain/bin/nix-daemon --daemon\n' > /etc/systemd/system/nix-daemon.service.d/devbox.conf && \
    touch /var/lib/systemd/linger/codex && \
    systemctl enable ssh docker nix-daemon.socket devbox-prepare devbox-health && \
    systemctl mask systemd-resolved.service systemd-networkd.service systemd-networkd-wait-online.service && \
    rm -f /etc/ssh/ssh_host_* /etc/machine-id && touch /etc/machine-id
ARG SOURCE_REVISION
RUN test -n "${SOURCE_REVISION}" && printf '%s\n' "${SOURCE_REVISION}" > /opt/devbox/source-revision
ENV CARGO_HOME=/home/codex/.cargo HOME=/home/codex
STOPSIGNAL SIGRTMIN+3
ENTRYPOINT ["/usr/local/bin/devbox-boot"]
