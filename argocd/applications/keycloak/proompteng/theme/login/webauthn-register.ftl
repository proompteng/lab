<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<#import "password-commons.ftl" as passwordCommons>
<#assign hasCancel = (!isSetRetry?has_content && isAppInitiatedAction?has_content)>
<#assign isSecurityKey = (authenticatorAttachment?? && authenticatorAttachment == "cross-platform")>
<@layout.registrationLayout; section>
    <#if section = "title">
        <#if isSecurityKey>${msg("proomptengSecurityKeyRegisterTitle")}<#else>${msg("webauthn-registration-title")}</#if>
    <#elseif section = "header">
        <#if isSecurityKey>${msg("proomptengSecurityKeyRegisterTitle")}<#else>${msg("webauthn-registration-title")}</#if>
    <#elseif section = "form">
        <form id="register" class="pt-form" action="${url.loginAction}" method="post">
            <input type="hidden" id="clientDataJSON" name="clientDataJSON" />
            <input type="hidden" id="attestationObject" name="attestationObject" />
            <input type="hidden" id="publicKeyCredentialId" name="publicKeyCredentialId" />
            <input type="hidden" id="authenticatorLabel" name="authenticatorLabel" />
            <input type="hidden" id="transports" name="transports" />
            <input type="hidden" id="authenticatorAttachment" name="authenticatorAttachment" />
            <input type="hidden" id="error" name="error" />

            <div class="pt-field">
                <div class="pt-label-row">
                    <label for="passkeyLabelInput" class="pt-label"><#if isSecurityKey>${msg("proomptengSecurityKeyNameLabel")}<#else>${msg("proomptengPasskeyNameLabel")}</#if></label>
                    <span class="pt-label-meta">${msg("proomptengPasskeyNameOptional")}</span>
                </div>
                <input id="passkeyLabelInput"
                       class="pt-input"
                       type="text"
                       maxlength="64"
                       autocomplete="off"
                       placeholder="<#if isSecurityKey>${msg("proomptengSecurityKeyNamePlaceholder")}<#else>${msg("proomptengPasskeyNamePlaceholder")}</#if>"
                       aria-describedby="passkeyLabelHint" />
                <p id="passkeyLabelHint" class="pt-hint">${msg("proomptengPasskeyNameHint")}</p>
            </div>

            <div class="pt-options">
                <@passwordCommons.logoutOtherSessions />
            </div>

            <div class="pt-actions<#if hasCancel> pt-actions-split</#if>">
                <#if hasCancel>
                    <button type="submit"
                            form="kc-webauthn-settings-form"
                            class="pt-btn pt-btn-secondary"
                            id="cancelWebAuthnAIA"
                            name="cancel-aia"
                            value="true">${msg("doCancel")}</button>
                </#if>
                <button type="button" class="pt-btn pt-btn-primary" id="registerWebAuthn">
                    <span class="pt-btn-label"><#if isSecurityKey>${msg("proomptengSecurityKeyRegisterButton")}<#else>${msg("doRegisterSecurityKey")}</#if></span>
                </button>
            </div>
        </form>

        <#if hasCancel>
            <form action="${url.loginAction}" id="kc-webauthn-settings-form" method="post" hidden></form>
        </#if>

        <script type="module">
            <#outputformat "JavaScript">
            import { registerByWebAuthn } from ${(url.resourcesPath + "/js/webauthnRegister.js?v=20261129d")?c};

            const registerForm = document.getElementById("register");
            const registerButton = document.getElementById("registerWebAuthn");
            const labelEl = registerButton?.querySelector(".pt-btn-label");
            const labelInput = document.getElementById("passkeyLabelInput");
            const idleLabel = <#if isSecurityKey>${msg("proomptengSecurityKeyRegisterButton")?c}<#else>${msg("doRegisterSecurityKey")?c}</#if>;
            const pendingLabel = <#if isSecurityKey>${msg("proomptengSecurityKeyRegisterPending")?c}<#else>${msg("proomptengRegisterPending")?c}</#if>;

            let inFlight = false;

            async function startRegistration() {
                if (inFlight || !registerButton) {
                    return;
                }
                inFlight = true;
                registerButton.disabled = true;
                registerButton.setAttribute("aria-busy", "true");
                if (labelEl) {
                    labelEl.textContent = pendingLabel;
                }

                const input = {
                    challenge: ${challenge?c},
                    userid: ${userid?c},
                    username: ${username?c},
                    signatureAlgorithms: [<#list signatureAlgorithms as sigAlg>${sigAlg?c},</#list>],
                    rpEntityName: ${rpEntityName?c},
                    rpId: ${rpId?c},
                    attestationConveyancePreference: ${attestationConveyancePreference?c},
                    authenticatorAttachment: ${authenticatorAttachment?c},
                    requireResidentKey: ${requireResidentKey?c},
                    residentKey: ${residentKey?c},
                    userVerificationRequirement: ${userVerificationRequirement?c},
                    createTimeout: ${createTimeout?c},
                    excludeCredentialIds: ${excludeCredentialIds?c},
                    customLabel: labelInput ? labelInput.value : "",
                    initLabel: ${msg("webauthn-registration-init-label")?c},
                    errmsg: ${msg("webauthn-unsupported-browser-text")?c},
                };

                try {
                    const status = await registerByWebAuthn(input);
                    if (status === "cancelled") {
                        inFlight = false;
                        registerButton.disabled = false;
                        registerButton.removeAttribute("aria-busy");
                        if (labelEl) {
                            labelEl.textContent = idleLabel;
                        }
                    }
                } catch {
                    inFlight = false;
                    registerButton.disabled = false;
                    registerButton.removeAttribute("aria-busy");
                    if (labelEl) {
                        labelEl.textContent = idleLabel;
                    }
                }
            }

            if (registerButton) {
                registerButton.addEventListener("click", startRegistration);
            }
            if (registerForm) {
                registerForm.addEventListener("submit", (event) => {
                    const hasPayload = Boolean(
                        document.getElementById("clientDataJSON")?.value ||
                        document.getElementById("error")?.value,
                    );
                    if (!hasPayload) {
                        event.preventDefault();
                        startRegistration();
                    }
                });
            }
            </#outputformat>
        </script>
    </#if>
</@layout.registrationLayout>
