<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayInfo=false; section>
    <#if section = "header">
        ${msg("loginChooseAuthenticator")}
    <#elseif section = "form">
        <#if auth?has_content && auth.attemptedUsername?has_content>
            <div class="pt-account-pill">
                <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="12" cy="8" r="4" />
                    <path d="M5 20a7 7 0 0 1 14 0" />
                </svg>
                <span>${auth.attemptedUsername}</span>
            </div>
        </#if>

        <ul class="pt-auth-list" role="list">
            <#list auth.authenticationSelections as selection>
                <#assign iconHint = (selection.iconCssClass!'')?lower_case>
                <#assign displayHint = (selection.displayName!'')?lower_case>
                <li class="pt-auth-list-item">
                    <form class="pt-auth-form" action="${url.loginAction}" method="post">
                        <input type="hidden" name="authenticationExecution" value="${selection.authExecId}" />
                        <button type="submit" class="pt-auth-option">
                            <span class="pt-auth-icon" aria-hidden="true">
                                <#if iconHint?contains("webauthn") || displayHint?contains("webauthn") || displayHint?contains("passkey") || displayHint?contains("security")>
                                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                                        <circle cx="8.5" cy="14.5" r="4.5" />
                                        <path d="M12 11.5 20.5 3" />
                                        <path d="M17.5 6 20 8.5" />
                                        <path d="M14.5 9 17 11.5" />
                                    </svg>
                                <#elseif iconHint?contains("password") || displayHint?contains("password")>
                                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                                        <rect x="4" y="11" width="16" height="10" rx="2" />
                                        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                                    </svg>
                                <#elseif iconHint?contains("otp") || displayHint?contains("otp") || displayHint?contains("totp")>
                                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                                        <rect x="6" y="2.5" width="12" height="19" rx="2.5" />
                                        <line x1="11" y1="18" x2="13" y2="18" />
                                    </svg>
                                <#else>
                                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">
                                        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                                        <path d="m9 12 2 2 4-4" />
                                    </svg>
                                </#if>
                            </span>
                            <span class="pt-auth-copy">
                                <span class="pt-auth-title">${msg('${selection.displayName}')}</span>
                                <#if selection.helpText?has_content>
                                    <span class="pt-auth-desc">${msg('${selection.helpText}')}</span>
                                </#if>
                            </span>
                            <svg class="pt-icon pt-auth-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <polyline points="9 18 15 12 9 6" />
                            </svg>
                        </button>
                    </form>
                </li>
            </#list>
        </ul>
    </#if>
</@layout.registrationLayout>
