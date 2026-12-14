<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<#assign isSuccess = (message?? && message.type?? && message.type == "success") || (messageHeader?? && messageHeader?contains("Success"))>
<@layout.registrationLayout displayMessage=false; section>
    <#if section = "header">
        <#if messageHeader??>
            ${kcSanitize(msg("${messageHeader}"))?no_esc}
        <#else>
            ${kcSanitize(message.summary)?no_esc}
        </#if>
    <#elseif section = "form">
        <div id="kc-info-message" class="pt-info-panel">
            <#if isSuccess>
                <div class="pt-info-status">
                    <div class="pt-status-badge pt-status-success" aria-hidden="true">
                        <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                            <polyline points="20 6 9 17 4 12" />
                        </svg>
                    </div>
                    <p class="pt-body-copy">
                        ${kcSanitize(message.summary)?no_esc}
                    </p>
                </div>
            <#else>
                <p class="pt-body-copy">
                    ${kcSanitize(message.summary)?no_esc}
                </p>
            </#if>

            <#if requiredActions?has_content>
                <ol class="pt-step-list" role="list">
                    <#list requiredActions as reqActionItem>
                        <li>${kcSanitize(msg("requiredAction.${reqActionItem}"))?no_esc}</li>
                    </#list>
                </ol>
            </#if>

            <#if !skipLink??>
                <#if pageRedirectUri?has_content>
                    <div class="pt-actions">
                        <a id="backToApplication" class="pt-btn pt-btn-primary" href="${pageRedirectUri}">${msg("backToApplication")}</a>
                    </div>
                <#elseif actionUri?has_content>
                    <div class="pt-actions">
                        <a id="proceedWithAction" class="pt-btn pt-btn-primary" href="${actionUri}">${msg("proceedWithAction")}</a>
                    </div>
                <#elseif (client.baseUrl)?has_content>
                    <div class="pt-actions">
                        <a id="backToApplication" class="pt-btn pt-btn-secondary" href="${client.baseUrl}">${msg("backToApplication")}</a>
                    </div>
                </#if>
            </#if>
        </div>
    </#if>
</@layout.registrationLayout>
