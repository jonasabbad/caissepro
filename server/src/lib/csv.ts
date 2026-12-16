/**
 * One cell of a ";"-separated export. CP-29: text that a spreadsheet would read as a formula (starting with =, +, -,
 * @, tab or return) gets an apostrophe in front; real numbers ("-12.50", "+212…") are left as they are.
 */
const NUMBER = /^[-+]?\d+([.,]\d+)?$/;
export function csvCell(v: unknown, quoteAll = false) {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !NUMBER.test(s)) s = `'${s}`;
  return quoteAll || /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
