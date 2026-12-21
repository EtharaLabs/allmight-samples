'use strict';
// R4: parsing and checking broker statement files.

const { Dec } = require('./num');
const dates = require('./dates');

const NORTHWIND_HEADER = [
  'Trade Date',
  'Settlement Date',
  'Activity',
  'Symbol',
  'Description',
  'Quantity',
  'Price',
  'Commission',
  'Net Amount',
  'Currency',
  'Reference',
];

const HARBOR_HEADER = [
  'Booking date',
  'Value date',
  'Transaction',
  'ISIN',
  'Name',
  'Shares',
  'Price',
  'Fees',
  'Amount',
  'Currency',
  'Transaction no.',
];

const NORTHWIND_ACTIVITIES = {
  BUY: 'buy',
  SELL: 'sell',
  DIVIDEND: 'dividend',
  REINVEST: 'reinvest',
  SPLIT: 'split',
};

const HARBOR_ACTIVITIES = {
  PURCHASE: 'buy',
  SALE: 'sell',
  DIVIDEND: 'dividend',
  'DIVIDEND REINVESTMENT': 'reinvest',
  SPLIT: 'split',
};

function splitFields(line, sep) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      cur += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && cur === '') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === sep) {
      out.push(cur);
      cur = '';
      i += 1;
      continue;
    }
    cur += ch;
    i += 1;
  }
  out.push(cur);
  return out;
}

// Northwind numbers: 1,234.56 with parentheses for negative.
function parseNorthwindNumber(text) {
  let s = String(text).trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1).trim();
  } else if (s.startsWith('-')) {
    negative = true;
    s = s.slice(1).trim();
  } else if (s.startsWith('+')) {
    s = s.slice(1).trim();
  }
  if (!/^\d{1,3}(,\d{3})*(\.\d+)?$/.test(s) && !/^\d+(\.\d+)?$/.test(s)) return null;
  const plain = s.replace(/,/g, '');
  const d = Dec.parse(plain);
  if (!d) return null;
  return negative ? d.neg() : d;
}

// Harbor numbers: 1.234,56 with a leading minus for negative.
function parseHarborNumber(text) {
  let s = String(text).trim();
  if (!s) return null;
  let negative = false;
  if (s.startsWith('-')) {
    negative = true;
    s = s.slice(1).trim();
  } else if (s.startsWith('+')) {
    s = s.slice(1).trim();
  }
  if (!/^\d{1,3}(\.\d{3})*(,\d+)?$/.test(s) && !/^\d+(,\d+)?$/.test(s)) return null;
  const plain = s.replace(/\./g, '').replace(',', '.');
  const d = Dec.parse(plain);
  if (!d) return null;
  return negative ? d.neg() : d;
}

function parseRatio(text) {
  const s = String(text).trim();
  const m = /^(\d+)\s*:\s*(\d+)$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  const d = Number(m[2]);
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(d) || n <= 0 || d <= 0) return null;
  if (n !== 1 && d !== 1) return null;
  let rest = d;
  while (rest % 2 === 0) rest /= 2;
  while (rest % 5 === 0) rest /= 5;
  if (rest !== 1) return null;
  return { n, d };
}

function parseUSDate(text) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(text).trim());
  if (!m) return null;
  const mo = Number(m[1]);
  const d = Number(m[2]);
  const y = Number(m[3]);
  if (!dates.isValidDate(y, mo, d)) return null;
  return dates.fmt(y, mo, d);
}

function parseEUDate(text) {
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(String(text).trim());
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const y = Number(m[3]);
  if (!dates.isValidDate(y, mo, d)) return null;
  return dates.fmt(y, mo, d);
}

function decodeUtf8(buffer) {
  try {
    const dec = new TextDecoder('utf-8', { fatal: true });
    let text = dec.decode(buffer);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return text;
  } catch (_) {
    return null;
  }
}

function sameContent(a, b) {
  if (a.kind !== b.kind) return false;
  if (a.date !== b.date) return false;
  if (a.securityId !== b.securityId) return false;
  const qa = a.quantity || Dec.zero();
  const qb = b.quantity || Dec.zero();
  if (qa.cmp(qb) !== 0) return false;
  const aa = a.amount || Dec.zero();
  const ab = b.amount || Dec.zero();
  if (aa.cmp(ab) !== 0) return false;
  const ratioA = a.splitNew === null || a.splitNew === undefined ? '' : a.splitNew + ':' + a.splitOld;
  const ratioB = b.splitNew === null || b.splitNew === undefined ? '' : b.splitNew + ':' + b.splitOld;
  return ratioA === ratioB;
}

// Parses and checks a statement file.
//   account   the account row the file was uploaded to
//   data      the household's loaded data (securities, fx)
//   existing  Map ref -> existing transaction content for this account
// Returns {errors:[{line, message}]} or {rows:[...], duplicates:n}
function parseStatement(buffer, account, data, existing) {
  const errors = [];
  const text = decodeUtf8(buffer);
  if (text === null) {
    return { errors: [{ line: 0, message: 'The file is not valid UTF-8 text.' }] };
  }
  const harbor = account.broker === 'harbor';
  const sep = harbor ? ';' : ',';
  const header = harbor ? HARBOR_HEADER : NORTHWIND_HEADER;

  const rawLines = text.split(/\r\n|\n|\r/);
  let headerIndex = -1;
  let accountNumber = null;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line.trim()) continue;
    const fields = splitFields(line, sep);
    if (fields.length === header.length && fields.every((f, j) => f === header[j])) {
      headerIndex = i;
      break;
    }
    if (accountNumber === null) {
      const label = harbor ? 'Depot' : 'Account Number';
      const re = new RegExp('^\\s*' + label + '\\s*:\\s*(.*)$', 'i');
      for (let j = 0; j < fields.length; j++) {
        const m = re.exec(fields[j]);
        if (m) {
          let value = m[1].trim();
          if (!value) {
            for (let k = j + 1; k < fields.length; k++) {
              if (fields[k].trim()) {
                value = fields[k].trim();
                break;
              }
            }
          }
          if (value) accountNumber = value;
          break;
        }
      }
    }
  }

  if (headerIndex < 0) {
    return { errors: [{ line: 0, message: 'The file has no ' + (harbor ? 'Harbor Direct' : 'Northwind Securities') + ' header row.' }] };
  }
  if (accountNumber === null) {
    return { errors: [{ line: 0, message: 'The file does not name an account number.' }] };
  }
  if (accountNumber.trim() !== String(account.account_number).trim()) {
    return {
      errors: [
        {
          line: 0,
          message: 'The file is for account number ' + accountNumber.trim() + ', not this account.',
        },
      ],
    };
  }

  const bySymbol = new Map();
  const byIsin = new Map();
  for (const s of data.securities) {
    bySymbol.set(String(s.symbol).trim().toUpperCase(), s);
    byIsin.set(String(s.isin).trim().toUpperCase(), s);
  }

  const rows = [];
  const seenRefs = new Map();
  let duplicates = 0;

  for (let i = headerIndex + 1; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const raw = rawLines[i];
    if (!raw.trim()) continue;
    const fields = splitFields(raw, sep);
    // Footers
    if (harbor) {
      if (fields[0].trim() === '') continue;
    } else {
      if (fields[0].trimStart().startsWith('Total')) continue;
      if (raw.startsWith('End of statement')) continue;
    }
    if (fields.length !== header.length) {
      errors.push({ line: lineNo, message: 'Expected ' + header.length + ' fields, found ' + fields.length + '.' });
      continue;
    }

    const dateText = fields[0];
    const activityText = fields[2].trim().toUpperCase().replace(/\s+/g, ' ');
    const nameText = fields[3];
    const description = fields[4];
    const qtyText = fields[5];
    const amountText = fields[8];
    const currencyText = fields[9].trim().toUpperCase();
    const refText = fields[10].trim();

    const date = harbor ? parseEUDate(dateText) : parseUSDate(dateText);
    if (!date) {
      errors.push({ line: lineNo, message: 'The trade date "' + dateText.trim() + '" is not a valid date.' });
      continue;
    }
    const kind = harbor ? HARBOR_ACTIVITIES[activityText] : NORTHWIND_ACTIVITIES[activityText];
    if (!kind) {
      errors.push({ line: lineNo, message: 'Unknown activity "' + fields[2].trim() + '".' });
      continue;
    }
    const security = harbor
      ? byIsin.get(nameText.trim().toUpperCase())
      : bySymbol.get(nameText.trim().toUpperCase());
    if (!security) {
      errors.push({
        line: lineNo,
        message: 'No security of this household has the ' + (harbor ? 'ISIN' : 'symbol') + ' "' + nameText.trim() + '".',
      });
      continue;
    }
    if (currencyText !== String(security.currency).trim().toUpperCase()) {
      errors.push({
        line: lineNo,
        message: 'Currency ' + (fields[9].trim() || '(empty)') + ' does not match ' + security.symbol + ' (' + security.currency + ').',
      });
      continue;
    }

    const parseNum = harbor ? parseHarborNumber : parseNorthwindNumber;
    let quantity = null;
    let amount = null;
    let splitNew = null;
    let splitOld = null;
    let bad = null;

    if (kind === 'split') {
      const ratio = parseRatio(qtyText);
      if (!ratio) bad = 'The split ratio "' + qtyText.trim() + '" is not a usable N:M ratio.';
      else {
        splitNew = ratio.n;
        splitOld = ratio.d;
        if (amountText.trim() !== '') {
          const a = parseNum(amountText);
          if (a === null) bad = 'The amount "' + amountText.trim() + '" is not a number.';
          else if (!a.isZero()) bad = 'A split must have no amount.';
        }
      }
    } else if (kind === 'dividend') {
      if (qtyText.trim() !== '') bad = 'A dividend must have no quantity.';
      else {
        const a = parseNum(amountText);
        if (a === null) bad = 'The amount "' + amountText.trim() + '" is not a number.';
        else if (!a.isPositive()) bad = 'A dividend must have a positive amount.';
        else if (a.decimals > 2) bad = 'An amount may have at most 2 decimal places.';
        else amount = a;
      }
    } else {
      const q = parseNum(qtyText);
      const a = parseNum(amountText);
      if (q === null) bad = 'The quantity "' + qtyText.trim() + '" is not a number.';
      else if (a === null) bad = 'The amount "' + amountText.trim() + '" is not a number.';
      else if (q.isZero()) bad = 'The quantity may not be zero.';
      else if (a.isZero()) bad = 'The amount may not be zero.';
      else if (q.abs().decimals > 8) bad = 'A quantity may have at most 8 decimal places.';
      else if (a.abs().decimals > 2) bad = 'An amount may have at most 2 decimal places.';
      else {
        // Signs (R4.2 / R4.3)
        const qWantedPositive = harbor ? true : kind !== 'sell';
        if (qWantedPositive && !q.isPositive()) bad = 'The quantity has the wrong sign.';
        else if (!qWantedPositive && !q.isNegative()) bad = 'The quantity has the wrong sign.';
        else if (kind === 'sell' && !a.isPositive()) bad = 'A sale must have a positive amount.';
        else if (kind !== 'sell' && !a.isNegative()) bad = 'A ' + (kind === 'buy' ? 'purchase' : 'reinvestment') + ' must have a negative amount.';
        else {
          quantity = q.abs();
          amount = a.abs();
        }
      }
    }
    if (bad) {
      errors.push({ line: lineNo, message: bad });
      continue;
    }

    if (refText.length < 1 || refText.length > 64) {
      errors.push({ line: lineNo, message: 'The reference must be 1 to 64 characters.' });
      continue;
    }

    const row = {
      line: lineNo,
      accountId: account.id,
      securityId: security.id,
      kind,
      date,
      quantity: quantity || Dec.zero(),
      amount: amount || Dec.zero(),
      splitNew,
      splitOld,
      ref: refText,
      description,
    };

    if (kind !== 'split' && !data.fx.has(security.currency, date)) {
      errors.push({
        line: lineNo,
        message: 'There is no ' + security.currency + ' exchange rate on or before ' + date + '.',
      });
      continue;
    }

    const prior = existing.get(refText);
    if (prior) {
      if (sameContent(prior, row)) {
        duplicates += 1;
        continue;
      }
      errors.push({
        line: lineNo,
        message: 'Reference ' + refText + ' is already recorded for this account with different details.',
      });
      continue;
    }
    const earlier = seenRefs.get(refText);
    if (earlier) {
      if (sameContent(earlier, row)) {
        duplicates += 1;
        continue;
      }
      errors.push({
        line: lineNo,
        message: 'Reference ' + refText + ' appears earlier in this file with different details.',
      });
      continue;
    }
    seenRefs.set(refText, row);
    rows.push(row);
  }

  if (errors.length) return { errors };
  return { rows, duplicates };
}

module.exports = {
  parseStatement,
  splitFields,
  parseNorthwindNumber,
  parseHarborNumber,
  parseRatio,
  parseUSDate,
  parseEUDate,
  NORTHWIND_HEADER,
  HARBOR_HEADER,
};
