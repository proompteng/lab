<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<#import "password-commons.ftl" as passwordCommons>
<@layout.registrationLayout displayRequiredFields=false displayMessage=!messagesPerField.existsError('totp','userLabel'); section>
    <#if section = "header">
        ${msg("loginTotpTitle")}
    <#elseif section = "form">
        <div class="pt-totp-setup">
            <#if mode?? && mode = "manual">
                <div class="pt-totp-panel">
                    <p class="pt-body-copy">${msg("loginTotpManualStep2")}</p>
                    <div class="pt-code-copy-box">
                        <code id="kc-totp-secret-key" class="pt-code-value">${totp.totpSecretEncoded}</code>
                        <button id="kc-totp-copy-secret" type="button" class="pt-btn pt-btn-secondary pt-code-copy-btn">
                            <svg class="pt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                <rect x="9" y="9" width="13" height="13" rx="2" />
                                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                            <span class="pt-btn-label">${msg("proomptengCopyCode")}</span>
                        </button>
                    </div>
                    <dl class="pt-totp-meta">
                        <div class="pt-totp-meta-row">
                            <dt>${msg("loginTotpType")}</dt>
                            <dd id="kc-totp-type">${msg("loginTotp." + totp.policy.type)}</dd>
                        </div>
                        <div class="pt-totp-meta-row">
                            <dt>${msg("loginTotpAlgorithm")}</dt>
                            <dd id="kc-totp-algorithm">${totp.policy.getAlgorithmKey()}</dd>
                        </div>
                        <div class="pt-totp-meta-row">
                            <dt>${msg("loginTotpDigits")}</dt>
                            <dd id="kc-totp-digits">${totp.policy.digits}</dd>
                        </div>
                        <#if totp.policy.type = "totp">
                            <div class="pt-totp-meta-row">
                                <dt>${msg("loginTotpInterval")}</dt>
                                <dd id="kc-totp-period">${totp.policy.period}s</dd>
                            </div>
                        <#elseif totp.policy.type = "hotp">
                            <div class="pt-totp-meta-row">
                                <dt>${msg("loginTotpCounter")}</dt>
                                <dd id="kc-totp-counter">${totp.policy.initialCounter}</dd>
                            </div>
                        </#if>
                    </dl>
                    <a href="${totp.qrUrl}" id="mode-barcode" class="pt-link">${msg("loginTotpScanBarcode")}</a>
                </div>
                <script type="module">
                    <#outputformat "JavaScript">
                    const copyBtn = document.getElementById("kc-totp-copy-secret");
                    const secretEl = document.getElementById("kc-totp-secret-key");
                    const labelEl = copyBtn?.querySelector(".pt-btn-label");
                    const idleLabel = ${msg("proomptengCopyCode")?c};
                    const copiedLabel = ${msg("proomptengCopied")?c};
                    if (copyBtn && secretEl && navigator.clipboard) {
                        copyBtn.addEventListener("click", async () => {
                            try {
                                await navigator.clipboard.writeText((secretEl.textContent || "").replace(/\s+/g, ""));
                                if (labelEl) {
                                    labelEl.textContent = copiedLabel;
                                }
                                setTimeout(() => {
                                    if (labelEl) {
                                        labelEl.textContent = idleLabel;
                                    }
                                }, 1800);
                            } catch {
                                // Ignore clipboard denial; user can copy the key directly.
                            }
                        });
                    }
                    </#outputformat>
                </script>
            <#else>
                <div class="pt-totp-panel pt-totp-qr-panel">
                    <div class="pt-qr-frame">
                        <img id="kc-totp-secret-qr-code" src="data:image/png;base64,${totp.totpSecretQrCode}" width="176" height="176" alt="${msg('loginTotpStep2')}" />
                    </div>
                    <a href="${totp.manualUrl}" id="mode-manual" class="pt-link">${msg("loginTotpUnableToScan")}</a>
                </div>
            </#if>

            <form action="${url.loginAction}" class="pt-form" id="kc-totp-settings-form" method="post">
                <input type="hidden" id="totpSecret" name="totpSecret" value="${totp.totpSecret}" />
                <#if mode??><input type="hidden" id="mode" name="mode" value="${mode}" /></#if>

                <div class="pt-field">
                    <label for="totp" class="pt-label">${msg("authenticatorCode")}</label>
                    <input type="text"
                           id="totp"
                           name="totp"
                           autocomplete="one-time-code"
                           inputmode="numeric"
                           class="pt-input pt-otp-input"
                           placeholder="000000"
                           autofocus
                           aria-invalid="<#if messagesPerField.existsError('totp')>true</#if>"
                           dir="ltr" />
                    <#if messagesPerField.existsError('totp')>
                        <span id="input-error-otp-code" class="pt-field-error" aria-live="polite">
                            ${kcSanitize(messagesPerField.get('totp'))?no_esc}
                        </span>
                    </#if>
                </div>

                <div class="pt-field">
                    <div class="pt-label-row">
                        <label for="userLabel" class="pt-label">${msg("loginTotpDeviceName")}</label>
                        <#if totp.otpCredentials?size lt 1>
                            <span class="pt-label-meta">${msg("proomptengPasskeyNameOptional")}</span>
                        </#if>
                    </div>
                    <input type="text"
                           class="pt-input"
                           id="userLabel"
                           name="userLabel"
                           autocomplete="off"
                           placeholder="${msg('proomptengTotpDevicePlaceholder')}"
                           aria-invalid="<#if messagesPerField.existsError('userLabel')>true</#if>"
                           dir="ltr" />
                    <#if messagesPerField.existsError('userLabel')>
                        <span id="input-error-otp-label" class="pt-field-error" aria-live="polite">
                            ${kcSanitize(messagesPerField.get('userLabel'))?no_esc}
                        </span>
                    </#if>
                </div>

                <div class="pt-options">
                    <@passwordCommons.logoutOtherSessions />
                </div>

                <div id="kc-form-buttons" class="pt-actions<#if isAppInitiatedAction??> pt-actions-split</#if>">
                    <#if isAppInitiatedAction??>
                        <button type="submit" class="pt-btn pt-btn-secondary" id="cancelTOTPBtn" name="cancel-aia" value="true" formnovalidate>
                            ${msg("doCancel")}
                        </button>
                    </#if>
                    <button type="submit" class="pt-btn pt-btn-primary" id="saveTOTPBtn">
                        ${msg("proomptengSaveAuthenticator")}
                    </button>
                </div>
            </form>
        </div>
    </#if>
</@layout.registrationLayout>
