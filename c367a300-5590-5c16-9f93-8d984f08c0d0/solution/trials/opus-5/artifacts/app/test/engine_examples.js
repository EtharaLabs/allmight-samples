'use strict';
// Checks the engine against every worked example in the specification.

const { Dec } = require('../src/num');
const { FxTable } = require('../src/data');
const engine = require('../src/engine');

let failures = 0;
let checks = 0;

function eq(actual, expected, label) {
  checks++;
  const a = typeof actual === 'bigint' ? actual.toString() : String(actual);
  const e = typeof expected === 'bigint' ? expected.toString() : String(expected);
  if (a !== e) {
    failures++;
    console.log(`FAIL ${label}: got ${a}, expected ${e}`);
  }
}

function mkData(spec) {
  const accounts = spec.accounts.map((a) => ({
    id: a.id,
    household_id: 1,
    name: a.name || 'acct' + a.id,
    broker: 'northwind',
    account_number: 'N' + a.id,
    lot_method: a.method || 'FIFO',
    account_type: a.type || 'taxable',
  }));
  const securities = spec.securities.map((s) => ({
    id: s.id,
    household_id: 1,
    symbol: s.symbol,
    isin: 'US000000000' + s.id,
    name: s.symbol,
    currency: s.currency || 'USD',
  }));
  const transactions = spec.transactions.map((t) => ({
    id: t.id,
    accountId: t.acc,
    securityId: t.sec,
    kind: t.kind,
    date: t.date,
    quantity: t.qty === undefined ? Dec.zero() : Dec.parse(String(t.qty)),
    amount: t.amount === undefined ? Dec.zero() : Dec.parse(String(t.amount)),
    splitNew: t.splitNew,
    splitOld: t.splitOld,
    toAccountId: t.to,
    ref: null,
    memo: null,
  }));
  const actions = (spec.actions || []).map((a) => ({
    id: a.id,
    householdId: 1,
    securityId: a.sec,
    kind: a.kind,
    date: a.date,
    new_security_id: a.newSec,
    ratio: a.ratio === undefined ? null : Dec.parse(String(a.ratio)),
    parent_fmv: a.parentFmv === undefined ? null : Dec.parse(String(a.parentFmv)),
    new_fmv: a.newFmv === undefined ? null : Dec.parse(String(a.newFmv)),
    cash_in_lieu_price: a.cil === undefined ? null : Dec.parse(String(a.cil)),
    acquirer_security_id: a.acq,
    shares_per_share: a.sps === undefined ? null : Dec.parse(String(a.sps)),
    cash_per_share: a.cps === undefined ? null : Dec.parse(String(a.cps)),
    acquirer_fmv: a.acqFmv === undefined ? null : Dec.parse(String(a.acqFmv)),
    amount_per_share: a.aps === undefined ? null : Dec.parse(String(a.aps)),
  }));
  const methodChanges = new Map();
  for (const c of spec.methodChanges || []) {
    let arr = methodChanges.get(c.acc);
    if (!arr) {
      arr = [];
      methodChanges.set(c.acc, arr);
    }
    arr.push({ id: c.id, account_id: c.acc, effective_from: c.from, lot_method: c.method });
  }
  const saleLots = new Map();
  for (const s of spec.saleLots || []) {
    saleLots.set(s.txn, s.lots.map((l) => ({ lotId: l.lot, qty: Dec.parse(String(l.qty)) })));
  }
  return {
    householdId: 1,
    accounts,
    accountsById: new Map(accounts.map((a) => [a.id, a])),
    securities,
    securitiesById: new Map(securities.map((s) => [s.id, s])),
    transactions,
    actions,
    methodChanges,
    saleLots,
    fx: new FxTable(spec.fx || []),
  };
}

// ---------------------------------------------------------------- example 1
{
  const fx = new FxTable([
    { currency: 'EUR', rate_date: '2025-03-07', rate: '1.085000', quote: 'usd_per_unit' },
    { currency: 'CAD', rate_date: '2024-05-13', rate: '1.360000', quote: 'units_per_usd' },
  ]);
  const data = mkData({
    accounts: [{ id: 1 }],
    securities: [
      { id: 1, symbol: 'EU', currency: 'EUR' },
      { id: 2, symbol: 'CA', currency: 'CAD' },
    ],
    transactions: [
      { id: 10, acc: 1, sec: 1, kind: 'buy', date: '2025-03-09', qty: 1, amount: '4321.40' },
      { id: 11, acc: 1, sec: 2, kind: 'dividend', date: '2024-05-15', amount: '18.40' },
    ],
  });
  data.fx = fx;
  const r = engine.run(data);
  eq(r.lots[0].basis, 468872n, 'ex1 EUR purchase basis');
  eq(r.dividends[0].cents, 1353n, 'ex1 CAD dividend');
}

// ---------------------------------------------------------------- example 2
{
  const data = mkData({
    accounts: [{ id: 1, method: 'FIFO' }],
    securities: [{ id: 1, symbol: 'X' }],
    transactions: [
      { id: 1, acc: 1, sec: 1, kind: 'buy', date: '2024-03-04', qty: 10, amount: '1000.03' },
      { id: 2, acc: 1, sec: 1, kind: 'buy', date: '2024-06-03', qty: 4, amount: '500.02' },
      { id: 3, acc: 1, sec: 1, kind: 'sell', date: '2025-04-01', qty: 12, amount: '1500.02' },
    ],
  });
  const r = engine.run(data);
  const p = r.realized;
  eq(p.length, 2, 'ex2 portions');
  eq(p[0].proceeds, 125002n, 'ex2 p1 proceeds');
  eq(p[0].basis, 100003n, 'ex2 p1 basis');
  eq(p[0].gain, 24999n, 'ex2 p1 gain');
  eq(p[0].long, true, 'ex2 p1 long');
  eq(p[1].proceeds, 25000n, 'ex2 p2 proceeds');
  eq(p[1].basis, 25001n, 'ex2 p2 basis');
  eq(p[1].gain, -1n, 'ex2 p2 gain');
  eq(p[1].long, false, 'ex2 p2 short');
  eq(r.lots.length, 1, 'ex2 remaining lots');
  eq(r.lots[0].qty.toString(), '2', 'ex2 remaining qty');
  eq(r.lots[0].basis, 25001n, 'ex2 remaining basis');
}

// ---------------------------------------------------------------- example 3
{
  const data = mkData({
    accounts: [{ id: 1, method: 'FIFO' }],
    securities: [{ id: 1, symbol: 'X' }],
    methodChanges: [{ id: 1, acc: 1, from: '2025-07-01', method: 'HIFO' }],
    transactions: [
      { id: 1, acc: 1, sec: 1, kind: 'buy', date: '2025-01-10', qty: 10, amount: '12000.00' },
      { id: 2, acc: 1, sec: 1, kind: 'buy', date: '2025-02-10', qty: 10, amount: '15000.00' },
      { id: 3, acc: 1, sec: 1, kind: 'buy', date: '2025-03-10', qty: 10, amount: '13500.00' },
      { id: 4, acc: 1, sec: 1, kind: 'sell', date: '2025-06-30', qty: 5, amount: '7000.00' },
      { id: 5, acc: 1, sec: 1, kind: 'sell', date: '2025-07-08', qty: 12, amount: '16800.00' },
    ],
  });
  const r = engine.run(data);
  const p = r.realized;
  eq(p.length, 3, 'ex3 portions');
  eq(p[0].basis, 600000n, 'ex3 sale1 basis');
  eq(p[0].gain, 100000n, 'ex3 sale1 gain');
  eq(p[1].lotId, 2, 'ex3 sale2 first lot is B');
  eq(p[1].proceeds, 1400000n, 'ex3 sale2 p1 proceeds');
  eq(p[1].gain, -100000n, 'ex3 sale2 p1 gain');
  eq(p[1].disallowed, 0n, 'ex3 sale2 p1 nothing disallowed');
  eq(p[2].lotId, 3, 'ex3 sale2 second lot is C');
  eq(p[2].proceeds, 280000n, 'ex3 sale2 p2 proceeds');
  eq(p[2].gain, 10000n, 'ex3 sale2 p2 gain');
}

// ---------------------------------------------------------------- example 4
{
  const data = mkData({
    accounts: [{ id: 1 }, { id: 2 }],
    securities: [{ id: 1, symbol: 'X' }],
    transactions: [
      { id: 1, acc: 1, sec: 1, kind: 'buy', date: '2024-03-04', qty: 30, amount: '3000.03' },
      { id: 2, acc: 1, sec: 1, kind: 'split', date: '2024-06-10', splitNew: 10, splitOld: 1 },
      { id: 3, acc: 1, sec: 1, kind: 'transfer', date: '2024-09-02', to: 2 },
      { id: 4, acc: 2, sec: 1, kind: 'split', date: '2025-01-06', splitNew: 1, splitOld: 8 },
      { id: 5, acc: 2, sec: 1, kind: 'sell', date: '2025-03-05', qty: '37.5', amount: '4125.50' },
    ],
  });
  const r = engine.run(data);
  eq(r.realized.length, 1, 'ex4 portions');
  eq(r.realized[0].quantity.toString(), '37.5', 'ex4 quantity');
  eq(r.realized[0].gain, 112547n, 'ex4 gain');
  eq(r.realized[0].long, true, 'ex4 long-term');
  eq(r.realized[0].holdStart, '2024-03-04', 'ex4 holding start');
}

// ---------------------------------------------------------------- example 5
{
  const data = mkData({
    accounts: [{ id: 1 }, { id: 2 }],
    securities: [{ id: 1, symbol: 'X' }],
    transactions: [
      { id: 1, acc: 1, sec: 1, kind: 'buy', date: '2025-01-06', qty: 100, amount: '5000.00' },
      { id: 2, acc: 1, sec: 1, kind: 'sell', date: '2025-03-03', qty: 100, amount: '4000.00' },
      { id: 3, acc: 2, sec: 1, kind: 'buy', date: '2025-03-20', qty: 30, amount: '1230.00' },
      { id: 4, acc: 1, sec: 1, kind: 'buy', date: '2025-03-24', qty: 80, amount: '3360.01' },
      { id: 5, acc: 1, sec: 1, kind: 'buy', date: '2025-04-17', qty: 40, amount: '1700.00' },
    ],
  });
  const r = engine.run(data);
  const sale = r.realized[0];
  eq(sale.proceeds, 400000n, 'ex5 proceeds');
  eq(sale.basis, 500000n, 'ex5 basis');
  eq(sale.disallowed, 100000n, 'ex5 disallowed');
  eq(sale.gain, 0n, 'ex5 gain');
  const lots = r.lots.slice().sort((a, b) => a.accountId - b.accountId || engine.cmpLot(a, b));
  const a2 = lots.filter((l) => l.accountId === 2);
  eq(a2.length, 1, 'ex5 account2 lots');
  eq(a2[0].qty.toString(), '30', 'ex5 account2 qty');
  eq(a2[0].basis, 153000n, 'ex5 account2 basis');
  eq(a2[0].holdStart, '2025-01-23', 'ex5 account2 holding start');
  const a1 = lots.filter((l) => l.accountId === 1);
  eq(a1.length, 3, 'ex5 account1 lots');
  eq(a1[0].qty.toString(), '70', 'ex5 a1 lot1 qty');
  eq(a1[0].basis, 364001n, 'ex5 a1 lot1 basis');
  eq(a1[0].holdStart, '2025-01-27', 'ex5 a1 lot1 start');
  eq(a1[1].qty.toString(), '10', 'ex5 a1 lot2 qty');
  eq(a1[1].basis, 42000n, 'ex5 a1 lot2 basis');
  eq(a1[1].holdStart, '2025-03-24', 'ex5 a1 lot2 start');
  eq(a1[2].qty.toString(), '40', 'ex5 a1 lot3 qty');
  eq(a1[2].basis, 170000n, 'ex5 a1 lot3 basis');
}

// ---------------------------------------------------------------- example 6
{
  const data = mkData({
    accounts: [{ id: 1, method: 'HIFO' }, { id: 2 }],
    securities: [{ id: 1, symbol: 'X' }],
    transactions: [
      { id: 1, acc: 1, sec: 1, kind: 'buy', date: '2025-05-05', qty: 20, amount: '2000.00' },
      { id: 2, acc: 1, sec: 1, kind: 'buy', date: '2025-05-20', qty: 20, amount: '2600.00' },
      { id: 3, acc: 1, sec: 1, kind: 'sell', date: '2025-06-02', qty: 10, amount: '1100.00' },
      { id: 4, acc: 1, sec: 1, kind: 'sell', date: '2025-06-09', qty: 10, amount: '1150.00' },
      { id: 5, acc: 2, sec: 1, kind: 'reinvest', date: '2025-06-16', qty: '0.4375', amount: '50.31' },
    ],
  });
  const r = engine.run(data);
  const s1 = r.realized[0];
  eq(s1.basis, 130000n, 'ex6 sale1 basis');
  eq(s1.proceeds, 110000n, 'ex6 sale1 proceeds');
  eq(s1.disallowed, 20000n, 'ex6 sale1 disallowed');
  const s2 = r.realized[1];
  eq(s2.basis, 130000n, 'ex6 sale2 basis');
  eq(s2.proceeds, 115000n, 'ex6 sale2 proceeds');
  eq(s2.disallowed, 656n, 'ex6 sale2 disallowed');
  eq(s2.gain, -14344n, 'ex6 sale2 gain');
  const a1 = r.lots.filter((l) => l.accountId === 1).sort(engine.cmpLot);
  eq(a1.length, 2, 'ex6 account1 lots');
  eq(a1[0].basis, 120000n, 'ex6 lotA part1 basis');
  eq(a1[0].holdStart, '2025-04-22', 'ex6 lotA part1 start');
  eq(a1[1].basis, 100000n, 'ex6 lotA part2 basis');
  eq(a1[1].holdStart, '2025-05-05', 'ex6 lotA part2 start');
  const a2 = r.lots.filter((l) => l.accountId === 2);
  eq(a2[0].basis, 5687n, 'ex6 reinvest basis');
  eq(a2[0].holdStart, '2025-05-27', 'ex6 reinvest start');
}

// ---------------------------------------------------------------- example 9
{
  const data = mkData({
    accounts: [{ id: 1 }],
    securities: [{ id: 1, symbol: 'P' }, { id: 2, symbol: 'N' }],
    transactions: [
      { id: 1, acc: 1, sec: 1, kind: 'buy', date: '2024-03-04', qty: 10, amount: '1000.03' },
      { id: 2, acc: 1, sec: 1, kind: 'buy', date: '2024-05-06', qty: 7, amount: '770.00' },
    ],
    actions: [
      { id: 100, sec: 1, kind: 'spinoff', date: '2024-08-05', newSec: 2, ratio: '0.5', parentFmv: '90', newFmv: '20', cil: '21.50' },
    ],
  });
  const r = engine.run(data);
  const parentLots = r.lots.filter((l) => l.securityId === 1).sort(engine.cmpLot);
  eq(parentLots[0].basis, 90003n, 'ex9 parent lot1 basis');
  eq(parentLots[1].basis, 69300n, 'ex9 parent lot2 basis');
  const newLots = r.lots.filter((l) => l.securityId === 2).sort(engine.cmpLot);
  eq(newLots.length, 2, 'ex9 new lots');
  eq(newLots[0].qty.toString(), '5', 'ex9 new lot1 qty');
  eq(newLots[0].basis, 10000n, 'ex9 new lot1 basis');
  eq(newLots[0].acqDate, '2024-03-04', 'ex9 new lot1 acquired');
  eq(newLots[1].qty.toString(), '3', 'ex9 new lot2 qty');
  eq(newLots[1].basis, 6600n, 'ex9 new lot2 basis');
  eq(r.realized.length, 1, 'ex9 rows');
  eq(r.realized[0].quantity.toString(), '0.5', 'ex9 cil qty');
  eq(r.realized[0].proceeds, 1075n, 'ex9 cil proceeds');
  eq(r.realized[0].basis, 1100n, 'ex9 cil basis');
  eq(r.realized[0].gain, -25n, 'ex9 cil gain');
  eq(r.realized[0].long, false, 'ex9 cil short-term');
  eq(r.realized[0].holdStart, '2024-05-06', 'ex9 cil acquired');
}

// --------------------------------------------------------------- example 10
{
  const data = mkData({
    accounts: [{ id: 1 }],
    securities: [{ id: 1, symbol: 'T' }, { id: 2, symbol: 'A' }],
    transactions: [
      { id: 1, acc: 1, sec: 1, kind: 'buy', date: '2023-01-10', qty: 10, amount: '500.00' },
      { id: 2, acc: 1, sec: 1, kind: 'buy', date: '2023-02-14', qty: 10, amount: '600.00' },
    ],
    actions: [
      { id: 100, sec: 1, kind: 'merger', date: '2025-06-16', acq: 2, sps: '0.5', cps: '12.00', acqFmv: '80' },
    ],
  });
  const r = engine.run(data);
  eq(r.realized.length, 2, 'ex10 rows');
  eq(r.realized[0].proceeds, 12000n, 'ex10 row1 proceeds');
  eq(r.realized[0].basis, 10000n, 'ex10 row1 basis');
  eq(r.realized[0].gain, 2000n, 'ex10 row1 gain');
  eq(r.realized[0].long, true, 'ex10 row1 long');
  eq(r.realized[1].proceeds, 12000n, 'ex10 row2 proceeds');
  eq(r.realized[1].basis, 12000n, 'ex10 row2 basis');
  eq(r.realized[1].gain, 0n, 'ex10 row2 gain');
  const acq = r.lots.filter((l) => l.securityId === 2).sort(engine.cmpLot);
  eq(acq.length, 2, 'ex10 acquirer lots');
  eq(acq[0].qty.toString(), '5', 'ex10 acquirer lot1 qty');
  eq(acq[0].basis, 40000n, 'ex10 acquirer lot1 basis');
  eq(acq[1].basis, 48000n, 'ex10 acquirer lot2 basis');
  eq(r.lots.filter((l) => l.securityId === 1).length, 0, 'ex10 target emptied');
}

// --------------------------------------------------------------- example 11
{
  const data = mkData({
    accounts: [{ id: 1 }],
    securities: [{ id: 1, symbol: 'X' }],
    transactions: [{ id: 1, acc: 1, sec: 1, kind: 'buy', date: '2025-02-03', qty: 100, amount: '40.00' }],
    actions: [
      { id: 100, sec: 1, kind: 'return_of_capital', date: '2025-04-01', aps: '0.25' },
      { id: 101, sec: 1, kind: 'return_of_capital', date: '2025-07-01', aps: '0.25' },
    ],
  });
  const r = engine.run(data);
  eq(r.lots[0].basis, 0n, 'ex11 basis floor');
  eq(r.realized.length, 1, 'ex11 rows');
  eq(r.realized[0].proceeds, 1000n, 'ex11 excess proceeds');
  eq(r.realized[0].basis, 0n, 'ex11 excess basis');
  eq(r.realized[0].gain, 1000n, 'ex11 excess gain');
  eq(r.realized[0].long, false, 'ex11 short-term');
  eq(r.realized[0].quantity.toString(), '100', 'ex11 quantity');
}

// --------------------------------------------------------------- example 12
{
  const data = mkData({
    accounts: [{ id: 1, type: 'taxable' }, { id: 2, type: 'ira' }],
    securities: [{ id: 1, symbol: 'X' }],
    transactions: [
      { id: 1, acc: 1, sec: 1, kind: 'buy', date: '2025-01-06', qty: 10, amount: '400.00' },
      { id: 2, acc: 1, sec: 1, kind: 'sell', date: '2025-03-03', qty: 10, amount: '350.00' },
      { id: 3, acc: 2, sec: 1, kind: 'buy', date: '2025-03-10', qty: 10, amount: '300.00' },
    ],
  });
  const r = engine.run(data);
  eq(r.realized[0].disallowed, 5000n, 'ex12 disallowed');
  eq(r.realized[0].gain, 0n, 'ex12 gain');
  const ira = r.lots.filter((l) => l.accountId === 2);
  eq(ira.length, 1, 'ex12 ira lots');
  eq(ira[0].basis, 30000n, 'ex12 ira basis unchanged');
  eq(ira[0].holdStart, '2025-03-10', 'ex12 ira holding start unchanged');
  eq(ira[0].washAdjusted, false, 'ex12 ira lot not marked');
}

// ------------------------------------------------- example 7 (year figures)
{
  const data = mkData({
    accounts: [{ id: 1 }],
    securities: [{ id: 1, symbol: 'X' }],
    transactions: [
      { id: 1, acc: 1, sec: 1, kind: 'buy', date: '2024-02-01', qty: 10, amount: '1000.00' },
      { id: 2, acc: 1, sec: 1, kind: 'sell', date: '2024-08-01', qty: 10, amount: '1500.00' },
    ],
  });
  const r = engine.run(data);
  eq(r.realized[0].gain, 50000n, 'ex7 base short gain');
  const data2 = mkData({
    accounts: [{ id: 1 }],
    securities: [{ id: 1, symbol: 'X' }],
    transactions: [
      { id: 1, acc: 1, sec: 1, kind: 'buy', date: '2024-02-01', qty: 10, amount: '1000.00' },
      { id: 2, acc: 1, sec: 1, kind: 'sell', date: '2024-08-01', qty: 10, amount: '1500.00' },
      { id: 3, acc: 1, sec: 1, kind: 'buy', date: '2024-01-15', qty: 10, amount: '800.00' },
    ],
  });
  const r2 = engine.run(data2);
  eq(r2.realized[0].gain, 70000n, 'ex7 revised short gain');
}

// --------------------------------------------- specific-lot sale ordering
{
  const data = mkData({
    accounts: [{ id: 1, method: 'HIFO' }],
    securities: [{ id: 1, symbol: 'X' }],
    transactions: [
      { id: 1, acc: 1, sec: 1, kind: 'buy', date: '2024-01-10', qty: 10, amount: '100.00' },
      { id: 2, acc: 1, sec: 1, kind: 'buy', date: '2024-02-10', qty: 10, amount: '300.00' },
      { id: 3, acc: 1, sec: 1, kind: 'sell', date: '2024-06-10', qty: 7, amount: '200.00' },
    ],
    saleLots: [{ txn: 3, lots: [{ lot: 1, qty: 4 }, { lot: 2, qty: 3 }] }],
  });
  const r = engine.run(data);
  eq(r.realized.length, 2, 'specific-lot portions');
  eq(r.realized[0].lotId, 1, 'specific-lot order is FIFO');
  eq(r.realized[0].quantity.toString(), '4', 'specific-lot qty 1');
  eq(r.realized[1].lotId, 2, 'specific-lot second');
  eq(r.realized[1].quantity.toString(), '3', 'specific-lot qty 2');
}

console.log(`${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
