<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=false; section>
    <#if section = "header">
        ${msg("linkIdpActionTitle", idpDisplayName)}
    <#elseif section = "form">
        <div class="pt-info-panel">
            <p id="kc-link-text" class="pt-body-copy">
                ${msg("linkIdpActionMessage", idpDisplayName)}
            </p>
            <form class="pt-form" action="${url.loginAction}" method="POST">
                <div id="kc-form-buttons" class="pt-actions pt-actions-split">
                    <button class="pt-btn pt-btn-secondary" name="cancel-aia" value="${msg('doCancel')}" id="kc-cancel" type="submit">
                        ${msg("doCancel")}
                    </button>
                    <button class="pt-btn pt-btn-primary" name="continue" id="kc-continue" type="submit" value="${msg('doContinue')}">
                        ${msg("proomptengContinue")}
                    </button>
                </div>
            </form>
        </div>
    </#if>
</@layout.registrationLayout>
