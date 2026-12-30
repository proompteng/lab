<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("confirmLinkIdpTitle")}
    <#elseif section = "form">
        <form id="kc-register-form" class="pt-form" action="${url.loginAction}" method="post">
            <div id="kc-form-buttons" class="pt-actions">
                <button type="submit" class="pt-btn pt-btn-primary" name="submitAction" id="linkAccount" value="linkAccount">
                    ${msg("confirmLinkIdpContinue", idpDisplayName)}
                </button>
                <#if !hideReviewButton?has_content>
                    <button type="submit" class="pt-btn pt-btn-secondary" name="submitAction" id="updateProfile" value="updateProfile">
                        ${msg("confirmLinkIdpReviewProfile")}
                    </button>
                </#if>
            </div>
        </form>
    </#if>
</@layout.registrationLayout>
