<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayInfo=false displayMessage=!messagesPerField.existsError('username'); section>
    <#if section = "header">
        ${msg("emailForgotTitle")}
    <#elseif section = "form">
        <form id="kc-reset-password-form" class="pt-form" action="${url.loginAction}" method="post">
            <div class="pt-field">
                <label for="username" class="pt-label">
                    <#if !realm.loginWithEmailAllowed>${msg("username")}<#elseif !realm.registrationEmailAsUsername>${msg("usernameOrEmail")}<#else>${msg("email")}</#if>
                </label>
                <input id="username"
                       class="pt-input"
                       name="username"
                       type="text"
                       value="${(auth.attemptedUsername!'')}"
                       autocomplete="username"
                       autocapitalize="none"
                       spellcheck="false"
                       autofocus
                       aria-invalid="<#if messagesPerField.existsError('username')>true</#if>"
                       dir="ltr" />
                <#if messagesPerField.existsError('username')>
                    <span id="input-error-username" class="pt-field-error" aria-live="polite">
                        ${kcSanitize(messagesPerField.get('username'))?no_esc}
                    </span>
                </#if>
            </div>

            <div id="kc-form-buttons" class="pt-actions">
                <button class="pt-btn pt-btn-primary" id="kc-submit" type="submit">
                    ${msg("proomptengSendResetLink")}
                </button>
                <a class="pt-btn pt-btn-secondary" href="${url.loginUrl}">
                    ${msg("backToLogin")}
                </a>
            </div>
        </form>
    </#if>
</@layout.registrationLayout>
