'use strict';
// Validation of everything a person can type: R3 (accounts, securities,
// method changes, hand-entered transactions, transfers) and R13.11.

const { Dec, roundRat } = require('./num');
const dates = require('./dates');

function str(form, name) {
  const v = form.get(name);
  return v === undefined || v === null ? '' : String(v);
}

function textLength(text) {
  return Array.from(text).length;
}

function validateAccount(form) {
  const errors = [];
  const name = str(form, 'name');
  const broker = str(form, 'broker').trim();
  const accountNumber = str(form, 'account_number').trim();
  const lotMethod = str(form, 'lot_method').trim();
  let accountType = str(form, 'account_type').trim();
  if (accountType === '') accountType = 'taxable';

  if (textLength(name) < 1 || textLength(name) > 100) errors.push('The name must be 1 to 100 characters.');
  if (broker !== 'northwind' && broker !== 'harbor') errors.push('The broker must be Northwind Securities or Harbor Direct.');
  if (textLength(accountNumber) < 1 || textLength(accountNumber) > 40) errors.push('The account number must be 1 to 40 characters.');
  if (lotMethod !== 'FIFO' && lotMethod !== 'HIFO') errors.push('The lot method must be FIFO or HIFO.');
  if (accountType !== 'taxable' && accountType !== 'ira') errors.push('The account type must be taxable or IRA.');

  if (errors.length) return { errors };
  return { value: { name, broker, accountNumber, lotMethod, accountType } };
}

function validateSecurity(form) {
  const errors = [];
  const symbol = str(form, 'symbol').trim().toUpperCase();
  const isin = str(form, 'isin').trim().toUpperCase();
  const name = str(form, 'name');
  const currency = str(form, 'currency').trim().toUpperCase();

  if (!/^[A-Z0-9.]{1,12}$/.test(symbol)) errors.push('The symbol must be 1 to 12 characters of A-Z, 0-9 and full stops.');
  if (!/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin)) errors.push('The ISIN must be two letters, nine letters or digits and one digit.');
  if (textLength(name) < 1 || textLength(name) > 200) errors.push('The name must be 1 to 200 characters.');
  if (currency !== 'USD' && currency !== 'CAD' && currency !== 'EUR') errors.push('The currency must be USD, CAD or EUR.');

  if (errors.length) return { errors };
  return { value: { symbol, isin, name, currency } };
}

function validateMethodChange(form) {
  const errors = [];
  const lotMethod = str(form, 'lot_method').trim();
  const effectiveFrom = dates.parseISO(str(form, 'effective_from'));
  if (lotMethod !== 'FIFO' && lotMethod !== 'HIFO') errors.push('The lot method must be FIFO or HIFO.');
  if (!effectiveFrom) errors.push('The effective date must be a date like 2025-01-31.');
  if (errors.length) return { errors };
  return { value: { lotMethod, effectiveFrom } };
}

function decimalField(text, opts) {
  const t = String(text === null || text === undefined ? '' : text).trim();
  if (t === '') {
    if (opts.optional) return { value: opts.defaultValue || Dec.zero() };
    return { error: opts.label + ' is required.' };
  }
  const d = Dec.parse(t);
  if (!d) return { error: opts.label + ' must be a plain decimal number.' };
  if (d.decimals > opts.maxDecimals) {
    return { error: opts.label + ' may have at most ' + opts.maxDecimals + ' decimal places.' };
  }
  if (opts.positive && !d.isPositive()) return { error: opts.label + ' must be greater than zero.' };
  if (opts.nonNegative && d.isNegative()) return { error: opts.label + ' may not be negative.' };
  return { value: d };
}

function parseRatioText(text) {
  const m = /^(\d+)\s*:\s*(\d+)$/.exec(String(text).trim());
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

// Rounds an exact Dec to a 2-decimal-place Dec (R5.2).
function roundToCents(dec) {
  const [n, d] = dec.toRat();
  const cents = roundRat(n * 100n, d);
  return new Dec(cents, 2);
}

// R3.4
function validateTransaction(form, account, data) {
  const errors = [];
  const kind = str(form, 'kind').trim().toLowerCase();
  const tradeDate = dates.parseISO(str(form, 'trade_date'));
  const securityIdText = str(form, 'security_id').trim();
  const memo = str(form, 'memo');

  if (!['buy', 'sell', 'reinvest', 'dividend', 'split'].includes(kind)) {
    errors.push('Choose a kind of transaction.');
  }
  if (!tradeDate) errors.push('The trade date must be a date like 2025-01-31.');
  const securityId = /^\d+$/.test(securityIdText) ? Number(securityIdText) : null;
  const security = securityId === null ? null : data.securitiesById.get(securityId);
  if (!security) errors.push('Choose a security of this household.');
  if (textLength(memo) > 500) errors.push('The memo may be at most 500 characters.');

  let quantity = null;
  let amount = null;
  let splitNew = null;
  let splitOld = null;

  if (kind === 'buy' || kind === 'sell' || kind === 'reinvest') {
    const q = decimalField(str(form, 'quantity'), { label: 'The quantity', maxDecimals: 8, positive: true });
    const p = decimalField(str(form, 'price'), { label: 'The price', maxDecimals: 6, nonNegative: true });
    const f = decimalField(str(form, 'fee'), { label: 'The fee', maxDecimals: 2, nonNegative: true, optional: true });
    if (q.error) errors.push(q.error);
    if (p.error) errors.push(p.error);
    if (f.error) errors.push(f.error);
    if (!q.error && !p.error && !f.error) {
      quantity = q.value;
      const gross = q.value.mul(p.value);
      const exact = kind === 'sell' ? gross.sub(f.value) : gross.add(f.value);
      amount = roundToCents(exact);
      if (!amount.isPositive()) errors.push('The amount of the transaction must be greater than zero.');
    }
  } else if (kind === 'dividend') {
    const a = decimalField(str(form, 'amount'), { label: 'The amount', maxDecimals: 2, positive: true });
    if (a.error) errors.push(a.error);
    else amount = a.value;
  } else if (kind === 'split') {
    const ratio = parseRatioText(str(form, 'ratio'));
    if (!ratio) errors.push('The ratio must be written N:M, with one side 1 and the other a product of 2s and 5s.');
    else {
      splitNew = ratio.n;
      splitOld = ratio.d;
    }
  }

  // Specific lots named for a sale (R6.4)
  const lotPicks = [];
  if (kind === 'sell') {
    for (const [key, raw] of form) {
      const m = /^lot_(\d+)$/.exec(key);
      if (!m) continue;
      const text = String(raw).trim();
      if (text === '') continue;
      const d = Dec.parse(text);
      if (!d) {
        errors.push('The quantity for lot ' + m[1] + ' must be a plain decimal number.');
        continue;
      }
      if (d.isZero()) continue;
      if (d.isNegative()) {
        errors.push('The quantity for lot ' + m[1] + ' may not be negative.');
        continue;
      }
      if (d.decimals > 8) {
        errors.push('The quantity for lot ' + m[1] + ' may have at most 8 decimal places.');
        continue;
      }
      lotPicks.push({ lotId: Number(m[1]), qty: d });
    }
  }

  if (errors.length) return { errors };

  if (security.household_id !== account.household_id) {
    return { errors: ['Choose a security of this household.'] };
  }
  if (kind !== 'split' && !data.fx.has(security.currency, tradeDate)) {
    return { errors: ['There is no ' + security.currency + ' exchange rate on or before ' + tradeDate + '.'] };
  }

  if (lotPicks.length) {
    let sum = Dec.zero();
    for (const p of lotPicks) sum = sum.add(p.qty);
    if (sum.cmp(quantity) !== 0) {
      return {
        errors: [
          'The quantities chosen from lots add up to ' + sum.toString() + ', not the quantity sold (' + quantity.toString() + ').',
        ],
      };
    }
  }

  return {
    value: {
      kind,
      tradeDate,
      securityId: security.id,
      quantity: quantity || Dec.zero(),
      amount: amount || Dec.zero(),
      splitNew,
      splitOld,
      memo: memo === '' ? null : memo,
      lotPicks,
    },
  };
}

// R13.11
function validateCorporateAction(form, data) {
  const errors = [];
  const kind = str(form, 'kind').trim();
  const actionDate = dates.parseISO(str(form, 'action_date'));
  const secIdText = str(form, 'security_id').trim();
  const securityId = /^\d+$/.test(secIdText) ? Number(secIdText) : null;
  const security = securityId === null ? null : data.securitiesById.get(securityId);

  if (!['spinoff', 'merger', 'return_of_capital'].includes(kind)) errors.push('Choose a kind of corporate action.');
  if (!actionDate) errors.push('The action date must be a date like 2025-01-31.');
  if (!security) errors.push('Choose a security of this household.');
  if (errors.length) return { errors };

  const value = {
    kind,
    actionDate,
    securityId: security.id,
    newSecurityId: null,
    ratio: null,
    parentFmv: null,
    newFmv: null,
    cashInLieuPrice: null,
    acquirerSecurityId: null,
    sharesPerShare: null,
    cashPerShare: null,
    acquirerFmv: null,
    amountPerShare: null,
  };

  const pick = (field, label, opts) => {
    const r = decimalField(str(form, field), Object.assign({ label }, opts));
    if (r.error) errors.push(r.error);
    return r.error ? null : r.value;
  };

  const otherSecurity = (field, label) => {
    const t = str(form, field).trim();
    if (!/^\d+$/.test(t)) {
      errors.push(label + ' must be a security of this household.');
      return null;
    }
    const s = data.securitiesById.get(Number(t));
    if (!s) {
      errors.push(label + ' must be a security of this household.');
      return null;
    }
    if (s.id === security.id) {
      errors.push(label + ' must be a different security.');
      return null;
    }
    if (String(s.currency).toUpperCase() !== String(security.currency).toUpperCase()) {
      errors.push(label + ' must have the same currency as ' + security.symbol + '.');
      return null;
    }
    return s;
  };

  if (kind === 'spinoff') {
    const newSec = otherSecurity('new_security_id', 'The spun-off security');
    value.ratio = pick('ratio', 'The ratio', { maxDecimals: 8, positive: true });
    value.parentFmv = pick('parent_fmv', 'The parent value per share', { maxDecimals: 6, positive: true });
    value.newFmv = pick('new_fmv', 'The spun-off value per share', { maxDecimals: 6, positive: true });
    value.cashInLieuPrice = pick('cash_in_lieu_price', 'The cash-in-lieu price', { maxDecimals: 6, positive: true });
    if (newSec) value.newSecurityId = newSec.id;
  } else if (kind === 'merger') {
    const spsText = str(form, 'shares_per_share').trim();
    const sps = decimalField(spsText === '' ? '0' : spsText, { label: 'The shares per share', maxDecimals: 8, nonNegative: true });
    if (sps.error) errors.push(sps.error);
    const cps = decimalField(str(form, 'cash_per_share'), {
      label: 'The cash per share',
      maxDecimals: 6,
      nonNegative: true,
      optional: true,
    });
    if (cps.error) errors.push(cps.error);
    if (!sps.error && !cps.error) {
      value.sharesPerShare = sps.value;
      value.cashPerShare = cps.value;
      if (!sps.value.isPositive() && !cps.value.isPositive()) {
        errors.push('A merger needs a positive cash per share or a positive shares per share.');
      }
      if (sps.value.isPositive()) {
        const acq = otherSecurity('acquirer_security_id', 'The acquirer');
        if (acq) value.acquirerSecurityId = acq.id;
        const fmv = decimalField(str(form, 'acquirer_fmv'), { label: 'The acquirer value per share', maxDecimals: 6, positive: true });
        if (fmv.error) errors.push(fmv.error);
        else value.acquirerFmv = fmv.value;
      } else {
        if (str(form, 'acquirer_security_id').trim() !== '') {
          errors.push('A cash-only merger names no acquirer.');
        }
        if (str(form, 'acquirer_fmv').trim() !== '') {
          errors.push('A cash-only merger has no acquirer value per share.');
        }
      }
    }
  } else {
    value.amountPerShare = pick('amount_per_share', 'The amount per share', { maxDecimals: 6, positive: true });
  }

  if (errors.length) return { errors };
  if (!data.fx.has(security.currency, actionDate)) {
    return { errors: ['There is no ' + security.currency + ' exchange rate on or before ' + actionDate + '.'] };
  }
  return { value };
}

module.exports = {
  validateAccount,
  validateSecurity,
  validateMethodChange,
  validateTransaction,
  validateCorporateAction,
  parseRatioText,
  roundToCents,
  decimalField,
};
