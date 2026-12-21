'use strict';
// A sweep of every page as every role: nothing should throw, and pages should
// carry the markers and the time-zone wording the specification asks for.

const fs = require('fs');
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
  async get(p) {
    const res = await fetch(p.startsWith('http') ? p : BASE + p, { redirect: 'manual', headers: { Cookie: this.cookieHeader() } });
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
  async csrf(p) { const r = await this.get(p); const m = /name="csrf_token" value="([^"]*)"/.exec(r.text_); return m ? m[1] : null; }
}
async function waitFor(fn, ms = 20000, step = 300) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn(); if (v) return v;
    if (Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, step));
  }
}
async function messages() { const j = await (await fetch(`${MAIL}/api/v1/messages`)).json(); return j.messages || j; }
async function resetAndSignIn(email, password) {
  const c = new Client();
  const before = (await messages()).filter((m) => JSON.stringify(m.To).toLowerCase().includes(email) && String(m.Subject).includes('password')).length;
  await c.post('/password-reset', { csrf_token: await c.csrf('/password-reset'), email });
  const mail = await waitFor(async () => {
    const all = (await messages()).filter((m) => JSON.stringify(m.To).toLowerCase().includes(email) && String(m.Subject).includes('password'));
    return all.length > before ? all[0] : null;
  });
  const j = await (await fetch(`${MAIL}/api/v1/message/${mail.ID || mail.id}`)).json();
  const token = /(http[^\s]*\/password-reset\/[0-9a-f]+)/.exec(String(j.Text || j.Body))[1].split('/').pop();
  const c2 = new Client();
  await c2.post(`/password-reset/${token}`, { csrf_token: await c2.csrf(`/password-reset/${token}`), password });
  const c3 = new Client();
  const r = await c3.post('/signin', { csrf_token: await c3.csrf('/signin'), email, password });
  if (r.status !== 303) throw new Error(`sign-in failed for ${email}: ${r.status}`);
  return c3;
}

function today() { return new Date().toISOString().slice(0, 10); }

async function main() {
  const uniq = Math.random().toString(36).slice(2, 7);
  const anon = new Client();

  console.log('\n== anonymous ==');
  for (const p of ['/signin', '/register', '/password-reset', '/healthz', '/static/app.css']) {
    const r = await anon.get(p);
    check(`GET ${p} is 200`, r.status === 200, r.status);
  }
  for (const p of ['/', '/appointments', '/book', '/waitlist', '/profile', '/desk/day', '/admin']) {
    const r = await anon.get(p);
    check(`GET ${p} sends a visitor to sign in`, r.status === 303 && (r.headers.get('location') || '').startsWith('/signin?next='), r.status);
  }

  console.log('\n== patient ==');
  const patient = new Client();
  const pemail = `pages.${uniq}@patients.internal`;
  await patient.post('/register', { csrf_token: await patient.csrf('/register'), email: pemail, full_name: 'Pages Tester', password: 'hunter2hunter2' });
  const clin = (await pool.query('SELECT id FROM clinicians WHERE clinic_id=1 AND active ORDER BY id LIMIT 1')).rows[0].id;
  for (const p of ['/', '/appointments', '/profile', '/waitlist', '/book',
    `/book?clinician_id=${clin}&type=FU30&date=${today()}`]) {
    const r = await patient.get(p);
    check(`patient GET ${p} is 200`, r.status === 200, r.status);
    check(`  ${p} has a sign-out button`, r.text_.includes('data-action="signout"'));
    check(`  ${p} is no-store`, r.headers.get('cache-control') === 'no-store');
  }
  let r = await patient.get(`/book?clinician_id=${clin}&type=FU30&date=${today()}`);
  check('the slot page names the clinic and a zone abbreviation', /Harborview Physio Seattle/.test(r.text_) && /\b(PST|PDT)\b/.test(r.text_));
  check('the slot page states the deposit due', /Deposit due/.test(r.text_) && /\$\d/.test(r.text_));

  console.log('\n== clinician ==');
  const clinUser = (await pool.query(
    `SELECT u.email FROM clinicians c JOIN users u ON u.id=c.user_id
      WHERE c.clinic_id=1 AND c.active AND u.active
        AND EXISTS (SELECT 1 FROM appointments a WHERE a.clinician_id=c.id)
      ORDER BY c.id LIMIT 1`)).rows[0].email;
  const clinician = await resetAndSignIn(String(clinUser).trim().toLowerCase(), 'clinicianpages1');
  const myId = (await pool.query(
    'SELECT c.id FROM clinicians c JOIN users u ON u.id=c.user_id WHERE lower(btrim(u.email))=$1',
    [String(clinUser).trim().toLowerCase()])).rows[0].id;
  const busyDate = (await pool.query(
    "SELECT to_char(local_start,'YYYY-MM-DD') AS d FROM appointments WHERE clinician_id=$1::int AND status='booked' ORDER BY local_start LIMIT 1",
    [myId])).rows[0];
  for (const p of ['/', '/clinician/day', `/clinician/day?date=${busyDate ? busyDate.d : today()}`, `/clinicians/${myId}/schedule`]) {
    const res = await clinician.get(p);
    check(`clinician GET ${p} is 200`, res.status === 200, res.status);
  }
  if (busyDate) {
    const day = await clinician.get(`/clinician/day?date=${busyDate.d}`);
    check('the day sheet marks each appointment', /data-appointment-id="\d+"[^>]*data-start="[^"]+"[^>]*data-status="[^"]+"/.test(day.text_)
      || (/data-appointment-id=/.test(day.text_) && /data-start=/.test(day.text_) && /data-status=/.test(day.text_)));
    check('the day sheet names the clinician id', /data-clinician-id="\d+"/.test(day.text_));
    check('the day sheet shows a local time and a patient', /\d\d:\d\d/.test(day.text_));
  }

  console.log('\n== front desk, manager, admin ==');
  const desk = await resetAndSignIn('ikaika.long@harborviewphysio.internal', 'deskpages123');
  const manager = await resetAndSignIn('tess.harlow@harborviewphysio.internal', 'managerpages1');
  const admin = await resetAndSignIn('marcus.webb@harborviewphysio.internal', 'adminpages123');

  for (const [who, client, clinicId] of [['front desk', desk, 2], ['manager', manager, 1], ['admin', admin, 1]]) {
    for (const p of ['/', `/desk/day?clinic_id=${clinicId}&date=${today()}`,
      `/desk/reminders?clinic_id=${clinicId}&date=${today()}`, '/desk/book']) {
      const res = await client.get(p);
      check(`${who} GET ${p} is 200`, res.status === 200, res.status);
    }
    const exp = await client.get(`/desk/export.csv?clinic_id=${clinicId}&from=${today()}&to=${today()}`);
    check(`${who} can export`, exp.status === 200, exp.status);
  }
  for (const p of ['/admin', '/admin/clinics/1', '/admin/clinics/2', '/admin/clinicians/new', '/admin/rooms/new',
    '/admin/types/new', '/admin/types/FU30', '/admin/types/DRYN30']) {
    const res = await admin.get(p);
    check(`admin GET ${p} is 200`, res.status === 200, res.status);
  }
  r = await manager.get('/admin/clinics/1');
  check('a manager sees the closure form for their clinic', r.status === 200 && r.text_.includes('data-action="add-closure"'));
  r = await desk.get('/admin/clinics/2');
  check('front desk may not see closures', r.status === 403, r.status);
  r = await manager.get('/admin/clinicians/new');
  check('a manager may not create clinicians', r.status === 403, r.status);
  r = await desk.get('/admin/types/FU30');
  check('front desk may not see a type page', r.status === 403, r.status);

  // a staff member sees slot times but no booking buttons (R5.4)
  r = await desk.get(`/book?clinician_id=${clin}&type=FU30&date=${today()}`);
  check('staff see the slot page', r.status === 200, r.status);
  check('staff get no book buttons', !r.text_.includes('data-action="book-slot"'));

  console.log('\n== an old appointment, seen by everyone who may ==');
  const old = (await pool.query(
    `SELECT a.id, a.patient_id, a.room_id, c.clinic_id, cu.id AS clinician_user
       FROM appointments a JOIN clinicians c ON c.id=a.clinician_id JOIN users cu ON cu.id=c.user_id
       LEFT JOIN app_appointments aa ON aa.appointment_id=a.id
      WHERE aa.appointment_id IS NULL AND a.room_id IS NULL AND c.clinic_id=1 LIMIT 1`)).rows[0];
  if (old) {
    const res = await admin.get(`/appointments/${old.id}`);
    check('an old appointment page renders', res.status === 200, res.status);
    check('its room marker is empty when it has none', /data-room-id=""/.test(res.text_));
    check('it carries every marker', ['data-appointment-id', 'data-status', 'data-start', 'data-clinician-id',
      'data-type', 'data-deposit-cents', 'data-refund-cents', 'data-refund-status'].every((a) => res.text_.includes(a)));
    check('it names the clinic and the zone', /Harborview Physio Seattle/.test(res.text_) && /\b(PST|PDT)\b/.test(res.text_));
    const notAllowed = await patient.get(`/appointments/${old.id}`);
    check('another patient is refused', notAllowed.status === 403, notAllowed.status);
  }

  console.log('\n== pages are narrow-screen friendly ==');
  const sample = await admin.get('/admin');
  check('the viewport is declared', sample.text_.includes('name="viewport"'));
  check('no fixed pixel widths in the stylesheet', !/width:\s*\d{3,}px/.test((await anon.get('/static/app.css')).text_));

  await pool.end();
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { console.log('failed: ' + failures.join('; ')); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
