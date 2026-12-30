# Passwordless PostgreSQL 18 OAuth (`psql` & `pgAdmin`)

Status: Current production authority.

All 18 production CloudNativePG (CNPG) PostgreSQL 18 clusters on `galactic` authenticate human operator access (`greg`) exclusively via **PostgreSQL 18 OAuth 2.0 (`OAUTHBEARER`)** backed by the Keycloak `platform` realm (`https://auth.proompteng.ai/realms/platform`), with zero static database passwords and `sslmode=verify-full` TLS everywhere.

## Architecture

```text
Local Mac (Tailscale)                         In-Cluster Browser
psql 19+ (~/.pg_service.conf)                 https://pgadmin.k8s.proompteng.ai (pgAdmin 9.20 / libpq 19)
  │                                             │
  ├─ 1. RFC 8628 Device Flow                    ├─ 1. OIDC login via Keycloak platform (client: pgadmin)
  │     (client: postgres-cli)                  │     → session holds Keycloak access token (scope: openid email profile)
  │     → clickable ?code=XXXX-XXXX link        │
  │                                             │
  └─ 2. TLS verify-full + SASL OAUTHBEARER ─────┴─ 2. AuthMethod: oauth_direct (TLS verify-full + SASL OAUTHBEARER)
                      │
                      ▼
        CNPG PostgreSQL 18.7 Primary (all 18 clusters)
          • ImageVolume extension: pg-oidc-validator (percona/pg_oidc_validator 1.1.0)
          • pg_hba: hostssl all greg (0.0.0.0/0, ::/0) oauth issuer=... scope="openid email" validator="pg_oidc_validator" map="keycloak"
          • pg_hba: hostnossl all greg all reject
          • pg_ident: keycloak greg@proompteng.ai greg
          • managed role: greg (disablePassword: true, superuser: false, inRoles: [<owner>, pg_read_all_data, pg_read_all_stats])
                      │
                      ▼
        Keycloak platform JWKS (https://auth.proompteng.ai/realms/platform/protocol/openid-connect/certs)
```

### Key Components & GitOps Sources

| Component | Source Path | Role |
|---|---|---|
| OIDC validator OCI extension | `scripts/cnpg/pg-oidc-validator/` | Multi-arch (`linux/amd64`, `linux/arm64`) CNPG `ImageVolume` bundling `percona/pg_oidc_validator` `1.1.0` + `libcurl4t64` transitive `.so`s (`$ORIGIN` RPATH) |
| Keycloak `platform` clients | `argocd/applications/keycloak/platform/realm.json`, `bootstrap.py` | Confidential client `pgadmin` (Authorization Code) and public client `postgres-cli` (RFC 8628 Device Flow, `standardFlowEnabled: false`) |
| Keycloak login/device/consent theme | `argocd/applications/keycloak/proompteng/theme/login/` | `proompteng` theme including GitHub-style segmented device code (`login-oauth2-device-verify-user-code.ftl` + `deviceCode.js`), OAuth consent (`login-oauth-grant.ftl`), and confirmation (`info.ftl`) |
| `pgAdmin 9.20` | `argocd/applications/pgadmin/` | Ships `libpq 19.0`, dynamically discovers all CNPG `Cluster` CRDs (`pgadmin-rbac.yaml`, read-only on `postgresql.cnpg.io/clusters`, zero `Secret` read RBAC), configures `oauth_direct` + `verify-full` |
| Public CA bundle sync | `argocd/applications/pgadmin/cnpg-ca-sync.yaml` | Isolated ServiceAccount Job + 6h CronJob extracting only public `ca.crt` keys + OS root CAs into `ConfigMap/pgadmin/cnpg-ca-bundle` (zero private keys) |
| Workstation bootstrap & wrapper | `scripts/cnpg/setup-local-psql.sh`, `scripts/cnpg/psql-oauth` | Exports `~/.config/pg/cnpg-ca-bundle.crt`, generates `~/.pg_service.conf`, and installs `~/.local/bin/psql` for clickable `?code=XXXX-XXXX` terminal links |

### Security Invariants

- **Zero DB passwords for human operators:** Role `greg` is reconciled with `disablePassword: true` and `superuser: false`. Password attempts fail and non-TLS connections are rejected by `hostnossl all greg all reject`.
- **Least privilege in `pgadmin`:** The `pgadmin` ServiceAccount has **no** `Secret` read RBAC (`kubectl auth can-i get secrets --as=system:serviceaccount:pgadmin:pgadmin -A` → `no`). `pgAdmin` stores zero `*pgpass*` files, disables the pgAdmin master password prompt (`MASTER_PASSWORD_REQUIRED = False`), and authenticates connections directly with each logged-in user's Keycloak OAuth2 access token (`oauth_direct`).
- **Verified TLS everywhere:** Both `pgAdmin` (`sslrootcert=system` + `SSL_CERT_FILE=/etc/pgadmin/ca/ca-bundle.crt`) and local `psql` (`sslrootcert=~/.config/pg/cnpg-ca-bundle.crt`) enforce `sslmode=verify-full`.
- **NetworkPolicy compatibility over Tailscale:** `atuin`, `bayn`, and `buzz` restrict TCP `5432` ingress. Their admin DB policies explicitly allow `pgadmin`, the in-cluster Tailscale subnet router, host-level subnet router SNAT addresses (`10.244.{0,3,4,5}.0/31`, `10.100.0.{11,12}/32`), and Tailscale CGNAT (`100.64.0.0/10`) because `kube-router` evaluates `filter/FORWARD` before `nat/POSTROUTING` masquerades packets targeting a DB pod running on the subnet router node itself (`turin`).

---

## Workstation Setup (Local `psql` over Tailscale)

### Prerequisites

1. **Tailscale connected** to the `ide-newton.ts.net` tailnet with cluster subnet routes (`10.96.0.0/12`, `10.244.0.0/16`) accepted.
2. **PostgreSQL 18+ `libpq` / `psql`** (required for native SASL `OAUTHBEARER` + RFC 8628 Device Flow):
   ```bash
   brew install libpq
   echo 'export PATH="$HOME/.local/bin:/opt/homebrew/opt/libpq/bin:$PATH"' >> ~/.zshrc
   ```
3. **`kubectl` context `galactic-tailscale`** (used once to pull the public CNPG CA bundle and discover CNPG services).

### Bootstrap in One Command

From the repository root:

```bash
./scripts/cnpg/setup-local-psql.sh
```

This script:
1. Exports all public CNPG cluster CA certificates from `ConfigMap/pgadmin/cnpg-ca-bundle` to `~/.config/pg/cnpg-ca-bundle.crt` (`0644`, refusing to write if any private key is ever present).
2. Discovers every `Cluster` (`postgresql.cnpg.io`) and writes `~/.pg_service.conf` (`0600`) with `sslmode=verify-full`, `oauth_issuer`, `oauth_client_id=postgres-cli`, and `oauth_scope=openid email`.
3. Installs `scripts/cnpg/psql-oauth` to `~/.local/bin/psql` so `libpq`'s Device Flow prompt becomes a single clickable URL with `?code=XXXX-XXXX` that prefills Keycloak's segmented code boxes.

*(Re-run `./scripts/cnpg/setup-local-psql.sh` whenever a new CNPG cluster is added or a cluster CA rotates.)*

---

## Connecting

### CLI (`psql`)

```bash
psql service=bayn
```

Your terminal prints a clickable link with the device code embedded:

```text
Authorize in browser: https://auth.proompteng.ai/realms/platform/device?code=NZTU-WSTA  (code: NZTU-WSTA)
```

1. Cmd+click the URL.
2. The `Device Login` page opens with all 8 segmented boxes prefilled — verify the code matches your terminal and press **Enter** (or click **Submit**).
3. Sign in with your Keycloak passkey (`greg@proompteng.ai`) if not already authenticated, then click **Allow** on the `Authorize PostgreSQL CLI` consent screen.
4. `psql` connects immediately over verified TLS as `greg`.

#### All 18 Configured Services

| Service | Namespace / CNPG Cluster | Default Database |
|---|---|---|
| `agents` | `agents/agents-db-next` | `agents` |
| `hindsight` | `agents/agents-hindsight-db` | `hindsight` |
| `app` | `app/app-db` | `app` |
| `attic` | `attic/attic-db` | `attic` |
| `atuin` | `atuin/atuin-db` | `atuin` |
| `bayn` | `bayn/bayn-db` | `bayn` |
| `bilig` | `bilig/bilig-db` | `bilig` |
| `buzz` | `buzz/buzz-db` | `buzz` |
| `coder` | `coder/coder-cluster` | `coder` |
| `forgejo` | `forgejo/forgejo-db` | `forgejo` |
| `glitchtip` | `glitchtip/glitchtip-pg` | `glitchtip` |
| `jangar` | `jangar/jangar-db` | `jangar` |
| `keycloak` | `keycloak/keycloak-db` | `keycloak` |
| `ofz` | `ofz/ofz-db` | `spicedb` (also `ofz_control`, `tengri_control`) |
| `paperless` | `paperless/paperless-db` | `paperless` |
| `penpot` | `penpot/penpot-db` | `penpot` |
| `spire` | `spire-server/spire-db` | `spire` |
| `synthesis` | `synthesis/synthesis-db` | `synthesis` |

Connect to an alternate database on a multi-DB cluster:

```bash
psql "service=ofz dbname=ofz_control"
psql "service=ofz dbname=tengri_control"
```

### Web UI (`pgAdmin 9.20`)

1. Open https://pgadmin.k8s.proompteng.ai (or https://pgadmin.ide-newton.ts.net).
2. Click **Login with proompteng** and sign in as `greg@proompteng.ai`.
3. Expand **CNPG** in the browser tree — all 18 clusters are pre-registered under your OAuth2 user with `OAuth: pgAdmin login token` (`oauth_direct`) and `verify-full` TLS. Click any server to connect without a database password prompt.

---

## Onboarding a New CNPG Cluster

1. **Add OAuth extension, parameters, HBA/ident, and passwordless role** to the new `Cluster` manifest (using the pinned digest from `scripts/cnpg/pg-oidc-validator/`):

   ```yaml
   spec:
     postgresql:
       parameters:
         oauth_validator_libraries: pg_oidc_validator
         pg_oidc_validator.authn_field: email
       extensions:
         - name: pg-oidc-validator
           image:
             reference: registry.ide-newton.ts.net/lab/pg-oidc-validator:1.1.0-pg18.7-trixie@sha256:f7f405ed0e93c647480241956ad44f5aab77c2d596b6867ae1355690b99a8883
       pg_hba:
         - hostssl all greg 0.0.0.0/0 oauth issuer="https://auth.proompteng.ai/realms/platform" scope="openid email" validator="pg_oidc_validator" map="keycloak"
         - hostssl all greg ::/0 oauth issuer="https://auth.proompteng.ai/realms/platform" scope="openid email" validator="pg_oidc_validator" map="keycloak"
         - hostnossl all greg all reject
       pg_ident:
         - keycloak greg@proompteng.ai greg
     managed:
       roles:
         - name: greg
           ensure: present
           login: true
           superuser: false
           createdb: false
           createrole: false
           inherit: true
           disablePassword: true
           inRoles:
             - <app-owner-role>
             - pg_read_all_data
             - pg_read_all_stats
   ```

2. **If the namespace enforces ingress `NetworkPolicy` on the DB pods**, allow TCP `5432` from `pgadmin`, the Tailscale subnet router, `100.64.0.0/10`, `10.244.{0,3,4,5}.0/31`, and `10.100.0.{11,12}/32` (see `argocd/applications/bayn/pg-access-networkpolicy.yaml`).
3. **Ensure the cluster can egress TCP `443` to `auth.proompteng.ai`** so `pg_oidc_validator.so` can fetch OIDC discovery and JWKS.
4. **Refresh clients after Argo/Kargo syncs:**
   - `pgAdmin` picks up the new cluster automatically on pod restart and its CA bundle refreshes every 6h via `CronJob/pgadmin/cnpg-ca-sync` (or run `kubectl --context galactic-tailscale -n pgadmin create job --from=cronjob/cnpg-ca-sync cnpg-ca-sync-manual`).
   - Run `./scripts/cnpg/setup-local-psql.sh` locally to add the new entry to `~/.pg_service.conf` and refresh `~/.config/pg/cnpg-ca-bundle.crt`.

---

## Rebuilding `pg-oidc-validator` on PostgreSQL Upgrades

CNPG `ImageVolume` extensions compile against the target PostgreSQL major version ABI (`PG_MODULE_MAGIC_EXT`). When bumping the CNPG PostgreSQL image:

```bash
./scripts/cnpg/pg-oidc-validator/build-push.sh
```

The Dockerfile self-tests `ldd`, `LOAD 'pg_oidc_validator'`, `SHOW pg_oidc_validator.authn_field`, `pg_hba_file_rules`, and `pg_ident_file_mappings` against the exact target CNPG image on both `linux/amd64` and `linux/arm64` before pushing to `registry.ide-newton.ts.net/lab/pg-oidc-validator`. Update the pinned `@sha256:...` digest across the CNPG `Cluster` manifests after publishing.

---

## Troubleshooting

- **`Connection refused` from local `psql`:** Confirm Tailscale is running (`tailscale status`), cluster routes are accepted, and if the target namespace has a DB ingress `NetworkPolicy`, confirm `100.64.0.0/10` + host SNAT CIDRs are allowed on TCP `5432`.
- **`SSL error` / `certificate verify failed`:** Re-run `./scripts/cnpg/setup-local-psql.sh` to refresh `~/.config/pg/cnpg-ca-bundle.crt` from `ConfigMap/pgadmin/cnpg-ca-bundle`.
- **`server requires OAuth authentication, but oauth_issuer and oauth_client_id are not both set`:** Ensure `psql --version` is `>= 18` (`/opt/homebrew/opt/libpq/bin/psql`) and you connected via `psql service=<name>` (or set `oauth_issuer` and `oauth_client_id`).
- **`OAuth bearer authentication failed`:** Check the target primary's PostgreSQL logs (`kubectl --context galactic-tailscale -n <ns> logs <primary-pod> -c postgres --since=5m | grep -i oauth`). Common causes are an expired token (sign in again) or missing `email` / `openid` scope.
- **`No current pgAdmin OAuth access token is available` in `pgAdmin`:** Sign out and sign back in via **Login with proompteng** (internal email/password login does not have a Keycloak OAuth2 token).
