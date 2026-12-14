<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=false; section>
    <#if section = "header">
        ${kcSanitize(msg("errorTitle"))?no_esc}
    <#elseif section = "form">
        <div id="kc-error-message" class="pt-info-panel">
            <div class="pt-info-status pt-info-status-error" role="alert">
                <div class="pt-status-badge pt-status-error" aria-hidden="true">
                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                        <circle cx="12" cy="12" r="9" />
                        <line x1="12" y1="8" x2="12" y2="12.5" />
                        <circle cx="12" cy="16" r="0.6" fill="currentColor" stroke="none" />
                    </svg>
                </div>
                <div class="pt-info-status-body">
                    <p class="pt-body-copy">
                        ${kcSanitize(message.summary)?no_esc}
                    </p>
                    <#if traceId??>
                        <p id="traceId" class="pt-trace-id">${msg("traceIdSupportMessage", traceId)}</p>
                    </#if>
                </div>
            </div>

            <#if !skipLink?? && client?? && client.baseUrl?has_content>
                <div class="pt-actions">
                    <a id="backToApplication" class="pt-btn pt-btn-secondary" href="${client.baseUrl}">${msg("backToApplication")}</a>
                </div>
            </#if>
        </div>
    </#if>
</@layout.registrationLayout>
