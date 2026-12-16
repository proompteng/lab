<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<#import "password-commons.ftl" as passwordCommons>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('password','password-confirm'); section>
    <#if section = "header">
        ${msg("updatePasswordTitle")}
    <#elseif section = "form">
        <form id="kc-passwd-update-form" class="pt-form" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post" novalidate>
            <div class="pt-field">
                <label for="password-new" class="pt-label">${msg("passwordNew")}</label>
                <div class="pt-password-wrap" dir="ltr">
                    <input id="password-new"
                           class="pt-input pt-input-password"
                           name="password-new"
                           type="password"
                           autocomplete="new-password"
                           autofocus
                           aria-invalid="<#if messagesPerField.existsError('password','password-confirm')>true</#if>" />
                    <button class="pt-password-toggle"
                            type="button"
                            aria-label="${msg('showPassword')}"
                            aria-controls="password-new"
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

            <div class="pt-field">
                <label for="password-confirm" class="pt-label">${msg("passwordConfirm")}</label>
                <div class="pt-password-wrap" dir="ltr">
                    <input id="password-confirm"
                           class="pt-input pt-input-password"
                           name="password-confirm"
                           type="password"
                           autocomplete="new-password"
                           aria-invalid="<#if messagesPerField.existsError('password-confirm')>true</#if>" />
                    <button class="pt-password-toggle"
                            type="button"
                            aria-label="${msg('showPassword')}"
                            aria-controls="password-confirm"
                            data-password-toggle
                            data-icon-show="fa fa-eye"
                            data-icon-hide="fa fa-eye-slash"
                            data-label-show="${msg('showPassword')}"
                            data-label-hide="${msg('hidePassword')}">
                        <i class="fa fa-eye" aria-hidden="true"></i>
                    </button>
                </div>
                <#if messagesPerField.existsError('password-confirm')>
                    <span id="input-error-password-confirm" class="pt-field-error" aria-live="polite">
                        ${kcSanitize(messagesPerField.get('password-confirm'))?no_esc}
                    </span>
                </#if>
            </div>

            <div class="pt-options">
                <@passwordCommons.logoutOtherSessions />
            </div>

            <div id="kc-form-buttons" class="pt-actions<#if isAppInitiatedAction??> pt-actions-split</#if>">
                <#if isAppInitiatedAction??>
                    <button class="pt-btn pt-btn-secondary" id="kc-cancel" name="cancel-aia" type="submit" value="true" formnovalidate>
                        ${msg("doCancel")}
                    </button>
                </#if>
                <button class="pt-btn pt-btn-primary" id="kc-submit" name="login" type="submit">
                    ${msg("proomptengSavePassword")}
                </button>
            </div>
        </form>

        <script type="module" src="${url.resourcesPath}/js/passwordVisibility.js"></script>
    </#if>
</@layout.registrationLayout>
