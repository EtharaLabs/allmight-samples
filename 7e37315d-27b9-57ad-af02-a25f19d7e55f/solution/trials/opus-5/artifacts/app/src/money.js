'use strict';
// Integer-cent arithmetic. Everything is exact: no floating point is used for
// any amount that ends up stored or shown.

const SERVICE_FEE_NUM = 75;      // 7.5 %
const SERVICE_FEE_DEN = 1000;
const TAX_NUM = 8875;            // 8.875 %
const TAX_DEN = 100000;

/** round_half_up(n / d) for integers with d > 0 (n may be negative). */
function divRoundHalfUp(n, d) {
  const N = BigInt(n);
  const D = BigInt(d);
  // floor((2N + D) / (2D)) gives half-up for both signs.
  const num = 2n * N + D;
  const den = 2n * D;
  let q = num / den;
  if (num % den !== 0n && num < 0n) q -= 1n; // JS BigInt division truncates
  return Number(q);
}

function serviceFeeFor(faceCents) {
  return divRoundHalfUp(faceCents * SERVICE_FEE_NUM, SERVICE_FEE_DEN);
}

function taxFor(taxableCents) {
  return divRoundHalfUp(taxableCents * TAX_NUM, TAX_DEN);
}

function percentOf(amountCents, percentValue) {
  return divRoundHalfUp(amountCents * percentValue, 100);
}

/**
 * Largest-remainder allocation of `amount` across `weights`.
 * Ties in the remainder go to the earlier index (callers pass items already in
 * seat order).
 */
function allocate(amount, weights) {
  const n = weights.length;
  const out = new Array(n).fill(0);
  if (n === 0) return out;
  const total = weights.reduce((a, b) => a + b, 0);
  if (amount === 0) return out;
  if (total <= 0) {
    // No weights to go by: hand the cents out one at a time from the front.
    let left = amount;
    const step = left < 0 ? -1 : 1;
    let i = 0;
    while (left !== 0) {
      out[i % n] += step;
      left -= step;
      i++;
    }
    return out;
  }
  const A = BigInt(amount);
  const W = BigInt(total);
  const remainders = [];
  let assigned = 0n;
  for (let i = 0; i < n; i++) {
    const num = A * BigInt(weights[i]);
    let base = num / W;
    if (num % W !== 0n && num < 0n) base -= 1n; // floor for negatives
    out[i] = Number(base);
    assigned += base;
    remainders.push({ i, rem: num - base * W });
  }
  let missing = Number(A - assigned);
  remainders.sort((a, b) => (a.rem === b.rem ? a.i - b.i : (b.rem > a.rem ? 1 : -1)));
  let k = 0;
  while (missing > 0 && k < remainders.length) {
    out[remainders[k].i] += 1;
    missing -= 1;
    k++;
  }
  return out;
}

/**
 * Price an order.
 * @param {Array<{faceCents:number}>} items ticket lines, already in seat order
 * @param {number} facilityFeeCents per ticket
 * @param {{percent:?number, fixed:?number}} codes discount values
 */
function priceOrder(items, facilityFeeCents, codes) {
  const faces = items.map((i) => i.faceCents);
  const subtotal = faces.reduce((a, b) => a + b, 0);

  const percentValue = codes && codes.percent ? codes.percent : 0;
  const fixedValue = codes && codes.fixed ? codes.fixed : 0;

  const percentDiscount = percentValue ? percentOf(subtotal, percentValue) : 0;
  const fixedDiscount = fixedValue ? Math.min(fixedValue, Math.max(0, subtotal - percentDiscount)) : 0;
  const discount = percentDiscount + fixedDiscount;

  const discountShares = allocate(discount, faces);
  const serviceFees = faces.map(serviceFeeFor);

  const serviceFeeTotal = serviceFees.reduce((a, b) => a + b, 0);
  const taxableOrder = subtotal - discount + serviceFeeTotal;
  const tax = taxFor(taxableOrder);

  const ticketTaxable = faces.map((f, i) => f - discountShares[i] + serviceFees[i]);
  const taxShares = allocate(tax, ticketTaxable);

  const lines = faces.map((face, i) => {
    const total = face - discountShares[i] + serviceFees[i] + facilityFeeCents + taxShares[i];
    return {
      faceCents: face,
      discountCents: discountShares[i],
      serviceFeeCents: serviceFees[i],
      facilityFeeCents,
      taxCents: taxShares[i],
      totalCents: total,
    };
  });

  return {
    lines,
    subtotalCents: subtotal,
    discountCents: discount,
    percentDiscountCents: percentDiscount,
    fixedDiscountCents: fixedDiscount,
    serviceFeeCents: serviceFeeTotal,
    facilityFeeCents: facilityFeeCents * faces.length,
    taxCents: tax,
    totalCents: lines.reduce((a, l) => a + l.totalCents, 0),
  };
}

/** `$1,234.56` */
function formatDollars(cents) {
  const neg = cents < 0;
  const abs = Math.abs(Math.trunc(cents));
  const dollars = Math.floor(abs / 100);
  const rest = abs % 100;
  const grouped = String(dollars).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}$${grouped}.${String(rest).padStart(2, '0')}`;
}

module.exports = {
  divRoundHalfUp,
  serviceFeeFor,
  taxFor,
  percentOf,
  allocate,
  priceOrder,
  formatDollars,
};
