<#-- SPDX-License-Identifier: Apache-2.0 -->
<#import "template.ftl" as layout>
<@layout.registrationLayout; section>
    <#if section = "header">
        ${msg("oauth2DeviceVerificationTitle")}
    <#elseif section = "form">
        <form id="kc-user-verify-device-user-code-form" class="pt-form" action="${url.oauth2DeviceVerificationAction}" method="post" novalidate>
            <input id="device-user-code" name="device_user_code" type="hidden" value="" />

            <div class="pt-field">
                <div class="pt-label-row">
                    <label class="pt-label" id="pt-device-code-label" for="pt-code-0">${msg("oauth2DeviceCodeLabel")}</label>
                    <span class="pt-label-meta" id="pt-device-code-status" aria-live="polite"></span>
                </div>

                <div class="pt-device-code" role="group" aria-labelledby="pt-device-code-label" dir="ltr" data-device-code-group>
                    <#list 0..3 as i>
                        <input
                            id="pt-code-${i}"
                            class="pt-code-cell"
                            type="text"
                            inputmode="text"
                            maxlength="1"
                            autocomplete="off"
                            autocapitalize="characters"
                            autocorrect="off"
                            spellcheck="false"
                            aria-label="${msg("oauth2DeviceCodeCharLabel", i + 1)}"
                            data-code-index="${i}"
                        />
                    </#list>
                    <span class="pt-code-sep" aria-hidden="true"></span>
                    <#list 4..7 as i>
                        <input
                            id="pt-code-${i}"
                            class="pt-code-cell"
                            type="text"
                            inputmode="text"
                            maxlength="1"
                            autocomplete="off"
                            autocapitalize="characters"
                            autocorrect="off"
                            spellcheck="false"
                            aria-label="${msg("oauth2DeviceCodeCharLabel", i + 1)}"
                            data-code-index="${i}"
                        />
                    </#list>
                </div>

                <noscript>
                    <input
                        class="pt-input pt-device-fallback"
                        name="device_user_code"
                        type="text"
                        autocomplete="off"
                        autocapitalize="characters"
                        spellcheck="false"
                        placeholder="XXXX-XXXX"
                        dir="ltr"
                        required
                    />
                </noscript>

                <span id="pt-device-code-error" class="pt-field-error" role="alert" hidden></span>
                <p class="pt-hint">${msg("oauth2DeviceCodeHint")}</p>
            </div>

            <div id="kc-form-buttons" class="pt-actions">
                <button id="kc-login" class="pt-btn pt-btn-primary" type="submit">
                    <span class="pt-btn-label">${msg("oauth2DeviceSubmit")}</span>
                </button>
            </div>
        </form>

        <script type="module">
            <#outputformat "JavaScript">
            import { initDeviceCodeForm } from ${(url.resourcesPath + "/js/deviceCode.js?v=20261214a")?c};

            initDeviceCodeForm({
                incompleteMessage: ${msg("oauth2DeviceCodeIncomplete")?c},
                prefilledLabel: ${msg("oauth2DeviceCodePrefilled")?c},
                submittingLabel: ${msg("oauth2DeviceSubmitting")?c},
                idleLabel: ${msg("oauth2DeviceSubmit")?c},
            });
            </#outputformat>
        </script>
    </#if>
</@layout.registrationLayout>
