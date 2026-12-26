/**
 * Deterministic locale-independent UTF-16 code-unit string comparison.
 * Replaces ambient `.localeCompare()` so sort order never diverges across Bun JSC vs Node V8 ICU locales.
 */
export const compareCodePoint = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)
