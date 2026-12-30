<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("confirmOverrideIdpTitle")}
    <#elseif section = "form">
        <div class="pt-info-panel">
            <p class="pt-body-copy">${msg("proomptengIdpOverrideDescription")}</p>
            <form id="kc-register-form" class="pt-form" action="${url.loginAction}" method="post">
                <div id="kc-form-buttons" class="pt-actions">
                    <button type="submit" class="pt-btn pt-btn-primary" name="submitAction" id="confirmOverride" value="confirmOverride">
                        ${msg("confirmOverrideIdpContinue", idpDisplayName)}
                    </button>
                    <a id="loginRestartLink" class="pt-btn pt-btn-secondary" href="${url.loginRestartFlowUrl}">
                        ${msg("proomptengStartOver")}
                    </a>
                </div>
            </form>
        </div>
    </#if>
</@layout.registrationLayout>
