<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayInfo=(realm.registrationAllowed && !registrationDisabled??); section>
    <#if section = "title">
        ${msg("webauthn-login-title")}
    <#elseif section = "header">
        ${msg("webauthn-login-title")}
    <#elseif section = "form">
        <div id="kc-form-webauthn">
            <form id="webauth" action="${url.loginAction}" method="post" hidden>
                <input type="hidden" id="clientDataJSON" name="clientDataJSON" />
                <input type="hidden" id="authenticatorData" name="authenticatorData" />
                <input type="hidden" id="signature" name="signature" />
                <input type="hidden" id="credentialId" name="credentialId" />
                <input type="hidden" id="userHandle" name="userHandle" />
                <input type="hidden" id="error" name="error" />
            </form>

            <#if authenticators??>
                <form id="authn_select" hidden>
                    <#list authenticators.authenticators as authenticator>
                        <input type="hidden" name="authn_use_chk" value="${authenticator.credentialId}" />
                    </#list>
                </form>
            </#if>

            <div id="kc-form-buttons" class="pt-actions">
                <button id="authenticateWebAuthnButton" type="button" class="pt-btn pt-btn-primary pt-btn-passkey">
                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <circle cx="8.5" cy="14.5" r="4.5" />
                        <path d="M12 11.5 20.5 3" />
                        <path d="M17.5 6 20 8.5" />
                        <path d="M14.5 9 17 11.5" />
                    </svg>
                    <span class="pt-btn-label">${msg("webauthn-doAuthenticate")}</span>
                </button>
            </div>
        </div>

        <script type="module">
            <#outputformat "JavaScript">
            import { authenticateByWebAuthn } from ${(url.resourcesPath + "/js/webauthnAuthenticate.js?v=20261129c")?c};

            const authButton = document.getElementById("authenticateWebAuthnButton");
            const labelEl = authButton?.querySelector(".pt-btn-label");
            const idleLabel = ${msg("webauthn-doAuthenticate")?c};
            const pendingLabel = ${msg("proomptengAuthenticatePending")?c};
            const input = {
                isUserIdentified: ${isUserIdentified},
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
