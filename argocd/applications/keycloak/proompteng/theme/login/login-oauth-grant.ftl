<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<#assign clientDisplayName = (client.name?has_content)?then(advancedMsg(client.name), client.clientId)>
<@layout.registrationLayout bodyClass="pt-page-grant"; section>
    <#if section = "header">
        ${msg("oauthGrantTitle", clientDisplayName)}
    <#elseif section = "form">
        <div id="kc-oauth" class="pt-grant">
            <div class="pt-grant-client">
                <span class="pt-grant-icon" aria-hidden="true">
                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                        <path d="m9 12 2 2 4-4" />
                    </svg>
                </span>
                <div class="pt-grant-client-meta">
                    <div class="pt-grant-client-name">${clientDisplayName}</div>
                    <#if client.clientId?has_content && client.clientId != clientDisplayName>
                        <div class="pt-grant-client-id">${client.clientId}</div>
                    </#if>
                </div>
            </div>

            <#if oauth.clientScopesRequested?? && oauth.clientScopesRequested?has_content>
                <div class="pt-scope-section">
                    <div class="pt-label">${msg("oauthGrantRequestedPermissions")}</div>
                    <ul class="pt-scope-list">
                        <#list oauth.clientScopesRequested as clientScope>
                            <li class="pt-scope-item">
                                <svg class="pt-icon pt-scope-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                    <polyline points="20 6 9 17 4 12" />
                                </svg>
                                <span class="pt-scope-text">
                                    <#if !clientScope.parameterizedScopeParameter??>
                                        ${advancedMsg(clientScope.consentScreenText)}
                                    <#else>
                                        ${advancedMsg(clientScope.consentScreenText, clientScope.parameterizedScopeParameter)}
                                    </#if>
                                </span>
                            </li>
                        </#list>
                    </ul>
                </div>
            </#if>

            <#if client.attributes.policyUri?? || client.attributes.tosUri??>
                <p class="pt-hint pt-grant-legal">
                    ${msg("oauthGrantInformation", clientDisplayName)}
                    <#if client.attributes.tosUri??>
                        ${msg("oauthGrantReview")}
                        <a href="${client.attributes.tosUri}" target="_blank" rel="noopener noreferrer">${msg("oauthGrantTos")}</a>
                    </#if>
                    <#if client.attributes.policyUri??>
                        ${msg("oauthGrantReview")}
                        <a href="${client.attributes.policyUri}" target="_blank" rel="noopener noreferrer">${msg("oauthGrantPolicy")}</a>
                    </#if>
                </p>
            </#if>

            <form class="pt-form" action="${url.oauthAction}" method="POST">
                <input type="hidden" name="session_code" value="${oauth.code}" />
                <div id="kc-form-buttons" class="pt-actions pt-actions-split">
                    <button class="pt-btn pt-btn-secondary" id="kc-cancel" name="cancel" type="submit" value="${msg("doNo")}">
                        ${msg("oauthGrantDeny")}
                    </button>
                    <button class="pt-btn pt-btn-primary" id="kc-login" name="accept" type="submit" value="${msg("doYes")}">
                        ${msg("oauthGrantAllow")}
                    </button>
                </div>
            </form>
        </div>
    </#if>
</@layout.registrationLayout>
