// SPDX-License-Identifier: Apache-2.0
import { base64url } from "rfc4648";

let abortController = undefined;

export function signal() {
    if (abortController) {
        const abortError = new Error("Cancelling pending WebAuthn call");
        abortError.name = "AbortError";
        abortController.abort(abortError);
    }

    abortController = new AbortController();
    return abortController.signal;
}

export async function authenticateByWebAuthn(input) {
    if (!window.PublicKeyCredential) {
        returnFailure(input.errmsg);
        return "failed";
    }

    const allowCredentials = input.isUserIdentified ? getAllowCredentials() : [];
    try {
        const result = await doAuthenticate({ ...input, allowCredentials });
        if (result) {
            returnSuccess(result);
            return "submitted";
        }
        return "cancelled";
    } catch (error) {
        if (error?.name === "NotAllowedError" || error?.name === "AbortError") {
            return "cancelled";
        }
        returnFailure(error);
        return "failed";
    }
}

export function getAllowCredentials() {
    const allowCredentials = [];
    const authnUse = document.forms["authn_select"]?.authn_use_chk;
    if (authnUse !== undefined) {
        if (authnUse.length === undefined) {
            allowCredentials.push({
                id: base64url.parse(authnUse.value, { loose: true }),
                type: "public-key",
            });
        } else {
            authnUse.forEach((entry) =>
                allowCredentials.push({
                    id: base64url.parse(entry.value, { loose: true }),
                    type: "public-key",
                }),
            );
        }
    }
    return allowCredentials;
}

export function doAuthenticate(input) {
    if (!window.PublicKeyCredential) {
        returnFailure(input.errmsg);
        return Promise.resolve(null);
    }

    const publicKey = {
        rpId: input.rpId,
        challenge: base64url.parse(input.challenge, { loose: true }),
    };

    if (input.securityKeyOnly) {
        publicKey.hints = ["security-key"];
    }

    if (input.createTimeout !== 0) {
        publicKey.timeout = input.createTimeout * 1000;
    }

    if (input.allowCredentials !== undefined) {
        publicKey.allowCredentials = input.allowCredentials;
    }

    if (input.userVerification && input.userVerification !== "not specified") {
        publicKey.userVerification = input.userVerification;
    }

    return navigator.credentials.get({
        publicKey,
        signal: signal(),
        ...input.additionalOptions,
    });
}

export function returnSuccess(result) {
    document.getElementById("clientDataJSON").value = base64url.stringify(
        new Uint8Array(result.response.clientDataJSON),
        { pad: false },
    );
    document.getElementById("authenticatorData").value = base64url.stringify(
        new Uint8Array(result.response.authenticatorData),
        { pad: false },
    );
    document.getElementById("signature").value = base64url.stringify(
        new Uint8Array(result.response.signature),
        { pad: false },
    );
    document.getElementById("credentialId").value = result.id;

    if (result.response.userHandle) {
        document.getElementById("userHandle").value = base64url.stringify(
            new Uint8Array(result.response.userHandle),
            { pad: false },
        );
    }

    const webauthForm = document.getElementById("webauth");
    const rememberMe = document.getElementById("rememberMe");
    if (rememberMe && webauthForm) {
        let rememberMeInput = webauthForm.querySelector('input[name="rememberMe"]');
        if (!rememberMeInput) {
            rememberMeInput = document.createElement("input");
            rememberMeInput.type = "hidden";
            rememberMeInput.name = "rememberMe";
            webauthForm.appendChild(rememberMeInput);
        }
        rememberMeInput.value = rememberMe.checked ? "on" : "off";
    }

    webauthForm.requestSubmit();
}

export function returnFailure(err) {
    document.getElementById("error").value = err;
    document.getElementById("webauth").requestSubmit();
}
