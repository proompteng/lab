<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<#import "password-commons.ftl" as passwordCommons>
<#import "user-profile-commons.ftl" as userProfileCommons>
<@layout.registrationLayout displayMessage=messagesPerField.exists('global') displayRequiredFields=true; section>
    <#if section = "header">
        ${msg("updateEmailTitle")}
    <#elseif section = "form">
        <form id="kc-update-email-form" class="pt-form" action="${url.loginAction}" method="post">
            <@userProfileCommons.userProfileFormFields />

            <div class="pt-options">
                <@passwordCommons.logoutOtherSessions />
            </div>

            <div id="kc-form-buttons" class="pt-actions<#if isAppInitiatedAction??> pt-actions-split</#if>">
                <#if isAppInitiatedAction??>
                    <button class="pt-btn pt-btn-secondary" type="submit" name="cancel-aia" value="true" formnovalidate>
                        ${msg("doCancel")}
                    </button>
                </#if>
                <button class="pt-btn pt-btn-primary" type="submit">
                    ${msg("doSubmit")}
                </button>
            </div>
        </form>
    </#if>
</@layout.registrationLayout>
