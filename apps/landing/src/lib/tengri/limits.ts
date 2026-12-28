export const MAX_EVENT_STREAMS_PER_SUBJECT = 20
export const TENGRI_UNARY_TIMEOUT_MS = 130_000
// The two login reads gate chat startup. Allow time for one guest connection,
// then leave a short margin for the HTTP response to reach the desktop.
export const CODEX_LOGIN_READ_TIMEOUT_MS = 7_000
export const CODEX_LOGIN_HTTP_TIMEOUT_MS = CODEX_LOGIN_READ_TIMEOUT_MS + 2_000
