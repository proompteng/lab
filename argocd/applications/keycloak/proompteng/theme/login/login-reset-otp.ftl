<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('totp'); section>
    <#if section = "header">
        ${msg("proomptengResetOtpTitle")}
    <#elseif section = "form">
        <form id="kc-otp-reset-form" class="pt-form" action="${url.loginAction}" method="post">
            <p id="kc-otp-reset-form-description" class="pt-body-copy pt-section-lead">${msg("otp-reset-description")}</p>

            <div class="pt-field" role="radiogroup" aria-labelledby="kc-otp-reset-form-description">
                <div class="pt-otp-choices">
                    <#list configuredOtpCredentials.userOtpCredentials as otpCredential>
                        <label class="pt-otp-choice" for="kc-otp-credential-${otpCredential?index}">
                            <input id="kc-otp-credential-${otpCredential?index}"
                                   type="radio"
                                   name="selectedCredentialId"
                                   value="${otpCredential.id}"
                                   <#if otpCredential.id == configuredOtpCredentials.selectedCredentialId>checked="checked"</#if> />
                            <span>${otpCredential.userLabel}</span>
                        </label>
                    </#list>
                </div>
            </div>

            <div id="kc-form-buttons" class="pt-actions">
                <button id="kc-otp-reset-form-submit" class="pt-btn pt-btn-primary" type="submit">
                    ${msg("doSubmit")}
                </button>
            </div>
        </form>
    </#if>
</@layout.registrationLayout>
