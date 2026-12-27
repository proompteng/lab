<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('password'); section>
    <#if section = "header">
        ${msg("proomptengPasswordTitle")}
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

        <div id="kc-form">
            <div id="kc-form-wrapper">
                <form id="kc-form-login" class="pt-form" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post">
                    <div class="pt-field">
                        <label for="password" class="pt-label">${msg("password")}</label>
                        <div class="pt-password-wrap" dir="ltr">
                            <input id="password"
                                   class="pt-input pt-input-password"
                                   name="password"
                                   type="password"
                                   autocomplete="current-password"
                                   autofocus
                                   aria-invalid="<#if messagesPerField.existsError('password')>true</#if>" />
                            <button class="pt-password-toggle"
                                    type="button"
                                    aria-label="${msg('showPassword')}"
                                    aria-controls="password"
                                    data-password-toggle
                                    data-icon-show="fa fa-eye"
                                    data-icon-hide="fa fa-eye-slash"
                                    data-label-show="${msg('showPassword')}"
                                    data-label-hide="${msg('hidePassword')}">
                                <i class="fa fa-eye" aria-hidden="true"></i>
                            </button>
                        </div>
                        <#if messagesPerField.existsError('password')>
                            <span id="input-error-password" class="pt-field-error" aria-live="polite">
                                ${kcSanitize(messagesPerField.get('password'))?no_esc}
                            </span>
                        </#if>
                    </div>

                    <#if realm.resetPasswordAllowed>
                        <div class="pt-options">
                            <a class="pt-link" href="${url.loginResetCredentialsUrl}">${msg("doForgotPassword")}</a>
                        </div>
                    </#if>

                    <div id="kc-form-buttons" class="pt-actions">
                        <button name="login" id="kc-login" type="submit" class="pt-btn pt-btn-primary">
                            ${msg("doLogIn")}
                        </button>
                    </div>
                </form>
            </div>
        </div>
        <script type="module" src="${url.resourcesPath}/js/passwordVisibility.js"></script>
    </#if>
</@layout.registrationLayout>
