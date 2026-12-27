<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<#import "password-commons.ftl" as passwordCommons>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("recovery-code-config-header")}
    <#elseif section = "form">
        <div class="pt-info-panel">
            <div class="pt-info-status" role="note">
                <div class="pt-status-badge pt-status-neutral" aria-hidden="true">
                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                        <line x1="12" y1="8.5" x2="12" y2="12.5" />
                        <circle cx="12" cy="15.5" r="0.6" fill="currentColor" stroke="none" />
                    </svg>
                </div>
                <div class="pt-info-status-body">
                    <strong class="pt-status-heading">${msg("recovery-code-config-warning-title")}</strong>
                    <p class="pt-body-copy">${msg("recovery-code-config-warning-message")}</p>
                </div>
            </div>

            <ol id="kc-recovery-codes-list" class="pt-recovery-grid">
                <#list recoveryAuthnCodesConfigBean.generatedRecoveryAuthnCodesList as code>
                    <li class="pt-recovery-item">
                        <span class="pt-recovery-index">${code?counter}</span>
                        <span class="pt-recovery-code">${code[0..3]}-${code[4..7]}-${code[8..]}</span>
                    </li>
                </#list>
            </ol>

            <div class="pt-recovery-tools">
                <button id="copyRecoveryCodes" class="pt-btn pt-btn-secondary pt-tool-btn" type="button">
                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <rect x="9" y="9" width="13" height="13" rx="2" />
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                    <span class="pt-btn-label">${msg("recovery-codes-copy")}</span>
                </button>
                <button id="downloadRecoveryCodes" class="pt-btn pt-btn-secondary pt-tool-btn" type="button">
                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                        <polyline points="7 10 12 15 17 10" />
                        <line x1="12" y1="15" x2="12" y2="3" />
                    </svg>
                    <span>${msg("recovery-codes-download")}</span>
                </button>
                <button id="printRecoveryCodes" class="pt-btn pt-btn-secondary pt-tool-btn" type="button">
                    <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <polyline points="6 9 6 2 18 2 18 9" />
                        <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                        <rect x="6" y="14" width="12" height="8" />
                    </svg>
                    <span>${msg("recovery-codes-print")}</span>
                </button>
            </div>

            <form action="${url.loginAction}" class="pt-form" id="kc-recovery-codes-settings-form" method="post">
                <input type="hidden" name="generatedRecoveryAuthnCodes" value="${recoveryAuthnCodesConfigBean.generatedRecoveryAuthnCodesAsString}" />
                <input type="hidden" name="generatedAt" value="${recoveryAuthnCodesConfigBean.generatedAt?c}" />
                <input type="hidden" id="userLabel" name="userLabel" value="${msg('recovery-codes-label-default')}" />

                <div class="pt-options pt-options-stack">
                    <label class="pt-check" for="kcRecoveryCodesConfirmationCheck">
                        <input type="checkbox" id="kcRecoveryCodesConfirmationCheck" name="kcRecoveryCodesConfirmationCheck" />
                        <span>${msg("recovery-codes-confirmation-message")}</span>
                    </label>
                    <@passwordCommons.logoutOtherSessions />
                </div>

                <div id="kc-form-buttons" class="pt-actions<#if isAppInitiatedAction??> pt-actions-split</#if>">
                    <#if isAppInitiatedAction??>
                        <button type="submit" class="pt-btn pt-btn-secondary" id="cancelRecoveryAuthnCodesBtn" name="cancel-aia" value="true" formnovalidate>
                            ${msg("recovery-codes-action-cancel")}
                        </button>
                    </#if>
                    <button type="submit" class="pt-btn pt-btn-primary" id="saveRecoveryAuthnCodesBtn" disabled>
                        ${msg("recovery-codes-action-complete")}
                    </button>
                </div>
            </form>
        </div>

        <script type="module">
            <#outputformat "JavaScript">
            const confirmCheck = document.getElementById("kcRecoveryCodesConfirmationCheck");
            const saveButton = document.getElementById("saveRecoveryAuthnCodesBtn");
            if (confirmCheck && saveButton) {
                confirmCheck.addEventListener("change", () => {
                    saveButton.disabled = !confirmCheck.checked;
                });
            }

            const parseRecoveryCodes = () =>
                Array.from(document.querySelectorAll("#kc-recovery-codes-list .pt-recovery-item"))
                    .map((item) => {
                        const idx = item.querySelector(".pt-recovery-index")?.textContent?.trim() || "";
                        const code = item.querySelector(".pt-recovery-code")?.textContent?.trim() || "";
                        return idx ? idx + ": " + code : code;
                    })
                    .join("\n");

            const formatCurrentDateTime = () =>
                new Date().toLocaleString("en-US", {
                    month: "long",
                    day: "numeric",
                    year: "numeric",
                    hour: "numeric",
                    minute: "numeric",
                    timeZoneName: "short",
                });

            const copyButton = document.getElementById("copyRecoveryCodes");
            const copyLabel = copyButton?.querySelector(".pt-btn-label");
            const idleCopyLabel = ${msg("recovery-codes-copy")?c};
            const copiedLabel = ${msg("proomptengCopied")?c};
            copyButton?.addEventListener("click", async () => {
                const text = parseRecoveryCodes();
                try {
                    if (navigator.clipboard) {
                        await navigator.clipboard.writeText(text);
                    }
                    if (copyLabel) {
                        copyLabel.textContent = copiedLabel;
                        setTimeout(() => {
                            copyLabel.textContent = idleCopyLabel;
                        }, 1800);
                    }
                } catch {
                    // Ignore clipboard denial; codes remain visible for manual copy.
                }
            });

            document.getElementById("downloadRecoveryCodes")?.addEventListener("click", () => {
                const content =
                    ${msg("recovery-codes-download-file-header")?c} + "\n\n" +
                    parseRecoveryCodes() + "\n\n" +
                    ${msg("recovery-codes-download-file-description")?c} + "\n\n" +
                    ${msg("recovery-codes-download-file-date")?c} + " " + formatCurrentDateTime() + "\n";
                const el = document.createElement("a");
                el.href = "data:text/plain;charset=utf-8," + encodeURIComponent(content);
                el.download = "proompteng-recovery-codes.txt";
                el.style.display = "none";
                document.body.appendChild(el);
                el.click();
                document.body.removeChild(el);
            });

            document.getElementById("printRecoveryCodes")?.addEventListener("click", () => {
                const w = window.open();
                if (!w) {
                    return;
                }
                const codesHtml = Array.from(document.querySelectorAll("#kc-recovery-codes-list .pt-recovery-item"))
                    .map((item) => {
                        const idx = item.querySelector(".pt-recovery-index")?.textContent?.trim() || "";
                        const code = item.querySelector(".pt-recovery-code")?.textContent?.trim() || "";
                        return "<li>" + idx + ": " + code + "</li>";
                    })
                    .join("");
                w.document.write(
                    "<html><head><title>proompteng recovery codes</title>" +
                    "<style>@page{size:auto;margin:24px;}body{font-family:system-ui,sans-serif;max-width:480px;}ol{font-family:monospace;line-height:1.8;}</style>" +
                    "</head><body><p>" + ${msg("recovery-codes-download-file-header")?c} + "</p>" +
                    "<ol>" + codesHtml + "</ol><p>" + ${msg("recovery-codes-download-file-description")?c} + "</p>" +
                    "<p>" + ${msg("recovery-codes-download-file-date")?c} + " " + formatCurrentDateTime() + "</p></body></html>"
                );
                w.document.close();
                w.print();
                w.close();
            });
            </#outputformat>
        </script>
    </#if>
</@layout.registrationLayout>
