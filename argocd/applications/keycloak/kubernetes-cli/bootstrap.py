#!/usr/bin/env python3
"""Idempotently reconcile the owner-only public PKCE Kubernetes CLI OIDC client in Keycloak."""

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

REALM_NAME = "master"
CLI_CLIENT_ID = "kubernetes-cli"
AUDIENCE_CLIENT_ID = "kubernetes"
OWNER_USERNAME = "greg"
LOOPBACK_REDIRECT_URI = "http://localhost"
OWNER_SCOPE_NAME = "kubernetes-cli-owner-only"
BROWSER_FLOW_ALIAS = "kubernetes-cli-browser"
AUTHENTICATE_SUBFLOW_ALIAS = "kubernetes-cli-authenticate"
FORMS_SUBFLOW_ALIAS = "kubernetes-cli-forms"
CONDITIONAL_2FA_SUBFLOW_ALIAS = "kubernetes-cli-conditional-2fa"
OWNER_SUBFLOW_ALIAS = "kubernetes-cli-owner-only"
POST_BROKER_FLOW_ALIAS = "proompteng-post-broker-login"
POST_BROKER_OWNER_SUBFLOW_ALIAS = "kubernetes-cli-post-broker-owner-only"
FEDERATED_IDP_ALIAS = "proompteng"

BROWSER_OWNER_CONDITION_ALIAS = "kubernetes-cli-require-owner"
BROWSER_DENY_CONFIG_ALIAS = "kubernetes-cli-deny-non-owner"
POST_BROKER_SCOPE_CONDITION_ALIAS = "kubernetes-cli-scope-match"
POST_BROKER_OWNER_CONDITION_ALIAS = "kubernetes-cli-post-broker-require-owner"
POST_BROKER_DENY_CONFIG_ALIAS = "kubernetes-cli-post-broker-deny-non-owner"

DENY_ERROR_MESSAGE = (
    "Access denied. Galactic Kubernetes CLI login is restricted to the cluster owner."
)

REQUIRED_DEFAULT_SCOPES = ("basic", "profile", "email", OWNER_SCOPE_NAME)
REQUIRED_OPTIONAL_SCOPES = ("offline_access",)
REMOVED_DEFAULT_SCOPES = ("roles", "web-origins", "organization", "offline_access")
DISALLOWED_TIMEOUT_ATTRIBUTES = (
    "access.token.lifespan",
    "client.session.idle.timeout",
    "client.session.max.lifespan",
    "client.secret.creation.time",
)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required environment variable {name}")
    return value


def env_or_default(name: str, default: str) -> str:
    value = os.environ.get(name, "").strip()
    return value or default


def validate_loopback_redirect_uri(redirect_uri: str) -> str:
    parsed = urllib.parse.urlsplit(redirect_uri)
    if (
        parsed.scheme != "http"
        or parsed.hostname not in {"localhost", "127.0.0.1", "::1"}
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or "*" in redirect_uri
    ):
        raise RuntimeError(
            f"Kubernetes CLI redirect URI must be an exact HTTP loopback URI without wildcards: {redirect_uri!r}"
        )
    return redirect_uri


def build_owner_attribute_config(owner_username: str) -> dict[str, str]:
    return {
        "attribute_name": "username",
        "attribute_expected_value": owner_username,
        "include_group_attributes": "false",
        "not": "true",
        "regex": "false",
    }


def build_scope_condition_config(scope_name: str) -> dict[str, str]:
    return {
        "client_scope": scope_name,
        "negate": "false",
    }


def build_deny_config() -> dict[str, str]:
    return {
        "denyErrorMessage": DENY_ERROR_MESSAGE,
    }


def build_audience_mapper_doc(audience_client_id: str) -> dict:
    return {
        "name": "kubernetes-audience",
        "protocol": "openid-connect",
        "protocolMapper": "oidc-audience-mapper",
        "consentRequired": False,
        "config": {
            "included.client.audience": audience_client_id,
            "access.token.claim": "true",
            "id.token.claim": "true",
            "userinfo.token.claim": "false",
            "introspection.token.claim": "true",
            "lightweight.claim": "false",
        },
    }


def build_cli_client_doc(
    client_id: str,
    redirect_uri: str,
    browser_flow_id: str,
    existing_attributes: dict | None = None,
) -> dict:
    attributes = dict(existing_attributes or {})
    for key in DISALLOWED_TIMEOUT_ATTRIBUTES:
        attributes.pop(key, None)
    attributes.update(
        {
            "pkce.code.challenge.required": "true",
            "pkce.code.challenge.method": "S256",
            "use.refresh.tokens": "true",
            "oauth2.device.authorization.grant.enabled": "false",
            "oidc.ciba.grant.enabled": "false",
            "backchannel.logout.session.required": "false",
            "post.logout.redirect.uris": "",
        }
    )
    return {
        "clientId": client_id,
        "name": "Galactic Kubernetes CLI",
        "description": "Owner-only public PKCE OIDC client for Galactic kubectl oidc-login.",
        "enabled": True,
        "protocol": "openid-connect",
        "publicClient": True,
        "bearerOnly": False,
        "standardFlowEnabled": True,
        "directAccessGrantsEnabled": False,
        "implicitFlowEnabled": False,
        "serviceAccountsEnabled": False,
        "consentRequired": False,
        "fullScopeAllowed": False,
        "redirectUris": [redirect_uri],
        "webOrigins": [],
        "attributes": attributes,
        "authenticationFlowBindingOverrides": {
            "browser": browser_flow_id,
        },
    }


def make_requester(base_url: str):
    parsed = urllib.parse.urlsplit(base_url)
    if parsed.scheme not in {"http", "https"} or parsed.username or parsed.password:
        raise RuntimeError("Invalid fixed Keycloak administrator endpoint")
    opener = urllib.request.build_opener(NoRedirect(), urllib.request.ProxyHandler({}))

    def request(
        method: str,
        path: str,
        token: str = "",
        data=None,
        form=None,
        expected=(200,),
    ):
        headers = {"Accept": "application/json"}
        body = None
        if data is not None:
            body = json.dumps(data).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if form is not None:
            body = urllib.parse.urlencode(form).encode("utf-8")
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(base_url + path, body, headers, method=method)
        try:
            with opener.open(req, timeout=15) as response:
                status = response.status
                payload = response.read(2_097_153)
        except urllib.error.HTTPError as error:
            if error.code in expected:
                return None
            # Responses can contain credentials or identity data. Never print raw payloads.
            raise RuntimeError(
                f"Keycloak {method} {path} failed with HTTP {error.code}"
            ) from None
        if status not in expected or len(payload) > 2_097_152:
            raise RuntimeError(
                f"Unexpected Keycloak response status {status} on {method} {path}"
            )
        return json.loads(payload.decode("utf-8")) if payload else None

    return request


def _execution_key(entry: dict) -> str:
    return entry.get("providerId") or entry.get("displayName") or ""


def _flow_matches(
    request,
    realm_path: str,
    token: str,
    flow_alias: str,
    expected_sequence: list[tuple[str, str, int]],
    expected_configs: dict[str, dict[str, str]],
) -> bool:
    encoded = urllib.parse.quote(flow_alias, safe="")
    execs = request("GET", realm_path + f"/authentication/flows/{encoded}/executions", token)
    actual_sequence = [
        (_execution_key(entry), entry.get("requirement"), entry.get("level", 0))
        for entry in execs
        if _execution_key(entry)
    ]
    if actual_sequence != expected_sequence:
        return False

    for provider_id, expected_cfg in expected_configs.items():
        matching = [entry for entry in execs if entry.get("providerId") == provider_id]
        if len(matching) != 1:
            return False
        config_id = matching[0].get("authenticationConfig")
        if not config_id:
            return False
        cfg_doc = request(
            "GET",
            realm_path
            + f"/authentication/config/{urllib.parse.quote(config_id, safe='')}",
            token,
            expected=(200, 404),
        )
        cfg = (cfg_doc or {}).get("config") or {}
        for key, value in expected_cfg.items():
            if cfg.get(key) != value:
                return False
    return True


def _add_execution(
    request,
    realm_path: str,
    token: str,
    parent_alias: str,
    provider: str,
    requirement: str,
) -> dict:
    encoded = urllib.parse.quote(parent_alias, safe="")
    request(
        "POST",
        realm_path + f"/authentication/flows/{encoded}/executions/execution",
        token,
        {"provider": provider},
        expected=(201,),
    )
    execs = request("GET", realm_path + f"/authentication/flows/{encoded}/executions", token)
    target = next(e for e in reversed(execs) if e.get("providerId") == provider)
    target["requirement"] = requirement
    request(
        "PUT",
        realm_path + f"/authentication/flows/{encoded}/executions",
        token,
        target,
        expected=(204,),
    )
    return target


def _add_subflow(
    request,
    realm_path: str,
    token: str,
    parent_alias: str,
    subflow_alias: str,
    description: str,
    requirement: str,
) -> dict:
    encoded = urllib.parse.quote(parent_alias, safe="")
    request(
        "POST",
        realm_path + f"/authentication/flows/{encoded}/executions/flow",
        token,
        {
            "alias": subflow_alias,
            "type": "basic-flow",
            "provider": "registration-page-form",
            "description": description,
        },
        expected=(201,),
    )
    execs = request("GET", realm_path + f"/authentication/flows/{encoded}/executions", token)
    target = next(e for e in reversed(execs) if e.get("displayName") == subflow_alias)
    target["requirement"] = requirement
    request(
        "PUT",
        realm_path + f"/authentication/flows/{encoded}/executions",
        token,
        target,
        expected=(204,),
    )
    return target


def _configure_execution(
    request,
    realm_path: str,
    token: str,
    execution_id: str,
    config_alias: str,
    config: dict[str, str],
) -> None:
    request(
        "POST",
        realm_path
        + f"/authentication/executions/{urllib.parse.quote(execution_id, safe='')}/config",
        token,
        {"alias": config_alias, "config": config},
        expected=(201,),
    )


def reconcile_owner_scope(request, realm_path: str, token: str, scope_name: str) -> dict:
    scopes_path = realm_path + "/client-scopes"
    desired = {
        "name": scope_name,
        "description": "Internal scope marker restricting brokered kubernetes-cli login to the cluster owner.",
        "protocol": "openid-connect",
        "attributes": {
            "include.in.token.scope": "false",
            "display.on.consent.screen": "false",
        },
    }
    existing_scopes = request("GET", scopes_path, token)
    match = next((s for s in existing_scopes if s.get("name") == scope_name), None)
    if match is None:
        request("POST", scopes_path, token, desired, expected=(201,))
        existing_scopes = request("GET", scopes_path, token)
        match = next((s for s in existing_scopes if s.get("name") == scope_name), None)
        if match is None:
            raise RuntimeError(f"Failed to create internal client scope {scope_name}")
    else:
        scope_url = scopes_path + f"/{urllib.parse.quote(match['id'], safe='')}"
        current = request("GET", scope_url, token)
        attributes = dict(current.get("attributes") or {})
        attributes.update(desired["attributes"])
        current.update(
            {
                "name": desired["name"],
                "description": desired["description"],
                "protocol": desired["protocol"],
                "attributes": attributes,
            }
        )
        request("PUT", scope_url, token, current, expected=(204,))
        match = request("GET", scope_url, token)

    # Ensure the marker scope is never added to realm default scopes.
    default_realm_scopes = request("GET", realm_path + "/default-default-client-scopes", token)
    if any(s.get("id") == match["id"] for s in default_realm_scopes):
        request(
            "DELETE",
            realm_path
            + f"/default-default-client-scopes/{urllib.parse.quote(match['id'], safe='')}",
            token,
            expected=(204, 404),
        )
    return match


def reconcile_browser_flow(
    request,
    realm_path: str,
    token: str,
    cli_client_id: str,
    owner_username: str,
) -> str:
    expected_sequence = [
        (AUTHENTICATE_SUBFLOW_ALIAS, "REQUIRED", 0),
        ("auth-cookie", "ALTERNATIVE", 1),
        ("identity-provider-redirector", "ALTERNATIVE", 1),
        (FORMS_SUBFLOW_ALIAS, "ALTERNATIVE", 1),
        ("auth-username-password-form", "REQUIRED", 2),
        (CONDITIONAL_2FA_SUBFLOW_ALIAS, "CONDITIONAL", 2),
        ("conditional-user-configured", "REQUIRED", 3),
        ("auth-otp-form", "ALTERNATIVE", 3),
        ("webauthn-authenticator", "ALTERNATIVE", 3),
        (OWNER_SUBFLOW_ALIAS, "CONDITIONAL", 0),
        ("conditional-user-attribute", "REQUIRED", 1),
        ("deny-access-authenticator", "REQUIRED", 1),
    ]
    owner_cfg = build_owner_attribute_config(owner_username)
    deny_cfg = build_deny_config()
    expected_configs = {
        "conditional-user-attribute": owner_cfg,
        "deny-access-authenticator": deny_cfg,
    }

    flows = {
        flow["alias"]: flow
        for flow in request("GET", realm_path + "/authentication/flows", token)
    }
    if BROWSER_FLOW_ALIAS in flows:
        if _flow_matches(
            request,
            realm_path,
            token,
            BROWSER_FLOW_ALIAS,
            expected_sequence,
            expected_configs,
        ):
            return flows[BROWSER_FLOW_ALIAS]["id"]

        # Detach from the CLI client before deleting a drifted custom flow.
        query = urllib.parse.urlencode({"clientId": cli_client_id})
        found = request("GET", realm_path + "/clients?" + query, token)
        if found:
            client_url = (
                realm_path + f"/clients/{urllib.parse.quote(found[0]['id'], safe='')}"
            )
            existing_client = request("GET", client_url, token)
            overrides = dict(existing_client.get("authenticationFlowBindingOverrides") or {})
            if overrides.get("browser") == flows[BROWSER_FLOW_ALIAS]["id"]:
                overrides["browser"] = ""
                existing_client["authenticationFlowBindingOverrides"] = overrides
                existing_client.pop("secret", None)
                request("PUT", client_url, token, existing_client, expected=(204,))

        flow_id = urllib.parse.quote(flows[BROWSER_FLOW_ALIAS]["id"], safe="")
        request("DELETE", realm_path + f"/authentication/flows/{flow_id}", token, expected=(204,))

    request(
        "POST",
        realm_path + "/authentication/flows",
        token,
        {
            "alias": BROWSER_FLOW_ALIAS,
            "description": "Owner-only browser login flow for Galactic Kubernetes CLI",
            "providerId": "basic-flow",
            "topLevel": True,
            "builtIn": False,
        },
        expected=(201,),
    )

    _add_subflow(
        request,
        realm_path,
        token,
        BROWSER_FLOW_ALIAS,
        AUTHENTICATE_SUBFLOW_ALIAS,
        "Authenticate via cookie, proompteng IdP, or credentials form",
        "REQUIRED",
    )
    _add_execution(
        request, realm_path, token, AUTHENTICATE_SUBFLOW_ALIAS, "auth-cookie", "ALTERNATIVE"
    )
    _add_execution(
        request,
        realm_path,
        token,
        AUTHENTICATE_SUBFLOW_ALIAS,
        "identity-provider-redirector",
        "ALTERNATIVE",
    )
    _add_subflow(
        request,
        realm_path,
        token,
        AUTHENTICATE_SUBFLOW_ALIAS,
        FORMS_SUBFLOW_ALIAS,
        "Username, password, and configured 2FA forms",
        "ALTERNATIVE",
    )
    _add_execution(
        request,
        realm_path,
        token,
        FORMS_SUBFLOW_ALIAS,
        "auth-username-password-form",
        "REQUIRED",
    )
    _add_subflow(
        request,
        realm_path,
        token,
        FORMS_SUBFLOW_ALIAS,
        CONDITIONAL_2FA_SUBFLOW_ALIAS,
        "Require configured OTP or WebAuthn second factor",
        "CONDITIONAL",
    )
    _add_execution(
        request,
        realm_path,
        token,
        CONDITIONAL_2FA_SUBFLOW_ALIAS,
        "conditional-user-configured",
        "REQUIRED",
    )
    _add_execution(
        request,
        realm_path,
        token,
        CONDITIONAL_2FA_SUBFLOW_ALIAS,
        "auth-otp-form",
        "ALTERNATIVE",
    )
    _add_execution(
        request,
        realm_path,
        token,
        CONDITIONAL_2FA_SUBFLOW_ALIAS,
        "webauthn-authenticator",
        "ALTERNATIVE",
    )

    _add_subflow(
        request,
        realm_path,
        token,
        BROWSER_FLOW_ALIAS,
        OWNER_SUBFLOW_ALIAS,
        "Deny Kubernetes CLI login for any account other than the cluster owner",
        "CONDITIONAL",
    )
    owner_exec = _add_execution(
        request,
        realm_path,
        token,
        OWNER_SUBFLOW_ALIAS,
        "conditional-user-attribute",
        "REQUIRED",
    )
    _configure_execution(
        request,
        realm_path,
        token,
        owner_exec["id"],
        BROWSER_OWNER_CONDITION_ALIAS,
        owner_cfg,
    )
    deny_exec = _add_execution(
        request,
        realm_path,
        token,
        OWNER_SUBFLOW_ALIAS,
        "deny-access-authenticator",
        "REQUIRED",
    )
    _configure_execution(
        request,
        realm_path,
        token,
        deny_exec["id"],
        BROWSER_DENY_CONFIG_ALIAS,
        deny_cfg,
    )

    flows = {
        flow["alias"]: flow
        for flow in request("GET", realm_path + "/authentication/flows", token)
    }
    if BROWSER_FLOW_ALIAS not in flows or not _flow_matches(
        request,
        realm_path,
        token,
        BROWSER_FLOW_ALIAS,
        expected_sequence,
        expected_configs,
    ):
        raise RuntimeError(f"Failed to verify {BROWSER_FLOW_ALIAS} authentication flow")
    return flows[BROWSER_FLOW_ALIAS]["id"]


def reconcile_post_broker_flow(
    request,
    realm_path: str,
    token: str,
    owner_username: str,
    scope_name: str,
    idp_alias: str,
) -> None:
    expected_sequence = [
        (POST_BROKER_OWNER_SUBFLOW_ALIAS, "CONDITIONAL", 0),
        ("conditional-client-scope", "REQUIRED", 1),
        ("conditional-user-attribute", "REQUIRED", 1),
        ("deny-access-authenticator", "REQUIRED", 1),
        ("allow-access-authenticator", "REQUIRED", 0),
    ]
    scope_cfg = build_scope_condition_config(scope_name)
    owner_cfg = build_owner_attribute_config(owner_username)
    deny_cfg = build_deny_config()
    expected_configs = {
        "conditional-client-scope": scope_cfg,
        "conditional-user-attribute": owner_cfg,
        "deny-access-authenticator": deny_cfg,
    }

    idp_url = (
        realm_path
        + f"/identity-provider/instances/{urllib.parse.quote(idp_alias, safe='')}"
    )
    existing_idp = request("GET", idp_url, token, expected=(200, 404))

    flows = {
        flow["alias"]: flow
        for flow in request("GET", realm_path + "/authentication/flows", token)
    }
    rebuild = POST_BROKER_FLOW_ALIAS not in flows or not _flow_matches(
        request,
        realm_path,
        token,
        POST_BROKER_FLOW_ALIAS,
        expected_sequence,
        expected_configs,
    )
    if rebuild and POST_BROKER_FLOW_ALIAS in flows:
        if (
            existing_idp is not None
            and existing_idp.get("postBrokerLoginFlowAlias") == POST_BROKER_FLOW_ALIAS
        ):
            detached = dict(existing_idp)
            detached["postBrokerLoginFlowAlias"] = ""
            request("PUT", idp_url, token, detached, expected=(204,))
            existing_idp = request("GET", idp_url, token)
        flow_id = urllib.parse.quote(flows[POST_BROKER_FLOW_ALIAS]["id"], safe="")
        request("DELETE", realm_path + f"/authentication/flows/{flow_id}", token, expected=(204,))

    if rebuild:
        request(
            "POST",
            realm_path + "/authentication/flows",
            token,
            {
                "alias": POST_BROKER_FLOW_ALIAS,
                "description": "Enforce owner-only restriction for brokered Galactic Kubernetes CLI logins",
                "providerId": "basic-flow",
                "topLevel": True,
                "builtIn": False,
            },
            expected=(201,),
        )
        _add_subflow(
            request,
            realm_path,
            token,
            POST_BROKER_FLOW_ALIAS,
            POST_BROKER_OWNER_SUBFLOW_ALIAS,
            "Deny brokered Kubernetes CLI login for any account other than the cluster owner",
            "CONDITIONAL",
        )
        scope_exec = _add_execution(
            request,
            realm_path,
            token,
            POST_BROKER_OWNER_SUBFLOW_ALIAS,
            "conditional-client-scope",
            "REQUIRED",
        )
        _configure_execution(
            request,
            realm_path,
            token,
            scope_exec["id"],
            POST_BROKER_SCOPE_CONDITION_ALIAS,
            scope_cfg,
        )
        owner_exec = _add_execution(
            request,
            realm_path,
            token,
            POST_BROKER_OWNER_SUBFLOW_ALIAS,
            "conditional-user-attribute",
            "REQUIRED",
        )
        _configure_execution(
            request,
            realm_path,
            token,
            owner_exec["id"],
            POST_BROKER_OWNER_CONDITION_ALIAS,
            owner_cfg,
        )
        deny_exec = _add_execution(
            request,
            realm_path,
            token,
            POST_BROKER_OWNER_SUBFLOW_ALIAS,
            "deny-access-authenticator",
            "REQUIRED",
        )
        _configure_execution(
            request,
            realm_path,
            token,
            deny_exec["id"],
            POST_BROKER_DENY_CONFIG_ALIAS,
            deny_cfg,
        )
        _add_execution(
            request,
            realm_path,
            token,
            POST_BROKER_FLOW_ALIAS,
            "allow-access-authenticator",
            "REQUIRED",
        )
        if not _flow_matches(
            request,
            realm_path,
            token,
            POST_BROKER_FLOW_ALIAS,
            expected_sequence,
            expected_configs,
        ):
            raise RuntimeError(f"Failed to verify {POST_BROKER_FLOW_ALIAS} authentication flow")

    if existing_idp is not None and existing_idp.get("postBrokerLoginFlowAlias") != POST_BROKER_FLOW_ALIAS:
        updated_idp = dict(existing_idp)
        updated_idp["postBrokerLoginFlowAlias"] = POST_BROKER_FLOW_ALIAS
        request("PUT", idp_url, token, updated_idp, expected=(204,))


def reconcile_cli_client(
    request,
    realm_path: str,
    token: str,
    cli_client_id: str,
    audience_client_id: str,
    redirect_uri: str,
    browser_flow_id: str,
    owner_scope_name: str,
) -> str:
    clients_path = realm_path + "/clients"
    query = urllib.parse.urlencode({"clientId": cli_client_id})
    found = request("GET", clients_path + "?" + query, token)
    if found:
        resource_id = found[0]["id"]
        client_url = clients_path + f"/{urllib.parse.quote(resource_id, safe='')}"
        existing_client = request("GET", client_url, token)
        desired = build_cli_client_doc(
            cli_client_id,
            redirect_uri,
            browser_flow_id,
            existing_attributes=existing_client.get("attributes"),
        )
        existing_client.update(desired)
        existing_client.pop("secret", None)
        request("PUT", client_url, token, existing_client, expected=(204,))
    else:
        desired = build_cli_client_doc(cli_client_id, redirect_uri, browser_flow_id)
        request("POST", clients_path, token, desired, expected=(201,))
        found = request("GET", clients_path + "?" + query, token)
        if not found:
            raise RuntimeError(f"Failed to resolve Keycloak client ID for {cli_client_id}")
        resource_id = found[0]["id"]
        client_url = clients_path + f"/{urllib.parse.quote(resource_id, safe='')}"

    # Reconcile default and optional client scopes on the CLI client.
    all_scopes = {
        scope["name"]: scope["id"]
        for scope in request("GET", realm_path + "/client-scopes", token)
    }
    for required_scope in (*REQUIRED_DEFAULT_SCOPES, *REQUIRED_OPTIONAL_SCOPES):
        if required_scope not in all_scopes:
            raise RuntimeError(f"Keycloak realm is missing required client scope {required_scope}")

    for scope_name in REMOVED_DEFAULT_SCOPES:
        if scope_name in all_scopes:
            sid = urllib.parse.quote(all_scopes[scope_name], safe="")
            request("DELETE", client_url + f"/default-client-scopes/{sid}", token, expected=(204, 404))

    for scope_name in REQUIRED_DEFAULT_SCOPES:
        sid = urllib.parse.quote(all_scopes[scope_name], safe="")
        request("DELETE", client_url + f"/optional-client-scopes/{sid}", token, expected=(204, 404))
        request("PUT", client_url + f"/default-client-scopes/{sid}", token, expected=(204, 409))

    for scope_name in REQUIRED_OPTIONAL_SCOPES:
        sid = urllib.parse.quote(all_scopes[scope_name], safe="")
        request("DELETE", client_url + f"/default-client-scopes/{sid}", token, expected=(204, 404))
        request("PUT", client_url + f"/optional-client-scopes/{sid}", token, expected=(204, 409))

    # Reconcile kubernetes-audience mapper for both ID token (kubectl oidc-login) and access token.
    mapper_doc = build_audience_mapper_doc(audience_client_id)
    mapper_url = client_url + "/protocol-mappers/models"
    existing_mappers = [
        m for m in request("GET", mapper_url, token) if m.get("name") == mapper_doc["name"]
    ]
    if existing_mappers:
        primary = dict(existing_mappers[0])
        primary["protocol"] = mapper_doc["protocol"]
        primary["protocolMapper"] = mapper_doc["protocolMapper"]
        primary["consentRequired"] = mapper_doc["consentRequired"]
        primary["config"] = mapper_doc["config"]
        request(
            "PUT",
            mapper_url + f"/{urllib.parse.quote(primary['id'], safe='')}",
            token,
            primary,
            expected=(204,),
        )
        for duplicate in existing_mappers[1:]:
            request(
                "DELETE",
                mapper_url + f"/{urllib.parse.quote(duplicate['id'], safe='')}",
                token,
                expected=(204,),
            )
    else:
        request("POST", mapper_url, token, mapper_doc, expected=(201,))

    return resource_id


def verify_reconciled_state(
    request,
    realm_path: str,
    token: str,
    cli_client_id: str,
    cli_resource_id: str,
    audience_client_id: str,
    redirect_uri: str,
    browser_flow_id: str,
    owner_scope_name: str,
    idp_alias: str,
) -> None:
    realm_doc = request("GET", realm_path, token)
    if realm_doc.get("browserFlow") != "browser":
        raise RuntimeError(
            f"Master realm default browserFlow drifted: {realm_doc.get('browserFlow')!r}"
        )

    client_url = realm_path + f"/clients/{urllib.parse.quote(cli_resource_id, safe='')}"
    cli_client = request("GET", client_url, token)
    attrs = cli_client.get("attributes") or {}
    overrides = cli_client.get("authenticationFlowBindingOverrides") or {}
    if (
        cli_client.get("clientId") != cli_client_id
        or cli_client.get("enabled") is not True
        or cli_client.get("publicClient") is not True
        or cli_client.get("standardFlowEnabled") is not True
        or cli_client.get("directAccessGrantsEnabled") is not False
        or cli_client.get("implicitFlowEnabled") is not False
        or cli_client.get("serviceAccountsEnabled") is not False
        or cli_client.get("fullScopeAllowed") is not False
        or cli_client.get("redirectUris") != [redirect_uri]
        or cli_client.get("webOrigins") != []
        or attrs.get("pkce.code.challenge.required") != "true"
        or attrs.get("pkce.code.challenge.method") != "S256"
        or attrs.get("oauth2.device.authorization.grant.enabled") != "false"
        or overrides.get("browser") != browser_flow_id
    ):
        raise RuntimeError(f"Reconciled {cli_client_id} client failed verification")

    default_scope_names = {
        s["name"] for s in request("GET", client_url + "/default-client-scopes", token)
    }
    optional_scope_names = {
        s["name"] for s in request("GET", client_url + "/optional-client-scopes", token)
    }
    if not set(REQUIRED_DEFAULT_SCOPES) <= default_scope_names:
        raise RuntimeError(f"{cli_client_id} is missing required default scopes")
    if not set(REQUIRED_OPTIONAL_SCOPES) <= optional_scope_names:
        raise RuntimeError(f"{cli_client_id} is missing required optional scopes")

    expected_mapper = build_audience_mapper_doc(audience_client_id)
    configured_mappers = [
        m
        for m in request("GET", client_url + "/protocol-mappers/models", token)
        if m.get("name") == expected_mapper["name"]
    ]
    if (
        len(configured_mappers) != 1
        or configured_mappers[0].get("protocolMapper") != expected_mapper["protocolMapper"]
        or configured_mappers[0].get("config") != expected_mapper["config"]
    ):
        raise RuntimeError(f"Failed to verify kubernetes-audience mapper on {cli_client_id}")

    # Confirm Headlamp's confidential kubernetes client was preserved untouched.
    headlamp_clients = request(
        "GET",
        realm_path + "/clients?" + urllib.parse.urlencode({"clientId": audience_client_id}),
        token,
    )
    if (
        len(headlamp_clients) != 1
        or headlamp_clients[0].get("enabled") is not True
        or headlamp_clients[0].get("publicClient") is not False
    ):
        raise RuntimeError(f"Headlamp client {audience_client_id} integrity check failed")
    headlamp_url = (
        realm_path + f"/clients/{urllib.parse.quote(headlamp_clients[0]['id'], safe='')}"
    )
    headlamp_default_scopes = {
        s["name"] for s in request("GET", headlamp_url + "/default-client-scopes", token)
    }
    if owner_scope_name in headlamp_default_scopes:
        raise RuntimeError(
            f"Headlamp client {audience_client_id} must not carry {owner_scope_name}"
        )

    idp_url = (
        realm_path
        + f"/identity-provider/instances/{urllib.parse.quote(idp_alias, safe='')}"
    )
    existing_idp = request("GET", idp_url, token, expected=(200, 404))
    if (
        existing_idp is not None
        and existing_idp.get("postBrokerLoginFlowAlias") != POST_BROKER_FLOW_ALIAS
    ):
        raise RuntimeError(
            f"Federated IdP {idp_alias} postBrokerLoginFlowAlias verification failed"
        )


def bootstrap() -> None:
    base_url = required_env("KEYCLOAK_ADMIN_URL").rstrip("/")
    realm = env_or_default("KEYCLOAK_REALM", REALM_NAME)
    cli_client_id = env_or_default("KUBERNETES_CLI_OIDC_CLIENT_ID", CLI_CLIENT_ID)
    audience_client_id = env_or_default(
        "KUBERNETES_AUDIENCE_CLIENT_ID", AUDIENCE_CLIENT_ID
    )
    owner_username = env_or_default("KUBERNETES_CLI_OWNER_USERNAME", OWNER_USERNAME)
    redirect_uri = validate_loopback_redirect_uri(
        env_or_default("KUBERNETES_CLI_REDIRECT_URI", LOOPBACK_REDIRECT_URI)
    )
    idp_alias = env_or_default("KUBERNETES_CLI_FEDERATED_IDP_ALIAS", FEDERATED_IDP_ALIAS)
    admin_username = required_env("KEYCLOAK_ADMIN_USERNAME")
    admin_password = required_env("KEYCLOAK_ADMIN_PASSWORD")

    request = make_requester(base_url)

    token = None
    for attempt in range(60):
        try:
            token = request(
                "POST",
                "/realms/master/protocol/openid-connect/token",
                form={
                    "client_id": "admin-cli",
                    "grant_type": "password",
                    "username": admin_username,
                    "password": admin_password,
                },
            )["access_token"]
            break
        except (RuntimeError, urllib.error.URLError):
            if attempt == 59:
                raise RuntimeError("Keycloak administrator login unavailable") from None
            time.sleep(2)

    realm_path = f"/admin/realms/{urllib.parse.quote(realm, safe='')}"

    # Pre-flight fail-closed checks: never create or mutate the owner account, Headlamp client, or realm defaults.
    owner_users = request(
        "GET",
        realm_path
        + "/users?"
        + urllib.parse.urlencode({"username": owner_username, "exact": "true"}),
        token,
    )
    if (
        len(owner_users) != 1
        or owner_users[0].get("username") != owner_username
        or owner_users[0].get("enabled") is not True
    ):
        raise RuntimeError(
            f"Existing enabled owner account {owner_username!r} not found in realm {realm!r}"
        )

    audience_clients = request(
        "GET",
        realm_path + "/clients?" + urllib.parse.urlencode({"clientId": audience_client_id}),
        token,
    )
    if (
        len(audience_clients) != 1
        or audience_clients[0].get("enabled") is not True
        or audience_clients[0].get("publicClient") is not False
    ):
        raise RuntimeError(
            f"Existing confidential audience client {audience_client_id!r} not found in realm {realm!r}"
        )

    reconcile_owner_scope(request, realm_path, token, OWNER_SCOPE_NAME)
    browser_flow_id = reconcile_browser_flow(
        request, realm_path, token, cli_client_id, owner_username
    )
    cli_resource_id = reconcile_cli_client(
        request,
        realm_path,
        token,
        cli_client_id,
        audience_client_id,
        redirect_uri,
        browser_flow_id,
        OWNER_SCOPE_NAME,
    )
    reconcile_post_broker_flow(
        request, realm_path, token, owner_username, OWNER_SCOPE_NAME, idp_alias
    )
    verify_reconciled_state(
        request,
        realm_path,
        token,
        cli_client_id,
        cli_resource_id,
        audience_client_id,
        redirect_uri,
        browser_flow_id,
        OWNER_SCOPE_NAME,
        idp_alias,
    )

    print(
        f"Reconciled owner-only public PKCE client {cli_client_id} "
        f"(audience={audience_client_id}, owner={owner_username}, redirect={redirect_uri}) "
        f"in realm {realm}"
    )


if __name__ == "__main__":
    bootstrap()
