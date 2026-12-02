/**
 * Helper to safely escape single-quoted arguments in PowerShell `-Command` strings.
 * In PowerShell single-quoted strings, any single quote `'` must be doubled `''`.
 */
export function psEscape(value: unknown): string {
  return String(value ?? "").replace(/'/g, "''");
}
