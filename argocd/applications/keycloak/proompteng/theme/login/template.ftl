<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "theme-resources.ftl" as themeResourceTags>
<#macro registrationLayout bodyClass="" displayInfo=false displayMessage=true displayRequiredFields=false>
<#assign hasClientName = (client?? && client.name?has_content)>
<#assign appDisplayName = hasClientName?then(advancedMsg(client.name), realm.displayName!'proompteng')>
<#assign isSignInPage = (pageId == "login" || pageId == "login-username" || pageId == "login-password" || pageId == "select-authenticator")>
<#assign isCrossPlatformRegister = (pageId == "webauthn-register" && authenticatorAttachment?? && authenticatorAttachment == "cross-platform")>
<#assign isIdentifiedWebAuthn = (pageId == "webauthn-authenticate" && isUserIdentified?? && ((isUserIdentified?is_boolean && isUserIdentified) || (isUserIdentified?is_string && isUserIdentified == "true")))>
<!DOCTYPE html>
<html class="pt-html ${properties.kcHtmlClass!}" lang="${lang}"<#if realm.internationalizationEnabled> dir="${(locale.rtl)?then('rtl','ltr')}"</#if>>

<head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title><#if hasClientName && isSignInPage>${appDisplayName} · proompteng<#elseif pageId == "login-oauth2-device-verify-user-code">${msg("oauth2DeviceVerificationTitle")} · proompteng<#elseif pageId == "login-oauth-grant">${msg("oauthGrantTitle", appDisplayName)} · proompteng<#elseif pageId == "logout-confirm">${msg("logoutConfirmTitle")} · proompteng<#elseif pageId == "login-config-totp">${msg("loginTotpTitle")} · proompteng<#elseif pageId == "login-recovery-authn-code-config">${msg("recovery-code-config-header")} · proompteng<#elseif pageId == "login-update-password">${msg("updatePasswordTitle")} · proompteng<#elseif pageId == "error">${msg("errorTitle")} · proompteng<#else>${msg("proomptengPageTitle")}</#if></title>
    <meta name="color-scheme" content="dark" />
    <link rel="icon" type="image/svg+xml" href="${url.resourcesPath}/img/proompteng-mark.svg?v=20261214b" />
    <link rel="preload" href="${url.resourcesPath}/fonts/GeistSans.woff2" as="font" type="font/woff2" crossorigin />
    <#if themeResources?? && themeResources.stylesCommon?has_content>
        <@themeResourceTags.renderStyles themeResources.stylesCommon url.resourcesCommonPath />
    <#elseif properties.stylesCommon?has_content>
        <#list properties.stylesCommon?split(' ') as style>
            <link href="${url.resourcesCommonPath}/${style}" rel="stylesheet" />
        </#list>
    </#if>
    <#if properties.styles?has_content>
        <#list properties.styles?split(' ') as style>
            <link href="${url.resourcesPath}/${style}?v=20261214b" rel="stylesheet" />
        </#list>
    <#elseif themeResources?? && themeResources.styles?has_content>
        <@themeResourceTags.renderStyles themeResources.styles url.resourcesPath />
    </#if>
    <#if themeResources?? && themeResources.scripts?has_content>
        <@themeResourceTags.renderScripts themeResources.scripts url.resourcesPath "text/javascript" />
    <#elseif properties.scripts?has_content>
        <#list properties.scripts?split(' ') as script>
            <script src="${url.resourcesPath}/${script}" type="text/javascript"></script>
        </#list>
    </#if>
    <script type="importmap">
        {
            "imports": {
                "rfc4648": "${url.resourcesCommonPath}/vendor/rfc4648/rfc4648.js"
            }
        }
    </script>
    <script src="${url.resourcesPath}/js/menu-button-links.js" type="module"></script>
    <#if scripts??>
        <#list scripts as script>
            <script src="${script}" type="text/javascript"></script>
        </#list>
    </#if>
    <script type="module">
        <#outputformat "JavaScript">
        import { startSessionPolling } from ${(url.resourcesPath + "/js/authChecker.js")?c};

        startSessionPolling(
            ${url.ssoLoginInOtherTabsUrl?c}
        );
        </#outputformat>
    </script>
    <script type="module">
        document.addEventListener("click", (event) => {
            const link = event.target.closest("a[data-once-link]");
            if (!link) {
                return;
            }
            if (link.getAttribute("aria-disabled") === "true") {
                event.preventDefault();
                return;
            }
            const { disabledClass } = link.dataset;
            if (disabledClass) {
                link.classList.add(...disabledClass.trim().split(/\s+/));
            }
            link.setAttribute("role", "link");
            link.setAttribute("aria-disabled", "true");
        });
    </script>
    <#if authenticationSession??>
        <script type="module">
            <#outputformat "JavaScript">
            import { checkAuthSession } from ${(url.resourcesPath + "/js/authChecker.js")?c};

            checkAuthSession(
                ${authenticationSession.authSessionIdHash?c}
            );
            </#outputformat>
        </script>
    </#if>
</head>

<body class="pt-body ${bodyClass}" data-page-id="login-${pageId}">
    <main class="pt-shell">
        <section class="pt-card" aria-labelledby="kc-page-title">
            <div class="pt-brand">
                <img src="${url.resourcesPath}/img/proompteng-mark.svg?v=20261214b" width="24" height="24" alt="" />
                <span>proompteng</span>
            </div>

            <header class="pt-header">
                <h1 id="kc-page-title"><#nested "header"></h1>
                <#if isCrossPlatformRegister>
                    <p class="pt-subtitle">${msg("proomptengSecurityKeyRegisterDescription")}</p>
                <#elseif pageId == "webauthn-register">
                    <p class="pt-subtitle">${msg("proomptengRegisterDescription")}</p>
                <#elseif isIdentifiedWebAuthn>
                    <p class="pt-subtitle">${msg("proomptengSecurityKeyAuthDescription")}</p>
                <#elseif pageId == "webauthn-authenticate">
                    <p class="pt-subtitle">${msg("proomptengAuthenticateDescription")}</p>
                <#elseif pageId == "login-oauth2-device-verify-user-code">
                    <p class="pt-subtitle">${msg("oauth2DeviceVerificationSubtitle")}</p>
                <#elseif pageId == "login-oauth-grant">
                    <p class="pt-subtitle">${msg("oauthGrantSubtitle")}</p>
                <#elseif pageId == "logout-confirm">
                    <p class="pt-subtitle">${msg("logoutConfirmHeader")}</p>
                <#elseif pageId == "login-reset-password">
                    <p class="pt-subtitle">${msg("proomptengResetPasswordSubtitle")}</p>
                <#elseif pageId == "login-update-password">
                    <p class="pt-subtitle">${msg("proomptengUpdatePasswordSubtitle")}</p>
                <#elseif pageId == "login-otp">
                    <p class="pt-subtitle">${msg("proomptengOtpSubtitle")}</p>
                <#elseif pageId == "login-config-totp">
                    <p class="pt-subtitle">${msg("proomptengTotpSubtitle")}</p>
                <#elseif pageId == "login-recovery-authn-code-config">
                    <p class="pt-subtitle">${msg("proomptengRecoveryConfigSubtitle")}</p>
                <#elseif pageId == "login-recovery-authn-code-input">
                    <p class="pt-subtitle">${msg("proomptengRecoveryInputSubtitle")}</p>
                <#elseif pageId == "select-authenticator">
                    <p class="pt-subtitle">${msg("proomptengSelectAuthSubtitle")}</p>
                <#elseif hasClientName && isSignInPage>
                    <p class="pt-subtitle">${msg("proomptengContinueTo", appDisplayName)}</p>
                </#if>
                <#if displayRequiredFields>
                    <p class="pt-required"><span aria-hidden="true">*</span> ${msg("requiredFields")}</p>
                </#if>
            </header>

            <#if realm.internationalizationEnabled && locale.supported?size gt 1>
                <nav id="kc-locale" class="pt-locale" aria-label="${msg("languages")}">
                    <#list locale.supported as l>
                        <a href="${l.url}">${l.label}</a>
                    </#list>
                </nav>
            </#if>

            <div id="kc-content">
                <div id="kc-content-wrapper">
                    <#if displayMessage && message?has_content && (message.type != 'warning' || !isAppInitiatedAction??)>
                        <div class="pt-alert pt-alert-${message.type}" role="<#if message.type == 'error'>alert<#else>status</#if>">
                            ${kcSanitize(message.summary)?no_esc}
                        </div>
                    </#if>

                    <#nested "form">

                    <#if auth?has_content && auth.showTryAnotherWayLink()>
                        <form id="kc-select-try-another-way-form" class="pt-secondary-form" action="${url.loginAction}" method="post">
                            <input type="hidden" name="tryAnotherWay" value="on" />
                            <button class="pt-btn pt-btn-secondary" id="try-another-way" type="submit">${msg("doTryAnotherWay")}</button>
                        </form>
                    </#if>

                    <#if switchOrganizationEnabled?? && switchOrganizationEnabled>
                        <form id="kc-switch-organization-form" class="pt-secondary-form" action="${url.loginAction}" method="post">
                            <input type="hidden" name="switchOrganization" value="true" />
                            <button class="pt-btn pt-btn-secondary" id="switch-organization" type="submit">${msg("doSwitchOrganization")}</button>
                        </form>
                    </#if>

                    <#nested "socialProviders">

                    <#if displayInfo>
                        <div id="kc-info" class="pt-info"><#nested "info"></div>
                    </#if>
                </div>
            </div>

            <#if auth?has_content && auth.showUsername() && !auth.showResetCredentials()>
                <footer class="pt-footer">
                    <a id="reset-login" href="${url.loginRestartFlowUrl}">${msg("proomptengRestartLogin")}</a>
                </footer>
            </#if>
        </section>
    </main>
</body>
</html>
</#macro>
