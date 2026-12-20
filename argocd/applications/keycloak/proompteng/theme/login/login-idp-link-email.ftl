<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("emailLinkIdpTitle", idpDisplayName)}
    <#elseif section = "form">
        <div class="pt-info-panel">
            <div class="pt-info-status">
                <div class="pt-status-badge pt-status-neutral" aria-hidden="true">
                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                        <rect x="3" y="5" width="18" height="14" rx="2" />
                        <polyline points="3 7 12 13 21 7" />
                    </svg>
                </div>
                <p id="instruction1" class="pt-body-copy">
                    ${msg("emailLinkIdp1", idpDisplayName, brokerContext.username, realm.displayName)}
                </p>
            </div>
            <p id="instruction2" class="pt-body-copy">
                ${msg("emailLinkIdp2")} <a href="${url.loginAction}">${msg("doClickHere")}</a> ${msg("emailLinkIdp3")}
            </p>
            <div id="instruction3" class="pt-actions">
                <a class="pt-btn pt-btn-primary" href="${url.loginAction}">${msg("proomptengContinue")}</a>
            </div>
        </div>
    </#if>
</@layout.registrationLayout>
