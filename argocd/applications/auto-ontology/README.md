# Auto Ontology on Galactic

The [web UI](https://auto-ontology.ide-newton.ts.net) and [MCP endpoint](https://auto-ontology-mcp.ide-newton.ts.net/mcp) use private Tailscale HTTPS. MCP clients sign in through the web UI. The bootstrap login is `admin@auto-ontology.ide-newton.ts.net`. Authorized operators can retrieve its password from the `AUTO_ONTOLOGY_ADMIN_PASSWORD` field of the `auto-ontology-secrets` Secret in this namespace.

Sync the reviewed revision of Saigak first. Verify the Radeon serves the embedding model, then sync Nemotron Rerank and verify `POST /v1/ranking` on Altra. Sync Auto Ontology last. The Helm chart runs the Alembic and Prisma migrations against its own PostgreSQL volume. New installations start with an empty catalog.

The model settings in the SealedSecret template point to Flamingo, Saigak, and Nemotron Rerank. `DEFAULT_MODELS_API_KEY` supplies the nonempty string the client library requires for these unauthenticated cluster services.

The ingestion worker gives Flamingo up to 180 seconds per HTTP request. In 1.4.0 the NVIDIA SDK otherwise passes an explicit 60-second timeout, overriding the worker setting and dropping column-description batches after retries. The init container passes the worker setting to the SDK constructor. Remove it when the upstream client forwards that setting. After an incremental compile, check the actual number of undescribed attributes on each catalogued source:

```sh
kubectl -n auto-ontology exec deploy/ingestion -c ingestion -- python -c 'from auto_ontology.semantic.attribute_descriptions import fetch_attributes_to_describe as pending; print({db: len(pending(db)) for db in ("agents", "bayn")})'
```

## Verify questions across the Agents and Bayn databases

The UI and MCP send questions without a database selector. Version 1.4.0 includes [NVIDIA's upstream PostgreSQL routing fix](https://github.com/NVIDIA/auto-ontology/commit/a12fec75226a54ffc91752cca9538f1f01f760eb), so the tables referenced by the SQL resolve to one connector without the retired `sql-routing.patch` overlay.

From each approved read-only source, obtain the reference count for the same closed period:

```sql
-- Agents
SELECT count(*) FROM agents_audit.agent_runs WHERE created_at < TIMESTAMPTZ '2026-11-26 00:00:00+00';
-- Bayn standby
SELECT count(*) FROM public.broker_events WHERE occurred_at < TIMESTAMPTZ '2026-11-26 00:00:00+00';
```

From the tailnet, supply a read/chat token in `AUTO_ONTOLOGY_API_TOKEN` and run
`bun argocd/applications/auto-ontology/verify-queries.ts <agents-count> <bayn-count>`.
It submits both questions to the private frontend without a source hint and checks the returned SQL relation and count. At release, repeat the two questions in the signed-in UI and with the public MCP server's authenticated `ask_question` tool. Both must agree with the reference counts.

## Non-reasoning Qwen3 thinking control

Flamingo serves `qwen38-flash-next-flamingo` with vLLM `--reasoning-parser qwen3`. Because `NON_REASONING_MODEL` falls back to `DEFAULT_MODELS_MODEL`, calls through `get_non_reasoning_llm_client()` (including `check_answerable` / `QuestionExtractionLiteModel`) can enter unbounded thinking loops and hit the 120s client timeout.

The backend startup init containers also apply `non-reasoning-thinking.patch` onto `/app/auto_ontology/utils/llm_invoke.py` and mount the patched directory read-only at `/app/auto_ontology/utils`. It injects `"chat_template_kwargs": {"enable_thinking": false}` into `/chat/completions` POST payloads only for `get_non_reasoning_llm_client()` while leaving `get_llm_client()` untouched. Set `AUTO_ONTOLOGY_NON_REASONING_DISABLE_THINKING=false` to bypass this without removing the patch, or remove the patch once a dedicated non-reasoning model or upstream support is configured.

## Fail-closed ReAct model errors

In pinned Auto Ontology 1.4.0, when Flamingo is unreachable or fails a chat completion (`ECONNREFUSED`, HTTP 5xx, timeout), `react/loop.py` ends the episode with `reason="model_error"`, and `pipeline.route_react()` routes that failure to `unconstructable_sql_response`. That masks an upstream LLM outage as a successful SSE `result` frame with empty SQL (`sql=""`, `rows=[]`) and misleading "couldn't write a query" text, causing MCP clients and gateway telemetry to record `outcome: "success"`.

The backend init container applies `model-error-propagation.patch` to `/app/auto_ontology/retrieval/text_to_sql/pipeline.py` so `route_react()` raises `UpstreamModelError` whenever `path_state["react_end_reason"] == "model_error"` on a non-answer decision. `stream_agent_response()` then emits an SSE `error` event (sanitized by the MCP gateway into `upstream_chat_error` with `isError: true` and `outcome: "error"`), while genuine non-answer refusals (`budget_exhausted`, `no_submission`) remain unchanged. Validate the patches locally with `python3 -m unittest discover -s argocd/applications/auto-ontology -p 'test_*.py' -v`. Remove the patch when upgrading to an upstream release that surfaces `model_error` as a stream error.

## PostgreSQL standby TLS

The backend and ingestion init containers patch the pinned PostgreSQL connection factory to use `verify-full`
for `glitchtip-pg-ro.glitchtip.svc.cluster.local` and `jangar-db-ro.jangar.svc.cluster.local`, each with its own
public CA. When CNPG rotates the Jangar CA, replace `jangar-db-ca.crt` with the public `ca.crt` from `jangar-db-ca`
in the `jangar` namespace. Kustomize rolls both workloads when that ConfigMap changes. Remove the patch when the
upstream connection configuration supports SSL mode and root CA. See the
[GlitchTip onboarding procedure](../../../docs/glitchtip/ontology/README.md) and
[Jangar onboarding procedure](../../../docs/jangar/ontology/README.md).

## Jangar and Torghut reader credentials

The catalog connection for each reader uses `mounted-audit-reader` in its password field. The connector resolves that
marker only for the two exact database endpoints and reads the corresponding key from the mounted
`audit-reader-passwords` Secret. Auto Ontology's catalog stores the marker. The backend and ingestion workers mount
the passwords read-only, while database workloads get their own Secret. Torghut's ClickHouse Secret carries only the
SHA-256 digest. Reseal the matching server and client keys together when rotating a reader.

## PostgreSQL commit durability

The single-instance catalog database uses [`synchronous_commit=off`](https://www.postgresql.org/docs/19/wal-async-commit.html)
so Better Auth's per-request API key updates release row locks without waiting for a Ceph RBD WAL flush. Crash recovery
remains consistent, but a crash can lose recently acknowledged writes. Source catalogs and knowledge bundles can be
re-synced; revisit this setting if acknowledged writes must survive a crash or if synchronous replication is introduced.

## Offline-access OAuth tokens after browser session expiry

In pinned Auto Ontology 1.4.0, `@better-auth/oauth-provider`'s `refresh_token` grant continues rotating 30-day refresh tokens and minting fresh 1-hour opaque access tokens after the original 7-day browser `session` expires, copying the expired `sessionId` onto the new access token. However, its opaque access-token validator (`oauth2/userinfo`, called by `auto-ontology-mcp` and `frontend/auth/resolve-user.ts`) rejects any token whose `sessionId` points to an expired or missing session (`401 invalid_token`), trapping `offline_access` MCP clients (such as OpenCode and Codex) in a permanent refresh/401 loop once their initial login session ages out.

The `frontend` init container `patch-oauth-offline-access` runs `frontend-oauth-offline-access.mjs` against the pinned image's `.next/server/chunks` and mounts the patched chunks read-only so `offline_access`-scoped opaque access tokens clear an expired `sid` instead of failing validation (matching refresh-token introspection and back-channel logout's `offline_access` handling), while preserving session-expiry checks for non-`offline_access` tokens and explicit `revoked`/expiration checks for all tokens. Validate locally with `bun test argocd/applications/auto-ontology/frontend-oauth-offline-access.test.ts argocd/applications/auto-ontology/oauth-discovery.test.ts`. Remove the patch when upgrading to a frontend release whose OAuth provider handles `offline_access` session expiry upstream.

## Verify MCP OAuth discovery

The MCP resource advertises the Better Auth issuer `https://auto-ontology.ide-newton.ts.net/api/auth`.
[RFC 8414 §3.1](https://www.rfc-editor.org/rfc/rfc8414.html#section-3.1) puts
`/.well-known/oauth-authorization-server` **before** the issuer path. The Tailscale web ingress sends that path to
a discovery-only HAProxy service. It accepts only `GET` and `HEAD` on the exact path and forwards to the frontend's
existing public metadata handler without client headers, query parameters, or credentials. The legacy metadata
paths and all sign-in and MCP traffic still go to their original services.

Argo CD waits for the proxy's metadata readiness probe before updating the ingress in sync wave 2. If needed,
revert this change in Git and sync the revert; that restores the previous routing without changing the issuer.
Remove the proxy and its ingress rule when the pinned frontend includes
[NVIDIA's native route](https://github.com/NVIDIA/auto-ontology/pull/648).

To verify the rendered GitOps contract locally with Helm 3:

```sh
nix develop -c bun test argocd/applications/auto-ontology/oauth-discovery.test.ts
```

After Argo CD sync, run from the tailnet with no credentials. Each metadata URL must respond directly with HTTP 200 and the same issuer; an unauthenticated MCP request must still return HTTP 401.

```bash
set -euo pipefail
mcp_origin=https://auto-ontology-mcp.ide-newton.ts.net
issuer=https://auto-ontology.ide-newton.ts.net/api/auth
auth_origin=${issuer%/api/auth}
discovery=/.well-known/oauth-authorization-server

curl -fsS -w '\n%{response_code}\n' "$mcp_origin/.well-known/oauth-protected-resource/mcp" |
  jq -es --arg issuer "$issuer" 'length == 2 and .[0].authorization_servers == [$issuer] and .[1] == 200'

for url in "$auth_origin$discovery${issuer#"$auth_origin"}" "$auth_origin$discovery" "$issuer$discovery"; do
  curl -fsS -w '\n%{response_code}\n' "$url" |
    jq -es --arg issuer "$issuer" 'length == 2 and .[0].issuer == $issuer and .[1] == 200'
done

status=$(curl -sS -o /dev/null -w '%{response_code}' -H 'Accept: text/event-stream' "$mcp_origin/mcp")
test "$status" = 401
```
