# syntax=docker/dockerfile:1.7
# Multi-arch CloudNativePG ImageVolume extension image for percona/pg_oidc_validator.
# Compiled against the exact CNPG PostgreSQL 18.7 Debian Trixie operand image so ABI and
# base libraries match 1:1 on both linux/amd64 and linux/arm64.

ARG PG_BASE_IMAGE=ghcr.io/cloudnative-pg/postgresql:18.7-system-trixie@sha256:13f5dc1b42c5d96233724be976740df031136ca013f98a56a2877a62b362b453
ARG VALIDATOR_REPO=https://github.com/percona/pg_oidc_validator.git
ARG VALIDATOR_COMMIT=ba9c4cb2dc9bd2e9779c7a33f7a30c9bb8c97862

FROM ${PG_BASE_IMAGE} AS base-snapshot
USER root
# Record every shared library soname already present in the unmodified operand image.
RUN ldconfig -p | awk '{print $1}' | sort -u > /tmp/base-libs.txt

FROM ${PG_BASE_IMAGE} AS builder
ARG VALIDATOR_REPO
ARG VALIDATOR_COMMIT
USER root

RUN set -eux; \
    apt-mark hold locales locales-all || true; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      git \
      libcurl4-openssl-dev \
      patchelf \
      postgresql-server-dev-18; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

WORKDIR /src
RUN set -eux; \
    git init pg_oidc_validator; \
    cd pg_oidc_validator; \
    git remote add origin "${VALIDATOR_REPO}"; \
    git fetch --depth 1 origin "${VALIDATOR_COMMIT}"; \
    git checkout --detach FETCH_HEAD; \
    git submodule update --init --depth 1

WORKDIR /src/pg_oidc_validator
RUN set -eux; \
    make USE_PGXS=1 -j"$(nproc)"; \
    mkdir -p /out/lib; \
    cp pg_oidc_validator.so /out/lib/pg_oidc_validator.so; \
    patchelf --force-rpath --set-rpath '$ORIGIN' /out/lib/pg_oidc_validator.so

COPY --from=base-snapshot /tmp/base-libs.txt /tmp/base-libs.txt

# Copy only shared library dependencies of pg_oidc_validator.so (transitively) that are
# absent from the unmodified CNPG operand image, and set RUNPATH=$ORIGIN so they resolve
# directly inside /extensions/pg-oidc-validator/lib without touching global LD_LIBRARY_PATH.
RUN set -eux; \
    python3 - <<'PY'
import os, shutil, subprocess

base_libs = set(open('/tmp/base-libs.txt').read().splitlines())
out_dir = '/out/lib'
seen = set()
queue = [os.path.join(out_dir, 'pg_oidc_validator.so')]

def ldd_deps(binary):
    out = subprocess.check_output(['ldd', binary], text=True)
    deps = []
    for line in out.splitlines():
        line = line.strip()
        if '=>' not in line:
            continue
        soname, rest = [x.strip() for x in line.split('=>', 1)]
        target = rest.split()[0]
        if target == 'not':
            raise RuntimeError(f'Missing dependency {soname} in {binary}')
        deps.append((soname, target))
    return deps

while queue:
    cur = queue.pop(0)
    for soname, target in ldd_deps(cur):
        if soname in base_libs or soname in seen:
            continue
        seen.add(soname)
        dest = os.path.join(out_dir, soname)
        shutil.copy2(os.path.realpath(target), dest)
        subprocess.check_call(['patchelf', '--force-rpath', '--set-rpath', '$ORIGIN', dest])
        queue.append(dest)

print('Bundled runtime libraries:', sorted(seen))
PY
RUN chmod 0755 /out/lib && chmod 0644 /out/lib/*

# Self-test on the UNMODIFIED CNPG operand image: verify zero unresolved symbols,
# real PostgreSQL 18.7 startup with CNPG-style dynamic_library_path, OAuth pg_hba/pg_ident,
# and dynamic loading of pg_oidc_validator + pg_oidc_validator.authn_field GUC.
FROM ${PG_BASE_IMAGE} AS verify
COPY --from=builder /out/lib /extensions/pg-oidc-validator/lib

RUN set -eux; \
    echo "=== ldd check on unmodified operand ==="; \
    ldd /extensions/pg-oidc-validator/lib/pg_oidc_validator.so; \
    ! ldd /extensions/pg-oidc-validator/lib/pg_oidc_validator.so | grep -q 'not found'; \
    mkdir -p /tmp/pgtest && chmod 0700 /tmp/pgtest; \
    /usr/lib/postgresql/18/bin/initdb -D /tmp/pgtest --auth=trust --no-sync >/dev/null; \
    { \
      echo "dynamic_library_path = '/extensions/pg-oidc-validator/lib:\$libdir'"; \
      echo "oauth_validator_libraries = 'pg_oidc_validator'"; \
      echo "pg_oidc_validator.authn_field = 'email'"; \
      echo "listen_addresses = ''"; \
      echo "unix_socket_directories = '/tmp/pgtest'"; \
    } >> /tmp/pgtest/postgresql.conf; \
    { \
      echo 'local all all trust'; \
      echo 'hostssl all greg 0.0.0.0/0 oauth issuer="https://auth.proompteng.ai/realms/platform" scope="openid email" validator="pg_oidc_validator" map="keycloak"'; \
      echo 'hostssl all greg ::/0 oauth issuer="https://auth.proompteng.ai/realms/platform" scope="openid email" validator="pg_oidc_validator" map="keycloak"'; \
    } > /tmp/pgtest/pg_hba.conf; \
    echo 'keycloak greg@proompteng.ai greg' > /tmp/pgtest/pg_ident.conf; \
    /usr/lib/postgresql/18/bin/pg_ctl -D /tmp/pgtest -l /tmp/pgtest/pg.log start; \
    /usr/lib/postgresql/18/bin/psql -h /tmp/pgtest -d postgres -v ON_ERROR_STOP=1 -c "LOAD 'pg_oidc_validator'; SHOW pg_oidc_validator.authn_field; SELECT error FROM pg_hba_file_rules WHERE error IS NOT NULL; SELECT error FROM pg_ident_file_mappings WHERE error IS NOT NULL;"; \
    hba_err=$(/usr/lib/postgresql/18/bin/psql -h /tmp/pgtest -d postgres -Atc "SELECT count(*) FROM pg_hba_file_rules WHERE error IS NOT NULL"); \
    ident_err=$(/usr/lib/postgresql/18/bin/psql -h /tmp/pgtest -d postgres -Atc "SELECT count(*) FROM pg_ident_file_mappings WHERE error IS NOT NULL"); \
    authn=$(/usr/lib/postgresql/18/bin/psql -h /tmp/pgtest -d postgres -Atc "LOAD 'pg_oidc_validator'; SHOW pg_oidc_validator.authn_field;" | tail -n 1); \
    /usr/lib/postgresql/18/bin/pg_ctl -D /tmp/pgtest stop; \
    test "${hba_err}" = "0"; \
    test "${ident_err}" = "0"; \
    test "${authn}" = "email"; \
    echo "verified" > /tmp/verified.ok

FROM scratch
LABEL org.opencontainers.image.title="pg-oidc-validator" \
      org.opencontainers.image.description="CloudNativePG ImageVolume extension for percona/pg_oidc_validator 1.1.0 (PostgreSQL 18.7 Debian Trixie)" \
      org.opencontainers.image.source="https://github.com/proompteng/lab" \
      org.opencontainers.image.version="1.1.0-pg18.7-trixie"
COPY --from=verify /extensions/pg-oidc-validator/lib /lib
