<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayInfo=false; section>
    <#if section = "header">
        ${msg("emailVerifyTitle")}
    <#elseif section = "form">
        <div class="pt-info-panel">
            <div class="pt-info-status">
                <div class="pt-status-badge pt-status-neutral" aria-hidden="true">
                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="3" y="5" width="18" height="14" rx="2" />
                        <polyline points="3 7 12 13 21 7" />
                    </svg>
                </div>
                <p class="pt-body-copy">
                    <#if verifyEmail??>
                        ${msg("emailVerifyInstruction1", verifyEmail)}
                    <#else>
                        ${msg("emailVerifyInstruction4", user.email)}
                    </#if>
                </p>
            </div>

            <#if isAppInitiatedAction??>
                <form id="kc-verify-email-form" class="pt-form" action="${url.loginAction}" method="post">
                    <div id="kc-form-buttons" class="pt-actions pt-actions-split">
                        <button class="pt-btn pt-btn-secondary" id="kc-cancel" name="cancel-aia" value="true" type="submit" formnovalidate>
                            ${msg("doCancel")}
                        </button>
                        <#if verifyEmail??>
                            <button class="pt-btn pt-btn-primary" id="kc-resend" type="submit">
                                ${msg("emailVerifyResend")}
                            </button>
                        <#else>
                            <button class="pt-btn pt-btn-primary" id="kc-send" type="submit">
                                ${msg("emailVerifySend")}
                            </button>
                        </#if>
                    </div>
                </form>
            <#else>
                <div class="pt-actions">
                    <a class="pt-btn pt-btn-secondary" href="${url.loginAction}">
                        ${msg("emailVerifyResend")}
                    </a>
                </div>
            </#if>
        </div>
    </#if>
</@layout.registrationLayout>
