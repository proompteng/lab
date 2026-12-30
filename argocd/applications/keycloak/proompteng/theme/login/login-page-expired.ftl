<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("pageExpiredTitle")}
    <#elseif section = "form">
        <div class="pt-info-panel">
            <p id="instruction1" class="pt-body-copy">
                ${msg("proomptengPageExpiredDescription")}
            </p>
            <div class="pt-actions pt-actions-split">
                <a id="loginRestartLink" class="pt-btn pt-btn-secondary" href="${url.loginRestartFlowUrl}">
                    ${msg("proomptengStartOver")}
                </a>
                <a id="loginContinueLink" class="pt-btn pt-btn-primary" href="${url.loginAction}">
                    ${msg("proomptengContinue")}
                </a>
            </div>
        </div>
    </#if>
</@layout.registrationLayout>
