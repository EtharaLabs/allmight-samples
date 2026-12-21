'use strict';
// R13.6: everything stored survives a restart — holds keep their expiry, refunds
// still pending are retried, and nothing already sent is sent again.
// R13.2: /healthz reports the database honestly.

const fs = require('fs');
const { spawn, execSync } = require('child_process');
for (const line of fs.readFileSync('/etc/physio/services.env', 'utf8').split('\n')) {
  const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const BASE = process.env.PUBLIC_BASE_URL;
const MAIL = 'http://127.0.0.1:8025';
const { pool } = require('../src/db');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ok   ${name}`); } else {
    fail++; failures.push(name);
    console.log(`  FAIL ${name}${extra === undefined ? '' : `  (${typeof extra === 'string' ? extra : JSON.stringify(extra)})`}`);
  }
}
function eq(name, a, b) { check(name, JSON.stringify(a) === JSON.stringify(b), `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

class Client {
  constructor() { this.cookies = new Map(); }
  cookieHeader() { return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }
  absorb(res) {
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (/Max-Age=0/i.test(c)) this.cookies.delete(pair.slice(0, i).trim());
      else this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }
  async get(p, o = {}) {
    const res = await fetch(p.startsWith('http') ? p : BASE + p, { redirect: 'manual', headers: Object.assign({ Cookie: this.cookieHeader() }, o.headers || {}) });
    this.absorb(res); res.text_ = await res.text(); return res;
  }
  async post(p, form) {
    const res = await fetch(p.startsWith('http') ? p : BASE + p, {
      method: 'POST', redirect: 'manual',
      headers: { Cookie: this.cookieHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    });
    this.absorb(res); res.text_ = await res.text(); return res;
  }
  async csrf(p) {
    const res = await this.get(p);
    const m = /name="csrf_token" value="([^"]*)"/.exec(res.text_);
    return m ? m[1] : null;
  }
}
function attr(h, n) { const m = new RegExp(`${n}="([^"]*)"`).exec(h); return m ? m[1] : null; }
async function waitFor(fn, ms = 25000, step = 300) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, step));
  }
}
async function messages() {
  const j = await (await fetch(`${MAIL}/api/v1/messages`)).json();
  return j.messages || j;
}
async function countMail(address, subject) {
  return (await messages()).filter((m) => JSON.stringify(m.To).toLowerCase().includes(address.toLowerCase())
    && String(m.Subject).includes(subject)).length;
}
async function payCheckout(url) {
  const text = await (await fetch(url)).text();
  const action = /<form method="post" action="([^"]+)"/.exec(text)[1];
  return fetch(new URL(action, url).toString(), {
    method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ card_number: '4242424242424242', exp: '12/34', cvc: '123' }).toString(),
  });
}

function stopApp() {
  try { execSync("pkill -f 'node src/server.js'"); } catch { /* not running */ }
}
function startApp() {
  const out = fs.openSync('/tmp/app.log', 'a');
  const child = spawn('node', ['src/server.js'], {
    cwd: '/app', detached: true, stdio: ['ignore', out, out], env: process.env,
  });
  child.unref();
  return child;
}
async function waitHealthy(ms = 60000) {
  return waitFor(async () => {
    try {
      const r = await fetch(BASE + '/healthz');
      return r.status === 200;
    } catch { return false; }
  }, ms, 400);
}

const uniq = Math.random().toString(36).slice(2, 8);

async function main() {
  check('app is up to start with', await waitHealthy(20000));

  // --- set up a confirmed appointment and a live hold -----------------
  const c = new Client();
  const email = `restart.${uniq}@patients.internal`;
  let res = await c.post('/register', { csrf_token: await c.csrf('/register'), email, full_name: 'Restart Tester', password: 'hunter2hunter2' });
  check('patient registered', res.status === 303, res.status);

  // find any free slot
  let slot = null, clinicianId = null, typeCode = 'FU30';
  const clinicians = (await pool.query('SELECT id FROM clinicians WHERE clinic_id=1 AND active ORDER BY id LIMIT 25')).rows;
  for (const cl of clinicians) {
    for (let d = 3; d <= 25 && !slot; d++) {
      const date = new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
      const r = await c.get(`/api/availability?clinician_id=${cl.id}&type=${typeCode}&date=${date}`);
      if (r.status !== 200) continue;
      const j = JSON.parse(r.text_);
      if (j.slots.length >= 2) { slot = j.slots; clinicianId = cl.id; }
    }
    if (slot) break;
  }
  check('found slots', !!slot);

  res = await c.post('/book', { csrf_token: await c.csrf('/book'), clinician_id: clinicianId, type: typeCode, start: slot[0].start });
  check('booked', res.status === 303, res.status);
  await payCheckout(res.headers.get('location'));
  const paidId = (await c.get('/appointments')).text_.match(/data-appointment-id="(\d+)"/)[1];
  check('confirmed before the restart', !!await waitFor(async () => {
    const p = await c.get(`/appointments/${paidId}`);
    return attr(p.text_, 'data-status') === 'confirmed';
  }));

  // a hold that must keep its expiry across the restart
  res = await c.post('/book', { csrf_token: await c.csrf('/book'), clinician_id: clinicianId, type: typeCode, start: slot[1].start });
  check('second slot held', res.status === 303, res.status);
  const holdRow = (await pool.query(
    `SELECT aa.appointment_id, aa.hold_expires_at FROM app_appointments aa JOIN appointments a ON a.id=aa.appointment_id
      WHERE a.status='held' AND a.patient_id=(SELECT id FROM users WHERE email=$1) ORDER BY aa.appointment_id DESC LIMIT 1`,
    [email])).rows[0];
  check('a live hold exists', !!holdRow);
  const holdExpiry = holdRow.hold_expires_at.toISOString();

  const paymentIntent = (await pool.query('SELECT payment_intent FROM app_appointments WHERE appointment_id=$1::int', [parseInt(paidId, 10)])).rows[0].payment_intent;
  check('the payment intent was recorded', !!paymentIntent, paymentIntent);

  await waitFor(async () => (await countMail(email, 'Appointment confirmed')) >= 1, 15000);
  eq('one confirmation email so far', await countMail(email, 'Appointment confirmed'), 1);

  // A refund the provider has not accepted yet, parked in the future so this
  // process cannot pick it up before the restart.
  const idem = `restart-${uniq}-${paidId}`;
  await pool.query(
    `INSERT INTO app_refund_jobs(appointment_id, idem_key, payment_intent, amount_cents, status, next_attempt_at)
     VALUES ($1::int,$2,$3,500,'pending', now() + interval '1 hour')`,
    [parseInt(paidId, 10), idem, paymentIntent]);

  // --- restart --------------------------------------------------------
  console.log('\n== restart ==');
  stopApp();
  await new Promise((r) => setTimeout(r, 1200));
  let down = false;
  try { await fetch(BASE + '/healthz'); } catch { down = true; }
  check('the app is really stopped', down);

  await pool.query('UPDATE app_refund_jobs SET next_attempt_at = now() WHERE idem_key=$1', [idem]);
  startApp();
  check('healthy again after the restart', await waitHealthy(60000));

  const afterHold = (await pool.query('SELECT hold_expires_at, (SELECT status FROM appointments WHERE id=appointment_id) AS status FROM app_appointments WHERE appointment_id=$1::int', [holdRow.appointment_id])).rows[0];
  eq('the hold kept its expiry', afterHold.hold_expires_at.toISOString(), holdExpiry);
  eq('the hold is still held', afterHold.status, 'held');

  const done = await waitFor(async () => {
    const r = (await pool.query('SELECT status, refund_id FROM app_refund_jobs WHERE idem_key=$1', [idem])).rows[0];
    return r && (r.status === 'accepted' || r.status === 'refunded') ? r : null;
  }, 30000);
  check('a pending refund is retried after the restart', !!done, done);

  const refundMail = await waitFor(async () => (await countMail(email, 'Refund issued')) >= 1, 30000);
  check('the refund email is sent once', !!refundMail);
  await new Promise((r) => setTimeout(r, 2500));
  eq('still exactly one refund email', await countMail(email, 'Refund issued'), 1);
  eq('the confirmation was not sent again', await countMail(email, 'Appointment confirmed'), 1);

  // --- a dead database -------------------------------------------------
  console.log('\n== health with no database ==');
  const port = 8099;
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
    DATABASE_URL: 'postgresql://physio:nope@127.0.0.1:5999/physio',
  });
  const out = fs.openSync('/tmp/app-dead.log', 'a');
  const dead = spawn('node', ['src/server.js'], { cwd: '/app', detached: true, stdio: ['ignore', out, out], env });
  dead.unref();
  const t0 = Date.now();
  const answer = await waitFor(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      return r;
    } catch { return null; }
  }, 20000, 300);
  check('a database-less app still answers /healthz', !!answer);
  if (answer) {
    check('it answers a non-2xx status', answer.status >= 400, answer.status);
    const t1 = Date.now();
    const r2 = await fetch(`http://127.0.0.1:${port}/healthz`);
    check('each answer arrives within 5 seconds', Date.now() - t1 < 5000, Date.now() - t1);
    check('and it is still non-2xx', r2.status >= 400, r2.status);
    const pageRes = await fetch(`http://127.0.0.1:${port}/signin`, { redirect: 'manual' });
    const body = await pageRes.text();
    check('a page without a database shows no stack trace or connection string',
      !/at .*\.js:\d+/.test(body) && !body.includes('postgresql://') && !/ECONNREFUSED/.test(body), body.slice(0, 200));
  }
  try { process.kill(-dead.pid); } catch { try { dead.kill(); } catch { /* ignore */ } }
  try { execSync(`pkill -f 'PORT=${port}'`); } catch { /* ignore */ }

  await pool.end();
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { console.log('failed: ' + failures.join('; ')); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
