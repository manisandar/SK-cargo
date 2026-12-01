/**
 * Escapes a value for safe CSV export.
 *
 * - Wraps values in double quotes and escapes embedded double quotes.
 * - Neutralizes spreadsheet formula injection (OWASP CSV Injection) for
 *   Excel, Google Sheets, and LibreOffice Calc by prefixing string values
 *   starting with `=`, `+`, `-`, `@`, tab (`\t`), or carriage return (`\r`)
 *   (including after leading whitespace) with a single quote (`'`).
 * - Leaves exact numeric values and the literal empty placeholder `"-"` intact.
 */
export function escapeCSV(val: unknown): string {
  if (val === null || val === undefined) return '""';
  let str = String(val);

  if (
    typeof val !== 'number' &&
    str !== '-' &&
    (/^[\t\r]/.test(str) || /^\s*[=+\-@]/.test(str))
  ) {
    str = `'${str}`;
  }

  return `"${str.replace(/"/g, '""')}"`;
}
