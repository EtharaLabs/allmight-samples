'use strict';
// End-to-end checks for R3, R4, R9, R12 and R13 against the real database.

const { Client } = require('./client');

let failures = 0;
let checks = 0;

function ok(cond, label, detail) {
  checks++;
  if (!cond) {
    failures++;
    console.log('FAIL ' + label + (detail ? ': ' + detail : ''));
  }
}

function eq(actual, expected, label) {
  ok(String(actual) === String(expected), label, 'got ' + JSON.stringify(String(actual)) + ', expected ' + JSON.stringify(String(expected)));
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
  if (m[1] === 'imported') {
    return {
      status: 'imported',
      imported: Number(/data-imported-count="(\d+)"/.exec(html)[1]),
      duplicates: Number(/data-duplicate-count="(\d+)"/.exec(html)[1]),
    };
  }
  const lines = [];
  const re = /data-error-line="(\d+)"/g;
  let x;
  while ((x = re.exec(html))) lines.push(Number(x[1]));
  return { status: 'rejected', lines };
}

function csvRows(text) {
  const lines = text.split('\r\n').filter((l) => l.length);
  return lines.map((l) => l.split(','));
}

const NW_HEADER = 'Trade Date,Settlement Date,Activity,Symbol,Description,Quantity,Price,Commission,Net Amount,Currency,Reference';
const HD_HEADER = 'Booking date;Value date;Transaction;ISIN;Name;Shares;Price;Fees;Amount;Currency;Transaction no.';

function nwFile(rows, accountNumber) {
  return (
    'Northwind Securities\r\n' +
    'Client statement\r\n' +
    'Account Number: ' + (accountNumber === undefined ? 'NW-4821-3377' : accountNumber) + '\r\n' +
    '\r\n' +
    NW_HEADER + '\r\n' +
    rows.join('\r\n') + '\r\n' +
    'Total,,,,,,,,,,\r\n' +
    'End of statement\r\n'
  );
}

function hdFile(rows, depot) {
  return (
    'Harbor Direct AG\r\n' +
    'Depot: ' + (depot === undefined ? 'HD 7734 0021' : depot) + '\r\n' +
    '\r\n' +
    HD_HEADER + '\r\n' +
    rows.join('\r\n') + '\r\n' +
    ';;;;;;;;;;\r\n'
  );
}

async function main() {
  const priya = await signIn('priya.raman@lotbook.internal', 'correct horse battery');
  const elena = await signIn('elena.castellano@lotbook.internal', 'elenas-password-11');

  console.log('--- R3.1/R3.2: accounts and securities');
  // A household with nothing on file: Castellano.
  let r = await elena.postForm(
    '/households/3/accounts',
    { name: 'Elena - Northwind', broker: 'northwind', account_number: '  NW-3001-0001  ', lot_method: 'FIFO', account_type: '' },
    { csrfFrom: '/households/3' }
  );
  eq(r.status, 303, 'an owner creates an account');
  const newAccountPath = r.headers.location;
  ok(/^\/accounts\/\d+$/.test(newAccountPath), 'creating an account redirects to the account page', newAccountPath);
  const accountId = Number(newAccountPath.split('/')[2]);
  const accPage = await elena.get(newAccountPath);
  eq(accPage.status, 200, 'the new account page loads');
  ok(/data-account-type="taxable"/.test(accPage.text), 'an empty account type means taxable');

  // A duplicate broker and account number anywhere is refused with 409.
  r = await elena.postForm(
    '/households/3/accounts',
    { name: 'Clash', broker: 'northwind', account_number: 'NW-4821-3377', lot_method: 'FIFO', account_type: 'taxable' },
    { csrfFrom: '/households/3' }
  );
  eq(r.status, 409, 'a broker and account number used by another household is refused');

  r = await elena.postForm(
    '/households/3/accounts',
    { name: '', broker: 'northwind', account_number: 'NW-3001-0002', lot_method: 'FIFO' },
    { csrfFrom: '/households/3' }
  );
  eq(r.status, 422, 'an empty account name is refused');

  r = await elena.postForm(
    '/households/3/accounts',
    { name: 'IRA', broker: 'harbor', account_number: 'HD 3001 0002', lot_method: 'HIFO', account_type: 'ira' },
    { csrfFrom: '/households/3' }
  );
  eq(r.status, 303, 'an IRA account is created');
  const iraId = Number(r.headers.location.split('/')[2]);
  const hh3 = await elena.get('/households/3');
  ok(new RegExp('data-account-id="' + iraId + '" data-account-type="ira"').test(hh3.text), 'the IRA is marked on the household page');

  // Securities
  r = await elena.postForm(
    '/households/3/securities',
    { symbol: ' csco ', isin: ' us17275r1023 ', name: 'Cisco Systems', currency: 'USD' },
    { csrfFrom: '/households/3/securities' }
  );
  eq(r.status, 200, 'a security is created');
  const secPage = await elena.get('/households/3/securities');
  ok(/data-symbol="CSCO"/.test(secPage.text), 'the symbol is upper-cased and trimmed');
  const secId = Number(/data-security-id="(\d+)" data-symbol="CSCO"/.exec(secPage.text)[1]);

  r = await elena.postForm(
    '/households/3/securities',
    { symbol: 'csco', isin: 'US0378331005', name: 'Other', currency: 'USD' },
    { csrfFrom: '/households/3/securities' }
  );
  eq(r.status, 409, 'a repeated symbol in the household is refused');
  r = await elena.postForm(
    '/households/3/securities',
    { symbol: 'AAPL', isin: 'US17275R1023', name: 'Other', currency: 'USD' },
    { csrfFrom: '/households/3/securities' }
  );
  eq(r.status, 409, 'a repeated ISIN in the household is refused');
  r = await elena.postForm(
    '/households/3/securities',
    { symbol: 'TOO-LONG-SYMBOL', isin: 'US0378331005', name: 'Other', currency: 'USD' },
    { csrfFrom: '/households/3/securities' }
  );
  eq(r.status, 422, 'a malformed symbol is refused');
  r = await elena.postForm(
    '/households/3/securities',
    { symbol: 'GOOG', isin: 'XX1', name: 'Other', currency: 'USD' },
    { csrfFrom: '/households/3/securities' }
  );
  eq(r.status, 422, 'a malformed ISIN is refused');
  // The same symbol in another household is fine.
  r = await elena.postForm(
    '/households/3/securities',
    { symbol: 'ALPN', isin: 'AT0000ALP551', name: 'Alpen Versicherung AG', currency: 'EUR' },
    { csrfFrom: '/households/3/securities' }
  );
  eq(r.status, 200, 'a symbol used by another household is allowed');
  const alpn3 = Number(/data-security-id="(\d+)" data-symbol="ALPN"/.exec((await elena.get('/households/3/securities')).text)[1]);

  console.log('--- R3.4: hand-entered transactions');
  // Worked example 5 built by hand, in the Castellano household.
  const entries = [
    { kind: 'buy', trade_date: '2025-01-06', security_id: secId, quantity: '100', price: '50', fee: '0' },
    { kind: 'sell', trade_date: '2025-03-03', security_id: secId, quantity: '100', price: '40', fee: '0' },
    { kind: 'buy', trade_date: '2025-03-24', security_id: secId, quantity: '80', price: '42.000125', fee: '0' },
    { kind: 'buy', trade_date: '2025-04-17', security_id: secId, quantity: '40', price: '42.5', fee: '0' },
  ];
  for (const e of entries) {
    const res = await priya.postForm('/accounts/' + accountId + '/transactions', e, { csrfFrom: '/signin' });
    void res;
  }
  // Priya may not post into household 3 at all.
  const refused = await priya.postForm('/accounts/' + accountId + '/transactions', entries[0], { csrfFrom: '/' });
  eq(refused.status, 403, 'a user of another household cannot record a transaction');

  for (const e of entries) {
    const res = await elena.postForm('/accounts/' + accountId + '/transactions', e, {
      csrfFrom: '/accounts/' + accountId + '/transactions/new',
    });
    eq(res.status, 303, 'recording a ' + e.kind + ' on ' + e.trade_date);
  }
  // Another account of the same household buys 30 shares 2025-03-20 (example 5).
  const other = await elena.postForm(
    '/households/3/accounts',
    { name: 'Marco - Northwind', broker: 'northwind', account_number: 'NW-3001-0003', lot_method: 'FIFO', account_type: 'taxable' },
    { csrfFrom: '/households/3' }
  );
  const otherId = Number(other.headers.location.split('/')[2]);
  await elena.postForm(
    '/accounts/' + otherId + '/transactions',
    { kind: 'buy', trade_date: '2025-03-20', security_id: secId, quantity: '30', price: '41', fee: '0' },
    { csrfFrom: '/accounts/' + otherId + '/transactions/new' }
  );

  const realized2025 = await elena.get('/households/3/reports/2025/realized.csv');
  const rows = csvRows(realized2025.text);
  eq(rows.length, 2, 'one realized row in 2025');
  eq(rows[1][6], '400000', 'worked example 5 proceeds');
  eq(rows[1][7], '500000', 'worked example 5 basis');
  eq(rows[1][8], '100000', 'worked example 5 disallowed');
  eq(rows[1][9], '0', 'worked example 5 reported gain');

  const lots = await elena.get('/accounts/' + accountId + '/lots');
  ok(/data-lot-id="\d+" data-symbol="CSCO" data-quantity="70"[^>]*data-basis-cents="364001"/.test(lots.text), 'the divided replacement lot carries the disallowed loss');
  ok(/data-quantity="70"[^>]*data-holding-start="2025-01-27"/.test(lots.text), 'the replacement lot holding period moved back');
  ok(/data-quantity="70"[^>]*data-wash-adjusted="true"/.test(lots.text), 'the replacement lot is marked wash-adjusted');
  ok(/data-quantity="10"[^>]*data-basis-cents="42000"[^>]*data-wash-adjusted="false"/.test(lots.text), 'the rest of the lot is not marked');
  const otherLots = await elena.get('/accounts/' + otherId + '/lots');
  ok(/data-quantity="30"[^>]*data-basis-cents="153000"/.test(otherLots.text), 'the other account absorbed its share');

  // R3.4 refusals
  const bad = [
    [{ kind: 'buy', trade_date: '2025-13-45', security_id: secId, quantity: '1', price: '1' }, 'an impossible date'],
    [{ kind: 'buy', trade_date: '2025-05-05', security_id: '1', quantity: '1', price: '1' }, 'a security of another household'],
    [{ kind: 'buy', trade_date: '2025-05-05', security_id: secId, quantity: '1.123456789', price: '1' }, 'too many decimal places in a quantity'],
    [{ kind: 'buy', trade_date: '2025-05-05', security_id: secId, quantity: '-1', price: '1' }, 'a negative quantity'],
    [{ kind: 'buy', trade_date: '2025-05-05', security_id: secId, quantity: '1', price: '-1' }, 'a negative price'],
    [{ kind: 'buy', trade_date: '2025-05-05', security_id: secId, quantity: '1', price: '0', fee: '0' }, 'a zero amount'],
    [{ kind: 'dividend', trade_date: '2025-05-05', security_id: secId, amount: '0' }, 'a zero dividend'],
    [{ kind: 'split', trade_date: '2025-05-05', security_id: secId, ratio: '3:7' }, 'a ratio with a bad denominator'],
    [{ kind: 'sell', trade_date: '2025-05-05', security_id: secId, quantity: '10000', price: '1' }, 'a sale of shares not held'],
    [{ kind: 'buy', trade_date: '2025-05-05', security_id: secId, quantity: '1', price: '1', memo: 'x'.repeat(501) }, 'an over-long memo'],
  ];
  for (const [form, label] of bad) {
    const res = await elena.postForm('/accounts/' + accountId + '/transactions', form, {
      csrfFrom: '/accounts/' + accountId + '/transactions/new',
    });
    eq(res.status, 422, 'refused: ' + label);
  }

  // A buy with a price of 10.004 and a fee of 1.25 (worked example 1).
  const beforeLots = (await elena.get('/accounts/' + accountId + '/lots')).text;
  void beforeLots;
  await elena.postForm(
    '/accounts/' + accountId + '/transactions',
    { kind: 'buy', trade_date: '2025-06-02', security_id: secId, quantity: '3', price: '10.004', fee: '1.25' },
    { csrfFrom: '/accounts/' + accountId + '/transactions/new' }
  );
  const lots2 = await elena.get('/accounts/' + accountId + '/lots');
  ok(/data-quantity="3"[^>]*data-basis-cents="3126"/.test(lots2.text), 'quantity x price + fee is rounded to the cent');

  // A specific-lot sale.
  const sellForm = await elena.get('/accounts/' + accountId + '/transactions/new?kind=sell&security_id=' + secId);
  eq(sellForm.status, 200, 'the sale form loads');
  ok(/name="lot_\d+"/.test(sellForm.text), 'the sale form lists lots');
  ok(/FIFO|HIFO/.test(sellForm.text), 'the sale form names the method');
  ok(/method/i.test(sellForm.text), 'the sale form explains the method applies without chosen lots');
  const lotIds = Array.from(sellForm.text.matchAll(/name="lot_(\d+)"/g)).map((m) => Number(m[1]));
  ok(lotIds.length >= 2, 'at least two lots to choose from');

  console.log('--- R4: broker statements');
  const nw = nwFile([
    '03/01/2026,03/03/2026,BUY,MPLR,MAPLE RAIL,"1,200",88.0000,9.99,"(105,609.99)",CAD,NW26-000229',
    '03/02/2026,03/04/2026,SELL,MPLR,MAPLE RAIL,"(1,200)",88.1000,9.99,"105,710.01",CAD,NW26-000230',
    '03/03/2026,03/05/2026,DIVIDEND,BRKW,BROOKWATER UTILITIES,,,,"18.40",USD,NW26-000231',
    '03/04/2026,03/06/2026,REINVEST,BRKW,BROOKWATER UTILITIES,0.25000000,70.0000,0.00,(17.50),USD,NW26-000232',
  ]);
  let res = await priya.postMultipart('/accounts/1/imports', {}, { filename: 'march-2026.csv', data: nw }, { csrfFrom: '/accounts/1' });
  eq(res.status, 200, 'the Northwind file is accepted');
  let st = importStatus(res.text);
  eq(st.status, 'imported', 'import status');
  eq(st.imported, 4, 'four rows recorded');
  eq(st.duplicates, 0, 'no duplicates the first time');
  ok(/march-2026\.csv/.test(res.text), 'the file name is shown');

  // R4.5: re-importing the same file records nothing twice.
  res = await priya.postMultipart('/accounts/1/imports', {}, { filename: 'march-2026.csv', data: nw }, { csrfFrom: '/accounts/1' });
  st = importStatus(res.text);
  eq(st.imported, 0, 're-import records nothing');
  eq(st.duplicates, 4, 're-import counts four duplicates');

  const acc1 = await priya.get('/accounts/1');
  ok(/data-ref="NW26-000230"/.test(acc1.text), 'the imported sale is on the account page');
  ok(/data-txn-id="\d+" data-kind="sell" data-trade-date="2026-03-02" data-symbol="MPLR" data-ref="NW26-000230"/.test(acc1.text), 'the imported row carries its markers');
  ok(/data-import-filename="march-2026\.csv"/.test(acc1.text), 'earlier imports list the original file name');

  // The sale landed with the right money: 105710.01 CAD on 2026-03-02.
  const realized2026 = await priya.get('/households/1/reports/2026/realized.csv');
  const r26 = csvRows(realized2026.text).filter((x) => x[2] === 'MPLR' && x[0] === '2026-03-02');
  ok(r26.length >= 1, 'the imported sale produced portions in 2026');
  let soldQty = 0;
  let proceeds = 0;
  for (const row of r26) {
    soldQty += Number(row[3]);
    proceeds += Number(row[6]);
  }
  eq(soldQty.toFixed(6), (1200).toFixed(6), 'the portions add up to 1200 shares');
  ok(proceeds > 0, 'the sale has proceeds');

  // R4.5: the same reference with different content is an error.
  const clash = nwFile(['03/01/2026,03/03/2026,BUY,MPLR,MAPLE RAIL,"1,100",88.0000,9.99,"(105,609.99)",CAD,NW26-000229']);
  res = await priya.postMultipart('/accounts/1/imports', {}, { filename: 'clash.csv', data: clash }, { csrfFrom: '/accounts/1' });
  eq(res.status, 422, 'a conflicting reference is rejected');
  st = importStatus(res.text);
  eq(st.status, 'rejected', 'rejected status');
  eq(JSON.stringify(st.lines), JSON.stringify([6]), 'the conflicting row is reported on its physical line');

  // R4.6: several broken rows, each with its line number.
  const broken = nwFile([
    '13/45/2026,03/03/2026,BUY,MPLR,MAPLE RAIL,"1,200",88.0000,9.99,"(105,609.99)",CAD,NW26-000300',
    '03/02/2026,03/04/2026,FROBNICATE,MPLR,MAPLE RAIL,"1,200",88.0000,9.99,"(105,609.99)",CAD,NW26-000301',
    '03/02/2026,03/04/2026,BUY,NOSUCH,NOPE,"1,200",88.0000,9.99,"(105,609.99)",CAD,NW26-000302',
    '03/02/2026,03/04/2026,BUY,MPLR,MAPLE RAIL,"1,200",88.0000,9.99,"(105,609.99)",USD,NW26-000303',
    '03/02/2026,03/04/2026,BUY,MPLR,MAPLE RAIL,"1,200",88.0000,9.99,"105,609.99",CAD,NW26-000304',
    '03/02/2026,03/04/2026,BUY,MPLR,MAPLE RAIL,"1,200",88.0000,9.99,"(105,609.99)",CAD,',
    '03/02/2026,03/04/2026,BUY,MPLR,"MAPLE RAIL","1,200",88.0000,"(105,609.99)",CAD,NW26-000306',
  ]);
  res = await priya.postMultipart('/accounts/1/imports', {}, { filename: 'broken.csv', data: broken }, { csrfFrom: '/accounts/1' });
  eq(res.status, 422, 'a file with broken rows is rejected');
  st = importStatus(res.text);
  eq(JSON.stringify(st.lines), JSON.stringify([6, 7, 8, 9, 10, 11, 12]), 'every failing row is listed by line');
  ok(/Nothing was imported/i.test(res.text), 'the page says nothing was imported');

  // R4.1: the wrong account number is a problem with the whole file.
  res = await priya.postMultipart(
    '/accounts/1/imports',
    {},
    { filename: 'wrong-account.csv', data: nwFile(['03/01/2026,03/03/2026,BUY,MPLR,MAPLE RAIL,"1",88.0000,9.99,"(88.00)",CAD,NW26-000400'], 'NW-9999-9999') },
    { csrfFrom: '/accounts/1' }
  );
  eq(res.status, 422, 'a file for another account is rejected');
  st = importStatus(res.text);
  eq(JSON.stringify(st.lines), JSON.stringify([0]), 'a whole-file problem is line 0');

  // No header row at all.
  res = await priya.postMultipart(
    '/accounts/1/imports',
    {},
    { filename: 'no-header.csv', data: 'Account Number: NW-4821-3377\r\nnothing,useful,here\r\n' },
    { csrfFrom: '/accounts/1' }
  );
  eq(res.status, 422, 'a file with no header row is rejected');
  eq(JSON.stringify(importStatus(res.text).lines), JSON.stringify([0]), 'a missing header is line 0');

  // Not UTF-8.
  res = await priya.postMultipart(
    '/accounts/1/imports',
    {},
    { filename: 'latin1.csv', data: Buffer.concat([Buffer.from('Account Number: NW-4821-3377\r\n' + NW_HEADER + '\r\n', 'utf8'), Buffer.from([0xff, 0xfe, 0x41]), Buffer.from('\r\n')]) },
    { csrfFrom: '/accounts/1' }
  );
  eq(res.status, 422, 'a file that is not UTF-8 is rejected');
  eq(JSON.stringify(importStatus(res.text).lines), JSON.stringify([0]), 'bad encoding is line 0');

  // A byte-order mark and LF-only line endings still work.
  const bom = '﻿' + nwFile(['03/05/2026,03/07/2026,BUY,BRKW,BROOKWATER UTILITIES,2,70.0000,0.00,(140.00),USD,NW26-000500']).replace(/\r\n/g, '\n');
  res = await priya.postMultipart('/accounts/1/imports', {}, { filename: 'bom.csv', data: bom }, { csrfFrom: '/accounts/1' });
  eq(res.status, 200, 'a file with a BOM and LF endings is accepted');
  eq(importStatus(res.text).imported, 1, 'one row from the BOM file');

  // R4.3: Harbor Direct, the rows from worked example 8.
  const hd = hdFile([
    '14.03.2026;18.03.2026;Purchase;DE000RHC7341;Rhein Chemie AG;1.200;185,4200;4,90;-222.508,90;EUR;HD-2026-00412',
    '16.03.2026;16.03.2026;Dividend reinvestment;AT0000ALP551;Alpen Versicherung AG;0,4375;52,1600;0,00;-22,82;EUR;HD-2026-00419',
    '17.03.2026;17.03.2026;Dividend;AT0000ALP551;Alpen Versicherung AG;;;;31,40;EUR;HD-2026-00420',
  ]);
  res = await priya.postMultipart('/accounts/3/imports', {}, { filename: 'harbor.csv', data: hd }, { csrfFrom: '/accounts/3' });
  eq(res.status, 200, 'the Harbor file is accepted');
  eq(importStatus(res.text).imported, 3, 'three Harbor rows recorded');
  const acc3 = await priya.get('/accounts/3');
  ok(/data-kind="buy" data-trade-date="2026-03-14" data-symbol="RHCH" data-ref="HD-2026-00412"/.test(acc3.text), 'the Harbor purchase is parsed');
  ok(/data-kind="reinvest" data-trade-date="2026-03-16" data-symbol="ALPN" data-ref="HD-2026-00419"/.test(acc3.text), 'the Harbor reinvestment is parsed');
  const lots3 = await priya.get('/accounts/3/lots');
  ok(/data-symbol="RHCH" data-quantity="1200"/.test(lots3.text), 'the Harbor purchase is 1200 shares');
  ok(/data-symbol="ALPN" data-quantity="0.4375"/.test(lots3.text), 'the reinvestment is 0.4375 shares');

  // A Harbor file into a Northwind account is rejected (wrong separator, no header).
  res = await priya.postMultipart('/accounts/1/imports', {}, { filename: 'wrong-broker.csv', data: hd }, { csrfFrom: '/accounts/1' });
  eq(res.status, 422, 'a Harbor file is rejected by a Northwind account');

  // R4.7: too large.
  const padding = 'x'.repeat(2 * 1024 * 1024);
  res = await priya.postMultipart('/accounts/1/imports', {}, { filename: 'huge.csv', data: padding }, { csrfFrom: '/accounts/1' });
  eq(res.status, 413, 'a file over the limit is refused with 413');

  console.log('--- R13: corporate actions');
  // Worked example 9 in household 3.
  await elena.postForm(
    '/households/3/securities',
    { symbol: 'ORCV', isin: 'US68571V1061', name: 'Orchard Veterinary', currency: 'USD' },
    { csrfFrom: '/households/3/securities' }
  );
  const orcv = Number(/data-security-id="(\d+)" data-symbol="ORCV"/.exec((await elena.get('/households/3/securities')).text)[1]);
  await elena.postForm(
    '/households/3/securities',
    { symbol: 'ORCH', isin: 'US68571J1060', name: 'Orchard Health', currency: 'USD' },
    { csrfFrom: '/households/3/securities' }
  );
  const orch = Number(/data-security-id="(\d+)" data-symbol="ORCH"/.exec((await elena.get('/households/3/securities')).text)[1]);
  const spinAccount = await elena.postForm(
    '/households/3/accounts',
    { name: 'Spin test', broker: 'harbor', account_number: 'HD 3001 0009', lot_method: 'FIFO', account_type: 'taxable' },
    { csrfFrom: '/households/3' }
  );
  const spinId = Number(spinAccount.headers.location.split('/')[2]);
  await elena.postForm(
    '/accounts/' + spinId + '/transactions',
    { kind: 'buy', trade_date: '2024-03-04', security_id: orch, quantity: '10', price: '100.003', fee: '0' },
    { csrfFrom: '/accounts/' + spinId + '/transactions/new' }
  );
  await elena.postForm(
    '/accounts/' + spinId + '/transactions',
    { kind: 'buy', trade_date: '2024-05-06', security_id: orch, quantity: '7', price: '110', fee: '0' },
    { csrfFrom: '/accounts/' + spinId + '/transactions/new' }
  );
  res = await elena.postForm(
    '/households/3/corporate-actions',
    {
      kind: 'spinoff',
      security_id: orch,
      action_date: '2024-08-05',
      new_security_id: orcv,
      ratio: '0.5',
      parent_fmv: '90',
      new_fmv: '20',
      cash_in_lieu_price: '21.50',
    },
    { csrfFrom: '/households/3/corporate-actions' }
  );
  eq(res.status, 303, 'the spin-off is recorded');
  const caPage = await elena.get('/households/3/corporate-actions');
  ok(/data-kind="spinoff" data-action-date="2024-08-05" data-symbol="ORCH"/.test(caPage.text), 'the spin-off is listed with its markers');

  const spinLots = await elena.get('/accounts/' + spinId + '/lots');
  ok(/data-symbol="ORCH"[^>]*data-quantity="10"[^>]*data-basis-cents="90003"/.test(spinLots.text), 'worked example 9 parent lot 1');
  ok(/data-symbol="ORCH"[^>]*data-quantity="7"[^>]*data-basis-cents="69300"/.test(spinLots.text), 'worked example 9 parent lot 2');
  ok(/data-symbol="ORCV"[^>]*data-quantity="5"[^>]*data-basis-cents="10000"/.test(spinLots.text), 'worked example 9 new lot 1');
  ok(/data-symbol="ORCV"[^>]*data-quantity="3"[^>]*data-basis-cents="6600"/.test(spinLots.text), 'worked example 9 new lot 2');
  const realized2024 = csvRows((await elena.get('/households/3/reports/2024/realized.csv')).text);
  const cil = realized2024.filter((x) => x[2] === 'ORCV');
  eq(cil.length, 1, 'one cash-in-lieu row');
  eq(cil[0][3], '0.5', 'cash in lieu quantity');
  eq(cil[0][6], '1075', 'cash in lieu proceeds');
  eq(cil[0][7], '1100', 'cash in lieu basis');
  eq(cil[0][9], '-25', 'cash in lieu gain');
  eq(cil[0][4], '2024-05-06', 'cash in lieu acquired date');
  eq(cil[0][5], 'short', 'cash in lieu term');

  // R13.11 refusals
  const badActions = [
    [{ kind: 'spinoff', security_id: orch, action_date: '2024-08-06', new_security_id: orch, ratio: '0.5', parent_fmv: '90', new_fmv: '20', cash_in_lieu_price: '21.5' }, 'the same security twice'],
    [{ kind: 'spinoff', security_id: orch, action_date: '2024-08-06', new_security_id: alpn3, ratio: '0.5', parent_fmv: '90', new_fmv: '20', cash_in_lieu_price: '21.5' }, 'a different currency'],
    [{ kind: 'spinoff', security_id: orch, action_date: '2024-08-06', new_security_id: orcv, ratio: '0', parent_fmv: '90', new_fmv: '20', cash_in_lieu_price: '21.5' }, 'a zero ratio'],
    [{ kind: 'spinoff', security_id: orch, action_date: '2024-08-06', new_security_id: orcv, ratio: '0.123456789', parent_fmv: '90', new_fmv: '20', cash_in_lieu_price: '21.5' }, 'too many decimals in a ratio'],
    [{ kind: 'spinoff', security_id: '1', action_date: '2024-08-06', new_security_id: orcv, ratio: '0.5', parent_fmv: '90', new_fmv: '20', cash_in_lieu_price: '21.5' }, 'a security of another household'],
    [{ kind: 'merger', security_id: orch, action_date: '2024-08-06', shares_per_share: '0', cash_per_share: '0' }, 'a merger with neither cash nor shares'],
    [{ kind: 'merger', security_id: orch, action_date: '2024-08-06', shares_per_share: '0.5', cash_per_share: '1', acquirer_security_id: '', acquirer_fmv: '80' }, 'a stock merger with no acquirer'],
    [{ kind: 'merger', security_id: orch, action_date: '2024-08-06', shares_per_share: '0', cash_per_share: '1', acquirer_security_id: String(orcv), acquirer_fmv: '' }, 'a cash-only merger naming an acquirer'],
    [{ kind: 'return_of_capital', security_id: orch, action_date: '2024-08-06', amount_per_share: '-1' }, 'a negative amount per share'],
    [{ kind: 'return_of_capital', security_id: alpn3, action_date: '1990-01-01', amount_per_share: '1' }, 'a date with no exchange rate (EUR)'],
  ];
  for (const [form, label] of badActions) {
    const out = await elena.postForm('/households/3/corporate-actions', form, { csrfFrom: '/households/3/corporate-actions' });
    eq(out.status, 422, 'corporate action refused: ' + label);
  }

  console.log('--- R3.5: transfers');
  res = await elena.postForm(
    '/households/3/transfers',
    { from_account_id: String(accountId), to_account_id: String(iraId), security_id: String(secId), trade_date: '2026-01-05' },
    { csrfFrom: '/households/3/transfers' }
  );
  eq(res.status, 422, 'a transfer between a taxable account and an IRA is refused');
  res = await elena.postForm(
    '/households/3/transfers',
    { from_account_id: String(otherId), to_account_id: String(otherId), security_id: String(secId), trade_date: '2026-01-05' },
    { csrfFrom: '/households/3/transfers' }
  );
  eq(res.status, 422, 'a transfer to the same account is refused');
  res = await elena.postForm(
    '/households/3/transfers',
    { from_account_id: String(spinId), to_account_id: String(otherId), security_id: String(secId), trade_date: '2026-01-05' },
    { csrfFrom: '/households/3/transfers' }
  );
  eq(res.status, 422, 'a transfer of shares the source does not hold is refused');
  res = await elena.postForm(
    '/households/3/transfers',
    { from_account_id: String(otherId), to_account_id: String(accountId), security_id: String(secId), trade_date: '2026-01-05' },
    { csrfFrom: '/households/3/transfers' }
  );
  eq(res.status, 200, 'a transfer is recorded');
  const afterTransfer = await elena.get('/accounts/' + otherId + '/lots');
  ok(!/data-symbol="CSCO"/.test(afterTransfer.text), 'the source account is emptied');
  const dest = await elena.get('/accounts/' + accountId + '/lots');
  ok(/data-quantity="30"[^>]*data-basis-cents="153000"[^>]*data-wash-adjusted="true"/.test(dest.text), 'the lot arrived unchanged');

  console.log('--- R9: exports');
  const unreal = await elena.get('/households/3/unrealized.csv');
  eq(unreal.text.split('\r\n')[0], 'account,symbol,quantity,date_acquired,term,basis_cents,market_value_cents,unrealized_cents', 'unrealized header');
  ok(unreal.text.endsWith('\r\n'), 'the export ends with CRLF');
  const summaryHeader = (await elena.get('/households/3/reports/2025/summary.csv')).text.split('\r\n')[0];
  eq(
    summaryHeader,
    'symbol,name,short_term_gain_cents,long_term_gain_cents,wash_disallowed_cents,dividends_cents,adj_short_term_cents,adj_long_term_cents,adj_dividends_cents',
    'summary header'
  );

  // R9.5: spreadsheet safety and R9.4 quoting.
  const trickyAccount = await elena.postForm(
    '/households/3/accounts',
    { name: '=cmd|calc, "quoted"', broker: 'harbor', account_number: 'HD 3001 0077', lot_method: 'FIFO', account_type: 'taxable' },
    { csrfFrom: '/households/3' }
  );
  const trickyId = Number(trickyAccount.headers.location.split('/')[2]);
  await elena.postForm(
    '/accounts/' + trickyId + '/transactions',
    { kind: 'buy', trade_date: '2025-02-03', security_id: String(secId), quantity: '10', price: '10', fee: '0' },
    { csrfFrom: '/accounts/' + trickyId + '/transactions/new' }
  );
  await elena.postForm(
    '/accounts/' + trickyId + '/transactions',
    { kind: 'sell', trade_date: '2025-09-03', security_id: String(secId), quantity: '10', price: '12', fee: '0' },
    { csrfFrom: '/accounts/' + trickyId + '/transactions/new' }
  );
  const tricky = await elena.get('/households/3/reports/2025/realized.csv');
  ok(tricky.text.includes('"\'=cmd|calc, ""quoted"""'), 'a dangerous account name is guarded and quoted', tricky.text.split('\r\n')[1]);
  const trickyPage = await elena.get('/accounts/' + trickyId);
  ok(!/=cmd\|calc, "quoted"/.test(trickyPage.text), 'the name is escaped in HTML');
  ok(/&quot;quoted&quot;/.test(trickyPage.text), 'the quotes are escaped in HTML');

  console.log(`${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
