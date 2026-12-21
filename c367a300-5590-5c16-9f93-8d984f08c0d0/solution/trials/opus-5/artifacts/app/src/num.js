'use strict';
// Exact decimal / rational arithmetic on BigInt.
//
// Dec: a value m / 10^s with m a BigInt and s a non-negative integer scale.
// All money is integer cents (BigInt or Number where safe); all quantities and
// per-share prices are Dec.  Division only ever happens through the rational
// helpers below, which round once, half up (towards +infinity).

const POW10 = [];
function pow10(n) {
  if (n < 0) throw new Error('negative power of ten');
  while (POW10.length <= n) {
    POW10.push(POW10.length === 0 ? 1n : POW10[POW10.length - 1] * 10n);
  }
  return POW10[n];
}

class Dec {
  constructor(m, s) {
    this.m = m;
    this.s = s;
  }

  static zero() {
    return new Dec(0n, 0);
  }

  static fromInt(n) {
    return new Dec(BigInt(n), 0);
  }

  // Parses a plain decimal string.  Returns null when the text is not a plain
  // decimal number (no exponents, no separators, optional single sign).
  static parse(text) {
    if (typeof text !== 'string') return null;
    const t = text.trim();
    const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(t);
    if (!m) return null;
    const intPart = m[2] || '';
    const fracPart = m[3] === undefined ? '' : m[3];
    if (intPart === '' && fracPart === '') return null;
    const digits = (intPart + fracPart) || '0';
    let v = BigInt(digits);
    if (m[1] === '-') v = -v;
    return new Dec(v, fracPart.length);
  }

  get decimals() {
    // Number of decimal places once trailing zeros are removed.
    const n = this.normalized();
    return n.s;
  }

  normalized() {
    let { m, s } = this;
    if (m === 0n) return new Dec(0n, 0);
    while (s > 0 && m % 10n === 0n) {
      m /= 10n;
      s -= 1;
    }
    return new Dec(m, s);
  }

  isZero() {
    return this.m === 0n;
  }

  isNegative() {
    return this.m < 0n;
  }

  isPositive() {
    return this.m > 0n;
  }

  neg() {
    return new Dec(-this.m, this.s);
  }

  abs() {
    return this.m < 0n ? this.neg() : this;
  }

  _align(other) {
    const s = Math.max(this.s, other.s);
    return [this.m * pow10(s - this.s), other.m * pow10(s - other.s), s];
  }

  add(other) {
    const [a, b, s] = this._align(other);
    return new Dec(a + b, s);
  }

  sub(other) {
    const [a, b, s] = this._align(other);
    return new Dec(a - b, s);
  }

  mul(other) {
    return new Dec(this.m * other.m, this.s + other.s);
  }

  cmp(other) {
    const [a, b] = this._align(other);
    return a < b ? -1 : a > b ? 1 : 0;
  }

  eq(other) {
    return this.cmp(other) === 0;
  }

  lt(other) {
    return this.cmp(other) < 0;
  }

  lte(other) {
    return this.cmp(other) <= 0;
  }

  gt(other) {
    return this.cmp(other) > 0;
  }

  gte(other) {
    return this.cmp(other) >= 0;
  }

  // Multiplies by n / d where d has no prime factor other than 2 and 5, so the
  // result stays an exact decimal.  Used by stock splits and share ratios.
  mulRatioExact(n, d) {
    if (d <= 0n) throw new Error('bad ratio denominator');
    let den = d;
    let extra = 0;
    while (den % 2n === 0n) {
      den /= 2n;
      extra += 1;
    }
    while (den % 5n === 0n) {
      den /= 5n;
      extra += 1;
    }
    if (den !== 1n) throw new Error('ratio denominator is not a product of 2s and 5s');
    const factor = pow10(extra) / d;
    return new Dec(this.m * n * factor, this.s + extra);
  }

  // Whole part (towards zero) and fractional remainder, both exact.
  splitWhole() {
    const p = pow10(this.s);
    const w = this.m / p; // BigInt division truncates towards zero
    const rem = this.m - w * p;
    return [new Dec(w, 0), new Dec(rem, this.s)];
  }

  toString() {
    const n = this.normalized();
    const neg = n.m < 0n;
    let digits = (neg ? -n.m : n.m).toString();
    if (n.s === 0) return (neg ? '-' : '') + digits;
    while (digits.length <= n.s) digits = '0' + digits;
    const intPart = digits.slice(0, digits.length - n.s);
    const fracPart = digits.slice(digits.length - n.s);
    return (neg ? '-' : '') + intPart + '.' + fracPart;
  }

  // Exact numerator/denominator pair.
  toRat() {
    return [this.m, pow10(this.s)];
  }
}

// Rounds the exact rational num/den to the nearest integer, a half rounding up
// (towards positive infinity).  Returns a BigInt.
function roundRat(num, den) {
  if (den === 0n) throw new Error('division by zero');
  let n = num;
  let d = den;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  // floor((2n + d) / (2d))
  const twice = 2n * n + d;
  const twoD = 2n * d;
  let q = twice / twoD;
  if (twice % twoD !== 0n && twice < 0n) q -= 1n;
  return q;
}

// Rounds a Dec to whole cents given that the Dec is already a cent amount.
function roundDecToInt(dec) {
  const [n, d] = dec.toRat();
  return roundRat(n, d);
}

// The share rule (R5.4): of C cents carried over quantity Q, m units take
// round(C * m / Q).  Taking everything takes everything.
function shareOf(cents, m, q) {
  if (m.cmp(q) === 0) return cents;
  if (q.isZero()) return 0n;
  const [mn, md] = m.toRat();
  const [qn, qd] = q.toRat();
  return roundRat(cents * mn * qd, md * qn);
}

function gcdBig(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

// A small exact rational used for spin-off allocation fractions.
class Rat {
  constructor(n, d) {
    if (d === 0n) throw new Error('division by zero');
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcdBig(n, d) || 1n;
    this.n = n / g;
    this.d = d / g;
  }
  static fromDec(dec) {
    const [n, d] = dec.toRat();
    return new Rat(n, d);
  }
  mul(other) {
    return new Rat(this.n * other.n, this.d * other.d);
  }
  add(other) {
    return new Rat(this.n * other.d + other.n * this.d, this.d * other.d);
  }
  div(other) {
    return new Rat(this.n * other.d, this.d * other.n);
  }
  mulBigIntRounded(v) {
    return roundRat(v * this.n, this.d);
  }
}

function formatQuantity(dec) {
  return dec.normalized().toString();
}

// A currency amount with exactly two decimal places, for display only.
function formatAmount(dec) {
  const neg = dec.isNegative();
  const abs = dec.abs();
  const [n, d] = abs.toRat();
  const cents = roundRat(n * 100n, d);
  const whole = cents / 100n;
  const rest = cents % 100n;
  return (neg ? '-' : '') + whole.toString() + '.' + rest.toString().padStart(2, '0');
}

// Formats integer cents as $1,234.56 / -$12.00
function formatMoney(cents) {
  const v = typeof cents === 'bigint' ? cents : BigInt(Math.trunc(Number(cents)));
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const dollars = abs / 100n;
  const rest = abs % 100n;
  let ds = dollars.toString();
  let out = '';
  while (ds.length > 3) {
    out = ',' + ds.slice(-3) + out;
    ds = ds.slice(0, -3);
  }
  out = ds + out;
  return (neg ? '-$' : '$') + out + '.' + rest.toString().padStart(2, '0');
}

module.exports = { Dec, Rat, roundRat, roundDecToInt, shareOf, pow10, formatQuantity, formatAmount, formatMoney };
