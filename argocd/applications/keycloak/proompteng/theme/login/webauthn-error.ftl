<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("webauthn-error-title")}
    <#elseif section = "form">
        <form id="kc-error-credential-form" action="${url.loginAction}" method="post" hidden>
            <input type="hidden" id="executionValue" name="authenticationExecution" />
            <input type="hidden" id="isSetRetry" name="isSetRetry" />
        </form>

        <#if isAppInitiatedAction??>
            <form action="${url.loginAction}" id="kc-webauthn-settings-form" method="post" hidden></form>
        </#if>

        <div id="kc-form-buttons" class="pt-actions<#if isAppInitiatedAction??> pt-actions-split</#if>">
            <#if isAppInitiatedAction??>
                <button class="pt-btn pt-btn-secondary" id="cancelWebAuthnAIA" name="cancel-aia" value="true" type="submit" form="kc-webauthn-settings-form">
                    ${msg("doCancel")}
                </button>
            </#if>
            <button class="pt-btn pt-btn-primary" id="kc-try-again" name="try-again" type="button">
                ${msg("doTryAgain")}
            </button>
        </div>

        <script type="module">
            <#outputformat "JavaScript">
            const retryButton = document.getElementById("kc-try-again");
            const retryForm = document.getElementById("kc-error-credential-form");
            const retryField = document.getElementById("isSetRetry");
            const executionField = document.getElementById("executionValue");
            const executionId = ${execution?c};

            if (retryButton && retryForm && retryField && executionField) {
                retryButton.addEventListener("click", () => {
                    retryButton.disabled = true;
                    retryButton.setAttribute("aria-busy", "true");
                    retryField.value = "retry";
                    executionField.value = executionId;
                    retryForm.requestSubmit();
                });
            }
            </#outputformat>
        </script>
    </#if>
</@layout.registrationLayout>
