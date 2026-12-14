# pgAdmin 4

GitOps source for the in-cluster `pgAdmin 4` (`9.20`, `libpq 19.0`) deployment at `https://pgadmin.k8s.proompteng.ai` and `https://pgadmin.ide-newton.ts.net`.

## How It Works

- **Authentication:** Keycloak `platform` realm OIDC (`pgadmin-oidc-configmap.yaml`, `OAUTH2_ICON: fas fa-key`, `MASTER_PASSWORD_REQUIRED = False`), with `OAUTH2_SCOPE: openid email profile`.
- **Dynamic CNPG discovery:** Init container `pgadmin-servers` lists `clusters.postgresql.cnpg.io` across all namespaces using read-only RBAC (`pgadmin-rbac.yaml`, zero `Secret` access) and registers every cluster under `greg@proompteng.ai` (`--auth-source oauth2 --replace`) with:
  - `AuthMethod: oauth_direct`
  - `Username: greg`
  - `sslmode: verify-full`, `sslrootcert: system`
  - `oauth_issuer: https://auth.proompteng.ai/realms/platform`
  - `oauth_client_id: pgadmin`
  - `oauth_scope: openid email`
- **Public CA bundle:** `cnpg-ca-sync.yaml` runs a dedicated ServiceAccount Sync Job (wave `-1`) and 6h CronJob that extracts only public `ca.crt` PEM certificates from CNPG CA secrets plus OS roots into `ConfigMap/pgadmin/cnpg-ca-bundle` (mounted at `/etc/pgadmin/ca/ca-bundle.crt`, referenced by `SSL_CERT_FILE` and `REQUESTS_CA_BUNDLE`).
- **Zero password footprint:** No CNPG DB password secrets are mounted or readable by `pgadmin`, and legacy `*pgpass*` files are cleaned up on boot.

For full architecture, local `psql` setup, and new-cluster onboarding, see [`docs/postgres-oauth.md`](../../../docs/postgres-oauth.md).
