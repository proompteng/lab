<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<#assign hasPasskey = enableWebAuthnConditionalUI?has_content>
<#assign hasPromotedSocial = (!hasPasskey && realm.password && social?? && social.providers?has_content)>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username','password') displayInfo=(realm.password && realm.registrationAllowed && !registrationDisabled??); section>
    <#if section = "header">
        ${msg("loginAccountTitle")}
    <#elseif section = "form">
        <#if hasPasskey>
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

            <button id="authenticateWebAuthnButton" type="button" class="pt-btn pt-btn-primary pt-btn-passkey">
                <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="8.5" cy="14.5" r="4.5" />
                    <path d="M12 11.5 20.5 3" />
                    <path d="M17.5 6 20 8.5" />
                    <path d="M14.5 9 17 11.5" />
                </svg>
                <span class="pt-btn-label">${msg("webauthn-doAuthenticate")}</span>
            </button>

            <#if realm.password>
                <div class="pt-divider" role="separator"><span>${msg("proomptengDividerOr")}</span></div>
            </#if>

            <script type="module">
                <#outputformat "JavaScript">
                import { authenticateByWebAuthn } from ${(url.resourcesPath + "/js/webauthnAuthenticate.js?v=20261129d")?c};

                const authButton = document.getElementById("authenticateWebAuthnButton");
                const labelEl = authButton?.querySelector(".pt-btn-label");
                const idleLabel = ${msg("webauthn-doAuthenticate")?c};
                const pendingLabel = ${msg("proomptengAuthenticatePending")?c};
                const args = {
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
                            const status = await authenticateByWebAuthn(args);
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
        <#elseif hasPromotedSocial>
            <ul class="pt-social-list">
                <#list social.providers as p>
                    <li>
                        <a data-once-link id="social-${p.alias}" class="pt-btn pt-btn-primary pt-btn-passkey" href="${p.loginUrl}">
                            <span>${msg("proomptengSignInWithProvider", p.displayName!)}</span>
                        </a>
                    </li>
                </#list>
            </ul>
            <div class="pt-divider" role="separator"><span>${msg("proomptengDividerOr")}</span></div>
        </#if>

        <div id="kc-form">
            <div id="kc-form-wrapper">
                <#if realm.password>
                    <form id="kc-form-login" class="pt-form" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post">
                        <#if !usernameHidden??>
                            <div class="pt-field">
                                <label for="username" class="pt-label"><#if !realm.loginWithEmailAllowed>${msg("username")}<#elseif !realm.registrationEmailAsUsername>${msg("usernameOrEmail")}<#else>${msg("email")}</#if></label>
                                <input id="username"
                                       class="pt-input"
                                       name="username"
                                       value="${(login.username!'')}"
                                       type="text"
                                       <#if !hasPasskey && !hasPromotedSocial>autofocus</#if>
                                       autocomplete="username"
                                       autocapitalize="none"
                                       spellcheck="false"
                                       aria-invalid="<#if messagesPerField.existsError('username','password')>true</#if>"
                                       dir="ltr" />
                                <#if messagesPerField.existsError('username','password')>
                                    <span id="input-error" class="pt-field-error" aria-live="polite">
                                        ${kcSanitize(messagesPerField.getFirstError('username','password'))?no_esc}
                                    </span>
                                </#if>
                            </div>
                        </#if>

                        <div class="pt-field">
                            <label for="password" class="pt-label">${msg("password")}</label>
                            <div class="pt-password-wrap" dir="ltr">
                                <input id="password"
                                       class="pt-input pt-input-password"
                                       name="password"
                                       type="password"
                                       autocomplete="current-password"
                                       aria-invalid="<#if messagesPerField.existsError('username','password')>true</#if>" />
                                <button class="pt-password-toggle"
                                        type="button"
                                        aria-label="${msg("showPassword")}"
                                        aria-controls="password"
                                        data-password-toggle
                                        data-icon-show="fa fa-eye"
                                        data-icon-hide="fa fa-eye-slash"
                                        data-label-show="${msg('showPassword')}"
                                        data-label-hide="${msg('hidePassword')}">
                                    <i class="fa fa-eye" aria-hidden="true"></i>
                                </button>
                            </div>
                            <#if usernameHidden?? && messagesPerField.existsError('username','password')>
                                <span id="input-error" class="pt-field-error" aria-live="polite">
                                    ${kcSanitize(messagesPerField.getFirstError('username','password'))?no_esc}
                                </span>
                            </#if>
                        </div>

                        <#if (realm.rememberMe && !usernameHidden??) || realm.resetPasswordAllowed>
                            <div class="pt-options">
                                <#if realm.rememberMe && !usernameHidden??>
                                    <label class="pt-check" for="rememberMe">
                                        <input id="rememberMe" name="rememberMe" type="checkbox"<#if !(login?? && login.username?has_content) || (login?? && login.rememberMe??)> checked</#if> />
                                        <span>${msg("rememberMe")}</span>
                                    </label>
                                </#if>
                                <#if realm.resetPasswordAllowed>
                                    <a class="pt-link" href="${url.loginResetCredentialsUrl}">${msg("doForgotPassword")}</a>
                                </#if>
                            </div>
                        </#if>

                        <div id="kc-form-buttons" class="pt-actions">
                            <input type="hidden" id="id-hidden-input" name="credentialId" <#if auth.selectedCredential?has_content>value="${auth.selectedCredential}"</#if> />
                            <button name="login"
                                    id="kc-login"
                                    type="submit"
                                    class="pt-btn <#if hasPasskey || hasPromotedSocial>pt-btn-secondary<#else>pt-btn-primary</#if>">
                                <#if hasPasskey || hasPromotedSocial>${msg("proomptengSignInWithPassword")}<#else>${msg("doLogIn")}</#if>
                            </button>
                        </div>
                    </form>
                </#if>
            </div>
        </div>
        <script type="module" src="${url.resourcesPath}/js/passwordVisibility.js"></script>
    <#elseif section = "info">
        <#if realm.password && realm.registrationAllowed && !registrationDisabled??>
            <div id="kc-registration-container">
                <div id="kc-registration">
                    <span>${msg("noAccount")} <a href="${url.registrationUrl}">${msg("doRegister")}</a></span>
                </div>
            </div>
        </#if>
    <#elseif section = "socialProviders">
        <#if !hasPromotedSocial && realm.password && social?? && social.providers?has_content>
            <div id="kc-social-providers" class="pt-social">
                <div class="pt-divider" role="separator"><span>${msg("identity-provider-login-label")}</span></div>
                <ul class="pt-social-list">
                    <#list social.providers as p>
                        <li>
                            <a data-once-link id="social-${p.alias}" class="pt-btn pt-btn-secondary" href="${p.loginUrl}">
                                <span>${msg("proomptengSignInWithProvider", p.displayName!)}</span>
                            </a>
                        </li>
                    </#list>
                </ul>
            </div>
        </#if>
    </#if>
</@layout.registrationLayout>
