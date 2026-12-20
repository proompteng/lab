<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("deleteAccountConfirm")}
    <#elseif section = "form">
        <div class="pt-info-panel">
            <div class="pt-info-status pt-info-status-error" role="alert">
                <div class="pt-status-badge pt-status-error" aria-hidden="true">
                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="m10.29 3.86-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.71-3.14l-8-14a2 2 0 0 0-3.42 0Z" />
                        <line x1="12" y1="9" x2="12" y2="13" />
                        <circle cx="12" cy="17" r="0.6" fill="currentColor" stroke="none" />
                    </svg>
                </div>
                <p class="pt-body-copy">${msg("irreversibleAction")}</p>
            </div>

            <p class="pt-body-copy">${msg("deletingImplies")}</p>
            <ul class="pt-step-list">
                <li>${msg("loggingOutImmediately")}</li>
                <li>${msg("errasingData")}</li>
            </ul>
            <p class="pt-body-copy">${msg("finalDeletionConfirmation")}</p>

            <form action="${url.loginAction}" class="pt-form" method="post">
                <div id="kc-form-buttons" class="pt-actions<#if triggered_from_aia?? && triggered_from_aia> pt-actions-split</#if>">
                    <#if triggered_from_aia?? && triggered_from_aia>
                        <button class="pt-btn pt-btn-secondary" type="submit" name="cancel-aia" value="true" formnovalidate>
                            ${msg("doCancel")}
                        </button>
                    </#if>
                    <button class="pt-btn pt-btn-danger" type="submit">
                        ${msg("doConfirmDelete")}
                    </button>
                </div>
            </form>
        </div>
    </#if>
</@layout.registrationLayout>
