<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('recoveryCodeInput'); section>
    <#if section = "header">
        ${msg("auth-recovery-code-header")}
    <#elseif section = "form">
        <form id="kc-recovery-code-login-form" class="pt-form" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post">
            <div class="pt-field">
                <label for="recoveryCodeInput" class="pt-label">
                    ${msg("auth-recovery-code-prompt", recoveryAuthnCodesInputBean.codeNumber?c)}
                </label>
                <input id="recoveryCodeInput"
                       name="recoveryCodeInput"
                       type="text"
                       class="pt-input pt-recovery-input"
                       autocomplete="one-time-code"
                       autocapitalize="characters"
                       spellcheck="false"
                       placeholder="XXXX-XXXX-XXXX"
                       autofocus
                       aria-invalid="<#if messagesPerField.existsError('recoveryCodeInput')>true</#if>"
                       dir="ltr" />
                <#if messagesPerField.existsError('recoveryCodeInput')>
                    <span id="input-error" class="pt-field-error" aria-live="polite">
                        ${kcSanitize(messagesPerField.get('recoveryCodeInput'))?no_esc}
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
