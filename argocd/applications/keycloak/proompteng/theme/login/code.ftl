<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        <#if code.success>
            ${msg("codeSuccessTitle")}
        <#else>
            ${kcSanitize(msg("codeErrorTitle", code.error))?no_esc}
        </#if>
    <#elseif section = "form">
        <div id="kc-code" class="pt-info-panel">
            <#if code.success>
                <p class="pt-body-copy">${msg("copyCodeInstruction")}</p>
                <div class="pt-code-copy-box">
                    <code id="kc-code-value" class="pt-code-value">${code.code}</code>
                    <button id="kc-code-copy-button" type="button" class="pt-btn pt-btn-secondary pt-code-copy-btn">
                        <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <rect x="9" y="9" width="13" height="13" rx="2" />
                            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                        </svg>
                        <span class="pt-btn-label">${msg("proomptengCopyCode")}</span>
                    </button>
                </div>
                <script type="module">
                    <#outputformat "JavaScript">
                    const copyButton = document.getElementById("kc-code-copy-button");
                    const codeValue = document.getElementById("kc-code-value");
                    const labelEl = copyButton?.querySelector(".pt-btn-label");
                    const idleLabel = ${msg("proomptengCopyCode")?c};
                    const copiedLabel = ${msg("proomptengCopied")?c};

                    if (copyButton && codeValue && navigator.clipboard) {
                        copyButton.addEventListener("click", async () => {
                            try {
                                await navigator.clipboard.writeText(codeValue.textContent || "");
                                if (labelEl) {
                                    labelEl.textContent = copiedLabel;
                                }
                                setTimeout(() => {
                                    if (labelEl) {
                                        labelEl.textContent = idleLabel;
                                    }
                                }, 1800);
                            } catch {
                                // Ignore clipboard refusal; user can still select code directly.
                            }
                        });
                    }
                    </#outputformat>
                </script>
            <#else>
                <div class="pt-info-status pt-info-status-error" role="alert">
                    <div class="pt-status-badge pt-status-error" aria-hidden="true">
                        <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                            <circle cx="12" cy="12" r="9" />
                            <line x1="12" y1="8" x2="12" y2="12.5" />
                            <circle cx="12" cy="16" r="0.6" fill="currentColor" stroke="none" />
                        </svg>
                    </div>
                    <p id="error" class="pt-body-copy">${kcSanitize(code.error)?no_esc}</p>
                </div>
            </#if>
        </div>
    </#if>
</@layout.registrationLayout>
