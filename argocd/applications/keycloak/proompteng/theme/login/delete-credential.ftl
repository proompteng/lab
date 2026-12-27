<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=false; section>
    <#if section = "header">
        ${msg("deleteCredentialTitle", credentialLabel)}
    <#elseif section = "form">
        <p id="kc-delete-text" class="pt-body-copy">
            ${msg("deleteCredentialMessage", credentialLabel)}
        </p>
        <form class="form-actions pt-actions pt-actions-split" action="${url.loginAction}" method="POST">
            <button class="pt-btn pt-btn-secondary" name="cancel-aia" value="${msg("doCancel")}" id="kc-decline" type="submit">
                ${msg("doCancel")}
            </button>
            <button class="pt-btn pt-btn-danger" name="accept" id="kc-accept" type="submit" value="${msg("doConfirmDelete")}">
                ${msg("doConfirmDelete")}
            </button>
        </form>
    </#if>
</@layout.registrationLayout>
