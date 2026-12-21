'use strict';
// CSV writing per R9.4 and R9.5.

// Text columns (account, symbol, name) get a leading apostrophe when the value
// could be read as a formula by a spreadsheet (R9.5).
function guardText(value) {
  const s = value === null || value === undefined ? '' : String(value);
  if (s.length === 0) return s;
  const c = s[0];
  if (c === '=' || c === '+' || c === '-' || c === '@' || c === '\t' || c === '\r') return "'" + s;
  return s;
}

function field(value) {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function buildCsv(header, rows) {
  const out = [];
  out.push(header.map(field).join(','));
  for (const row of rows) out.push(row.map(field).join(','));
  return out.join('\r\n') + '\r\n';
}

module.exports = { guardText, field, buildCsv };
