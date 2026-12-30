<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("frontchannel-logout.title")}
    <#elseif section = "form">
        <div class="pt-info-panel">
            <p class="pt-body-copy">${msg("frontchannel-logout.message")}</p>
            <#if logout.clients?has_content>
                <ul class="pt-scope-list" role="list">
                    <#list logout.clients as client>
                        <li class="pt-scope-item">
                            <svg class="pt-icon pt-scope-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <polyline points="20 6 9 17 4 12" />
                            </svg>
                            <span class="pt-scope-text">${client.name}</span>
                            <iframe src="${client.frontChannelLogoutUrl}" style="display:none;" title=""></iframe>
                        </li>
                    </#list>
                </ul>
            </#if>

            <#if logout.logoutRedirectUri?has_content>
                <script>
                    <#outputformat "JavaScript">
                    function readystatechange() {
                        if (document.readyState === "complete") {
                            window.location.replace(${logout.logoutRedirectUri?c});
                        }
                    }
                    document.addEventListener("readystatechange", readystatechange);
                    </#outputformat>
                </script>
                <div class="pt-actions">
                    <a id="continue" class="pt-btn pt-btn-primary" href="${logout.logoutRedirectUri}">${msg("proomptengContinue")}</a>
                </div>
            </#if>
        </div>
    </#if>
</@layout.registrationLayout>
