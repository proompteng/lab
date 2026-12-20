# syntax=docker/dockerfile:1.7
# Built from a Turbo-pruned context:
# `bunx turbo prune --scope=@proompteng/anypi --docker --out-dir <dir>`
ARG BUN_VERSION=1.4.2
ARG BUN_BASE_IMAGE=mirror.gcr.io/oven/bun
ARG NODE_VERSION=24.11.1
ARG UV_VERSION=0.11.14
ARG GH_VERSION=2.94.0
ARG HELM_VERSION=3.18.6
ARG KUSTOMIZE_VERSION=5.8.1
ARG MISE_VERSION=2026.6.11
ARG LAB_GIT_SHA=dev

FROM node:${NODE_VERSION}-bookworm-slim AS node-runtime

FROM ${BUN_BASE_IMAGE}:${BUN_VERSION}-slim AS deps
WORKDIR /app
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
COPY json/ .
COPY tsconfig.base.json ./
RUN --mount=type=cache,target=/root/.cache/bun \
  bun install --omit=dev --ignore-scripts --filter @proompteng/anypi

FROM ${BUN_BASE_IMAGE}:${BUN_VERSION}-slim AS runner
ARG LAB_GIT_SHA
ARG UV_VERSION
ARG GH_VERSION
ARG HELM_VERSION
ARG KUSTOMIZE_VERSION
ARG MISE_VERSION
ENV NODE_ENV=production \
  WORKSPACE=/workspace \
  WORKTREE=/workspace/lab \
  GIT_TERMINAL_PROMPT=0 \
  BUN_INSTALL=/usr/local \
  MISE_DATA_DIR=/usr/local/share/mise \
  MISE_CACHE_DIR=/usr/local/share/mise/cache \
  MISE_CONFIG_DIR=/usr/local/etc/mise \
  MISE_YES=1 \
  ANYPI_WORKSPACE=/workspace \
  ANYPI_WORKTREE=/workspace/lab \
  ANYPI_AGENT_DIR=/workspace/.anypi

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

RUN --mount=type=cache,sharing=locked,target=/var/cache/apt \
  --mount=type=cache,sharing=locked,target=/var/lib/apt/lists \
  set -eux; \
  apt-get update -o Acquire::Retries=3 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20; \
  apt-get install -y -V --no-install-recommends \
    bash \
    build-essential \
    ca-certificates \
    curl \
    git \
    jq \
    openssh-client \
    python3 \
    python3-pip \
    ripgrep; \
  rm -rf /var/lib/apt/lists/*

ENV ORX_TELEMETRY_ENV=disabled OPENRESEARCH_CLI_DISABLE_UPDATE=1
RUN --mount=type=bind,source=openresearch.json,target=/tmp/openresearch.json \
  set -eu; \
  arch="$(uname -m)"; \
  version="$(jq -er .version /tmp/openresearch.json)"; \
  sha="$(jq -er --arg arch "$arch" '.sha256[$arch]' /tmp/openresearch.json)"; \
  archive="openresearch-cli-${arch}-unknown-linux-musl"; \
  curl -fsSL --retry 3 "https://github.com/alphaXiv/OpenResearch/releases/download/v${version}/${archive}.tar.gz" -o /tmp/orx.tgz; \
  echo "$sha  /tmp/orx.tgz" | sha256sum -c -; \
  tar -xzf /tmp/orx.tgz -C /tmp "$archive/orx" "$archive/LICENSE"; \
  install -Dm755 "/tmp/$archive/orx" /usr/local/bin/orx; \
  install -Dm644 "/tmp/$archive/LICENSE" /usr/local/share/licenses/openresearch/LICENSE; \
  rm -rf /tmp/orx.tgz "/tmp/$archive"; \
  test "$(orx --version)" = "orx $version"; \
  orx skill orx-lit-review | grep -q '^name: orx-lit-review$'

RUN python3 -m pip install --break-system-packages --no-cache-dir "uv==${UV_VERSION}"

RUN set -eux; \
  arch="$(dpkg --print-architecture)"; \
  case "${arch}" in \
    amd64) tool_arch=amd64; mise_arch=x64 ;; \
    arm64) tool_arch=arm64; mise_arch=arm64 ;; \
    *) echo "unsupported architecture: ${arch}" >&2; exit 1 ;; \
  esac; \
  curl -fsSL "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-${mise_arch}" -o /usr/local/bin/mise; \
  chmod +x /usr/local/bin/mise; \
  curl -fsSL "https://get.helm.sh/helm-v${HELM_VERSION}-linux-${tool_arch}.tar.gz" -o /tmp/helm.tar.gz; \
  tar -xzf /tmp/helm.tar.gz -C /tmp; \
  install -D "/tmp/linux-${tool_arch}/helm" /opt/helm/bin/helm; \
  ln -s /opt/helm/bin/helm /usr/local/bin/helm; \
  mise link "helm@${HELM_VERSION}" /opt/helm; \
  curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${tool_arch}.tar.gz" -o /tmp/gh.tar.gz; \
  tar -xzf /tmp/gh.tar.gz -C /tmp; \
  mv "/tmp/gh_${GH_VERSION}_linux_${tool_arch}/bin/gh" /usr/local/bin/gh; \
  curl -fsSL \
    "https://github.com/kubernetes-sigs/kustomize/releases/download/kustomize/v${KUSTOMIZE_VERSION}/kustomize_v${KUSTOMIZE_VERSION}_linux_${tool_arch}.tar.gz" \
    -o /tmp/kustomize.tar.gz; \
  tar -xzf /tmp/kustomize.tar.gz -C /usr/local/bin kustomize; \
  rm -rf /tmp/gh.tar.gz /tmp/helm.tar.gz /tmp/kustomize.tar.gz "/tmp/gh_${GH_VERSION}_linux_${tool_arch}" "/tmp/linux-${tool_arch}"; \
  mise --version; \
  gh --version; \
  gh pr checks --help | grep -- '--json'; \
  rg --version; \
  helm version --short; \
  kustomize version; \
  test "$(MISE_OFFLINE=1 mise exec helm@3 -- helm version --short)" = "$(helm version --short)"

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/package.json ./package.json
COPY --from=deps /app/tsconfig.base.json ./tsconfig.base.json
COPY full/services/anypi ./services/anypi
COPY full/packages/agent-contracts ./packages/agent-contracts
COPY --from=deps /app/services/anypi/node_modules ./services/anypi/node_modules

RUN mkdir -p /workspace /app/services/anypi \
  && printf '%s\n' '#!/bin/sh' 'exec bun /app/services/anypi/src/main.ts "$@"' > /usr/local/bin/anypi-runner \
  && chmod +x /usr/local/bin/anypi-runner \
  && cd /app/services/anypi \
  && bun -e "await import('./src/pi-session.ts')" \
  && test -x /usr/local/bin/anypi-runner \
  && printf '%s\n' "${LAB_GIT_SHA}" > /app/services/anypi/build-sha.txt

WORKDIR /workspace
CMD ["bash"]
