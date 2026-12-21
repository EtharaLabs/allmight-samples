'use strict';
// Duplicate addresses and inactive users (R1.1, R1.2), the waitlist chain
// (R9.5, R9.6) and webhook replay (R6.6).

const fs = require('fs');
const crypto = require('crypto');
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
function attr(h, n) { const m = new RegExp(`${n}="([^"]*)"`).exec(h); return m ? m[1] : null; }
async function waitFor(fn, ms = 20000, step = 300) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, step));
  }
}
async function messages() { const j = await (await fetch(`${MAIL}/api/v1/messages`)).json(); return j.messages || j; }
async function mailFor(address, subject) {
  return (await messages()).filter((m) => JSON.stringify(m.To).toLowerCase().includes(address.toLowerCase())
    && (!subject || String(m.Subject).includes(subject)));
}
async function mailBody(m) {
  const j = await (await fetch(`${MAIL}/api/v1/message/${m.ID || m.id}`)).json();
  return String(j.Text || j.text || j.Body || '');
}
const uniq = Math.random().toString(36).slice(2, 8);

async function resetAndSignIn(addressAsTyped, password) {
  const c = new Client();
  const normalised = addressAsTyped.trim().toLowerCase();
  const before = (await mailFor(normalised, 'password')).length;
  await c.post('/password-reset', { csrf_token: await c.csrf('/password-reset'), email: addressAsTyped });
  const mail = await waitFor(async () => {
    const all = await mailFor(normalised, 'password');
    return all.length > before ? all[0] : null;
  });
  if (!mail) return { client: null, mail: null };
  const token = /(http[^\s]*\/password-reset\/[0-9a-f]+)/.exec(await mailBody(mail))[1].split('/').pop();
  const c2 = new Client();
  await c2.post(`/password-reset/${token}`, { csrf_token: await c2.csrf(`/password-reset/${token}`), password });
  const c3 = new Client();
  const res = await c3.post('/signin', { csrf_token: await c3.csrf('/signin'), email: addressAsTyped, password });
  return { client: res.status === 303 ? c3 : null, mail, status: res.status };
}

async function registerPatient(name) {
  const c = new Client();
  const email = `${name}.${uniq}@patients.internal`;
  const res = await c.post('/register', { csrf_token: await c.csrf('/register'), email, full_name: name, password: 'hunter2hunter2' });
  if (res.status !== 303) throw new Error('register failed ' + res.status);
  return { client: c, email, name };
}
function futureDate(d) { return new Date(Date.now() + d * 86400000).toISOString().slice(0, 10); }
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

async function main() {
  console.log('\n== one address, several rows (R1.2) ==');
  // id 201 is inactive, id 4361 is active with the same address: the account is 4361.
  const dup = await resetAndSignIn('  NOAH.MENSAH.201@INBOX.INTERNAL  ', 'duplicatepass1');
  check('a duplicated address can set a password', !!dup.client, dup.status);
  if (dup.client) {
    const prof = await dup.client.get('/profile');
    check('the account is the lowest active row', /Noah Mensah \(old record\)/.test(prof.text_), 'profile name');
    check('the address shown is trimmed and lowercase', prof.text_.includes('noah.mensah.201@inbox.internal'));
    const to = JSON.stringify(dup.mail.To);
    check('the email went to the trimmed, lowercased address', to.includes('noah.mensah.201@inbox.internal'), to);
  }
  const inactiveId = (await pool.query('SELECT user_id FROM app_passwords WHERE user_id=201')).rows.length;
  eq('the inactive row never got the password', inactiveId, 0);

  console.log('\n== inactive users (R1.1) ==');
  const before = (await mailFor('maren.olsen@harborviewphysio.internal')).length;
  const anon = new Client();
  const res0 = await anon.post('/password-reset', {
    csrf_token: await anon.csrf('/password-reset'), email: 'maren.olsen@harborviewphysio.internal',
  });
  check('an inactive address gets the same answer', res0.status === 200 && /If that address has an account/.test(res0.text_));
  await new Promise((r) => setTimeout(r, 2500));
  eq('an inactive address gets no email', (await mailFor('maren.olsen@harborviewphysio.internal')).length, before);

  console.log('\n== the waitlist chain (R9.5, R9.6) ==');
  const admin = (await resetAndSignIn('leilani.kahale@harborviewphysio.internal', 'adminpassword3')).client;
  check('admin signed in', !!admin);
  const roomType = `w${uniq}`;
  let res = await admin.post('/admin/rooms/new', {
    csrf_token: await admin.csrf('/admin/rooms/new'), clinic_id: 1, name: `Wait room ${uniq}`, room_type: roomType,
  });
  const typeCode = `W${uniq}`.toUpperCase();
  await admin.post('/admin/types/new', {
    csrf_token: await admin.csrf('/admin/types/new'), code: typeCode, name: 'Wait type',
    duration_minutes: 30, buffer_minutes: 0, room_type: roomType, fee_cents: 8000, deposit_bp: 2500,
    effective_from: '2024-01-01',
  });
  res = await admin.post('/admin/clinicians/new', {
    csrf_token: await admin.csrf('/admin/clinicians/new'),
    email: `wait.${uniq}@harborviewphysio.internal`, full_name: 'Wait Clinician', clinic_id: 1, max_per_day: 9,
  });
  const clinicianId = attr(res.text_, 'data-clinician-id');
  const closed = new Set((await pool.query('SELECT on_date FROM clinic_closures')).rows.map((r) => String(r.on_date).slice(0, 10)));
  let date = null;
  for (let d = 9; !date; d++) { const ds = futureDate(d); if (!closed.has(ds)) date = ds; }
  await admin.post(`/clinicians/${clinicianId}/schedule/versions`, {
    csrf_token: await admin.csrf(`/clinicians/${clinicianId}/schedule`),
    effective_from: '2024-01-01', windows: `${DAYS[new Date(date + 'T12:00:00Z').getUTCDay()]} 09:00-09:30`,
  });
  res = await admin.get(`/api/availability?clinician_id=${clinicianId}&type=${typeCode}&date=${date}`);
  const slots = JSON.parse(res.text_).slots;
  eq('one slot in the world', slots.length, 1);

  const A = await registerPatient('wa');
  const B = await registerPatient('wb');
  const C = await registerPatient('wc');
  const holder = await registerPatient('wh');

  // the slot is taken, then three patients queue up in order
  res = await holder.client.post('/book', {
    csrf_token: await holder.client.csrf('/book'), clinician_id: clinicianId, type: typeCode, start: slots[0].start,
  });
  check('the slot is taken', res.status === 303, res.status);
  for (const p of [A, B, C]) {
    const r = await p.client.post('/waitlist', {
      csrf_token: await p.client.csrf('/waitlist'), clinician_id: clinicianId, type: typeCode, date,
    });
    if (r.status !== 200) check(`${p.name} joined`, false, r.status);
    await new Promise((r2) => setTimeout(r2, 1100)); // keep the join order unambiguous
  }

  const holderAppt = (await holder.client.get('/appointments')).text_.match(/data-appointment-id="(\d+)"/)[1];
  await holder.client.post(`/appointments/${holderAppt}/release`, { csrf_token: await holder.client.csrf(`/appointments/${holderAppt}`) });

  const offerA = await waitFor(async () => {
    const all = await mailFor(A.email, 'A slot opened up');
    return all.length ? all[0] : null;
  });
  check('the first in the queue is offered the slot', !!offerA);
  await new Promise((r) => setTimeout(r, 1500));
  eq('nobody else is offered at the same time', (await mailFor(B.email, 'A slot opened up')).length, 0);

  const tokenA = /(http[^\s]*\/offers\/[0-9a-f]+)/.exec(await mailBody(offerA))[1].split('/').pop();
  res = await A.client.post(`/offers/${tokenA}/decline`, { csrf_token: await A.client.csrf(`/offers/${tokenA}`) });
  check('the first patient declines', res.status === 200, res.status);
  const offerB = await waitFor(async () => {
    const all = await mailFor(B.email, 'A slot opened up');
    return all.length ? all[0] : null;
  });
  check('declining passes the slot to the next in line', !!offerB);

  // letting an offer expire passes it on too
  const tokenB = /(http[^\s]*\/offers\/[0-9a-f]+)/.exec(await mailBody(offerB))[1].split('/').pop();
  await pool.query("UPDATE app_offers SET expires_at = now() - interval '1 second' WHERE status='offered' AND entry_id IN (SELECT id FROM app_waitlist WHERE patient_id=(SELECT id FROM users WHERE email=$1))", [B.email]);
  const offerC = await waitFor(async () => {
    const all = await mailFor(C.email, 'A slot opened up');
    return all.length ? all[0] : null;
  }, 25000);
  check('an expired offer passes the slot on', !!offerC);
  res = await B.client.get('/waitlist');
  check("the expired entry says so", /data-entry-status="expired"/.test(res.text_));
  res = await B.client.post(`/offers/${tokenB}/accept`, { csrf_token: await B.client.csrf(`/offers/${tokenB}`) });
  check('an expired offer cannot be accepted', res.status === 409, res.status);
  res = await A.client.get('/waitlist');
  check('the declined entry says so', /data-entry-status="declined"/.test(res.text_));

  console.log('\n== webhook replay (R6.6) ==');
  const key = fs.readFileSync(process.env.PAYMENTS_WEBHOOK_SIGNING_FILE, 'utf8').trim();
  // a refund event for a real appointment, delivered twice with the same id
  const target = (await pool.query(
    `SELECT appointment_id FROM app_appointments WHERE refund_status='refunded' ORDER BY appointment_id DESC LIMIT 1`)).rows[0];
  check('found an appointment with a refund', !!target);
  if (target) {
    const patient = (await pool.query(
      'SELECT u.email FROM appointments a JOIN users u ON u.id=a.patient_id WHERE a.id=$1::int', [target.appointment_id])).rows[0];
    const addr = String(patient.email).trim().toLowerCase();
    const before2 = (await mailFor(addr, 'Refund issued')).length;
    const evt = {
      id: `evt_replay_${uniq}`,
      type: 'refund.created',
      data: { object: { id: `re_replay_${uniq}`, amount: 111, metadata: { appointment_id: String(target.appointment_id) } } },
    };
    const payload = JSON.stringify(evt);
    const send = async () => {
      const t = Math.floor(Date.now() / 1000);
      return fetch(BASE + '/webhooks/payments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Stripe-Signature': `t=${t},v1=${crypto.createHmac('sha256', key).update(`${t}.${payload}`).digest('hex')}`,
        },
        body: payload,
      });
    };
    const r1 = await send();
    const r2 = await send();
    check('both deliveries are accepted', r1.status < 300 && r2.status < 300, [r1.status, r2.status]);
    await waitFor(async () => (await mailFor(addr, 'Refund issued')).length > before2, 15000);
    await new Promise((r) => setTimeout(r, 3000));
    eq('the repeated delivery sent nothing extra', (await mailFor(addr, 'Refund issued')).length, before2 + 1);
  }

  await pool.end();
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { console.log('failed: ' + failures.join('; ')); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
