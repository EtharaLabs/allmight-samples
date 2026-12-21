'use strict';
// R8: locked tax years, frozen reports, adjustments and the year-end email.

const dates = require('./dates');
const reports = require('./reports');
const { formatMoney } = require('./num');
const { headerSafe, formatAddress } = require('./mail');

const ADVISORY_LOCK_CLASS = 918273;

function emptyAdj() {
  return { short: 0n, long: 0n, dividends: 0n };
}

async function loadLockState(pool, householdId) {
  const hid = String(householdId);
  const [legacyLocks, appLocks, legacyFigs, frozenFigs, frozenAdjs] = await Promise.all([
    pool.query('SELECT year FROM legacy_year_locks WHERE household_id = $1', [hid]),
    pool.query('SELECT year, locked_by, locked_by_name, locked_at FROM app_year_locks WHERE household_id = $1', [hid]),
    pool.query(
      `SELECT year, security_id, short_term_gain_cents, long_term_gain_cents,
              wash_disallowed_cents, dividends_cents
         FROM legacy_locked_figures WHERE household_id = $1`,
      [hid]
    ),
    pool.query(
      `SELECT year, security_id, short_cents, long_cents, disallowed_cents, dividends_cents
         FROM app_frozen_figures WHERE household_id = $1`,
      [hid]
    ),
    pool.query(
      `SELECT locked_year, source_year, security_id, category, cents
         FROM app_frozen_adjustments WHERE household_id = $1`,
      [hid]
    ),
  ]);

  const legacyYears = new Set(legacyLocks.rows.map((r) => r.year));
  const appYears = new Map();
  for (const r of appLocks.rows) appYears.set(r.year, r);

  let lockThrough = null;
  for (const y of legacyYears) lockThrough = lockThrough === null ? y : Math.max(lockThrough, y);
  for (const y of appYears.keys()) lockThrough = lockThrough === null ? y : Math.max(lockThrough, y);

  const legacyFigures = new Map();
  for (const r of legacyFigs.rows) {
    let m = legacyFigures.get(r.year);
    if (!m) {
      m = new Map();
      legacyFigures.set(r.year, m);
    }
    m.set(r.security_id, {
      short: BigInt(r.short_term_gain_cents),
      long: BigInt(r.long_term_gain_cents),
      disallowed: BigInt(r.wash_disallowed_cents),
      dividends: BigInt(r.dividends_cents),
    });
  }

  const frozenFigures = new Map();
  for (const r of frozenFigs.rows) {
    let m = frozenFigures.get(r.year);
    if (!m) {
      m = new Map();
      frozenFigures.set(r.year, m);
    }
    m.set(r.security_id, {
      short: BigInt(r.short_cents),
      long: BigInt(r.long_cents),
      disallowed: BigInt(r.disallowed_cents),
      dividends: BigInt(r.dividends_cents),
    });
  }

  // frozenAdjustments: lockedYear -> sourceYear -> securityId -> {short,long,dividends}
  const frozenAdjustments = new Map();
  for (const r of frozenAdjs.rows) {
    let byYear = frozenAdjustments.get(r.locked_year);
    if (!byYear) {
      byYear = new Map();
      frozenAdjustments.set(r.locked_year, byYear);
    }
    let bySec = byYear.get(r.source_year);
    if (!bySec) {
      bySec = new Map();
      byYear.set(r.source_year, bySec);
    }
    let cell = bySec.get(r.security_id);
    if (!cell) {
      cell = emptyAdj();
      bySec.set(r.security_id, cell);
    }
    cell[r.category] = BigInt(r.cents);
  }

  return { householdId, lockThrough, legacyYears, appYears, legacyFigures, frozenFigures, frozenAdjustments };
}

function isLocked(state, year) {
  return state.lockThrough !== null && year <= state.lockThrough;
}

function frozenFiguresFor(state, year) {
  if (state.frozenFigures.has(year)) return state.frozenFigures.get(year);
  if (state.legacyYears.has(year)) return state.legacyFigures.get(year) || new Map();
  return new Map();
}

// Every year's current figures in one pass over the engine result.
function allYearFigures(result) {
  const byYear = new Map();
  const get = (year, sid) => {
    let m = byYear.get(year);
    if (!m) {
      m = new Map();
      byYear.set(year, m);
    }
    let f = m.get(sid);
    if (!f) {
      f = reports.emptyFigure();
      m.set(sid, f);
    }
    return f;
  };
  for (const row of result.realized) {
    if (row.ira) continue;
    const f = get(dates.yearOf(row.date), row.securityId);
    if (row.long) f.long += row.gain;
    else f.short += row.gain;
    f.disallowed += row.disallowed;
  }
  for (const d of result.dividends) {
    if (d.ira) continue;
    get(dates.yearOf(d.date), d.securityId).dividends += d.cents;
  }
  return byYear;
}

// R8.4.  Returns the adjustments that belong in the first unlocked year after
// `through`, both as a per-source-year breakdown and summed per security.
function computeAdjustments(result, state, through) {
  const bySource = new Map();
  const total = new Map();
  if (through === null || through === undefined) return { bySource, total };

  const current = allYearFigures(result);
  const years = new Set();
  for (const y of state.frozenFigures.keys()) if (y <= through) years.add(y);
  for (const y of state.legacyYears) if (y <= through) years.add(y);
  for (const y of current.keys()) if (y <= through) years.add(y);
  for (const [lockedYear, byYear] of state.frozenAdjustments) {
    if (lockedYear > through) continue;
    for (const sourceYear of byYear.keys()) if (sourceYear <= through) years.add(sourceYear);
  }

  for (const y of years) {
    const cur = current.get(y) || new Map();
    const froz = frozenFiguresFor(state, y);
    // adjustments for year y already frozen into later locked years
    const prior = new Map();
    for (const [lockedYear, byYear] of state.frozenAdjustments) {
      if (lockedYear <= y || lockedYear > through) continue;
      const bySec = byYear.get(y);
      if (!bySec) continue;
      for (const [sid, cell] of bySec) {
        let p = prior.get(sid);
        if (!p) {
          p = emptyAdj();
          prior.set(sid, p);
        }
        p.short += cell.short;
        p.long += cell.long;
        p.dividends += cell.dividends;
      }
    }
    const ids = new Set([...cur.keys(), ...froz.keys(), ...prior.keys()]);
    const sourceMap = new Map();
    for (const sid of ids) {
      const c = cur.get(sid) || reports.emptyFigure();
      const f = froz.get(sid) || reports.emptyFigure();
      const p = prior.get(sid) || emptyAdj();
      const cell = {
        short: c.short - f.short - p.short,
        long: c.long - f.long - p.long,
        dividends: c.dividends - f.dividends - p.dividends,
      };
      if (cell.short === 0n && cell.long === 0n && cell.dividends === 0n) continue;
      sourceMap.set(sid, cell);
      let t = total.get(sid);
      if (!t) {
        t = emptyAdj();
        total.set(sid, t);
      }
      t.short += cell.short;
      t.long += cell.long;
      t.dividends += cell.dividends;
    }
    if (sourceMap.size) bySource.set(y, sourceMap);
  }
  return { bySource, total };
}

// Builds a year's view (summary rows, totals, CSV bytes) from live data.
function liveYearView(data, result, state, year) {
  const figures = reports.figuresForYear(result, year);
  const active = reports.securitiesWithActivity(result, year);
  let adjustments = new Map();
  if (state.lockThrough !== null && year === state.lockThrough + 1) {
    adjustments = computeAdjustments(result, state, state.lockThrough).total;
  }
  const rows = reports.summaryRowObjects(data, figures, adjustments, active);
  return {
    rows,
    totals: reports.totalsFromObjects(rows),
    summaryCsv: reports.summaryCsvFromObjects(rows),
    realizedCsv: reports.realizedCsv(result, year, data),
  };
}

// The view of a year that was locked: frozen bytes where we have them.
async function frozenYearView(pool, data, result, state, year) {
  const stored = await pool.query(
    'SELECT kind, content FROM app_frozen_reports WHERE household_id = $1 AND year = $2',
    [String(state.householdId), String(year)]
  );
  const byKind = new Map(stored.rows.map((r) => [r.kind, r.content]));
  const figures = frozenFiguresFor(state, year);
  const adjMap = new Map();
  const byYear = state.frozenAdjustments.get(year);
  if (byYear) {
    for (const bySec of byYear.values()) {
      for (const [sid, cell] of bySec) {
        let t = adjMap.get(sid);
        if (!t) {
          t = emptyAdj();
          adjMap.set(sid, t);
        }
        t.short += cell.short;
        t.long += cell.long;
        t.dividends += cell.dividends;
      }
    }
  }
  const rows = reports.summaryRowObjects(data, figures, adjMap, new Set());
  const totals = reports.totalsFromObjects(rows);
  const summaryCsv = byKind.has('summary') ? byKind.get('summary') : reports.summaryCsvFromObjects(rows);
  let realizedCsv;
  if (byKind.has('realized')) {
    realizedCsv = byKind.get('realized');
  } else if (state.legacyYears.has(year)) {
    // R9.2: the legacy-locked year shows what the rules give.
    realizedCsv = reports.realizedCsv(result, year, data);
  } else {
    realizedCsv = reports.emptyRealizedCsv();
  }
  return { rows, totals, summaryCsv, realizedCsv };
}

async function yearView(pool, data, result, state, year) {
  if (isLocked(state, year)) return frozenYearView(pool, data, result, state, year);
  return liveYearView(data, result, state, year);
}

function yearsWithActivity(result) {
  const years = new Set();
  for (const row of result.realized) {
    if (row.ira) continue;
    years.add(dates.yearOf(row.date));
  }
  for (const d of result.dividends) {
    if (d.ira) continue;
    years.add(dates.yearOf(d.date));
  }
  return years;
}

function buildEmailBody(householdName, year, totals, lockedByName) {
  return (
    'Lotbook year-end summary for ' +
    householdName +
    '.\r\n\r\n' +
    'Tax year ' +
    year +
    ' has been locked by ' +
    lockedByName +
    '. Its reports are frozen; later changes show up as adjustments in the next year.\r\n\r\n' +
    'Short-term gains: ' +
    formatMoney(totals.short) +
    '\r\n' +
    'Long-term gains: ' +
    formatMoney(totals.long) +
    '\r\n' +
    'Wash-sale loss disallowed: ' +
    formatMoney(totals.disallowed) +
    '\r\n' +
    'Dividends: ' +
    formatMoney(totals.dividends) +
    '\r\n' +
    'Adjustments for earlier years: ' +
    formatMoney(totals.adjustment) +
    '\r\n'
  );
}

// R8.3.  Returns {ok:true} or {ok:false, reason}.
async function lockYear(pool, data, result, year, user) {
  const householdId = data.householdId;
  const endOfYear = String(year) + '-12-31';
  if (!(dates.todayUTC() > endOfYear)) return { ok: false, reason: 'not-ended' };

  return pool.transaction(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock($1, $2)', [String(ADVISORY_LOCK_CLASS), String(householdId)]);
    const state = await loadLockStateOn(c, householdId);
    if (state.lockThrough !== null && year !== state.lockThrough + 1) {
      return { ok: false, reason: 'out-of-order' };
    }
    if (state.lockThrough !== null && year <= state.lockThrough) {
      return { ok: false, reason: 'already-locked' };
    }

    const firstLock = state.lockThrough === null;
    const yearsToFreeze = new Set([year]);
    if (firstLock) {
      for (const y of yearsWithActivity(result)) if (y < year) yearsToFreeze.add(y);
    }

    let mainTotals = null;
    for (const y of Array.from(yearsToFreeze).sort((a, b) => a - b)) {
      const figures = reports.figuresForYear(result, y);
      const active = reports.securitiesWithActivity(result, y);
      let adjTotal = new Map();
      let adjDetail = new Map();
      if (y === year && !firstLock) {
        const computed = computeAdjustments(result, state, state.lockThrough);
        adjTotal = computed.total;
        adjDetail = computed.bySource;
      }
      const rows = reports.summaryRowObjects(data, figures, adjTotal, active);
      const summaryCsv = reports.summaryCsvFromObjects(rows);
      const realizedCsv = reports.realizedCsv(result, y, data);
      if (y === year) mainTotals = reports.totalsFromObjects(rows);

      await c.query(
        `INSERT INTO app_frozen_reports (household_id, year, kind, content) VALUES ($1,$2,'summary',$3)
         ON CONFLICT (household_id, year, kind) DO NOTHING`,
        [String(householdId), String(y), summaryCsv]
      );
      await c.query(
        `INSERT INTO app_frozen_reports (household_id, year, kind, content) VALUES ($1,$2,'realized',$3)
         ON CONFLICT (household_id, year, kind) DO NOTHING`,
        [String(householdId), String(y), realizedCsv]
      );
      for (const [sid, f] of figures) {
        await c.query(
          `INSERT INTO app_frozen_figures (household_id, year, security_id, short_cents, long_cents, disallowed_cents, dividends_cents)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (household_id, year, security_id) DO NOTHING`,
          [String(householdId), String(y), String(sid), f.short.toString(), f.long.toString(), f.disallowed.toString(), f.dividends.toString()]
        );
      }
      for (const [sourceYear, bySec] of adjDetail) {
        for (const [sid, cell] of bySec) {
          for (const cat of reports.CATEGORIES) {
            if (cell[cat] === 0n) continue;
            await c.query(
              `INSERT INTO app_frozen_adjustments (household_id, locked_year, source_year, security_id, category, cents)
               VALUES ($1,$2,$3,$4,$5,$6)
               ON CONFLICT (household_id, locked_year, source_year, security_id, category) DO NOTHING`,
              [String(householdId), String(year), String(sourceYear), String(sid), cat, cell[cat].toString()]
            );
          }
        }
      }
    }

    const inserted = await c.query(
      `INSERT INTO app_year_locks (household_id, year, locked_by, locked_by_name) VALUES ($1,$2,$3,$4)
       ON CONFLICT (household_id, year) DO NOTHING RETURNING year`,
      [String(householdId), String(year), String(user.id), String(user.full_name)]
    );
    if (!inserted.rows.length) return { ok: false, reason: 'already-locked' };

    // Queue the year-end email for every active owner, member and viewer.
    const recipients = await c.query(
      `SELECT id, full_name, email FROM users
        WHERE household_id = $1 AND active = true AND role IN ('owner','member','viewer')
        ORDER BY id`,
      [String(householdId)]
    );
    const lockedByName = headerSafe(user.full_name);
    const subject = 'Year-end summary ' + year + ' - locked by ' + lockedByName;
    const body = buildEmailBody(data.household.name, year, mainTotals, lockedByName);
    for (const r of recipients.rows) {
      await c.query(
        `INSERT INTO app_email_outbox (household_id, year, user_id, to_name, to_email, subject, body)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (household_id, year, user_id) DO NOTHING`,
        [String(householdId), String(year), String(r.id), r.full_name, String(r.email).trim(), subject, body]
      );
    }
    return { ok: true, totals: mainTotals };
  });
}

// Same as loadLockState but on a specific connection (inside a transaction).
async function loadLockStateOn(conn, householdId) {
  const fake = {
    query: (text, params) => conn.query(text, params),
  };
  return loadLockState(fake, householdId);
}

module.exports = {
  loadLockState,
  isLocked,
  frozenFiguresFor,
  computeAdjustments,
  allYearFigures,
  liveYearView,
  yearView,
  lockYear,
  yearsWithActivity,
  buildEmailBody,
  formatAddress,
};
