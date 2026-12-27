<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("logoutConfirmTitle")}
    <#elseif section = "form">
        <div id="kc-logout-confirm" class="pt-logout-confirm">
            <form class="pt-form" action="${url.logoutConfirmAction}" onsubmit="confirmLogout.disabled = true; return true;" method="POST">
                <input type="hidden" name="session_code" value="${logoutConfirm.code}" />
                <div id="kc-form-buttons" class="pt-actions<#if !logoutConfirm.skipLink && (client.baseUrl)?has_content> pt-actions-split</#if>">
                    <#if !logoutConfirm.skipLink && (client.baseUrl)?has_content>
                        <a id="backToApplication" class="pt-btn pt-btn-secondary" href="${client.baseUrl}">${msg("doCancel")}</a>
                    </#if>
                    <button class="pt-btn pt-btn-primary" name="confirmLogout" id="kc-logout" type="submit" value="${msg("doLogout")}">
                        ${msg("doLogout")}
                    </button>
                </div>
            </form>
        </div>
    </#if>
</@layout.registrationLayout>
