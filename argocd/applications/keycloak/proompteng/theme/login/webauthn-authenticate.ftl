<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<#assign isIdentifiedKey = (isUserIdentified?? && ((isUserIdentified?is_boolean && isUserIdentified) || (isUserIdentified?is_string && isUserIdentified == "true")))>
<@layout.registrationLayout displayInfo=(realm.registrationAllowed && !registrationDisabled??); section>
    <#if section = "title">
        <#if isIdentifiedKey>${msg("proomptengSecurityKeyAuthTitle")}<#else>${msg("webauthn-login-title")}</#if>
    <#elseif section = "header">
        <#if isIdentifiedKey>${msg("proomptengSecurityKeyAuthTitle")}<#else>${msg("webauthn-login-title")}</#if>
    <#elseif section = "form">
        <#if auth?has_content && auth.attemptedUsername?has_content>
            <div class="pt-account-pill">
                <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="12" cy="8" r="4" />
                    <path d="M5 20a7 7 0 0 1 14 0" />
                </svg>
                <span>${auth.attemptedUsername}</span>
            </div>
        </#if>

        <div id="kc-form-webauthn">
            <form id="webauth" action="${url.loginAction}" method="post" hidden>
                <input type="hidden" id="clientDataJSON" name="clientDataJSON" />
                <input type="hidden" id="authenticatorData" name="authenticatorData" />
                <input type="hidden" id="signature" name="signature" />
                <input type="hidden" id="credentialId" name="credentialId" />
                <input type="hidden" id="userHandle" name="userHandle" />
                <input type="hidden" id="error" name="error" />
            </form>

            <#if authenticators?? && authenticators.authenticators?has_content>
                <form id="authn_select" hidden>
                    <#list authenticators.authenticators as authenticator>
                        <input type="hidden" name="authn_use_chk" value="${authenticator.credentialId}" />
                    </#list>
                </form>

                <#if isIdentifiedKey>
                    <ul class="pt-key-list" aria-label="${msg("webauthn-available-authenticators")}">
                        <#list authenticators.authenticators as authenticator>
                            <li class="pt-key-chip">
                                <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <rect x="6" y="3" width="12" height="18" rx="2" />
                                    <circle cx="12" cy="12" r="2.2" />
                                </svg>
                                <span>${authenticator.label}</span>
                            </li>
                        </#list>
                    </ul>
                </#if>
            </#if>

            <div id="kc-form-buttons" class="pt-actions">
                <button id="authenticateWebAuthnButton" type="button" autofocus class="pt-btn pt-btn-primary pt-btn-passkey">
                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <circle cx="8.5" cy="14.5" r="4.5" />
                        <path d="M12 11.5 20.5 3" />
                        <path d="M17.5 6 20 8.5" />
                        <path d="M14.5 9 17 11.5" />
                    </svg>
                    <span class="pt-btn-label"><#if isIdentifiedKey>${msg("proomptengSecurityKeyAuthButton")}<#else>${msg("webauthn-doAuthenticate")}</#if></span>
                </button>
            </div>
        </div>

        <script type="module">
            <#outputformat "JavaScript">
            import { authenticateByWebAuthn } from ${(url.resourcesPath + "/js/webauthnAuthenticate.js?v=20261129d")?c};

            const authButton = document.getElementById("authenticateWebAuthnButton");
            const labelEl = authButton?.querySelector(".pt-btn-label");
            const idleLabel = <#if isIdentifiedKey>${msg("proomptengSecurityKeyAuthButton")?c}<#else>${msg("webauthn-doAuthenticate")?c}</#if>;
            const pendingLabel = <#if isIdentifiedKey>${msg("proomptengSecurityKeyAuthPending")?c}<#else>${msg("proomptengAuthenticatePending")?c}</#if>;
            const input = {
                isUserIdentified: ${isUserIdentified},
                securityKeyOnly: <#if isIdentifiedKey>true<#else>false</#if>,
                challenge: ${challenge?c},
                userVerification: ${userVerification?c},
                rpId: ${rpId?c},
                createTimeout: ${createTimeout?c},
                errmsg: ${msg("webauthn-unsupported-browser-text")?c},
            };

            let inFlight = false;
            if (authButton) {
                authButton.addEventListener("click", async () => {
                    if (inFlight) {
                        return;
                    }
                    inFlight = true;
                    authButton.disabled = true;
                    authButton.setAttribute("aria-busy", "true");
                    if (labelEl) {
                        labelEl.textContent = pendingLabel;
                    }
                    try {
                        const status = await authenticateByWebAuthn(input);
                        if (status === "cancelled") {
                            inFlight = false;
                            authButton.disabled = false;
                            authButton.removeAttribute("aria-busy");
                            if (labelEl) {
                                labelEl.textContent = idleLabel;
                            }
                        }
                    } catch {
                        inFlight = false;
                        authButton.disabled = false;
                        authButton.removeAttribute("aria-busy");
                        if (labelEl) {
                            labelEl.textContent = idleLabel;
                        }
                    }
                });
            }
            </#outputformat>
        </script>
    <#elseif section = "info">
        <#if realm.registrationAllowed && !registrationDisabled??>
            <div id="kc-registration">
                <span>${msg("noAccount")} <a href="${url.registrationUrl}">${msg("doRegister")}</a></span>
            </div>
        </#if>
    </#if>
</@layout.registrationLayout>
