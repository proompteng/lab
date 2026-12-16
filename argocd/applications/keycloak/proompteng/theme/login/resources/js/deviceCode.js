// SPDX-License-Identifier: Apache-2.0
// GitHub-style segmented 8-character OAuth2 device code input with URL prefill.

const CODE_LENGTH = 8;

function normalizeCode(raw) {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, CODE_LENGTH);
}

function formatCode(chars) {
  const joined = chars.join("");
  if (joined.length <= 4) {
    return joined;
  }
  return `${joined.slice(0, 4)}-${joined.slice(4)}`;
}

export function initDeviceCodeForm(options = {}) {
  const form = document.getElementById("kc-user-verify-device-user-code-form");
  const hiddenInput = document.getElementById("device-user-code");
  const group = form?.querySelector("[data-device-code-group]");
  const errorEl = document.getElementById("pt-device-code-error");
  const statusEl = document.getElementById("pt-device-code-status");
  const submitBtn = document.getElementById("kc-login");
  const submitLabel = submitBtn?.querySelector(".pt-btn-label");

  if (!form || !hiddenInput || !group) {
    return;
  }

  const cells = Array.from(group.querySelectorAll("input[data-code-index]"));
  if (cells.length !== CODE_LENGTH) {
    return;
  }

  const incompleteMessage =
    options.incompleteMessage || "Enter all 8 characters of your device code.";
  const prefilledLabel = options.prefilledLabel || "Prefilled from terminal";
  const submittingLabel = options.submittingLabel || "Verifying…";

  function clearError() {
    if (errorEl) {
      errorEl.textContent = "";
      errorEl.hidden = true;
    }
    for (const cell of cells) {
      cell.removeAttribute("aria-invalid");
    }
  }

  function showError(message) {
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    }
  }

  function syncHidden() {
    const chars = cells.map((cell) => normalizeCode(cell.value).slice(0, 1));
    for (let i = 0; i < CODE_LENGTH; i += 1) {
      cells[i].value = chars[i];
      cells[i].classList.toggle("is-filled", chars[i].length === 1);
    }
    hiddenInput.value = formatCode(chars);
    return chars;
  }

  function fillFromString(raw, startIndex = 0) {
    const clean = normalizeCode(raw);
    if (!clean) {
      return false;
    }
    clearError();
    let idx = startIndex;
    for (const ch of clean) {
      if (idx >= CODE_LENGTH) {
        break;
      }
      cells[idx].value = ch;
      idx += 1;
    }
    syncHidden();
    if (idx < CODE_LENGTH) {
      cells[idx].focus();
      cells[idx].select();
    } else if (submitBtn) {
      submitBtn.focus();
    }
    return true;
  }

  cells.forEach((cell, index) => {
    cell.addEventListener("focus", () => {
      cell.select();
    });

    cell.addEventListener("input", () => {
      const clean = normalizeCode(cell.value);
      clearError();
      if (statusEl && statusEl.textContent) {
        statusEl.textContent = "";
      }
      if (clean.length > 1) {
        fillFromString(clean, index);
        return;
      }
      cell.value = clean;
      syncHidden();
      if (clean.length === 1) {
        if (index + 1 < CODE_LENGTH) {
          cells[index + 1].focus();
        } else if (submitBtn) {
          submitBtn.focus();
        }
      }
    });

    cell.addEventListener("keydown", (event) => {
      if (event.key === "-" || event.key === " ") {
        event.preventDefault();
        if (index === 3 && cells[4]) {
          cells[4].focus();
        }
        return;
      }
      if (event.key === "Backspace") {
        clearError();
        if (cell.value) {
          cell.value = "";
          syncHidden();
          event.preventDefault();
        } else if (index > 0) {
          cells[index - 1].value = "";
          syncHidden();
          cells[index - 1].focus();
          event.preventDefault();
        }
        return;
      }
      if (event.key === "ArrowLeft" && index > 0) {
        event.preventDefault();
        cells[index - 1].focus();
        return;
      }
      if (event.key === "ArrowRight" && index + 1 < CODE_LENGTH) {
        event.preventDefault();
        cells[index + 1].focus();
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        cells[0].focus();
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        cells[CODE_LENGTH - 1].focus();
      }
    });

    cell.addEventListener("paste", (event) => {
      const pasted = event.clipboardData?.getData("text") || "";
      const clean = normalizeCode(pasted);
      if (!clean) {
        return;
      }
      event.preventDefault();
      // Full 8-char pastes always populate from index 0, even if pasted mid-field.
      const start = clean.length >= CODE_LENGTH ? 0 : index;
      fillFromString(clean, start);
    });
  });

  form.addEventListener("submit", (event) => {
    const chars = syncHidden();
    const firstEmpty = chars.findIndex((ch) => ch.length === 0);
    if (firstEmpty !== -1) {
      event.preventDefault();
      for (let i = 0; i < CODE_LENGTH; i += 1) {
        if (!chars[i]) {
          cells[i].setAttribute("aria-invalid", "true");
        }
      }
      showError(incompleteMessage);
      cells[firstEmpty].focus();
      return;
    }

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.setAttribute("aria-busy", "true");
      if (submitLabel) {
        submitLabel.textContent = submittingLabel;
      }
    }
  });

  // Prefill from ?code=XXXX-XXXX (or ?user_code=XXXX-XXXX) when opened from a CLI link.
  const params = new URLSearchParams(window.location.search);
  const urlCode = normalizeCode(params.get("code") || params.get("user_code") || "");
  if (urlCode.length > 0) {
    fillFromString(urlCode, 0);
    if (urlCode.length === CODE_LENGTH && statusEl) {
      statusEl.textContent = prefilledLabel;
    }
  } else {
    cells[0].focus();
  }
}
