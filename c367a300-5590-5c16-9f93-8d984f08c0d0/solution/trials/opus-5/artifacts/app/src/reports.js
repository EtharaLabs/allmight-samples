'use strict';
// R8 (figures, locks, adjustments) and R9 (exports).

const { Dec, roundRat, formatQuantity } = require('./num');
const dates = require('./dates');
const { guardText, buildCsv } = require('./csv');

const CATEGORIES = ['short', 'long', 'dividends'];

const REALIZED_HEADER = [
  'sale_date',
  'account',
  'symbol',
  'quantity',
  'date_acquired',
  'term',
  'proceeds_cents',
  'basis_cents',
  'wash_disallowed_cents',
  'gain_cents',
];

const SUMMARY_HEADER = [
  'symbol',
  'name',
  'short_term_gain_cents',
  'long_term_gain_cents',
  'wash_disallowed_cents',
  'dividends_cents',
  'adj_short_term_cents',
  'adj_long_term_cents',
  'adj_dividends_cents',
];

const UNREALIZED_HEADER = [
  'account',
  'symbol',
  'quantity',
  'date_acquired',
  'term',
  'basis_cents',
  'market_value_cents',
  'unrealized_cents',
];

function emptyFigure() {
  return { short: 0n, long: 0n, disallowed: 0n, dividends: 0n };
}

// R8.1: the year's figures per security, ignoring everything in an IRA (R13.9).
function figuresForYear(result, year) {
  const map = new Map();
  const get = (sid) => {
    let f = map.get(sid);
    if (!f) {
      f = emptyFigure();
      map.set(sid, f);
    }
    return f;
  };
  for (const row of result.realized) {
    if (row.ira) continue;
    if (dates.yearOf(row.date) !== year) continue;
    const f = get(row.securityId);
    if (row.long) f.long += row.gain;
    else f.short += row.gain;
    f.disallowed += row.disallowed;
  }
  for (const d of result.dividends) {
    if (d.ira) continue;
    if (dates.yearOf(d.date) !== year) continue;
    get(d.securityId).dividends += d.cents;
  }
  return map;
}

// Securities that have at least one reported row or dividend in the year.
function securitiesWithActivity(result, year) {
  const set = new Set();
  for (const row of result.realized) {
    if (row.ira) continue;
    if (dates.yearOf(row.date) === year) set.add(row.securityId);
  }
  for (const d of result.dividends) {
    if (d.ira) continue;
    if (dates.yearOf(d.date) === year) set.add(d.securityId);
  }
  return set;
}

function realizedRows(result, year, data) {
  const rows = [];
  for (const row of result.realized) {
    if (row.ira) continue;
    if (dates.yearOf(row.date) !== year) continue;
    const acc = data.accountsById.get(row.accountId);
    const sec = data.securitiesById.get(row.securityId);
    rows.push([
      row.date,
      guardText(acc ? acc.name : ''),
      guardText(sec ? sec.symbol : ''),
      formatQuantity(row.quantity),
      row.holdStart,
      row.long ? 'long' : 'short',
      row.proceeds.toString(),
      row.basis.toString(),
      row.disallowed.toString(),
      row.gain.toString(),
    ]);
  }
  return rows;
}

function realizedCsv(result, year, data) {
  return buildCsv(REALIZED_HEADER, realizedRows(result, year, data));
}

function emptyRealizedCsv() {
  return buildCsv(REALIZED_HEADER, []);
}

// Builds summary rows from a figure map and an adjustment map.
// figures: Map securityId -> {short,long,disallowed,dividends}
// adjustments: Map securityId -> {short,long,dividends}
function summaryRowObjects(data, figures, adjustments, activeSecurities) {
  const ids = new Set();
  for (const id of activeSecurities || []) ids.add(id);
  for (const [id, f] of figures) {
    if (f.short !== 0n || f.long !== 0n || f.disallowed !== 0n || f.dividends !== 0n) ids.add(id);
  }
  if (adjustments) {
    for (const [id, a] of adjustments) {
      if (a.short !== 0n || a.long !== 0n || a.dividends !== 0n) ids.add(id);
    }
  }
  const list = [];
  for (const id of ids) {
    const sec = data.securitiesById.get(id);
    if (!sec) continue;
    const f = figures.get(id) || emptyFigure();
    const a = (adjustments && adjustments.get(id)) || { short: 0n, long: 0n, dividends: 0n };
    list.push({
      securityId: id,
      symbol: sec.symbol,
      name: sec.name,
      short: f.short,
      long: f.long,
      disallowed: f.disallowed,
      dividends: f.dividends,
      adjShort: a.short,
      adjLong: a.long,
      adjDividends: a.dividends,
    });
  }
  list.sort((x, y) => (x.symbol < y.symbol ? -1 : x.symbol > y.symbol ? 1 : x.securityId - y.securityId));
  return list;
}

function summaryCsvFromObjects(list) {
  return buildCsv(
    SUMMARY_HEADER,
    list.map((r) => [
      guardText(r.symbol),
      guardText(r.name),
      r.short.toString(),
      r.long.toString(),
      r.disallowed.toString(),
      r.dividends.toString(),
      r.adjShort.toString(),
      r.adjLong.toString(),
      r.adjDividends.toString(),
    ])
  );
}

function totalsFromObjects(list) {
  const t = { short: 0n, long: 0n, disallowed: 0n, dividends: 0n, adjustment: 0n };
  for (const r of list) {
    t.short += r.short;
    t.long += r.long;
    t.disallowed += r.disallowed;
    t.dividends += r.dividends;
    t.adjustment += r.adjShort + r.adjLong + r.adjDividends;
  }
  return t;
}

function unrealizedCsv(result, data) {
  const rows = [];
  const lots = result.lots.filter((l) => data.prices.has(l.securityId));
  const order = new Map();
  let n = 0;
  for (const list of result.lotLists.values()) {
    for (const lot of list) order.set(lot, n++);
  }
  lots.sort((a, b) => {
    const sa = data.securitiesById.get(a.securityId);
    const sb = data.securitiesById.get(b.securityId);
    const symA = sa ? sa.symbol : '';
    const symB = sb ? sb.symbol : '';
    if (symA !== symB) return symA < symB ? -1 : 1;
    if (a.accountId !== b.accountId) return a.accountId - b.accountId;
    return (order.get(a) || 0) - (order.get(b) || 0);
  });
  for (const lot of lots) {
    const sec = data.securitiesById.get(lot.securityId);
    const acc = data.accountsById.get(lot.accountId);
    const price = data.prices.get(lot.securityId);
    const rate = data.fx.rate(sec.currency, price.date);
    let market = 0n;
    if (rate) {
      const [qn, qd] = lot.qty.toRat();
      const [cn, cd] = price.close.toRat();
      market = roundRat(qn * cn * 100n * rate.n, qd * cd * rate.d);
    }
    rows.push([
      guardText(acc ? acc.name : ''),
      guardText(sec.symbol),
      formatQuantity(lot.qty),
      lot.holdStart,
      dates.isLongTerm(lot.holdStart, price.date) ? 'long' : 'short',
      lot.basis.toString(),
      market.toString(),
      (market - lot.basis).toString(),
    ]);
  }
  return buildCsv(UNREALIZED_HEADER, rows);
}

module.exports = {
  CATEGORIES,
  REALIZED_HEADER,
  SUMMARY_HEADER,
  UNREALIZED_HEADER,
  emptyFigure,
  figuresForYear,
  securitiesWithActivity,
  realizedCsv,
  emptyRealizedCsv,
  summaryRowObjects,
  summaryCsvFromObjects,
  totalsFromObjects,
  unrealizedCsv,
};
