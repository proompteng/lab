# Keycloak (OIDC) for Headlamp

This runbook covers the in-cluster Keycloak deployment used for OIDC, plus the initial admin hardening steps and proxy notes.

## Deployment layout

- Argo CD app path: `argocd/applications/keycloak`
- Namespace: `keycloak`
- Manifests: `argocd/applications/keycloak/keycloak.yaml`
- Database: CloudNativePG cluster `keycloak-db` (`rook-ceph-block`, 5Gi)
- Public hostname: `auth.proompteng.ai`
- Traefik route: `argocd/applications/keycloak/ingressroute.yaml`
- Uses plain manifests (no Helm) under `argocd/applications/keycloak/`.

For Headlamp-specific wiring (OIDC secret, RBAC, control-plane OIDC args), see `docs/headlamp-setup.md`.
For passwordless PostgreSQL 18 OAuth (`platform` realm `pgadmin` + `postgres-cli` RFC 8628 Device Flow clients, `proompteng` device/consent login theme, and local `psql` setup), see `docs/postgres-oauth.md`.

## MCP OAuth 2.1 (`platform` realm)

All MCP OAuth 2.1 authorization lives in the `platform` realm (`https://auth.proompteng.ai/realms/platform`) and is
reconciled declaratively by `argocd/applications/keycloak/platform/realm.json` and
`argocd/applications/keycloak/platform/bootstrap.py`.

Keycloak enables `KC_FEATURES=cimd,resource-indicators` in `argocd/applications/keycloak/keycloak.yaml`:

- **Primary path — OAuth 2.1 CIMD + RFC 8707 Resource Indicators:**
  - `platform-mcp-cimd` client profile (`client-id-metadata-document` + `pkce-enforcer` with `auto-configure: true` and
    `cimd-resource-indicator-allow-list: ["https://agents-shell.proompteng.ai/mcp"]`) and policy (`client-id-uri`
    restricted to `https` URLs under trusted MCP domains).
  - `agents-shell.read`, `agents-shell.write`, and `agents-shell.admin` are registered as `platform` realm
    `default-optional-client-scopes` with the `agents-shell-audience` mapper (`https://agents-shell.proompteng.ai/mcp`).
  - `agents-shell` enforces HTTP `401 Unauthorized` + RFC 9728 `WWW-Authenticate` on `/mcp` and serves Protected
    Resource Metadata on both `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-protected-resource`.
- **Fallback static clients (only for hosted UIs without CIMD yet):**
  - `mcp-confidential` (confidential `client-secret` in `keycloak-platform-mcp-client`, PKCE optional so clients that
    omit `code_challenge` like Meta Muse still authenticate safely with `client_secret` while PKCE-capable clients like
    ChatGPT and Open WebUI still get verified).
  - `mcp-public` (public PKCE `S256` for Google Gemini Connected Apps and RFC 8252 loopback clients without secrets).
  - Both attach `email`, `profile`, `offline_access`, `agents-shell.read`, `agents-shell.write`, and
    `agents-shell.admin` as default client scopes so operator sessions preserve full `kubectl_admin` / cluster-admin
    permissions and durable offline refresh tokens.
- **Single operator identity:** `greg` (`greg@proompteng.ai`) in `platform` holds the `offline_access` realm role and
  authenticates via Passkey / YubiKey. Legacy `master`-realm `agents-shell*` clients, scopes, CIMD policy, and the
  `agents-shell-chatgpt` user are retired automatically by `platform/bootstrap.py`.

### Secure MCP Tunnel

The private Agents Shell endpoint is connected through OpenAI tunnel
`tunnel_6ac1804615c081918532d0d91b1b097d` in Platform organization
`org-WZKvBOMUIEWQ1GpsJ7paS1Kz`. The client runs as `agents-shell-tunnel` in the
`agents` namespace and forwards to `http://agents-shell.agents.svc.cluster.local/mcp`.
Its deployment and runtime SealedSecret are resources of the `agents` Argo CD application.

In ChatGPT developer mode, create a custom MCP plugin named `agents-shell-tunnel`,
select Tunnel, and enter that tunnel ID. Use OAuth with the `platform`-realm
`mcp-confidential` client (`client_secret_post`; obtain its secret from
`keycloak-platform-mcp-client` without placing it in prompts or logs). Set Resource
to `https://agents-shell.proompteng.ai/mcp`, matching the backend PRM resource.
The callback is `https://chatgpt.com/connector_platform_oauth_redirect`.

The tunnel runtime key is stored separately in `agents-shell-tunnel-runtime`.
Kustomize copies its sealed ciphertext into the pod template annotation, so
resealing the runtime key automatically rolls the deployment.
It has All Platform API permissions at the operator's explicit request. The tunnel
itself requires only Tunnels Read + Use. Neither key replaces end-user OAuth.
The client trusts the existing authorization issuer for discovery and permits
HTTP only for the private service's OAuth metadata forwarding; external OAuth
endpoints and control-plane traffic use HTTPS.

## Operations model

- Keycloak itself is GitOps-managed from `argocd/applications/keycloak`.
- The `kubernetes` OIDC client used by Headlamp and the kube-apiserver is GitOps-managed by:
  - `argocd/applications/keycloak/headlamp-client-sealedsecret.yaml`
  - `argocd/applications/keycloak/headlamp-client-bootstrap-job.yaml`
- The owner-only `kubernetes-cli` public PKCE OIDC client used by `kubectl oidc-login` on `galactic` is GitOps-managed by:
  - `argocd/applications/keycloak/kubernetes-cli/bootstrap-job.yaml`
  - `argocd/applications/keycloak/kubernetes-cli/bootstrap.py`
- The `platform` realm and MCP OAuth 2.1 clients/CIMD policy are GitOps-managed by:
  - `argocd/applications/keycloak/platform/realm.json`
  - `argocd/applications/keycloak/platform/bootstrap.py`
  - `argocd/applications/keycloak/platform/bootstrap-job.yaml`
  - `argocd/applications/keycloak/platform/keycloak-platform-mcp-client-sealedsecret.yaml`
- That bootstrap job also enforces the realm session defaults Headlamp depends on:
  - Access token lifespan `300`
  - SSO session idle `28800`
  - SSO session max `86400`
  - Client session idle `28800`
  - Client session max `86400`
- There is no Ansible playbook in this repo for Keycloak realm or client management.
- The only OIDC-related Ansible playbook in this repo is `ansible/playbooks/k3s-oidc.yml`, and that is for `k3s` API server flags, not for Keycloak application state.

For the current `galactic` environment:

- Keycloak and Headlamp changes should be made in GitOps manifests and synced with Argo CD.
- Kube-apiserver OIDC changes should be applied through the Talos machine config patch flow documented in `docs/headlamp-setup.md`.

## Admin UI

- Admin console URL: `https://auth.proompteng.ai/admin/`
- Temporary bootstrap admin: stored in the sealed secret `keycloak-admin`

### Create a permanent admin user (required)

Keycloak warns if you are still using the bootstrap admin. Create a permanent admin and delete the temporary account.

1. In the **master** realm, create a new user (Users → Add user) and set a non-temporary password.
2. Assign realm roles:
   - Go to the user → **Role mapping** → **Assign role**.
   - Under **Realm roles**, select **admin** and assign it.
3. Log out and log in with the new user.
4. Delete the temporary bootstrap admin user.

Note: In this Keycloak build, the realm-level admin role is named **admin** under Realm roles (not `realm-admin`).

## OIDC client for Kubernetes/Headlamp

Use a single confidential OIDC client for both the kube-apiserver and Headlamp (example client ID: `kubernetes`).
This repo now bootstraps that client from `argocd/applications/keycloak/headlamp-client-bootstrap-job.yaml`.

Capabilities:

- Client authentication: **On**
- Standard flow: **On**
- Direct access grants: Off
- Implicit flow: Off
- Service accounts roles: Off
- PKCE: None

Login settings (Headlamp):

- Valid redirect URIs:
  - `https://headlamp.ide-newton.ts.net/oidc-callback`
  - `https://headlamp.k8s.proompteng.ai/oidc-callback`
- Web origins:
  - `https://headlamp.ide-newton.ts.net`
  - `https://headlamp.k8s.proompteng.ai`

Issuer and scopes:

- Issuer: Realm → **Realm settings** → **Endpoints** → **OpenID Endpoint Configuration** (`issuer`)
- Scopes: `openid profile email offline_access`
- The kube-apiserver on `galactic` binds Kubernetes usernames from the OIDC `preferred_username` claim with the `oidc:` prefix, so RBAC subjects should look like `oidc:<preferred_username>`.
- The GitOps bootstrap job also enforces a `kubernetes-audience` protocol mapper so access tokens
  include audience `kubernetes`, which Headlamp needs when it uses the OIDC access token for
  websocket watches, logs, exec, and port-forward traffic.

Optional (recommended) group mapper:

- Mapper type: **Group Membership**
- Token claim name: `groups`
- Add to ID token: On
- Add to access token: On

## OIDC client for Galactic Kubernetes CLI (`kubernetes-cli`)

`argocd/applications/keycloak/kubernetes-cli/` reconciles a dedicated public PKCE OIDC client
`kubernetes-cli` in the `master` realm for owner-only `kubectl oidc-login` access to `galactic`.

Capabilities and server-side controls:

- Client ID: `kubernetes-cli` (public client, no client secret)
- Issuer: `https://auth.proompteng.ai/realms/master`
- Standard flow: **On** (Direct access grants, implicit flow, device code, and service accounts are all **Off**)
- PKCE: **Required (`S256`)**
- Valid redirect URI: `http://localhost` (RFC 8252 loopback callback matching `kubectl oidc-login`'s default `127.0.0.1:8000` and fallback `127.0.0.1:18000` listeners; exact empty path, no wildcards)
- Web origins: none (`[]`)
- Audience mapper: `kubernetes-audience` (`oidc-audience-mapper`, `included.client.audience=kubernetes`, enabled on both ID and access tokens) so `kube-apiserver` (`--oidc-client-id=kubernetes`) accepts tokens and authorizes the existing `oidc:greg` subject in `headlamp-oidc-admin`.
- Server-side owner restriction:
  - Client browser flow override `kubernetes-cli-browser` enforces exact `username == greg` (`conditional-user-attribute` with `not=true` + `deny-access-authenticator`) after authentication (covering direct login and existing SSO cookies) without changing the realm default `browser` flow or creating new roles.
  - Federated login via the `proompteng` IdP is also guarded by `proompteng-post-broker-login`, scoped solely to `kubernetes-cli` via the internal non-token client scope `kubernetes-cli-owner-only`, leaving Headlamp and other clients unaffected.

See `docs/runbooks/galactic-kubernetes-access.md` for the non-secret `kubectl oidc-login` separate-context setup.

## Proxy (Nginx Proxy Manager)

Nginx Proxy Manager is terminating TLS and forwarding to Traefik. Keycloak is configured for proxy headers:

- `KC_HOSTNAME=auth.proompteng.ai`
- `KC_PROXY_HEADERS=xforwarded`
- `KC_HTTP_ENABLED=true`

No custom proxy config is required if NPM forwards standard X-Forwarded headers. If you see redirect loops or bad hostnames, add this custom location in NPM:

```nginx
location / {
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Host $host;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header X-Forwarded-Port $server_port;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_pass $forward_scheme://$server:$port;
}
```

## Database notes

- CNPG cluster: `keycloak-db`
- App secret (generated by CNPG): `keycloak-db-app`
- Keycloak uses `keycloak-db-rw:5432` with the CNPG app secret for credentials.

## Rotating the bootstrap admin password

The bootstrap admin credentials are sealed in `argocd/applications/keycloak/keycloak-admin-sealedsecret.yaml`.
To rotate:

1. Generate a new secret (do not commit plaintext):

```bash
kubectl create secret generic keycloak-admin \
  -n keycloak \
  --from-literal=username=admin \
  --from-literal=password='<new-password>' \
  --dry-run=client -o yaml \
  | kubeseal --controller-name sealed-secrets \
  --controller-namespace sealed-secrets -o yaml \
  > argocd/applications/keycloak/keycloak-admin-sealedsecret.yaml
```

2. Commit the updated sealed secret and sync Argo CD.

## Reconciling manifests

This app uses plain YAML manifests owned by Argo CD. Commit manifest changes, let CI validate them, and sync or wait for
the owning Argo CD Application. Do not apply the individual manifests as a normal rollout path.

For a documented emergency only, a direct apply must be followed by the equivalent committed desired-state change and
Argo CD reconciliation before the incident is closed.

## Quick checks

```bash
kubectl -n keycloak get pods,svc,ingressroute,cluster
```
