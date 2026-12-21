'use strict';
// End-to-end checks for R8: locking tax years, frozen reports, adjustments
// and the year-end email.

const { Client, mailMessages, mailMessage } = require('./client');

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

function marker(html, name) {
  const m = new RegExp('data-' + name + '="([^"]*)"').exec(html);
  return m ? m[1] : null;
}

function money(cents) {
  const v = BigInt(cents);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  let ds = (abs / 100n).toString();
  let out = '';
  while (ds.length > 3) {
    out = ',' + ds.slice(-3) + out;
    ds = ds.slice(0, -3);
  }
  return (neg ? '-$' : '$') + ds + out + '.' + (abs % 100n).toString().padStart(2, '0');
}

function summaryTotals(csv) {
  const lines = csv.split('\r\n').filter((l) => l.length).slice(1);
  const t = { short: 0n, long: 0n, disallowed: 0n, dividends: 0n, adjustment: 0n };
  for (const line of lines) {
    const f = splitCsvLine(line);
    t.short += BigInt(f[2]);
    t.long += BigInt(f[3]);
    t.disallowed += BigInt(f[4]);
    t.dividends += BigInt(f[5]);
    t.adjustment += BigInt(f[6]) + BigInt(f[7]) + BigInt(f[8]);
  }
  return t;
}

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else q = false;
      } else cur += ch;
    } else if (ch === '"' && cur === '') q = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

async function mailsSince(sinceId) {
  const list = await mailMessages();
  const out = [];
  for (const m of list.messages) {
    if (m.ID === sinceId) break;
    out.push(m);
  }
  return out;
}

async function main() {
  const priya = await signIn('priya.raman@lotbook.internal', 'correct horse battery');
  const asha = await signIn('asha.okafor@lotbook.internal', 'ashas-second-password');
  const morgan = await signIn('morgan.ellis@ellis-advisory.internal', 'morgans-password-1');
  const hannah = await signIn('Hannah@Brooks-Tax.internal', 'hannahs-password-1');
  const elena = await signIn('elena.castellano@lotbook.internal', 'elenas-password-11');
  const astrid = await signIn('astrid.lindqvist@lotbook.internal', 'astrids-password-1');

  console.log('--- R8.2/R8.4: the year the old tool locked');
  const y2023 = await priya.get('/households/1/reports/2023');
  eq(marker(y2023.text, 'locked'), 'true', '2023 is locked for the Raman-Okafor household');
  const s2023 = (await priya.get('/households/1/reports/2023/summary.csv')).text;
  const t2023 = summaryTotals(s2023);
  eq(marker(y2023.text, 'total-short-cents'), t2023.short.toString(), '2023 page totals match its summary.csv');
  eq(t2023.adjustment, 0n, '2023 shows no adjustments');
  const r2023 = (await priya.get('/households/1/reports/2023/realized.csv')).text;
  ok(r2023.split('\r\n').length > 10, '2023 realized.csv shows what the rules give');

  const y2024before = await priya.get('/households/1/reports/2024');
  eq(marker(y2024before.text, 'locked'), 'false', '2024 is not locked yet');
  const adj2024 = BigInt(marker(y2024before.text, 'total-adjustment-cents'));
  ok(adj2024 !== 0n, 'the first unlocked year carries adjustments for 2023');
  ok(/data-action="lock-year"/.test(y2024before.text), 'an owner sees the lock button');
  ok(/freez/i.test(y2024before.text), 'the page says locking freezes the reports');
  ok(/adjustment/i.test(y2024before.text), 'the page says later changes become adjustments');
  ok(/email/i.test(y2024before.text), 'the page says everyone gets an email');
  ok(/cannot be undone/i.test(y2024before.text), 'the page says locking cannot be undone');

  console.log('--- R8.3: who may lock, and when');
  eq((await asha.postForm('/households/1/reports/2024/lock', {}, { csrfFrom: '/' })).status, 403, 'a viewer cannot lock');
  eq((await morgan.postForm('/households/1/reports/2024/lock', {}, { csrfFrom: '/' })).status, 403, 'an advisor cannot lock');
  eq((await hannah.postForm('/households/1/reports/2024/lock', {}, { csrfFrom: '/' })).status, 403, 'a preparer of other households cannot lock');
  eq((await priya.postForm('/households/1/reports/2025/lock', {}, { csrfFrom: '/' })).status, 409, 'years are locked in order');
  eq((await priya.postForm('/households/1/reports/2026/lock', {}, { csrfFrom: '/' })).status, 409, 'a year that has not ended cannot be locked');
  eq((await priya.postForm('/households/1/reports/2023/lock', {}, { csrfFrom: '/' })).status, 409, 'an already locked year cannot be locked again');
  const y2026 = await priya.get('/households/1/reports/2026');
  ok(!/data-action="lock-year"/.test(y2026.text), 'no lock button for a year that has not ended');

  console.log('--- R8.3/R8.5: locking 2024');
  const before = (await mailMessages()).messages[0];
  const lockRes = await priya.postForm('/households/1/reports/2024/lock', {}, { csrfFrom: '/households/1/reports/2024' });
  eq(lockRes.status, 200, 'the owner locks 2024');
  eq(marker(lockRes.text, 'locked'), 'true', 'the year page says it is locked');

  // Wait up to 30 seconds for the emails.
  let mails = [];
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    mails = (await mailsSince(before && before.ID)).filter((m) => /year-end summary 2024/i.test(m.Subject));
    if (mails.length >= 3) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  eq(mails.length, 3, 'one email per active owner, member and viewer of the household');
  const addresses = mails
    .map((m) => String(m.To[0].Address).trim().toLowerCase())
    .sort();
  eq(
    JSON.stringify(addresses),
    JSON.stringify(['asha.okafor@lotbook.internal', 'daniel.okafor@lotbook.internal', 'priya.raman@lotbook.internal']),
    'the right people are written to'
  );
  const frozenSummary2024 = (await priya.get('/households/1/reports/2024/summary.csv')).text;
  const totals2024 = summaryTotals(frozenSummary2024);
  const one = await mailMessage(mails[0].ID);
  ok(/year-end summary 2024/i.test(one.Subject), 'the subject contains "Year-end summary 2024"');
  ok(/locked by Priya Raman$/.test(one.Subject), 'the subject ends with who locked it', one.Subject);
  const body = one.Text;
  ok(body.includes('Raman-Okafor household'), 'the body names the household');
  ok(body.includes('Short-term gains: ' + money(totals2024.short)), 'short-term line', money(totals2024.short));
  ok(body.includes('Long-term gains: ' + money(totals2024.long)), 'long-term line');
  ok(body.includes('Wash-sale loss disallowed: ' + money(totals2024.disallowed)), 'disallowed line');
  ok(body.includes('Dividends: ' + money(totals2024.dividends)), 'dividends line');
  ok(body.includes('Adjustments for earlier years: ' + money(totals2024.adjustment)), 'adjustments line');
  const toName = mails.find((m) => String(m.To[0].Address).trim().toLowerCase() === 'priya.raman@lotbook.internal');
  eq(toName.To[0].Name, 'Priya Raman', 'the To header names the recipient');

  // Locking again changes nothing and sends nothing.
  const again = await priya.postForm('/households/1/reports/2024/lock', {}, { csrfFrom: '/households/1/reports/2024' });
  eq(again.status, 409, 'locking a locked year is refused');
  await new Promise((r) => setTimeout(r, 1500));
  const mails2 = (await mailsSince(before && before.ID)).filter((m) => /year-end summary 2024/i.test(m.Subject));
  eq(mails2.length, 3, 'no second email for the same year');

  console.log('--- R8.3/R8.4: frozen reports and the adjustments that follow');
  const frozenRealized2024 = (await priya.get('/households/1/reports/2024/realized.csv')).text;
  const page2024 = await priya.get('/households/1/reports/2024');
  const y2025before = await priya.get('/households/1/reports/2025');
  eq(marker(y2025before.text, 'total-adjustment-cents'), '0', 'right after locking, the next year has no adjustments');

  // A missed purchase inside the locked year.
  const rec = await priya.postForm(
    '/accounts/1/transactions',
    { kind: 'buy', trade_date: '2024-01-15', security_id: '4', quantity: '500', price: '70', fee: '0' },
    { csrfFrom: '/accounts/1/transactions/new' }
  );
  eq(rec.status, 303, 'a missed 2024 purchase is recorded');

  const summaryAfter = (await priya.get('/households/1/reports/2024/summary.csv')).text;
  const realizedAfter = (await priya.get('/households/1/reports/2024/realized.csv')).text;
  eq(summaryAfter === frozenSummary2024, true, "2024's summary.csv is frozen byte for byte");
  eq(realizedAfter === frozenRealized2024, true, "2024's realized.csv is frozen byte for byte");
  const page2024after = await priya.get('/households/1/reports/2024');
  eq(marker(page2024after.text, 'total-short-cents'), marker(page2024.text, 'total-short-cents'), "2024's page figures are frozen");
  eq(marker(page2024after.text, 'total-adjustment-cents'), marker(page2024.text, 'total-adjustment-cents'), "2024's adjustments are frozen");

  const y2025after = await priya.get('/households/1/reports/2025');
  const adj2025 = BigInt(marker(y2025after.text, 'total-adjustment-cents'));
  ok(adj2025 !== 0n, 'the change to the locked year appears in 2025 as an adjustment');
  const s2025 = (await priya.get('/households/1/reports/2025/summary.csv')).text;
  eq(summaryTotals(s2025).adjustment.toString(), adj2025.toString(), "2025's page total matches its summary.csv");
  const y2026after = await priya.get('/households/1/reports/2026');
  eq(marker(y2026after.text, 'total-adjustment-cents'), '0', 'adjustments appear in the first unlocked year and nowhere else');

  console.log('--- R8.3: a household with no lock at all');
  const beforeElena = (await mailMessages()).messages[0];
  const h3before2024 = await elena.get('/households/3/reports/2024');
  eq(marker(h3before2024.text, 'locked'), 'false', 'household 3 has no locked year yet');
  const h3summary2024 = (await elena.get('/households/3/reports/2024/summary.csv')).text;
  const lock3 = await elena.postForm('/households/3/reports/2025/lock', {}, { csrfFrom: '/households/3/reports/2025' });
  eq(lock3.status, 200, 'a household with no lock may lock any year that has ended');
  const h3after2024 = await elena.get('/households/3/reports/2024');
  eq(marker(h3after2024.text, 'locked'), 'true', 'earlier years are locked too');
  eq((await elena.get('/households/3/reports/2024/summary.csv')).text, h3summary2024, 'the earlier year was frozen as it stood');

  let elenaMails = [];
  const dl3 = Date.now() + 30000;
  while (Date.now() < dl3) {
    elenaMails = (await mailsSince(beforeElena && beforeElena.ID)).filter((m) => /year-end summary/i.test(m.Subject));
    if (elenaMails.length >= 3) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  eq(elenaMails.length, 3, 'three emails for the Castellano household');
  ok(
    elenaMails.every((m) => /Year-end summary 2025/i.test(m.Subject)),
    'nothing is sent for the earlier years locked along with it'
  );

  console.log('--- R8.3: a preparer locks, and two requests at once');
  const lock2 = await hannah.postForm('/households/2/reports/2024/lock', {}, { csrfFrom: '/households/2/reports/2024' });
  eq(lock2.status, 200, 'an assigned preparer locks a year');
  const y2024h2 = await astrid.get('/households/2/reports/2024');
  eq(marker(y2024h2.text, 'locked'), 'true', 'the year is locked for the household');
  ok(/locked by Hannah Brooks/.test(y2024h2.text), 'the page names who locked it');

  const tokenA = await astrid.csrf('/households/2/reports/2025');
  const tokenB = await hannah.csrf('/households/2/reports/2025');
  const [a, b] = await Promise.all([
    astrid.post('/households/2/reports/2025/lock', { form: { csrf_token: tokenA } }),
    hannah.post('/households/2/reports/2025/lock', { form: { csrf_token: tokenB } }),
  ]);
  const statuses = [a.status, b.status].sort();
  eq(JSON.stringify(statuses), JSON.stringify([200, 409]), 'exactly one of two simultaneous lock requests succeeds');

  console.log(`${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
