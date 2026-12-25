#!/usr/bin/env python3
"""Idempotently reconcile the proompteng platform realm without replacing user credentials."""

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REALM_NAME = "platform"
MASTER_REALM_NAME = "master"
BROWSER_FLOW_ALIAS = "platform-browser"
FORMS_SUBFLOW_ALIAS = "platform-forms"
VERIFICATION_SUBFLOW_ALIAS = "platform-user-verification"
VERIFY_METHODS_SUBFLOW_ALIAS = "platform-verify-methods"
PASSKEY_SKIP_CONFIG_ALIAS = "platform-skip-if-passkey"
MASTER_BROKER_FLOW_ALIAS = "proompteng-broker-login"
MASTER_IDP_ALIAS = "proompteng"
MASTER_ADMIN_CLIENT_ID = "keycloak-master-admin"
PUBLIC_BASE_URL = "https://auth.proompteng.ai"
LOOPBACK_BASE_URL = "http://127.0.0.1:8080"
ADMIN_ROLE_NAME = "platform-admin"
ADMIN_GROUP_NAME = "platform-admins"
PRIMARY_USER = {
    "username": "greg",
    "email": "greg@proompteng.ai",
    "emailVerified": True,
    "firstName": "Greg",
    "lastName": "Konush",
    "enabled": True,
}

REALM_MANAGED_KEYS = (
    "enabled",
    "displayName",
    "displayNameHtml",
    "loginTheme",
    "sslRequired",
    "registrationAllowed",
    "loginWithEmailAllowed",
    "registrationEmailAsUsername",
    "duplicateEmailsAllowed",
    "editUsernameAllowed",
    "resetPasswordAllowed",
    "rememberMe",
    "verifyEmail",
    "bruteForceProtected",
    "permanentLockout",
    "maxFailureWaitSeconds",
    "failureFactor",
    "accessTokenLifespan",
    "ssoSessionIdleTimeout",
    "ssoSessionMaxLifespan",
    "ssoSessionIdleTimeoutRememberMe",
    "ssoSessionMaxLifespanRememberMe",
    "clientSessionIdleTimeout",
    "clientSessionMaxLifespan",
    "offlineSessionIdleTimeout",
    "accessCodeLifespan",
    "accessCodeLifespanLogin",
    "revokeRefreshToken",
    "defaultSignatureAlgorithm",
    "webAuthnPolicyRpEntityName",
    "webAuthnPolicyRpId",
    "webAuthnPolicySignatureAlgorithms",
    "webAuthnPolicyAttestationConveyancePreference",
    "webAuthnPolicyAuthenticatorAttachment",
    "webAuthnPolicyResidentKey",
    "webAuthnPolicyUserVerificationRequirement",
    "webAuthnPolicyCreateTimeout",
    "webAuthnPolicyAvoidSameAuthenticatorRegister",
    "webAuthnPolicyPasswordlessRpEntityName",
    "webAuthnPolicyPasswordlessRpId",
    "webAuthnPolicyPasswordlessSignatureAlgorithms",
    "webAuthnPolicyPasswordlessAttestationConveyancePreference",
    "webAuthnPolicyPasswordlessAuthenticatorAttachment",
    "webAuthnPolicyPasswordlessResidentKey",
    "webAuthnPolicyPasswordlessUserVerificationRequirement",
    "webAuthnPolicyPasswordlessCreateTimeout",
    "webAuthnPolicyPasswordlessAvoidSameAuthenticatorRegister",
    "webAuthnPolicyPasswordlessPasskeysEnabled",
    "webAuthnPolicyPasswordlessMediation",
    "eventsEnabled",
    "eventsExpiration",
    "adminEventsEnabled",
    "adminEventsDetailsEnabled",
)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required environment variable {name}")
    return value


def build_protocol_mappers() -> list[dict]:
    return [
        {
            "name": "groups",
            "protocol": "openid-connect",
            "protocolMapper": "oidc-group-membership-mapper",
            "consentRequired": False,
            "config": {
                "claim.name": "groups",
                "full.path": "false",
                "id.token.claim": "true",
                "access.token.claim": "true",
                "userinfo.token.claim": "true",
            },
        },
        {
            "name": "realm-roles",
            "protocol": "openid-connect",
            "protocolMapper": "oidc-usermodel-realm-role-mapper",
            "consentRequired": False,
            "config": {
                "claim.name": "realm_access.roles",
                "jsonType.label": "String",
                "multivalued": "true",
                "id.token.claim": "true",
                "access.token.claim": "true",
                "userinfo.token.claim": "true",
            },
        },
    ]


def build_client_doc(spec: dict, secret: str | None) -> dict:
    public_client = bool(spec.get("publicClient", False))
    if not public_client and (not secret or len(secret) < 32):
        raise RuntimeError(f"OIDC client secret for {spec['clientId']} is too short")
    pkce_required = bool(spec.get("pkceRequired", False))
    device_auth_enabled = bool(spec.get("deviceAuthEnabled", False))
    standard_flow_enabled = bool(spec.get("standardFlowEnabled", not device_auth_enabled))
    attributes = {
        "pkce.code.challenge.required": "true" if pkce_required else "false",
        "pkce.code.challenge.method": "S256" if pkce_required else "",
        "use.refresh.tokens": "true",
        "oauth2.device.authorization.grant.enabled": "true" if device_auth_enabled else "false",
    }
    for spec_key, attr_key in (
        ("accessTokenLifespan", "access.token.lifespan"),
        ("clientSessionIdleTimeout", "client.session.idle.timeout"),
        ("clientSessionMaxLifespan", "client.session.max.lifespan"),
    ):
        if spec_key in spec and spec[spec_key] is not None:
            attributes[attr_key] = str(spec[spec_key])
    post_logout_uris = spec.get("postLogoutRedirectUris")
    if post_logout_uris:
        attributes["post.logout.redirect.uris"] = "##".join(post_logout_uris)
    doc = {
        "clientId": spec["clientId"],
        "name": spec["name"],
        "description": spec.get("description", ""),
        "enabled": True,
        "protocol": "openid-connect",
        "publicClient": public_client,
        "standardFlowEnabled": standard_flow_enabled,
        "directAccessGrantsEnabled": False,
        "implicitFlowEnabled": False,
        "serviceAccountsEnabled": False,
        "fullScopeAllowed": bool(spec.get("fullScopeAllowed", True)),
        "consentRequired": False,
        "redirectUris": spec.get("redirectUris", []),
        "webOrigins": spec.get("webOrigins", []),
        "attributes": attributes,
    }
    if not public_client:
        doc["clientAuthenticatorType"] = "client-secret"
        doc["secret"] = secret
    return doc


def build_audience_mapper(name: str, resource_url: str) -> dict:
    return {
        "name": f"{name}-audience",
        "protocol": "openid-connect",
        "protocolMapper": "oidc-audience-mapper",
        "consentRequired": False,
        "config": {
            "included.custom.audience": resource_url,
            "access.token.claim": "true",
            "id.token.claim": "false",
            "userinfo.token.claim": "false",
            "introspection.token.claim": "true",
            "lightweight.claim": "false",
        },
    }


def reconcile_protocol_mapper(request, mapper_url: str, token: str, wanted: dict) -> None:
    existing_mappers = request("GET", mapper_url, token)
    by_name = {m["name"]: m for m in existing_mappers}
    if wanted["name"] in by_name:
        current_mapper = dict(by_name[wanted["name"]])
        current_mapper["protocol"] = wanted["protocol"]
        current_mapper["protocolMapper"] = wanted["protocolMapper"]
        current_mapper["consentRequired"] = wanted["consentRequired"]
        current_mapper["config"] = wanted["config"]
        mapper_id = urllib.parse.quote(current_mapper["id"], safe="")
        request("PUT", mapper_url + f"/{mapper_id}", token, current_mapper, expected=(204,))
    else:
        request("POST", mapper_url, token, wanted, expected=(201,))


def build_cimd_profile_and_policy(cimd_config: dict, resource_urls: list[str]) -> tuple[dict, dict]:
    profile_name = cimd_config["profileName"]
    policy_name = cimd_config["policyName"]
    trusted_domains = list(cimd_config.get("trustedDomains", []))
    profile = {
        "name": profile_name,
        "description": "Allow OAuth 2.1 CIMD clients from trusted MCP domains with mandatory PKCE S256 and RFC 8707 resource indicators.",
        "executors": [
            {
                "executor": "client-id-metadata-document",
                "configuration": {
                    "cimd-allow-http-scheme": False,
                    "cimd-allow-permitted-domains": trusted_domains,
                    "cimd-restrict-same-domain": False,
                    "only-allow-confidential-client": False,
                    "cimd-resource-indicator-allow-list": resource_urls,
                },
            },
            {
                "executor": "pkce-enforcer",
                "configuration": {
                    "auto-configure": True,
                },
            },
        ],
    }
    policy = {
        "name": policy_name,
        "description": "Apply platform MCP CIMD profile to HTTPS URL client_ids from trusted MCP domains.",
        "enabled": True,
        "conditions": [
            {
                "condition": "client-id-uri",
                "configuration": {
                    "client-id-uri-scheme": ["https"],
                    "client-id-uri-allow-permitted-domains": trusted_domains,
                },
            },
        ],
        "profiles": [profile_name],
    }
    return profile, policy


def reconcile_anonymous_dcr_policies(request, realm_path: str, token: str, trusted_domains: list[str]) -> None:
    """Allow anonymous DCR from CIMD-trusted domains (e.g. Muse registers via DCR, not CIMD)."""
    policies_path = f"{realm_path}/components?type=org.keycloak.services.clientregistration.policy.ClientRegistrationPolicy"
    for policy in request("GET", policies_path, token) or []:
        if policy.get("providerId") == "trusted-hosts":
            config = dict(policy.get("config") or {})
            hosts = list(config.get("trusted-hosts") or [])
            for domain in trusted_domains:
                if domain not in hosts:
                    hosts.append(domain)
            config["trusted-hosts"] = hosts
            config["host-sending-registration-request-must-match"] = False
            policy["config"] = config
            request("PUT", f"{realm_path}/components/{policy['id']}", token, policy, expected=(204,))
        elif policy.get("providerId") == "allowed-client-scopes":
            config = dict(policy.get("config") or {})
            scopes = list(config.get("allowed-client-scopes") or [])
            if "openid" not in scopes:
                scopes.append("openid")
            config["allowed-client-scopes"] = scopes
            policy["config"] = config
            request("PUT", f"{realm_path}/components/{policy['id']}", token, policy, expected=(204,))


def reconcile_mcp_resources_and_cimd(request, realm_path: str, token: str, mcp_config: dict) -> dict[str, str]:
    """Reconcile MCP resource scopes, audience mappers, and the realm-wide CIMD client policy."""
    client_scopes_path = realm_path + "/client-scopes"
    existing_scopes = request("GET", client_scopes_path, token)
    scope_ids = {scope["name"]: scope["id"] for scope in existing_scopes}

    resource_urls: list[str] = []
    for resource in mcp_config.get("resources", []):
        resource_name = resource["name"]
        resource_url = resource["resourceUrl"]
        resource_urls.append(resource_url)
        audience_mapper = build_audience_mapper(resource_name, resource_url)
        for scope_name in resource.get("scopes", []):
            scope_id = scope_ids.get(scope_name)
            scope_doc = {
                "name": scope_name,
                "protocol": "openid-connect",
                "attributes": {
                    "include.in.token.scope": "true",
                    "display.on.consent.screen": "false",
                },
            }
            if scope_id is None:
                request("POST", client_scopes_path, token, scope_doc, expected=(201, 204))
                existing_scopes = request("GET", client_scopes_path, token)
                scope_ids = {scope["name"]: scope["id"] for scope in existing_scopes}
                scope_id = scope_ids.get(scope_name)
                if scope_id is None:
                    raise RuntimeError(f"Failed to resolve created client scope {scope_name}")
            else:
                encoded_id = urllib.parse.quote(scope_id, safe="")
                current_scope = request("GET", f"{client_scopes_path}/{encoded_id}", token)
                attrs = dict(current_scope.get("attributes") or {})
                attrs["include.in.token.scope"] = "true"
                current_scope["attributes"] = attrs
                request("PUT", f"{client_scopes_path}/{encoded_id}", token, current_scope, expected=(204,))

            encoded_id = urllib.parse.quote(scope_id, safe="")
            reconcile_protocol_mapper(
                request,
                f"{client_scopes_path}/{encoded_id}/protocol-mappers/models",
                token,
                audience_mapper,
            )
            request(
                "PUT",
                f"{realm_path}/default-optional-client-scopes/{encoded_id}",
                token,
                expected=(204, 409),
            )

    cimd_config = mcp_config.get("cimd") or {}
    if cimd_config and cimd_config.get("trustedDomains"):
        cimd_profile, cimd_policy = build_cimd_profile_and_policy(cimd_config, resource_urls)
        profiles_path = f"{realm_path}/client-policies/profiles"
        policies_path = f"{realm_path}/client-policies/policies"
        for attempt in range(30):
            try:
                existing_profiles = request("GET", profiles_path, token) or {}
                profiles_list = [
                    p for p in existing_profiles.get("profiles", []) if p.get("name") != cimd_profile["name"]
                ]
                profiles_list.append(cimd_profile)
                request("PUT", profiles_path, token, {"profiles": profiles_list}, expected=(204,))

                existing_policies = request("GET", policies_path, token) or {}
                policies_list = [
                    p for p in existing_policies.get("policies", []) if p.get("name") != cimd_policy["name"]
                ]
                policies_list.append(cimd_policy)
                request("PUT", policies_path, token, {"policies": policies_list}, expected=(204,))
                break
            except RuntimeError:
                if attempt == 29:
                    raise
                time.sleep(3)

    if cimd_config and cimd_config.get("trustedDomains"):
        reconcile_anonymous_dcr_policies(request, realm_path, token, list(cimd_config["trustedDomains"]))

    return scope_ids


def reconcile_client_scopes(
    request, client_url: str, token: str, scope_ids: dict[str, str], default_scopes: list[str], optional_scopes: list[str]
) -> None:
    for scope_name in default_scopes:
        scope_id = scope_ids.get(scope_name)
        if scope_id is None:
            raise RuntimeError(f"Unknown default client scope {scope_name}")
        encoded = urllib.parse.quote(scope_id, safe="")
        request("DELETE", f"{client_url}/optional-client-scopes/{encoded}", token, expected=(204, 404))
        request("PUT", f"{client_url}/default-client-scopes/{encoded}", token, expected=(204, 409))
    for scope_name in optional_scopes:
        scope_id = scope_ids.get(scope_name)
        if scope_id is None:
            raise RuntimeError(f"Unknown optional client scope {scope_name}")
        encoded = urllib.parse.quote(scope_id, safe="")
        request("DELETE", f"{client_url}/default-client-scopes/{encoded}", token, expected=(204, 404))
        request("PUT", f"{client_url}/optional-client-scopes/{encoded}", token, expected=(204, 409))


def ensure_offline_access_roles(request, realm_path: str, token: str, usernames: list[str]) -> None:
    if not usernames:
        return
    offline_role = request("GET", f"{realm_path}/roles/offline_access", token, expected=(200, 404))
    if offline_role is None:
        raise RuntimeError(f"Keycloak realm {realm_path} is missing built-in offline_access role")
    for username in usernames:
        query = urllib.parse.urlencode({"username": username, "exact": "true"})
        for user in request("GET", f"{realm_path}/users?{query}", token):
            encoded_uid = urllib.parse.quote(user["id"], safe="")
            assigned = request("GET", f"{realm_path}/users/{encoded_uid}/role-mappings/realm", token)
            if not any(role.get("name") == "offline_access" for role in assigned):
                request(
                    "POST",
                    f"{realm_path}/users/{encoded_uid}/role-mappings/realm",
                    token,
                    [{"id": offline_role["id"], "name": offline_role["name"]}],
                    expected=(204,),
                )


def retire_legacy_master_mcp(request, token: str, retire_config: dict) -> None:
    """Remove legacy master-realm agents-shell OAuth artifacts once MCP auth lives in platform."""
    if not retire_config:
        return
    master_path = f"/admin/realms/{MASTER_REALM_NAME}"

    policy_names = set(retire_config.get("clientPolicies", []))
    if policy_names:
        policies_path = f"{master_path}/client-policies/policies"
        existing_policies = request("GET", policies_path, token) or {}
        current_policies = existing_policies.get("policies", [])
        filtered_policies = [p for p in current_policies if p.get("name") not in policy_names]
        if len(filtered_policies) != len(current_policies):
            request("PUT", policies_path, token, {"policies": filtered_policies}, expected=(204,))

    profile_names = set(retire_config.get("clientProfiles", []))
    if profile_names:
        profiles_path = f"{master_path}/client-policies/profiles"
        existing_profiles = request("GET", profiles_path, token) or {}
        current_profiles = existing_profiles.get("profiles", [])
        filtered_profiles = [p for p in current_profiles if p.get("name") not in profile_names]
        if len(filtered_profiles) != len(current_profiles):
            request("PUT", profiles_path, token, {"profiles": filtered_profiles}, expected=(204,))

    for client_id in retire_config.get("clients", []):
        query = urllib.parse.urlencode({"clientId": client_id})
        for client in request("GET", f"{master_path}/clients?{query}", token):
            if client.get("clientId") == client_id:
                encoded_id = urllib.parse.quote(client["id"], safe="")
                request("DELETE", f"{master_path}/clients/{encoded_id}", token, expected=(204, 404))

    scope_names = set(retire_config.get("scopes", []))
    if scope_names:
        scopes = request("GET", f"{master_path}/client-scopes", token)
        for scope in scopes:
            if scope.get("name") in scope_names:
                encoded_id = urllib.parse.quote(scope["id"], safe="")
                request("DELETE", f"{master_path}/default-optional-client-scopes/{encoded_id}", token, expected=(204, 404))
                request("DELETE", f"{master_path}/default-default-client-scopes/{encoded_id}", token, expected=(204, 404))
                request("DELETE", f"{master_path}/client-scopes/{encoded_id}", token, expected=(204, 404))

    for username in retire_config.get("users", []):
        query = urllib.parse.urlencode({"username": username, "exact": "true"})
        for user in request("GET", f"{master_path}/users?{query}", token):
            if user.get("username") == username:
                encoded_uid = urllib.parse.quote(user["id"], safe="")
                request("DELETE", f"{master_path}/users/{encoded_uid}", token, expected=(204, 404))


def reconcile_browser_flow(request, realm_path: str, token: str) -> None:
    """Create platform-browser flow with 1-click Passkey hero, touch-only YubiKey, and password fallback."""
    expected_skip_config = {
        "credentials": "webauthn-passwordless",
        "included": "false",
    }
    flows = {
        flow["alias"]: flow
        for flow in request("GET", realm_path + "/authentication/flows", token)
    }
    if BROWSER_FLOW_ALIAS in flows:
        existing_execs = request(
            "GET",
            realm_path + f"/authentication/flows/{BROWSER_FLOW_ALIAS}/executions",
            token,
        )
        actual_sequence = [
            (entry.get("providerId") or entry.get("displayName"), entry.get("requirement"))
            for entry in existing_execs
            if entry.get("providerId") or entry.get("displayName")
        ]
        expected_sequence = [
            ("auth-cookie", "ALTERNATIVE"),
            (FORMS_SUBFLOW_ALIAS, "ALTERNATIVE"),
            ("auth-username-form", "REQUIRED"),
            (VERIFICATION_SUBFLOW_ALIAS, "CONDITIONAL"),
            ("conditional-credential", "REQUIRED"),
            (VERIFY_METHODS_SUBFLOW_ALIAS, "REQUIRED"),
            ("webauthn-authenticator", "ALTERNATIVE"),
            ("auth-password-form", "ALTERNATIVE"),
        ]
        if actual_sequence == expected_sequence:
            cond_exec = next(
                (e for e in existing_execs if e.get("providerId") == "conditional-credential"),
                None,
            )
            config_id = cond_exec.get("authenticationConfig") if cond_exec else None
            if config_id:
                cfg_doc = request(
                    "GET",
                    realm_path + f"/authentication/config/{urllib.parse.quote(config_id, safe='')}",
                    token,
                    expected=(200, 404),
                )
                cfg = cfg_doc.get("config") if cfg_doc else None
                if (
                    cfg
                    and cfg.get("credentials") == "webauthn-passwordless"
                    and cfg.get("included", "false") == "false"
                ):
                    return
        # Rebuild stale or partial custom flow cleanly after temporarily switching browserFlow.
        realm_doc = request("GET", realm_path, token)
        if realm_doc.get("browserFlow") == BROWSER_FLOW_ALIAS:
            realm_doc["browserFlow"] = "browser"
            request("PUT", realm_path, token, realm_doc, expected=(204,))
        flow_id = urllib.parse.quote(flows[BROWSER_FLOW_ALIAS]["id"], safe="")
        request("DELETE", realm_path + f"/authentication/flows/{flow_id}", token, expected=(204,))

    request(
        "POST",
        realm_path + "/authentication/flows",
        token,
        {
            "alias": BROWSER_FLOW_ALIAS,
            "description": "proompteng SSO with 1-click Passkey (1Password), touch-only YubiKey (no PIN), and password fallback",
            "providerId": "basic-flow",
            "topLevel": True,
            "builtIn": False,
        },
        expected=(201,),
    )

    def add_exec(flow_alias: str, provider: str, requirement: str) -> dict:
        encoded = urllib.parse.quote(flow_alias, safe="")
        request(
            "POST",
            realm_path + f"/authentication/flows/{encoded}/executions/execution",
            token,
            {"provider": provider},
            expected=(201,),
        )
        execs = request(
            "GET", realm_path + f"/authentication/flows/{encoded}/executions", token
        )
        target = next(
            e for e in reversed(execs) if e.get("providerId") == provider
        )
        target["requirement"] = requirement
        request(
            "PUT",
            realm_path + f"/authentication/flows/{encoded}/executions",
            token,
            target,
            expected=(204,),
        )
        return target

    def add_subflow(parent_alias: str, subflow_alias: str, description: str, requirement: str) -> None:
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
        execs = request(
            "GET", realm_path + f"/authentication/flows/{encoded}/executions", token
        )
        target = next(
            e for e in reversed(execs) if e.get("displayName") == subflow_alias
        )
        target["requirement"] = requirement
        request(
            "PUT",
            realm_path + f"/authentication/flows/{encoded}/executions",
            token,
            target,
            expected=(204,),
        )

    add_exec(BROWSER_FLOW_ALIAS, "auth-cookie", "ALTERNATIVE")
    add_subflow(
        BROWSER_FLOW_ALIAS,
        FORMS_SUBFLOW_ALIAS,
        "Passkey or username-first sign-in",
        "ALTERNATIVE",
    )
    add_exec(FORMS_SUBFLOW_ALIAS, "auth-username-form", "REQUIRED")
    add_subflow(
        FORMS_SUBFLOW_ALIAS,
        VERIFICATION_SUBFLOW_ALIAS,
        "Verify credential unless first-page passkey already authenticated",
        "CONDITIONAL",
    )
    cond_target = add_exec(VERIFICATION_SUBFLOW_ALIAS, "conditional-credential", "REQUIRED")
    request(
        "POST",
        realm_path
        + f"/authentication/executions/{urllib.parse.quote(cond_target['id'], safe='')}/config",
        token,
        {
            "alias": PASSKEY_SKIP_CONFIG_ALIAS,
            "config": expected_skip_config,
        },
        expected=(201,),
    )
    add_subflow(
        VERIFICATION_SUBFLOW_ALIAS,
        VERIFY_METHODS_SUBFLOW_ALIAS,
        "Touch-only security key or password verification",
        "REQUIRED",
    )
    add_exec(VERIFY_METHODS_SUBFLOW_ALIAS, "webauthn-authenticator", "ALTERNATIVE")
    add_exec(VERIFY_METHODS_SUBFLOW_ALIAS, "auth-password-form", "ALTERNATIVE")


def reconcile_master_admin_broker(
    request, realm_path: str, token: str, desired_mappers: list[dict], platform_user_id: str
) -> None:
    """Wire master-realm SSO through platform so /platform-admins (and greg) have full Keycloak admin."""
    master_path = f"/admin/realms/{MASTER_REALM_NAME}"

    # 1. Reconcile confidential OIDC client in platform for the master realm broker.
    broker_client_doc = {
        "clientId": MASTER_ADMIN_CLIENT_ID,
        "name": "Keycloak Admin",
        "description": "proompteng master realm admin broker",
        "enabled": True,
        "protocol": "openid-connect",
        "publicClient": False,
        "standardFlowEnabled": True,
        "directAccessGrantsEnabled": False,
        "implicitFlowEnabled": False,
        "serviceAccountsEnabled": False,
        "fullScopeAllowed": True,
        "consentRequired": False,
        "redirectUris": [
            f"{PUBLIC_BASE_URL}/realms/{MASTER_REALM_NAME}/broker/{MASTER_IDP_ALIAS}/endpoint*",
        ],
        "webOrigins": [PUBLIC_BASE_URL],
        "attributes": {
            "pkce.code.challenge.required": "true",
            "pkce.code.challenge.method": "S256",
            "use.refresh.tokens": "true",
            "oauth2.device.authorization.grant.enabled": "false",
            "post.logout.redirect.uris": f"{PUBLIC_BASE_URL}/realms/{MASTER_REALM_NAME}/*",
        },
    }
    query = urllib.parse.urlencode({"clientId": MASTER_ADMIN_CLIENT_ID})
    found = request("GET", realm_path + "/clients?" + query, token)
    if found:
        client_url = realm_path + f"/clients/{urllib.parse.quote(found[0]['id'], safe='')}"
        existing_client = request("GET", client_url, token)
        existing_client.pop("secret", None)
        existing_client.update(broker_client_doc)
        request("PUT", client_url, token, existing_client, expected=(204,))
    else:
        request("POST", realm_path + "/clients", token, broker_client_doc, expected=(201,))
        found = request("GET", realm_path + "/clients?" + query, token)
        if not found:
            raise RuntimeError(f"Failed to resolve created client {MASTER_ADMIN_CLIENT_ID}")
        client_url = realm_path + f"/clients/{urllib.parse.quote(found[0]['id'], safe='')}"

    broker_secret = request("GET", client_url + "/client-secret", token).get("value")
    if not broker_secret:
        raise RuntimeError(f"Missing generated client secret for {MASTER_ADMIN_CLIENT_ID}")

    mapper_url = client_url + "/protocol-mappers/models"
    existing_mappers = request("GET", mapper_url, token)
    by_name = {m["name"]: m for m in existing_mappers}
    for wanted in desired_mappers:
        if wanted["name"] in by_name:
            current_mapper = dict(by_name[wanted["name"]])
            current_mapper["protocol"] = wanted["protocol"]
            current_mapper["protocolMapper"] = wanted["protocolMapper"]
            current_mapper["consentRequired"] = wanted["consentRequired"]
            current_mapper["config"] = wanted["config"]
            mapper_id = urllib.parse.quote(current_mapper["id"], safe="")
            request("PUT", mapper_url + f"/{mapper_id}", token, current_mapper, expected=(204,))
        else:
            request("POST", mapper_url, token, wanted, expected=(201,))

    # 2. Ensure non-interactive first-broker-login flow in master (no profile-review screen).
    master_flows = {
        flow["alias"]: flow
        for flow in request("GET", master_path + "/authentication/flows", token)
    }
    rebuild_broker_flow = MASTER_BROKER_FLOW_ALIAS not in master_flows
    if not rebuild_broker_flow:
        execs = request(
            "GET",
            master_path + f"/authentication/flows/{MASTER_BROKER_FLOW_ALIAS}/executions",
            token,
        )
        seq = [(e.get("providerId") or e.get("displayName"), e.get("requirement")) for e in execs]
        if seq != [("idp-create-user-if-unique", "REQUIRED")]:
            rebuild_broker_flow = True

    # Detach existing IdP before deleting a stale flow if needed.
    existing_idp = request(
        "GET",
        master_path + f"/identity-provider/instances/{MASTER_IDP_ALIAS}",
        token,
        expected=(200, 404),
    )
    if rebuild_broker_flow and MASTER_BROKER_FLOW_ALIAS in master_flows:
        if existing_idp and existing_idp.get("firstBrokerLoginFlowAlias") == MASTER_BROKER_FLOW_ALIAS:
            existing_idp["firstBrokerLoginFlowAlias"] = "first broker login"
            request(
                "PUT",
                master_path + f"/identity-provider/instances/{MASTER_IDP_ALIAS}",
                token,
                existing_idp,
                expected=(204,),
            )
        flow_id = urllib.parse.quote(master_flows[MASTER_BROKER_FLOW_ALIAS]["id"], safe="")
        request("DELETE", master_path + f"/authentication/flows/{flow_id}", token, expected=(204,))

    if rebuild_broker_flow:
        request(
            "POST",
            master_path + "/authentication/flows",
            token,
            {
                "alias": MASTER_BROKER_FLOW_ALIAS,
                "description": "Create federated proompteng user without interactive profile review",
                "providerId": "basic-flow",
                "topLevel": True,
                "builtIn": False,
            },
            expected=(201,),
        )
        request(
            "POST",
            master_path + f"/authentication/flows/{MASTER_BROKER_FLOW_ALIAS}/executions/execution",
            token,
            {"provider": "idp-create-user-if-unique"},
            expected=(201,),
        )
        execs = request(
            "GET",
            master_path + f"/authentication/flows/{MASTER_BROKER_FLOW_ALIAS}/executions",
            token,
        )
        target = next(e for e in reversed(execs) if e.get("providerId") == "idp-create-user-if-unique")
        target["requirement"] = "REQUIRED"
        request(
            "PUT",
            master_path + f"/authentication/flows/{MASTER_BROKER_FLOW_ALIAS}/executions",
            token,
            target,
            expected=(204,),
        )

    # 3. Reconcile master realm OIDC Identity Provider pointing back to platform.
    idp_doc = {
        "alias": MASTER_IDP_ALIAS,
        "displayName": "proompteng",
        "providerId": "oidc",
        "enabled": True,
        "trustEmail": True,
        "storeToken": False,
        "addReadTokenRoleOnCreate": False,
        "authenticateByDefault": False,
        "linkOnly": False,
        "hideOnLogin": False,
        "firstBrokerLoginFlowAlias": MASTER_BROKER_FLOW_ALIAS,
        "postBrokerLoginFlowAlias": (
            existing_idp.get("postBrokerLoginFlowAlias", "")
            if existing_idp is not None
            else ""
        ),
        "config": {
            "issuer": f"{PUBLIC_BASE_URL}/realms/{REALM_NAME}",
            "authorizationUrl": f"{PUBLIC_BASE_URL}/realms/{REALM_NAME}/protocol/openid-connect/auth",
            "logoutUrl": f"{PUBLIC_BASE_URL}/realms/{REALM_NAME}/protocol/openid-connect/logout",
            "tokenUrl": f"{LOOPBACK_BASE_URL}/realms/{REALM_NAME}/protocol/openid-connect/token",
            "userInfoUrl": f"{LOOPBACK_BASE_URL}/realms/{REALM_NAME}/protocol/openid-connect/userinfo",
            "jwksUrl": f"{LOOPBACK_BASE_URL}/realms/{REALM_NAME}/protocol/openid-connect/certs",
            "validateSignature": "true",
            "useJwksUrl": "true",
            "clientId": MASTER_ADMIN_CLIENT_ID,
            "clientSecret": broker_secret,
            "clientAuthMethod": "client_secret_post",
            "pkceEnabled": "true",
            "pkceMethod": "S256",
            "defaultScope": "openid email profile",
            "syncMode": "FORCE",
            "backchannelSupported": "false",
            "hideOnLoginPage": "false",
            "allowAdminRoleMapping": "true",
        },
    }
    if existing_idp is not None:
        updated_idp = dict(existing_idp)
        updated_idp.update(idp_doc)
        request(
            "PUT",
            master_path + f"/identity-provider/instances/{MASTER_IDP_ALIAS}",
            token,
            updated_idp,
            expected=(204,),
        )
    else:
        request(
            "POST",
            master_path + "/identity-provider/instances",
            token,
            idp_doc,
            expected=(201,),
        )

    # 4. Map platform-admins group to master realm's admin super-admin role on every login.
    idp_mapper_name = "platform-admins-to-master-admin"
    idp_mapper_doc = {
        "name": idp_mapper_name,
        "identityProviderAlias": MASTER_IDP_ALIAS,
        "identityProviderMapper": "oidc-role-idp-mapper",
        "config": {
            "syncMode": "FORCE",
            "claim": "groups",
            "claim.value": ADMIN_GROUP_NAME,
            "role": "admin",
        },
    }
    existing_idp_mappers = request(
        "GET",
        master_path + f"/identity-provider/instances/{MASTER_IDP_ALIAS}/mappers",
        token,
    )
    existing_role_mapper = next(
        (m for m in existing_idp_mappers if m.get("name") == idp_mapper_name), None
    )
    if existing_role_mapper is not None:
        updated_mapper = dict(existing_role_mapper)
        updated_mapper.update(idp_mapper_doc)
        mid = urllib.parse.quote(updated_mapper["id"], safe="")
        request(
            "PUT",
            master_path + f"/identity-provider/instances/{MASTER_IDP_ALIAS}/mappers/{mid}",
            token,
            updated_mapper,
            expected=(204,),
        )
    else:
        request(
            "POST",
            master_path + f"/identity-provider/instances/{MASTER_IDP_ALIAS}/mappers",
            token,
            idp_mapper_doc,
            expected=(201,),
        )

    # 5. Pre-provision and link greg in master with the admin super-admin role.
    master_users = request(
        "GET",
        master_path
        + "/users?"
        + urllib.parse.urlencode({"username": PRIMARY_USER["username"], "exact": "true"}),
        token,
    )
    if master_users:
        master_user_id = master_users[0]["id"]
        master_user_doc = request(
            "GET", master_path + f"/users/{urllib.parse.quote(master_user_id, safe='')}", token
        )
        changed = False
        for field in ("email", "emailVerified", "firstName", "lastName", "enabled"):
            if master_user_doc.get(field) != PRIMARY_USER[field]:
                master_user_doc[field] = PRIMARY_USER[field]
                changed = True
        if changed:
            request(
                "PUT",
                master_path + f"/users/{urllib.parse.quote(master_user_id, safe='')}",
                token,
                master_user_doc,
                expected=(204,),
            )
    else:
        request("POST", master_path + "/users", token, PRIMARY_USER, expected=(201,))
        master_users = request(
            "GET",
            master_path
            + "/users?"
            + urllib.parse.urlencode({"username": PRIMARY_USER["username"], "exact": "true"}),
            token,
        )
        master_user_id = master_users[0]["id"]

    encoded_master_uid = urllib.parse.quote(master_user_id, safe="")
    master_admin_role = request("GET", master_path + "/roles/admin", token)
    master_user_roles = request(
        "GET", master_path + f"/users/{encoded_master_uid}/role-mappings/realm", token
    )
    if not any(r.get("name") == "admin" for r in master_user_roles):
        request(
            "POST",
            master_path + f"/users/{encoded_master_uid}/role-mappings/realm",
            token,
            [{"id": master_admin_role["id"], "name": master_admin_role["name"]}],
            expected=(204,),
        )

    fed_links = request(
        "GET", master_path + f"/users/{encoded_master_uid}/federated-identity", token
    )
    desired_link = {
        "identityProvider": MASTER_IDP_ALIAS,
        "userId": platform_user_id,
        "userName": PRIMARY_USER["username"],
    }
    existing_link = next(
        (link for link in fed_links if link.get("identityProvider") == MASTER_IDP_ALIAS), None
    )
    if existing_link is None:
        request(
            "POST",
            master_path + f"/users/{encoded_master_uid}/federated-identity/{MASTER_IDP_ALIAS}",
            token,
            desired_link,
            expected=(204,),
        )
    elif existing_link.get("userId") != platform_user_id or existing_link.get("userName") != PRIMARY_USER["username"]:
        request(
            "DELETE",
            master_path + f"/users/{encoded_master_uid}/federated-identity/{MASTER_IDP_ALIAS}",
            token,
            expected=(204,),
        )
        request(
            "POST",
            master_path + f"/users/{encoded_master_uid}/federated-identity/{MASTER_IDP_ALIAS}",
            token,
            desired_link,
            expected=(204,),
        )


def bootstrap() -> None:
    root = Path(__file__).resolve().parent
    config = json.loads((root / "realm.json").read_text())

    base = required_env("KEYCLOAK_ADMIN_URL").rstrip("/")
    parsed = urllib.parse.urlsplit(base)
    if parsed.scheme not in {"http", "https"} or parsed.username or parsed.password:
        raise RuntimeError("Invalid fixed administrator endpoint")

    opener = urllib.request.build_opener(NoRedirect(), urllib.request.ProxyHandler({}))

    def request(method: str, path: str, token: str = "", data=None, form=None, expected=(200,)):
        headers = {"Accept": "application/json"}
        body = None
        if data is not None:
            body = json.dumps(data).encode()
            headers["Content-Type"] = "application/json"
        if form is not None:
            body = urllib.parse.urlencode(form).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(base + path, body, headers, method=method)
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
            raise RuntimeError(f"Unexpected Keycloak response status {status} on {method} {path}")
        return json.loads(payload) if payload else None

    token = None
    for attempt in range(60):
        try:
            token = request(
                "POST",
                "/realms/master/protocol/openid-connect/token",
                form={
                    "client_id": "admin-cli",
                    "grant_type": "password",
                    "username": required_env("KEYCLOAK_ADMIN_USERNAME"),
                    "password": required_env("KEYCLOAK_ADMIN_PASSWORD"),
                },
            )["access_token"]
            break
        except (RuntimeError, urllib.error.URLError):
            if attempt == 59:
                raise RuntimeError("Keycloak administrator login unavailable") from None
            time.sleep(2)

    realm_path = f"/admin/realms/{REALM_NAME}"
    existing = request("GET", realm_path, token, expected=(200, 404))
    if existing is None:
        create_doc = {"realm": REALM_NAME}
        for key in REALM_MANAGED_KEYS:
            if key in config:
                create_doc[key] = config[key]
        request("POST", "/admin/realms", token, create_doc, expected=(201,))

    # Ensure account & account-console remain enabled for self-service YubiKey / Passkey enrollment.
    for builtin_client in ("account", "account-console"):
        query = urllib.parse.urlencode({"clientId": builtin_client})
        found = request("GET", realm_path + "/clients?" + query, token)
        if found and not found[0].get("enabled", True):
            cid = urllib.parse.quote(found[0]["id"], safe="")
            doc = request("GET", realm_path + f"/clients/{cid}", token)
            doc["enabled"] = True
            request("PUT", realm_path + f"/clients/{cid}", token, doc, expected=(204,))

    # Enable both 1-click Passkey (1Password / Touch ID) and touch-only Security key (YubiKey, no PIN).
    required_actions = request(
        "GET", realm_path + "/authentication/required-actions", token
    )
    existing_actions = {action["alias"]: action for action in required_actions}
    for alias, enabled, name in (
        ("webauthn-register-passwordless", True, "Passkey (1Password / Touch ID)"),
        ("webauthn-register", True, "Security key (YubiKey touch-only, no PIN)"),
    ):
        if alias in existing_actions:
            action = dict(existing_actions[alias])
            action["enabled"] = enabled
            action["defaultAction"] = False
            action["name"] = name
            request(
                "PUT",
                realm_path + f"/authentication/required-actions/{urllib.parse.quote(alias, safe='')}",
                token,
                action,
                expected=(204,),
            )

    # Reconcile browser flow, then apply realm settings + browserFlow binding.
    reconcile_browser_flow(request, realm_path, token)
    realm_doc = request("GET", realm_path, token)
    for key in REALM_MANAGED_KEYS:
        if key in config:
            realm_doc[key] = config[key]
    realm_doc["browserFlow"] = config["browserFlow"]
    request("PUT", realm_path, token, realm_doc, expected=(204,))

    # Ensure platform-admin realm role exists.
    role = request(
        "GET",
        realm_path + f"/roles/{urllib.parse.quote(ADMIN_ROLE_NAME, safe='')}",
        token,
        expected=(200, 404),
    )
    if role is None:
        request(
            "POST",
            realm_path + "/roles",
            token,
            {"name": ADMIN_ROLE_NAME, "description": "proompteng platform administrator"},
            expected=(201,),
        )
        role = request(
            "GET",
            realm_path + f"/roles/{urllib.parse.quote(ADMIN_ROLE_NAME, safe='')}",
            token,
        )

    # Ensure /platform-admins group exists and carries platform-admin role.
    groups = request(
        "GET",
        realm_path + "/groups?" + urllib.parse.urlencode({"search": ADMIN_GROUP_NAME, "exact": "true"}),
        token,
    )
    admin_group = next((g for g in groups if g.get("name") == ADMIN_GROUP_NAME), None)
    if admin_group is None:
        request(
            "POST",
            realm_path + "/groups",
            token,
            {"name": ADMIN_GROUP_NAME},
            expected=(201,),
        )
        groups = request(
            "GET",
            realm_path + "/groups?" + urllib.parse.urlencode({"search": ADMIN_GROUP_NAME, "exact": "true"}),
            token,
        )
        admin_group = next(g for g in groups if g.get("name") == ADMIN_GROUP_NAME)
    group_id = urllib.parse.quote(admin_group["id"], safe="")
    group_roles = request(
        "GET", realm_path + f"/groups/{group_id}/role-mappings/realm", token
    )
    if not any(r.get("name") == ADMIN_ROLE_NAME for r in group_roles):
        request(
            "POST",
            realm_path + f"/groups/{group_id}/role-mappings/realm",
            token,
            [{"id": role["id"], "name": role["name"]}],
            expected=(204,),
        )

    # Ensure primary operator user exists without overwriting passwords or enrolled WebAuthn keys.
    users = request(
        "GET",
        realm_path
        + "/users?"
        + urllib.parse.urlencode({"username": PRIMARY_USER["username"], "exact": "true"}),
        token,
    )
    if users:
        user_id = users[0]["id"]
        user_doc = request(
            "GET", realm_path + f"/users/{urllib.parse.quote(user_id, safe='')}", token
        )
        updated = False
        for field in ("email", "emailVerified", "firstName", "lastName", "enabled"):
            if user_doc.get(field) != PRIMARY_USER[field]:
                user_doc[field] = PRIMARY_USER[field]
                updated = True
        if updated:
            request(
                "PUT",
                realm_path + f"/users/{urllib.parse.quote(user_id, safe='')}",
                token,
                user_doc,
                expected=(204,),
            )
    else:
        request("POST", realm_path + "/users", token, PRIMARY_USER, expected=(201,))
        users = request(
            "GET",
            realm_path
            + "/users?"
            + urllib.parse.urlencode({"username": PRIMARY_USER["username"], "exact": "true"}),
            token,
        )
        user_id = users[0]["id"]

    encoded_user_id = urllib.parse.quote(user_id, safe="")
    credentials = request(
        "GET", realm_path + f"/users/{encoded_user_id}/credentials", token
    )
    if not credentials:
        request(
            "PUT",
            realm_path + f"/users/{encoded_user_id}/reset-password",
            token,
            {
                "type": "password",
                "value": required_env("PLATFORM_USER_PASSWORD"),
                "temporary": False,
            },
            expected=(204,),
        )

    user_groups = request(
        "GET", realm_path + f"/users/{encoded_user_id}/groups", token
    )
    if not any(g.get("id") == admin_group["id"] for g in user_groups):
        request(
            "PUT",
            realm_path + f"/users/{encoded_user_id}/groups/{group_id}",
            token,
            expected=(204,),
        )

    user_roles = request(
        "GET", realm_path + f"/users/{encoded_user_id}/role-mappings/realm", token
    )
    if not any(r.get("name") == ADMIN_ROLE_NAME for r in user_roles):
        request(
            "POST",
            realm_path + f"/users/{encoded_user_id}/role-mappings/realm",
            token,
            [{"id": role["id"], "name": role["name"]}],
            expected=(204,),
        )

    # Grant built-in realm-management:realm-admin so /platform-admins and greg can administer the platform realm.
    rm_clients = request(
        "GET",
        realm_path + "/clients?" + urllib.parse.urlencode({"clientId": "realm-management"}),
        token,
    )
    if rm_clients:
        rm_client_id = urllib.parse.quote(rm_clients[0]["id"], safe="")
        realm_admin_role = request(
            "GET",
            realm_path + f"/clients/{rm_client_id}/roles/realm-admin",
            token,
            expected=(200, 404),
        )
        if realm_admin_role is not None:
            role_payload = [{"id": realm_admin_role["id"], "name": realm_admin_role["name"]}]
            group_client_roles = request(
                "GET",
                realm_path + f"/groups/{group_id}/role-mappings/clients/{rm_client_id}",
                token,
            )
            if not any(r.get("name") == "realm-admin" for r in group_client_roles):
                request(
                    "POST",
                    realm_path + f"/groups/{group_id}/role-mappings/clients/{rm_client_id}",
                    token,
                    role_payload,
                    expected=(204,),
                )
            user_client_roles = request(
                "GET",
                realm_path + f"/users/{encoded_user_id}/role-mappings/clients/{rm_client_id}",
                token,
            )
            if not any(r.get("name") == "realm-admin" for r in user_client_roles):
                request(
                    "POST",
                    realm_path + f"/users/{encoded_user_id}/role-mappings/clients/{rm_client_id}",
                    token,
                    role_payload,
                    expected=(204,),
                )

    # Reconcile MCP resource scopes, audience mappers, and realm-wide CIMD policy.
    mcp_config = config.get("mcp") or {}
    scope_ids = reconcile_mcp_resources_and_cimd(request, realm_path, token, mcp_config)
    ensure_offline_access_roles(request, realm_path, token, mcp_config.get("offlineAccessUsers", []))

    # Reconcile all OIDC clients, secrets, scopes, and groups/roles protocol mappers.
    desired_mappers = build_protocol_mappers()
    for client_spec in config["clients"]:
        public_client = bool(client_spec.get("publicClient", False))
        secret = None if public_client else required_env(client_spec["secretEnv"])
        client_doc = build_client_doc(client_spec, secret)
        query = urllib.parse.urlencode({"clientId": client_spec["clientId"]})
        found = request("GET", realm_path + "/clients?" + query, token)
        if found:
            resource_id = found[0]["id"]
            client_url = realm_path + f"/clients/{urllib.parse.quote(resource_id, safe='')}"
            existing_client = request("GET", client_url, token)
            existing_client.update(client_doc)
            if public_client:
                existing_client.pop("secret", None)
            request("PUT", client_url, token, existing_client, expected=(204,))
        else:
            request("POST", realm_path + "/clients", token, client_doc, expected=(201,))
            found = request("GET", realm_path + "/clients?" + query, token)
            if not found:
                raise RuntimeError(f"Failed to resolve created client {client_spec['clientId']}")
            resource_id = found[0]["id"]
            client_url = realm_path + f"/clients/{urllib.parse.quote(resource_id, safe='')}"

        if not public_client:
            actual_secret = request("GET", client_url + "/client-secret", token).get("value")
            if actual_secret != secret:
                raise RuntimeError(
                    f"Client secret reconciliation failed for {client_spec['clientId']}"
                )

        default_scopes = client_spec.get("defaultClientScopes")
        optional_scopes = client_spec.get("optionalClientScopes")
        if default_scopes is not None or optional_scopes is not None:
            reconcile_client_scopes(
                request,
                client_url,
                token,
                scope_ids,
                default_scopes or [],
                optional_scopes or [],
            )

        mapper_url = client_url + "/protocol-mappers/models"
        for wanted in desired_mappers:
            reconcile_protocol_mapper(request, mapper_url, token, wanted)

    reconcile_master_admin_broker(request, realm_path, token, desired_mappers, user_id)
    retire_legacy_master_mcp(request, token, mcp_config.get("retireMaster") or {})

    print(
        f"Reconciled Keycloak {REALM_NAME} realm, master admin SSO broker, MCP CIMD + RFC 8707 scopes, "
        f"WebAuthn/Passkey policies, user {PRIMARY_USER['username']}, and {len(config['clients'])} OIDC clients"
    )


if __name__ == "__main__":
    bootstrap()
