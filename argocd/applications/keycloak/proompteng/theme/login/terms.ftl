<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=false; section>
    <#if section = "header">
        ${msg("termsTitle")}
    <#elseif section = "form">
        <div class="pt-info-panel">
            <div id="kc-terms-text" class="pt-terms-box">
                ${kcSanitize(msg("termsText"))?no_esc}
            </div>
            <form class="pt-form" action="${url.loginAction}" method="POST">
                <div id="kc-form-buttons" class="pt-actions pt-actions-split">
                    <button class="pt-btn pt-btn-secondary" name="cancel" id="kc-decline" type="submit" value="${msg('doDecline')}">
                        ${msg("doDecline")}
                    </button>
                    <button class="pt-btn pt-btn-primary" name="accept" id="kc-accept" type="submit" value="${msg('doAccept')}">
                        ${msg("doAccept")}
                    </button>
                </div>
            </form>
        </div>
    </#if>
</@layout.registrationLayout>
