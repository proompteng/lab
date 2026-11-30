// SPDX-License-Identifier: Apache-2.0
import { base64url } from "rfc4648";

const ZERO_AAGUID = "00000000-0000-0000-0000-000000000000";

const AAGUID_NAMES = {
    "bada5566-a7aa-401f-bd96-45619a55120d": "1Password",
    "fbfc3007-154e-4ecc-8c0b-6e020557d7bd": "iCloud Keychain",
    "dd4ec289-e01d-41c9-bb89-70fa845d4bf2": "iCloud Keychain",
    "adce0002-35bc-c60a-648b-0b25f1f05503": "Touch ID",
    "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4": "Google Password Manager",
    "d548826e-79b4-db40-a3d8-11116f7e8349": "Bitwarden",
    "531126d6-e717-415c-9320-3d9aa6981239": "Dashlane",
    "de502987-c6b4-4033-8635-b1071e468941": "Proton Pass",
    "08987058-cadc-4b81-b6e1-30de50dcbe96": "Windows Hello",
    "9ddd1817-af5a-4672-a2b9-3e3dd95000a9": "Windows Hello",
    "b5397666-4885-aa6b-cebf-e52262a439a2": "Chrome Profile",
    "f3809540-7f14-49c1-a8b3-8f813b225541": "Enpass",
    "2fc0579f-8113-47ea-b116-bb5a8db9202a": "YubiKey",
    "cb69481e-8ff7-4039-93ec-0a2729a154a8": "YubiKey",
    "ee882879-721c-4913-9775-3dfcce97072a": "YubiKey",
    "73bb0cd4-e502-49b8-9c6f-b59445bf720b": "YubiKey",
    "c5ef55ff-ad9a-4b9f-b580-adebafe026d0": "YubiKey",
    "fa2b99dc-9e39-4257-8f92-4a30d23c4118": "YubiKey",
    "c1f9a0bc-1dd2-404a-b27f-8e29047a43fd": "YubiKey",
};

export async function registerByWebAuthn(input) {
    if (!window.PublicKeyCredential) {
        returnFailure(input.errmsg);
        return "failed";
    }

    const publicKey = {
        challenge: base64url.parse(input.challenge, { loose: true }),
        rp: { id: input.rpId, name: input.rpEntityName },
        user: {
            id: base64url.parse(input.userid, { loose: true }),
            name: input.username,
            displayName: input.username,
        },
        pubKeyCredParams: getPubKeyCredParams(input.signatureAlgorithms),
    };

    if (input.attestationConveyancePreference && input.attestationConveyancePreference !== "not specified") {
        publicKey.attestation = input.attestationConveyancePreference;
    }

    const authenticatorSelection = {};
    let isAuthenticatorSelectionSpecified = false;

    if (input.authenticatorAttachment && input.authenticatorAttachment !== "not specified") {
        authenticatorSelection.authenticatorAttachment = input.authenticatorAttachment;
        isAuthenticatorSelectionSpecified = true;
        if (input.authenticatorAttachment === "cross-platform") {
            publicKey.hints = ["security-key"];
        }
    }

    if (input.residentKey && input.residentKey !== "not specified") {
        authenticatorSelection.residentKey = input.residentKey;
        authenticatorSelection.requireResidentKey = input.residentKey === "required";
        isAuthenticatorSelectionSpecified = true;
    } else if (input.requireResidentKey && input.requireResidentKey !== "not specified") {
        if (input.requireResidentKey === "Yes") {
            authenticatorSelection.residentKey = "required";
            authenticatorSelection.requireResidentKey = true;
        } else {
            authenticatorSelection.residentKey = "discouraged";
            authenticatorSelection.requireResidentKey = false;
        }
        isAuthenticatorSelectionSpecified = true;
    }

    if (input.userVerificationRequirement && input.userVerificationRequirement !== "not specified") {
        authenticatorSelection.userVerification = input.userVerificationRequirement;
        isAuthenticatorSelectionSpecified = true;
    }

    if (isAuthenticatorSelectionSpecified) {
        publicKey.authenticatorSelection = authenticatorSelection;
    }

    if (input.createTimeout !== 0) {
        publicKey.timeout = input.createTimeout * 1000;
    }

    const excludeCredentials = getExcludeCredentials(input.excludeCredentialIds);
    if (excludeCredentials.length > 0) {
        publicKey.excludeCredentials = excludeCredentials;
    }

    try {
        const result = await navigator.credentials.create({ publicKey });
        if (!result) {
            return "cancelled";
        }
        returnSuccess(result, input.customLabel, input.initLabel, excludeCredentials.length > 0);
        return "submitted";
    } catch (error) {
        if (error?.name === "NotAllowedError" || error?.name === "AbortError") {
            return "cancelled";
        }
        returnFailure(error);
        return "failed";
    }
}

function getPubKeyCredParams(signatureAlgorithmsList) {
    if (!Array.isArray(signatureAlgorithmsList) || signatureAlgorithmsList.length === 0) {
        return [{ type: "public-key", alg: -7 }];
    }

    return signatureAlgorithmsList.map((alg) => ({ type: "public-key", alg }));
}

function getExcludeCredentials(excludeCredentialIds) {
    if (!excludeCredentialIds) {
        return [];
    }

    return excludeCredentialIds
        .split(",")
        .filter(Boolean)
        .map((entry) => ({
            type: "public-key",
            id: base64url.parse(entry, { loose: true }),
        }));
}

function formatAaguid(bytes) {
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function extractAaguid(response) {
    if (typeof response.getAuthenticatorData !== "function") {
        return null;
    }
    const raw = response.getAuthenticatorData();
    if (!raw) {
        return null;
    }
    const bytes = new Uint8Array(raw);
    if (bytes.length < 53) {
        return null;
    }
    // Bit 6 (0x40) indicates Attested Credential Data is present starting at byte 37.
    if ((bytes[32] & 0x40) === 0) {
        return null;
    }
    const aaguid = formatAaguid(bytes.slice(37, 53));
    return aaguid === ZERO_AAGUID ? null : aaguid;
}

function shortCredentialTag(rawId) {
    const bytes = new Uint8Array(rawId);
    // 32-bit FNV-1a over the credential rawId keeps automatic labels short and unique across keys.
    let hash = 0x811c9dc5;
    for (const byte of bytes) {
        hash ^= byte;
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, "0").slice(0, 6);
}

function resolveCredentialLabel(result, customLabel, transports, fallbackLabel, hasExistingCredentials) {
    const trimmed = typeof customLabel === "string" ? customLabel.trim() : "";
    if (trimmed) {
        return trimmed;
    }

    let baseLabel = null;
    const aaguid = extractAaguid(result.response);
    if (aaguid && AAGUID_NAMES[aaguid]) {
        baseLabel = AAGUID_NAMES[aaguid];
    }
    if (!baseLabel && Array.isArray(transports)) {
        if (transports.includes("usb") || transports.includes("nfc")) {
            baseLabel = "Security key";
        } else if (transports.includes("internal")) {
            baseLabel = "This device";
        }
    }
    if (!baseLabel && result.authenticatorAttachment === "cross-platform") {
        baseLabel = "Security key";
    }
    baseLabel = baseLabel || fallbackLabel || "Passkey";

    if (hasExistingCredentials && result.rawId) {
        return `${baseLabel} · ${shortCredentialTag(result.rawId)}`;
    }

    return baseLabel;
}

function returnSuccess(result, customLabel, fallbackLabel, hasExistingCredentials) {
    document.getElementById("clientDataJSON").value = base64url.stringify(
        new Uint8Array(result.response.clientDataJSON),
        { pad: false },
    );
    document.getElementById("attestationObject").value = base64url.stringify(
        new Uint8Array(result.response.attestationObject),
        { pad: false },
    );
    document.getElementById("publicKeyCredentialId").value = base64url.stringify(
        new Uint8Array(result.rawId),
        { pad: false },
    );

    let transports = [];
    if (typeof result.response.getTransports === "function") {
        const detected = result.response.getTransports();
        if (Array.isArray(detected)) {
            transports = detected;
            document.getElementById("transports").value = detected.join();
        }
    }

    if (result.authenticatorAttachment) {
        document.getElementById("authenticatorAttachment").value = result.authenticatorAttachment;
    }

    document.getElementById("authenticatorLabel").value = resolveCredentialLabel(
        result,
        customLabel,
        transports,
        fallbackLabel,
        hasExistingCredentials,
    );

    document.getElementById("register").requestSubmit();
}

function returnFailure(err) {
    document.getElementById("error").value = err;
    document.getElementById("register").requestSubmit();
}
