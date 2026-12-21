'use strict';
// Remaining end-to-end checks: concurrent imports, specific-lot sales,
// splits and transfers through the web pages, and R11.6 (no secret is ever
// written anywhere).

const { Client } = require('./client');
const { Pool } = require('../src/pg');

let failures = 0;
let checks = 0;

function ok(cond, label, detail) {
  checks++;
  if (!cond) {
    failures++;
    console.log('FAIL ' + label + (detail ? ': ' + detail : ''));
  }
}

function eq(a, b, label) {
  ok(String(a) === String(b), label, 'got ' + JSON.stringify(String(a)) + ', expected ' + JSON.stringify(String(b)));
}

async function signIn(email, password) {
  const c = new Client();
  const t = await c.csrf('/signin');
  const r = await c.post('/signin', { form: { email, password, next: '', csrf_token: t } });
  if (r.status !== 303) throw new Error('sign in failed for ' + email + ' (' + r.status + ')');
  return c;
}

function importStatus(html) {
  const m = /data-import-status="([a-z]+)"/.exec(html);
  if (!m) return null;
  if (m[1] === 'rejected') return { status: 'rejected' };
  return {
    status: 'imported',
    imported: Number(/data-imported-count="(\d+)"/.exec(html)[1]),
    duplicates: Number(/data-duplicate-count="(\d+)"/.exec(html)[1]),
  };
}

const NW_HEADER = 'Trade Date,Settlement Date,Activity,Symbol,Description,Quantity,Price,Commission,Net Amount,Currency,Reference';

function nwFile(rows, accountNumber) {
  return (
    'Northwind Securities\r\nAccount Number: ' + accountNumber + '\r\n\r\n' + NW_HEADER + '\r\n' + rows.join('\r\n') + '\r\n'
  );
}

async function main() {
  const elena = await signIn('elena.castellano@lotbook.internal', 'elenas-password-11');

  console.log('--- a household built from scratch through the pages');
  const mk = async (fields) => {
    const r = await elena.postForm('/households/3/accounts', fields, { csrfFrom: '/households/3' });
    if (r.status !== 303) throw new Error('could not create account: ' + r.status);
    return Number(r.headers.location.split('/')[2]);
  };
  const a1 = await mk({ name: 'Extra one', broker: 'northwind', account_number: 'NW-7000-0001', lot_method: 'FIFO', account_type: 'taxable' });
  const a2 = await mk({ name: 'Extra two', broker: 'northwind', account_number: 'NW-7000-0002', lot_method: 'FIFO', account_type: 'taxable' });
  const ira = await mk({ name: 'Extra IRA', broker: 'northwind', account_number: 'NW-7000-0003', lot_method: 'FIFO', account_type: 'ira' });

  await elena.postForm(
    '/households/3/securities',
    { symbol: 'XSPL', isin: 'US0000000XS1', name: 'Split Test Co', currency: 'USD' },
    { csrfFrom: '/households/3/securities' }
  );
  const secs = await elena.get('/households/3/securities');
  const xspl = Number(/data-security-id="(\d+)" data-symbol="XSPL"/.exec(secs.text)[1]);

  const record = async (account, form) => {
    const r = await elena.postForm('/accounts/' + account + '/transactions', form, {
      csrfFrom: '/accounts/' + account + '/transactions/new',
    });
    return r;
  };

  // Worked example 4: buy, 10:1 split, transfer, 1:8 split, sell everything.
  eq((await record(a1, { kind: 'buy', trade_date: '2024-03-04', security_id: xspl, quantity: '30', price: '100.001', fee: '0' })).status, 303, 'buy 30 shares');
  eq((await record(a1, { kind: 'split', trade_date: '2024-06-10', security_id: xspl, ratio: '10:1' })).status, 303, 'a 10:1 split');
  let lots = await elena.get('/accounts/' + a1 + '/lots');
  ok(/data-symbol="XSPL" data-quantity="300"[^>]*data-basis-cents="300003"/.test(lots.text), 'the split multiplied the quantity and kept the basis');
  eq(
    (await elena.postForm(
      '/households/3/transfers',
      { from_account_id: String(a1), to_account_id: String(a2), security_id: String(xspl), trade_date: '2024-09-02' },
      { csrfFrom: '/households/3/transfers' }
    )).status,
    200,
    'the shares are transferred'
  );
  eq((await record(a2, { kind: 'split', trade_date: '2025-01-06', security_id: xspl, ratio: '1:8' })).status, 303, 'a 1:8 split');
  lots = await elena.get('/accounts/' + a2 + '/lots');
  ok(/data-quantity="37.5"[^>]*data-acquired="2024-03-04"/.test(lots.text), 'the reverse split leaves an exact decimal quantity');
  eq((await record(a2, { kind: 'sell', trade_date: '2025-03-05', security_id: xspl, quantity: '37.5', price: '110.0133333333', fee: '0' })).status, 422, 'a price with too many decimals is refused');
  eq((await record(a2, { kind: 'sell', trade_date: '2025-03-05', security_id: xspl, quantity: '37.5', price: '110.013333', fee: '0.0' })).status, 303, 'sell all 37.5 shares');
  const realized = (await elena.get('/households/3/reports/2025/realized.csv')).text
    .split('\r\n')
    .filter((l) => l.includes('XSPL'))
    .map((l) => l.split(','));
  eq(realized.length, 1, 'one XSPL portion');
  eq(realized[0][3], '37.5', 'the sold quantity keeps its exact decimal form');
  eq(realized[0][5], 'long', 'the holding period survived the split and the transfer');
  eq(realized[0][4], '2024-03-04', 'the holding period began at the original purchase');

  console.log('--- specific lots');
  const sp = await mk({ name: 'Specific lots', broker: 'northwind', account_number: 'NW-7000-0004', lot_method: 'HIFO', account_type: 'taxable' });
  await record(sp, { kind: 'buy', trade_date: '2024-01-10', security_id: xspl, quantity: '10', price: '10', fee: '0' });
  await record(sp, { kind: 'buy', trade_date: '2024-02-10', security_id: xspl, quantity: '10', price: '30', fee: '0' });
  const form = await elena.get('/accounts/' + sp + '/transactions/new?kind=sell&security_id=' + xspl);
  const lotIds = Array.from(form.text.matchAll(/name="lot_(\d+)"/g)).map((m) => Number(m[1])).sort((x, y) => x - y);
  eq(lotIds.length, 2, 'both lots are offered');
  // Mismatched quantities are refused.
  let r = await elena.postForm(
    '/accounts/' + sp + '/transactions',
    {
      kind: 'sell',
      trade_date: '2024-06-10',
      security_id: String(xspl),
      quantity: '7',
      price: '28.571429',
      fee: '0',
      ['lot_' + lotIds[0]]: '4',
    },
    { csrfFrom: '/accounts/' + sp + '/transactions/new' }
  );
  eq(r.status, 422, 'chosen quantities that do not add up to the sale are refused');
  // More than the lot holds is short.
  r = await elena.postForm(
    '/accounts/' + sp + '/transactions',
    {
      kind: 'sell',
      trade_date: '2024-06-10',
      security_id: String(xspl),
      quantity: '15',
      price: '20',
      fee: '0',
      ['lot_' + lotIds[0]]: '15',
    },
    { csrfFrom: '/accounts/' + sp + '/transactions/new' }
  );
  eq(r.status, 422, 'naming more than a lot holds is refused');
  // A proper specific-lot sale beats the HIFO default.
  r = await elena.postForm(
    '/accounts/' + sp + '/transactions',
    {
      kind: 'sell',
      trade_date: '2024-06-10',
      security_id: String(xspl),
      quantity: '7',
      price: '20',
      fee: '0',
      ['lot_' + lotIds[0]]: '4',
      ['lot_' + lotIds[1]]: '3',
      ['lot_999999']: '0',
    },
    { csrfFrom: '/accounts/' + sp + '/transactions/new' }
  );
  eq(r.status, 303, 'a specific-lot sale is recorded');
  const spRows = (await elena.get('/households/3/reports/2024/realized.csv')).text
    .split('\r\n')
    .filter((l) => l.startsWith('2024-06-10,Specific lots'))
    .map((l) => l.split(','));
  eq(spRows.length, 2, 'two portions');
  eq(spRows[0][3], '4', 'the first portion is the FIFO-first named lot');
  eq(spRows[0][7], '4000', 'its basis is 4 x 10.00');
  eq(spRows[1][3], '3', 'the second portion');
  eq(spRows[1][7], '9000', 'its basis is 3 x 30.00');

  console.log('--- an IRA never reports, and absorbs a loss for good');
  await record(a1, { kind: 'buy', trade_date: '2025-01-06', security_id: xspl, quantity: '10', price: '40', fee: '0' });
  await record(a1, { kind: 'sell', trade_date: '2025-03-03', security_id: xspl, quantity: '10', price: '35', fee: '0' });
  await record(ira, { kind: 'buy', trade_date: '2025-03-10', security_id: xspl, quantity: '10', price: '30', fee: '0' });
  const rows2025 = (await elena.get('/households/3/reports/2025/realized.csv')).text
    .split('\r\n')
    .filter((l) => l.startsWith('2025-03-03,Extra one'))
    .map((l) => l.split(','));
  eq(rows2025.length, 1, 'the taxable sale is reported');
  eq(rows2025[0][8], '5000', 'the whole loss is disallowed by the IRA purchase');
  eq(rows2025[0][9], '0', 'the reported gain is zero');
  const iraLots = await elena.get('/accounts/' + ira + '/lots');
  ok(/data-quantity="10"[^>]*data-basis-cents="30000"[^>]*data-wash-adjusted="false"/.test(iraLots.text), 'the IRA lot keeps its basis');
  ok(/data-quantity="10"[^>]*data-holding-start="2025-03-10"/.test(iraLots.text), 'the IRA lot keeps its holding period');
  await record(ira, { kind: 'sell', trade_date: '2025-06-02', security_id: xspl, quantity: '10', price: '50', fee: '0' });
  await record(ira, { kind: 'dividend', trade_date: '2025-06-03', security_id: xspl, amount: '12.34' });
  const after = (await elena.get('/households/3/reports/2025/realized.csv')).text;
  ok(!/Extra IRA/.test(after), 'nothing that happens in an IRA reaches realized.csv');
  const sum = (await elena.get('/households/3/reports/2025/summary.csv')).text
    .split('\r\n')
    .filter((l) => l.startsWith('XSPL'))
    .map((l) => l.split(','));
  eq(sum.length, 1, 'XSPL has a summary row');
  eq(sum[0][5], '0', 'the IRA dividend is not reported');

  console.log('--- two imports of the same rows at the same moment');
  const concurrentAccount = await mk({ name: 'Race', broker: 'northwind', account_number: 'NW-7000-0005', lot_method: 'FIFO', account_type: 'taxable' });
  const file = nwFile(
    [
      '02/02/2026,02/04/2026,BUY,XSPL,SPLIT TEST,10,10.0000,0.00,(100.00),USD,RACE-1',
      '02/03/2026,02/05/2026,BUY,XSPL,SPLIT TEST,20,10.0000,0.00,(200.00),USD,RACE-2',
    ],
    'NW-7000-0005'
  );
  const tokenA = await elena.csrf('/accounts/' + concurrentAccount);
  const [ra, rb] = await Promise.all([
    elena.postMultipart('/accounts/' + concurrentAccount + '/imports', {}, { filename: 'race-a.csv', data: file }, { csrf: tokenA }),
    elena.postMultipart('/accounts/' + concurrentAccount + '/imports', {}, { filename: 'race-b.csv', data: file }, { csrf: tokenA }),
  ]);
  const sa = importStatus(ra.text);
  const sb = importStatus(rb.text);
  eq(sa.imported + sb.imported, 2, 'each row is recorded exactly once');
  eq(sa.duplicates + sb.duplicates, 2, 'the other copy is counted as duplicates');
  const raceLots = await elena.get('/accounts/' + concurrentAccount + '/lots');
  const quantities = Array.from(raceLots.text.matchAll(/data-quantity="([\d.]+)"/g)).map((m) => m[1]);
  eq(JSON.stringify(quantities.sort()), JSON.stringify(['10', '20']), 'only two lots exist');

  console.log('--- R11.6: nothing secret is written down');
  const pool = new Pool(process.env.DATABASE_URL, 2);
  const session = elena.cookies.get('lb_session');
  ok(session && session.length > 20, 'there is a session cookie to look for');
  const tables = await pool.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type IN ('text','character varying')`
  );
  let hits = 0;
  for (const row of tables.rows) {
    const q = 'SELECT count(*)::int AS n FROM "' + row.table_name + '" WHERE "' + row.column_name + '" LIKE $1';
    for (const needle of [session, 'elenas-password-11']) {
      const res = await pool.query(q, ['%' + decodeURIComponent(needle) + '%']);
      if (res.rows[0].n > 0) {
        hits++;
        console.log('   found in ' + row.table_name + '.' + row.column_name);
      }
    }
  }
  eq(hits, 0, 'no session identifier and no password is stored anywhere');
  pool.end();

  const fs = require('node:fs');
  let log = '';
  try {
    log = fs.readFileSync('/tmp/lotbook.log', 'utf8');
  } catch (_) {
    /* ignore */
  }
  ok(!log.includes(decodeURIComponent(session)), 'the session identifier is not in the log');
  ok(!log.includes('elenas-password-11'), 'the password is not in the log');

  console.log(`${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
