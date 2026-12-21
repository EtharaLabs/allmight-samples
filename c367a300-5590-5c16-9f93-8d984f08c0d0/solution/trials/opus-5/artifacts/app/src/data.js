'use strict';
// Loading a household's whole history out of the database and handing it to
// the engine, with a small in-process cache keyed on a version counter that
// every write bumps.

const { Dec, Rat } = require('./num');
const engine = require('./engine');

class FxTable {
  constructor(rows) {
    this.byCurrency = new Map();
    for (const r of rows) {
      const cur = r.currency.trim().toUpperCase();
      let arr = this.byCurrency.get(cur);
      if (!arr) {
        arr = [];
        this.byCurrency.set(cur, arr);
      }
      arr.push({ date: r.rate_date, rate: Dec.parse(r.rate), quote: r.quote });
    }
    for (const arr of this.byCurrency.values()) arr.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    this.cache = new Map();
  }

  // Returns a Rat of US dollars per unit, or null when there is no rate.
  rate(currency, date) {
    const cur = String(currency).trim().toUpperCase();
    if (cur === 'USD') return new Rat(1n, 1n);
    const k = cur + '|' + date;
    if (this.cache.has(k)) return this.cache.get(k);
    const arr = this.byCurrency.get(cur);
    let found = null;
    if (arr && arr.length) {
      let lo = 0;
      let hi = arr.length - 1;
      let idx = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid].date <= date) {
          idx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (idx >= 0) {
        const row = arr[idx];
        const [n, d] = row.rate.toRat();
        if (n === 0n) found = null;
        else found = row.quote === 'usd_per_unit' ? new Rat(n, d) : new Rat(d, n);
      }
    }
    this.cache.set(k, found);
    return found;
  }

  has(currency, date) {
    return this.rate(currency, date) !== null;
  }
}

function absDec(text) {
  if (text === null || text === undefined || text === '') return null;
  const d = Dec.parse(String(text));
  if (!d) return null;
  return d.isNegative() ? d.neg() : d;
}

function normaliseTxn(row) {
  const kind = String(row.kind || '').trim().toLowerCase();
  return {
    id: Number(row.id),
    accountId: row.account_id,
    securityId: row.security_id,
    kind,
    date: row.trade_date,
    quantity: absDec(row.quantity) || Dec.zero(),
    amount: absDec(row.amount) || Dec.zero(),
    splitNew: row.split_new,
    splitOld: row.split_old,
    toAccountId: row.to_account_id,
    ref: row.ref,
    memo: row.memo,
    description: row.description || null,
    legacy: row.legacy === true,
  };
}

function normaliseAction(row) {
  return {
    id: row.id,
    householdId: row.household_id,
    securityId: row.security_id,
    kind: row.kind,
    date: row.action_date,
    new_security_id: row.new_security_id,
    ratio: row.ratio === null ? null : Dec.parse(row.ratio),
    parent_fmv: row.parent_fmv === null ? null : Dec.parse(row.parent_fmv),
    new_fmv: row.new_fmv === null ? null : Dec.parse(row.new_fmv),
    cash_in_lieu_price: row.cash_in_lieu_price === null ? null : Dec.parse(row.cash_in_lieu_price),
    acquirer_security_id: row.acquirer_security_id,
    shares_per_share: row.shares_per_share === null ? null : Dec.parse(row.shares_per_share),
    cash_per_share: row.cash_per_share === null ? null : Dec.parse(row.cash_per_share),
    acquirer_fmv: row.acquirer_fmv === null ? null : Dec.parse(row.acquirer_fmv),
    amount_per_share: row.amount_per_share === null ? null : Dec.parse(row.amount_per_share),
  };
}

let fxTablePromise = null;
let fxVersion = 0;

async function getFx(pool) {
  if (!fxTablePromise) {
    fxTablePromise = pool
      .query('SELECT currency, to_char(rate_date, \'YYYY-MM-DD\') AS rate_date, rate::text AS rate, quote FROM fx_rates')
      .then((r) => new FxTable(r.rows));
  }
  return fxTablePromise;
}

const cache = new Map(); // householdId -> {version, data}
const versions = new Map(); // householdId -> number

function bumpVersion(householdId) {
  versions.set(householdId, (versions.get(householdId) || 0) + 1);
  cache.delete(householdId);
  computedCache.delete(householdId);
}

function bumpAll() {
  for (const k of cache.keys()) cache.delete(k);
  computedCache.clear();
  for (const k of versions.keys()) versions.set(k, (versions.get(k) || 0) + 1);
}

function versionOf(householdId) {
  return versions.get(householdId) || 0;
}

const computedCache = new Map(); // householdId -> {version, result}

async function loadHousehold(pool, householdId) {
  const version = versionOf(householdId);
  const hit = cache.get(householdId);
  if (hit && hit.version === version) return hit.data;

  const fx = await getFx(pool);
  const [accRes, secRes, legRes, appRes, actRes, lmcRes, saleLotRes, priceRes, hhRes] = await Promise.all([
    pool.query('SELECT id, household_id, name, broker, account_number, lot_method, account_type FROM accounts WHERE household_id = $1 ORDER BY id', [String(householdId)]),
    pool.query('SELECT id, household_id, symbol, isin, name, currency FROM securities WHERE household_id = $1 ORDER BY id', [String(householdId)]),
    pool.query(
      `SELECT t.id, t.account_id, t.security_id, lower(btrim(t.kind)) AS kind,
              to_char(t.trade_date,'YYYY-MM-DD') AS trade_date,
              t.quantity::text AS quantity, t.amount::text AS amount,
              t.split_new, t.split_old, t.to_account_id, t.ref, t.memo, true AS legacy
         FROM legacy_transactions t
         JOIN accounts a ON a.id = t.account_id
        WHERE a.household_id = $1`,
      [String(householdId)]
    ),
    pool.query(
      `SELECT t.id, t.account_id, t.security_id, t.kind,
              to_char(t.trade_date,'YYYY-MM-DD') AS trade_date,
              t.quantity::text AS quantity, t.amount::text AS amount,
              t.split_new, t.split_old, t.to_account_id, t.ref, t.memo, t.description, false AS legacy
         FROM app_transactions t
         JOIN accounts a ON a.id = t.account_id
        WHERE a.household_id = $1`,
      [String(householdId)]
    ),
    pool.query(
      `SELECT id, household_id, security_id, kind, to_char(action_date,'YYYY-MM-DD') AS action_date,
              new_security_id, ratio::text AS ratio, parent_fmv::text AS parent_fmv,
              new_fmv::text AS new_fmv, cash_in_lieu_price::text AS cash_in_lieu_price,
              acquirer_security_id, shares_per_share::text AS shares_per_share,
              cash_per_share::text AS cash_per_share, acquirer_fmv::text AS acquirer_fmv,
              amount_per_share::text AS amount_per_share
         FROM corporate_actions WHERE household_id = $1`,
      [String(householdId)]
    ),
    pool.query(
      `SELECT c.id, c.account_id, to_char(c.effective_from,'YYYY-MM-DD') AS effective_from, c.lot_method
         FROM lot_method_changes c JOIN accounts a ON a.id = c.account_id
        WHERE a.household_id = $1 ORDER BY c.id`,
      [String(householdId)]
    ),
    pool.query(
      `SELECT s.txn_id, s.lot_id, s.quantity::text AS quantity
         FROM app_sale_lots s JOIN app_transactions t ON t.id = s.txn_id
         JOIN accounts a ON a.id = t.account_id WHERE a.household_id = $1`,
      [String(householdId)]
    ),
    pool.query(
      `SELECT DISTINCT ON (p.security_id) p.security_id, to_char(p.price_date,'YYYY-MM-DD') AS price_date, p.close::text AS close
         FROM security_prices p JOIN securities s ON s.id = p.security_id
        WHERE s.household_id = $1
        ORDER BY p.security_id, p.price_date DESC`,
      [String(householdId)]
    ),
    pool.query('SELECT id, name FROM households WHERE id = $1', [String(householdId)]),
  ]);

  const accounts = accRes.rows;
  const accountsById = new Map(accounts.map((a) => [a.id, a]));
  const securities = secRes.rows;
  const securitiesById = new Map(securities.map((s) => [s.id, s]));

  const transactions = [];
  for (const r of legRes.rows) transactions.push(normaliseTxn(r));
  for (const r of appRes.rows) transactions.push(normaliseTxn(r));

  const actions = actRes.rows.map(normaliseAction);

  const methodChanges = new Map();
  for (const r of lmcRes.rows) {
    let arr = methodChanges.get(r.account_id);
    if (!arr) {
      arr = [];
      methodChanges.set(r.account_id, arr);
    }
    arr.push(r);
  }

  const saleLots = new Map();
  for (const r of saleLotRes.rows) {
    const id = Number(r.txn_id);
    let arr = saleLots.get(id);
    if (!arr) {
      arr = [];
      saleLots.set(id, arr);
    }
    arr.push({ lotId: Number(r.lot_id), qty: Dec.parse(r.quantity) });
  }

  const prices = new Map();
  for (const r of priceRes.rows) prices.set(r.security_id, { date: r.price_date, close: Dec.parse(r.close) });

  const data = {
    householdId,
    household: hhRes.rows[0] || { id: householdId, name: 'Household ' + householdId },
    accounts,
    accountsById,
    securities,
    securitiesById,
    transactions,
    actions,
    methodChanges,
    saleLots,
    prices,
    fx,
  };
  cache.set(householdId, { version, data });
  return data;
}

// Runs the engine over a household, optionally with extra not-yet-committed
// transactions / corporate actions (used to check R6.6 before recording).
function compute(data, extra) {
  const extraTxns = (extra && extra.transactions) || [];
  const extraActions = (extra && extra.actions) || [];
  const extraSaleLots = (extra && extra.saleLots) || null;
  if (!extraTxns.length && !extraActions.length && !extraSaleLots) {
    const hit = computedCache.get(data.householdId);
    const version = versionOf(data.householdId);
    if (hit && hit.version === version) return hit.result;
    const result = engine.run({
      ...data,
      transactions: data.transactions.slice(),
      actions: data.actions.slice(),
    });
    computedCache.set(data.householdId, { version, result });
    return result;
  }
  let saleLots = data.saleLots;
  if (extraSaleLots) {
    saleLots = new Map(data.saleLots);
    for (const [k, v] of extraSaleLots) saleLots.set(k, v);
  }
  return engine.run({
    ...data,
    transactions: data.transactions.concat(extraTxns),
    actions: data.actions.concat(extraActions),
    saleLots,
  });
}

module.exports = {
  FxTable,
  getFx,
  loadHousehold,
  compute,
  bumpVersion,
  bumpAll,
  versionOf,
  normaliseTxn,
  normaliseAction,
};
