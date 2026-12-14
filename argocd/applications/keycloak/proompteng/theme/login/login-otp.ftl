<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('totp'); section>
    <#if section = "header">
        ${msg("loginOtpTitle")}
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

        <form id="kc-otp-login-form" class="pt-form" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post">
            <#if otpLogin.userOtpCredentials?size gt 1>
                <div class="pt-field" role="radiogroup" aria-labelledby="kc-otp-credential-selection-label">
                    <span id="kc-otp-credential-selection-label" class="pt-label">${msg("loginOtpSelectAuthenticator")}</span>
                    <div class="pt-otp-choices">
                        <#list otpLogin.userOtpCredentials as otpCredential>
                            <label class="pt-otp-choice" for="kc-otp-credential-${otpCredential?index}">
                                <input id="kc-otp-credential-${otpCredential?index}"
                                       type="radio"
                                       name="selectedCredentialId"
                                       value="${otpCredential.id}"
                                       <#if otpCredential.id == otpLogin.selectedCredentialId>checked="checked"</#if> />
                                <span>${otpCredential.userLabel}</span>
                            </label>
                        </#list>
                    </div>
                </div>
            <#else>
                <input id="selectedCredentialId" type="hidden" name="selectedCredentialId" value="${otpLogin.selectedCredentialId!''}" />
            </#if>

            <div class="pt-field">
                <label for="otp" class="pt-label">${msg("loginOtpOneTime")}</label>
                <input id="otp"
                       name="otp"
                       autocomplete="one-time-code"
                       inputmode="numeric"
                       type="text"
                       class="pt-input pt-otp-input"
                       placeholder="000000"
                       autofocus
                       aria-invalid="<#if messagesPerField.existsError('totp')>true</#if>"
                       dir="ltr" />
                <#if messagesPerField.existsError('totp')>
                    <span id="input-error-otp-code" class="pt-field-error" aria-live="polite">
                        ${kcSanitize(messagesPerField.get('totp'))?no_esc}
                    </span>
                </#if>
            </div>

            <div id="kc-form-buttons" class="pt-actions">
                <button class="pt-btn pt-btn-primary" name="login" id="kc-login" type="submit">
                    ${msg("proomptengVerify")}
                </button>
            </div>
        </form>
    </#if>
</@layout.registrationLayout>
