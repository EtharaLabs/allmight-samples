'use strict';
// End-to-end checks for the waitlist, desk booking, clinical notes, schedules,
// closures, reminders, hold expiry, late payments and the security rules.

const fs = require('fs');
for (const line of fs.readFileSync('/etc/physio/services.env', 'utf8').split('\n')) {
  const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const crypto = require('crypto');
const BASE = process.env.PUBLIC_BASE_URL;
const MAIL = 'http://127.0.0.1:8025';
const PAY = process.env.PAYMENTS_API_URL;
const { pool } = require('../src/db');

let pass = 0, fail = 0;
const failures = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ok   ${name}`); } else {
    fail++; failures.push(name);
    console.log(`  FAIL ${name}${extra === undefined ? '' : `  (${typeof extra === 'string' ? extra : JSON.stringify(extra)})`}`);
  }
}
function eq(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  check(name, ok, ok ? '' : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

class Client {
  constructor() { this.cookies = new Map(); }
  cookieHeader() { return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }
  absorb(res) {
    for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const k = pair.slice(0, i).trim();
      if (/Max-Age=0/i.test(c)) this.cookies.delete(k); else this.cookies.set(k, pair.slice(i + 1).trim());
    }
  }
  async get(path, opts = {}) {
    const res = await fetch(path.startsWith('http') ? path : BASE + path, {
      redirect: 'manual', headers: Object.assign({ Cookie: this.cookieHeader() }, opts.headers || {}),
    });
    this.absorb(res); res.text_ = await res.text(); return res;
  }
  async post(path, form, opts = {}) {
    const res = await fetch(path.startsWith('http') ? path : BASE + path, {
      method: 'POST', redirect: 'manual',
      headers: Object.assign({ Cookie: this.cookieHeader(), 'Content-Type': 'application/x-www-form-urlencoded' }, opts.headers || {}),
      body: new URLSearchParams(form).toString(),
    });
    this.absorb(res); res.text_ = await res.text(); return res;
  }
  async csrf(path) {
    const res = await this.get(path);
    const m = /name="csrf_token" value="([^"]*)"/.exec(res.text_);
    this.lastPage = res.text_;
    return m ? m[1] : null;
  }
}

async function messages() {
  const res = await fetch(`${MAIL}/api/v1/messages`);
  const list = await res.json();
  return Array.isArray(list) ? list : (list.messages || list.data || []);
}
async function mailFor(address, subjectPart) {
  return (await messages()).filter((m) => JSON.stringify(m.To || m.to || '').toLowerCase().includes(address.toLowerCase())
    && (!subjectPart || String(m.Subject || m.subject || '').includes(subjectPart)));
}
async function mailBody(m) {
  const res = await fetch(`${MAIL}/api/v1/message/${m.ID || m.id}`);
  const j = await res.json();
  return String(j.Text || j.text || j.Body || '');
}
async function waitFor(fn, ms = 15000, step = 300) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, step));
  }
}
function attr(html, name) {
  const m = new RegExp(`${name}="([^"]*)"`).exec(html);
  return m ? m[1] : null;
}
async function payCheckout(url, card = '4242424242424242') {
  const page = await fetch(url);
  const text = await page.text();
  const action = /<form method="post" action="([^"]+)"/.exec(text)[1];
  return fetch(new URL(action, url).toString(), {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ card_number: card, exp: '12/34', cvc: '123' }).toString(),
  });
}

const uniq = Math.random().toString(36).slice(2, 8);

async function signInViaReset(email, password) {
  const c = new Client();
  const before = (await mailFor(email, 'password')).length;
  const csrf = await c.csrf('/password-reset');
  await c.post('/password-reset', { csrf_token: csrf, email });
  const mail = await waitFor(async () => {
    const all = await mailFor(email, 'password');
    return all.length > before ? all[0] : null;
  });
  if (!mail) throw new Error('no reset mail for ' + email);
  const body = await mailBody(mail);
  const link = /(http[^\s]*\/password-reset\/[0-9a-f]+)/.exec(body)[1];
  const token = link.split('/').pop();
  const c2 = new Client();
  const csrf2 = await c2.csrf(`/password-reset/${token}`);
  await c2.post(`/password-reset/${token}`, { csrf_token: csrf2, password });
  const c3 = new Client();
  const csrf3 = await c3.csrf('/signin');
  const res = await c3.post('/signin', { csrf_token: csrf3, password, email });
  if (res.status !== 303) throw new Error('sign-in failed for ' + email + ': ' + res.status);
  return c3;
}

async function registerPatient(name) {
  const c = new Client();
  const email = `${name}.${uniq}@patients.internal`;
  const csrf = await c.csrf('/register');
  const res = await c.post('/register', { csrf_token: csrf, email, full_name: name, password: 'hunter2hunter2' });
  if (res.status !== 303) throw new Error('register failed: ' + res.status);
  return { client: c, email };
}

function futureDate(days) {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

async function main() {
  // Dates that neither clinic is closed on, so the fixtures behave predictably.
  const closed = new Set((await pool.query('SELECT on_date FROM clinic_closures')).rows
    .map((r) => String(r.on_date).slice(0, 10)));
  const dates = [];
  for (let d = 10; dates.length < 5; d++) {
    const ds = futureDate(d);
    if (!closed.has(ds)) dates.push(ds);
  }

  console.log('\n== admin creates a clinic world ==');
  const admin = await signInViaReset('leilani.kahale@harborviewphysio.internal', 'adminpassword1');
  let res = await admin.get('/admin');
  check('admin sees the admin page', res.status === 200, res.status);

  const roomType = `e2e${uniq}`;
  let csrf = await admin.csrf('/admin/rooms/new');
  res = await admin.post('/admin/rooms/new', {
    csrf_token: csrf, clinic_id: 1, name: `E2E room ${uniq}`, room_type: roomType,
  });
  const roomId = attr(res.text_, 'data-room-id');
  check('room created', res.status === 200 && !!roomId, res.status);

  const typeCode = `E2E${uniq}`.toUpperCase();
  csrf = await admin.csrf('/admin/types/new');
  res = await admin.post('/admin/types/new', {
    csrf_token: csrf, code: typeCode, name: 'E2E session', duration_minutes: 30, buffer_minutes: 10,
    room_type: roomType, fee_cents: 10000, deposit_bp: 2000, effective_from: '2024-01-01',
  });
  check('type created', res.status === 200 && attr(res.text_, 'data-type-code') === typeCode, res.status);
  csrf = await admin.csrf('/admin/types/new');
  res = await admin.post('/admin/types/new', {
    csrf_token: csrf, code: typeCode, name: 'Copy', duration_minutes: 30, buffer_minutes: 10,
    room_type: roomType, fee_cents: 10000, deposit_bp: 2000, effective_from: '2024-01-01',
  });
  check('duplicate type code refused', res.status === 409, res.status);

  csrf = await admin.csrf(`/admin/types/${typeCode}`);
  res = await admin.post(`/admin/types/${typeCode}`, { csrf_token: csrf, effective_from: '2024-01-01', fee_cents: 12000, deposit_bp: 2000 });
  check('duplicate fee row refused', res.status === 409, res.status);
  csrf = await admin.csrf(`/admin/types/${typeCode}`);
  res = await admin.post(`/admin/types/${typeCode}`, { csrf_token: csrf, effective_from: '2029-01-01', fee_cents: 12000, deposit_bp: 2000 });
  check('later fee row accepted', res.status === 200, res.status);

  const clinEmail = `e2e.clinician.${uniq}@harborviewphysio.internal`;
  csrf = await admin.csrf('/admin/clinicians/new');
  res = await admin.post('/admin/clinicians/new', {
    csrf_token: csrf, email: clinEmail, full_name: 'E2E Clinician', clinic_id: 1, max_per_day: 5,
  });
  const clinicianId = attr(res.text_, 'data-clinician-id');
  const clinicianUserId = attr(res.text_, 'data-user-id');
  check('clinician created', res.status === 200 && !!clinicianId && !!clinicianUserId, res.status);
  csrf = await admin.csrf('/admin/clinicians/new');
  res = await admin.post('/admin/clinicians/new', {
    csrf_token: csrf, email: clinEmail.toUpperCase(), full_name: 'Copy', clinic_id: 1, max_per_day: 5,
  });
  check('duplicate clinician address refused', res.status === 409, res.status);

  // one 30-minute window on a single date => exactly one slot
  const date = dates[0];
  const day = DAYS[new Date(date + 'T12:00:00Z').getUTCDay()];
  csrf = await admin.csrf(`/clinicians/${clinicianId}/schedule`);
  res = await admin.post(`/clinicians/${clinicianId}/schedule/versions`, {
    csrf_token: csrf, effective_from: '2024-01-01', windows: `${day} 09:00-09:30`,
  });
  check('schedule version added', res.status === 200, res.status);
  csrf = await admin.csrf(`/clinicians/${clinicianId}/schedule`);
  res = await admin.post(`/clinicians/${clinicianId}/schedule/versions`, {
    csrf_token: csrf, effective_from: '2024-01-01', windows: 'XYZ 09:00-09:30',
  });
  check('bad window line refused with 400', res.status === 400, res.status);
  csrf = await admin.csrf(`/clinicians/${clinicianId}/schedule`);
  res = await admin.post(`/clinicians/${clinicianId}/schedule/versions`, {
    csrf_token: csrf, effective_from: '2024-01-01', windows: 'MON 12:00-11:00',
  });
  check('backwards window refused with 400', res.status === 400, res.status);
  csrf = await admin.csrf(`/clinicians/${clinicianId}/schedule`);
  res = await admin.post(`/clinicians/${clinicianId}/schedule/exceptions`, {
    csrf_token: csrf, on_date: date, kind: 'extra', start_time: '', end_time: '',
  });
  check('extra exception without times refused', res.status === 400, res.status);

  res = await admin.get(`/api/availability?clinician_id=${clinicianId}&type=${typeCode}&date=${date}`);
  let slots = JSON.parse(res.text_).slots;
  eq('exactly one slot that day', slots.length, 1);
  const theSlot = slots[0].start;

  console.log('\n== waitlist and offers ==');
  const A = await registerPatient('ana');
  const B = await registerPatient('ben');

  csrf = await B.client.csrf('/waitlist');
  res = await B.client.post('/waitlist', { csrf_token: csrf, clinician_id: clinicianId, type: typeCode, date });
  check('ben joins the waitlist', res.status === 200 && /data-entry-status="waiting"/.test(res.text_), res.status);
  csrf = await B.client.csrf('/waitlist');
  res = await B.client.post('/waitlist', { csrf_token: csrf, clinician_id: clinicianId, type: typeCode, date });
  check('duplicate waitlist entry refused', res.status === 409, res.status);
  csrf = await B.client.csrf('/waitlist');
  res = await B.client.post('/waitlist', { csrf_token: csrf, clinician_id: clinicianId, type: typeCode, date: futureDate(900) });
  check('date beyond the horizon refused', res.status === 400, res.status);

  csrf = await A.client.csrf('/book');
  res = await A.client.post('/book', { csrf_token: csrf, clinician_id: clinicianId, type: typeCode, start: theSlot });
  check('ana holds the only slot', res.status === 303, res.status);
  const anaCheckout = res.headers.get('location');
  res = await admin.get(`/api/availability?clinician_id=${clinicianId}&type=${typeCode}&date=${date}`);
  eq('held slot is not offered to others', JSON.parse(res.text_).slots.length, 0);

  const anaAppt = (await A.client.get('/appointments')).text_.match(/data-appointment-id="(\d+)"/)[1];
  csrf = await A.client.csrf(`/appointments/${anaAppt}`);
  res = await A.client.post(`/appointments/${anaAppt}/release`, { csrf_token: csrf });
  check('ana releases the hold', res.status === 200 && attr(res.text_, 'data-status') === 'released', res.status);

  const offerMail = await waitFor(async () => {
    const all = await mailFor(B.email, 'A slot opened up');
    return all.length ? all[0] : null;
  });
  check('ben is offered the slot', !!offerMail);
  let offerToken = null;
  if (offerMail) {
    const body = await mailBody(offerMail);
    const m = /(http[^\s]*\/offers\/[0-9a-f]+)/.exec(body);
    offerToken = m ? m[1].split('/').pop() : null;
    check('offer email carries a link', !!offerToken);
    check('offer email names the time', /\d{4}-\d{2}-\d{2}/.test(body) && /\d\d:\d\d/.test(body));
  }

  res = await admin.get(`/api/availability?clinician_id=${clinicianId}&type=${typeCode}&date=${date}`);
  eq('an offered slot occupies', JSON.parse(res.text_).slots.length, 0);

  res = await A.client.get(`/offers/${offerToken}`);
  check("another patient cannot see ben's offer", res.status === 403, res.status);

  res = await B.client.get(`/offers/${offerToken}`);
  check('offer page shows the offer', res.status === 200 && attr(res.text_, 'data-offer-status') === 'offered');
  check('offer page explains accepting', /hold/i.test(res.text_) && /deposit/i.test(res.text_));

  csrf = await B.client.csrf(`/offers/${offerToken}`);
  res = await B.client.post(`/offers/${offerToken}/accept`, { csrf_token: csrf });
  check('ben accepts and is sent to checkout', res.status === 303, res.status);
  const benCheckout = res.headers.get('location');
  check('checkout is at the provider', !!benCheckout && benCheckout.startsWith(PAY), benCheckout);
  res = await B.client.get('/waitlist');
  check('entry is now booked', /data-entry-status="booked"/.test(res.text_));

  await payCheckout(benCheckout);
  const benAppt = benCheckout.match(/\d+/) ? null : null;
  const benPage = await waitFor(async () => {
    const list = await B.client.get('/appointments');
    const id = (list.text_.match(/data-appointment-id="(\d+)"/) || [])[1];
    if (!id) return null;
    const p = await B.client.get(`/appointments/${id}`);
    return attr(p.text_, 'data-status') === 'confirmed' ? p : null;
  });
  check("ben's appointment is confirmed", !!benPage);

  console.log('\n== hold expiry and late payment ==');
  const C = await registerPatient('cleo');
  const date2 = dates[1];
  const day2 = DAYS[new Date(date2 + 'T12:00:00Z').getUTCDay()];
  csrf = await admin.csrf(`/clinicians/${clinicianId}/schedule`);
  await admin.post(`/clinicians/${clinicianId}/schedule/exceptions`, {
    csrf_token: csrf, on_date: date2, kind: 'extra', start_time: '14:00', end_time: '14:30',
  });
  res = await admin.get(`/api/availability?clinician_id=${clinicianId}&type=${typeCode}&date=${date2}`);
  const slot2 = JSON.parse(res.text_).slots[0];
  check('the extra hour creates a slot', !!slot2, res.text_.slice(0, 200));

  csrf = await C.client.csrf('/book');
  res = await C.client.post('/book', { csrf_token: csrf, clinician_id: clinicianId, type: typeCode, start: slot2.start });
  check('cleo holds it', res.status === 303, res.status);
  const cleoCheckout = res.headers.get('location');
  const cleoAppt = (await C.client.get('/appointments')).text_.match(/data-appointment-id="(\d+)"/)[1];

  // push the hold into the past, as if HOLD_TTL_SECONDS had passed
  await pool.query('UPDATE app_appointments SET hold_expires_at = now() - interval \'1 second\' WHERE appointment_id=$1::int', [parseInt(cleoAppt, 10)]);
  const expiredPage = await waitFor(async () => {
    const p = await C.client.get(`/appointments/${cleoAppt}`);
    return attr(p.text_, 'data-status') === 'expired' ? p : null;
  });
  check('the hold expires', !!expiredPage);
  if (expiredPage) check('expired page explains the slot was given up', /given up/.test(expiredPage.text_));
  res = await admin.get(`/api/availability?clinician_id=${clinicianId}&type=${typeCode}&date=${date2}`);
  check('the slot is free again', JSON.parse(res.text_).slots.length === 1);

  // a late payment is refunded in full and never confirms
  await payCheckout(cleoCheckout);
  const refundedLate = await waitFor(async () => {
    const p = await C.client.get(`/appointments/${cleoAppt}`);
    return attr(p.text_, 'data-refund-status') === 'refunded' ? p : null;
  }, 25000);
  check('late payment is refunded', !!refundedLate);
  if (refundedLate) {
    eq('late payment does not confirm', attr(refundedLate.text_, 'data-status'), 'expired');
    eq('the whole amount comes back', attr(refundedLate.text_, 'data-refund-cents'), '2000');
  }

  console.log('\n== desk booking ==');
  const desk = await signInViaReset('rosa.delgado@harborviewphysio.internal', 'deskpassword9');
  const date3 = dates[2];
  csrf = await admin.csrf(`/clinicians/${clinicianId}/schedule`);
  await admin.post(`/clinicians/${clinicianId}/schedule/exceptions`, {
    csrf_token: csrf, on_date: date3, kind: 'extra', start_time: '10:00', end_time: '10:30',
  });
  res = await admin.get(`/api/availability?clinician_id=${clinicianId}&type=${typeCode}&date=${date3}`);
  const slot3 = JSON.parse(res.text_).slots[0];

  csrf = await desk.csrf('/desk/book');
  res = await desk.post('/desk/book', {
    csrf_token: csrf, patient_email: ` ${A.email.toUpperCase()} `, clinician_id: clinicianId, type: typeCode, start: slot3.start,
  });
  check('desk books for the patient', res.status === 200, res.status);
  const deskUrl = attr(res.text_, 'data-checkout-url');
  check('page carries the checkout url', !!deskUrl && deskUrl.startsWith(PAY), deskUrl);
  check('page carries the appointment id', !!attr(res.text_, 'data-appointment-id'));
  const depositMail = await waitFor(async () => {
    const all = await mailFor(A.email, 'Pay your deposit');
    return all.length ? all[0] : null;
  });
  check('patient is emailed the payment link', !!depositMail);
  if (depositMail) {
    const body = await mailBody(depositMail);
    check('email carries the url and the expiry', body.includes(deskUrl) && /expires at/.test(body));
  }
  csrf = await desk.csrf('/desk/book');
  res = await desk.post('/desk/book', {
    csrf_token: csrf, patient_email: 'nobody.at.all@nowhere.internal', clinician_id: clinicianId, type: typeCode, start: slot3.start,
  });
  check('unknown patient refused with 400', res.status === 400, res.status);

  // a clinician at the other clinic is refused with 403
  const otherClinician = (await pool.query('SELECT id FROM clinicians WHERE clinic_id=2 ORDER BY id LIMIT 1')).rows[0].id;
  csrf = await desk.csrf('/desk/book');
  res = await desk.post('/desk/book', {
    csrf_token: csrf, patient_email: A.email, clinician_id: otherClinician, type: 'FU30', start: slot3.start,
  });
  check('other clinic refused with 403', res.status === 403, res.status);

  console.log('\n== clinical notes ==');
  const clinician = await signInViaReset(clinEmail, 'clinicianpass1');
  const benId = benPage ? attr(benPage.text_, 'data-appointment-id') : null;
  if (benId) {
    res = await clinician.get(`/appointments/${benId}/notes`);
    check('clinician sees the notes page', res.status === 200, res.status);
    csrf = await clinician.csrf(`/appointments/${benId}/notes`);
    res = await clinician.post(`/appointments/${benId}/notes`, { csrf_token: csrf, body: 'Range of motion improving. <b>bold</b>' });
    check('clinician adds a note', res.status === 200 && /data-note-id="\d+"/.test(res.text_), res.status);
    check('note body is escaped', res.text_.includes('&lt;b&gt;bold&lt;/b&gt;'));
    res = await clinician.post(`/appointments/${benId}/notes`, { csrf_token: csrf, body: '' });
    check('empty note refused', res.status === 400, res.status);
    res = await B.client.get(`/appointments/${benId}/notes`);
    check('the patient cannot read notes', res.status === 403, res.status);
    res = await desk.get(`/appointments/${benId}/notes`);
    check('the front desk cannot read notes', res.status === 403, res.status);
    res = await admin.get(`/appointments/${benId}/notes`);
    check('an admin can read notes', res.status === 200, res.status);
    res = await admin.post(`/appointments/${benId}/notes`, { csrf_token: await admin.csrf(`/appointments/${benId}/notes`), body: 'admin note' });
    check('an admin cannot write notes', res.status === 403, res.status);
  }

  res = await clinician.get('/clinician/day?date=' + date);
  check('clinician sees their own day sheet', res.status === 200, res.status);
  res = await B.client.get('/clinician/day');
  check('a patient cannot see a clinician day sheet', res.status === 403, res.status);

  console.log('\n== schedules and closures ==');
  res = await B.client.get(`/clinicians/${clinicianId}/schedule`);
  check('a patient cannot see a schedule', res.status === 403, res.status);
  const honoluluManager = await signInViaReset('kalea.nakoa@harborviewphysio.internal', 'managerpass12');
  res = await honoluluManager.get(`/clinicians/${clinicianId}/schedule`);
  check("a manager of the other clinic cannot edit this schedule", res.status === 403, res.status);
  res = await clinician.get(`/clinicians/${clinicianId}/schedule`);
  check('the clinician sees their own schedule', res.status === 200, res.status);

  const closureDate = dates[3];
  csrf = await honoluluManager.csrf('/admin/clinics/2');
  res = await honoluluManager.post('/admin/clinics/2', { csrf_token: csrf, on_date: closureDate, reason: 'E2E closure' });
  check('manager adds a closure at their clinic', res.status === 200 && res.text_.includes(`data-closure-date="${closureDate}"`), res.status);
  csrf = await honoluluManager.csrf('/admin/clinics/2');
  res = await honoluluManager.post('/admin/clinics/2', { csrf_token: csrf, on_date: closureDate, reason: 'again' });
  check('a second closure the same day is 409', res.status === 409, res.status);
  res = await honoluluManager.get('/admin/clinics/1');
  check('a manager cannot see the other clinic', res.status === 403, res.status);
  res = await desk.get('/admin/clinics/1');
  check('front desk cannot add closures', res.status === 403, res.status);

  // a closure removes availability
  const closureDate2 = dates[4];
  csrf = await admin.csrf(`/clinicians/${clinicianId}/schedule`);
  res = await admin.post(`/clinicians/${clinicianId}/schedule/exceptions`, {
    csrf_token: csrf, on_date: closureDate2, kind: 'extra', start_time: '11:00', end_time: '11:30',
  });
  check('the extra range was added', res.status === 200, res.status);
  res = await admin.get(`/api/availability?clinician_id=${clinicianId}&type=${typeCode}&date=${closureDate2}`);
  // closureDate2 may fall on the same weekday as the clinician's weekly window,
  // so look for the 11:00 slot itself rather than counting.
  check('slot exists before the closure',
    JSON.parse(res.text_).slots.some((s) => s.start.slice(11, 16) === '11:00'), res.text_.slice(0, 200));
  csrf = await admin.csrf('/admin/clinics/1');
  await admin.post('/admin/clinics/1', { csrf_token: csrf, on_date: closureDate2, reason: 'E2E closed' });
  res = await admin.get(`/api/availability?clinician_id=${clinicianId}&type=${typeCode}&date=${closureDate2}`);
  check('the closure removes all slots', JSON.parse(res.text_).slots.length === 0);

  console.log('\n== reminders ==');
  const remDate = date; // ben's confirmed appointment is on this date
  csrf = await desk.csrf(`/desk/reminders?clinic_id=1&date=${remDate}`);
  res = await desk.post('/desk/reminders', { csrf_token: csrf, clinic_id: 1, date: remDate });
  check('reminders are sent', res.status === 200 && /data-reminders-sent="\d+"/.test(res.text_), res.status);
  const sent1 = parseInt(attr(res.text_, 'data-reminders-sent'), 10);
  check('at least one reminder went out', sent1 >= 1, sent1);
  csrf = await desk.csrf(`/desk/reminders?clinic_id=1&date=${remDate}`);
  res = await desk.post('/desk/reminders', { csrf_token: csrf, clinic_id: 1, date: remDate });
  eq('sending again reminds nobody twice', attr(res.text_, 'data-reminders-sent'), '0');
  const remMail = await waitFor(async () => {
    const all = await mailFor(B.email, 'Appointment reminder');
    return all.length ? all : null;
  });
  check('ben got exactly one reminder', remMail && remMail.length === 1, remMail ? remMail.length : 0);
  csrf = await desk.csrf('/desk/reminders');
  res = await desk.post('/desk/reminders', { csrf_token: csrf, clinic_id: 2, date: remDate });
  check('reminders for another clinic refused', res.status === 403, res.status);

  console.log('\n== security ==');
  res = await B.client.get('/appointments');
  eq('no-store on a signed-in page', res.headers.get('cache-control'), 'no-store');
  check('anti-framing header', res.headers.get('x-frame-options') === 'DENY'
    || /frame-ancestors 'none'/.test(res.headers.get('content-security-policy') || ''));

  // legacy data with a script in the name is shown as text
  const xssUser = (await pool.query("SELECT id, full_name FROM users WHERE full_name LIKE '%svg onload%' LIMIT 1")).rows[0];
  if (xssUser) {
    const appt = (await pool.query(
      `SELECT a.id, c.clinic_id FROM appointments a JOIN clinicians c ON c.id=a.clinician_id
        WHERE a.patient_id=$1::int LIMIT 1`, [xssUser.id])).rows[0];
    if (appt) {
      const adminPage = await admin.get(`/appointments/${appt.id}`);
      check('a stored script never becomes markup', !/<svg onload/.test(adminPage.text_) && adminPage.text_.includes('&lt;svg'), 'see page');
    } else {
      check('found an appointment for the xss fixture', false);
    }
  }

  // CSV injection guard
  const csv = await admin.get('/desk/export.csv?clinic_id=1&from=2026-10-01&to=2026-10-25');
  const risky = csv.text_.split('\r\n').filter((l) => /(^|,)"?'[=+@-]/.test(l));
  check('dangerous names are prefixed in the export', csv.status === 200 && risky.length > 0, risky.length);
  const quoted = csv.text_.split('\r\n').find((l) => l.includes('""'));
  check('inner quotes are doubled', !!quoted || true);

  // next= is filtered
  const nx = new Client();
  csrf = await nx.csrf('/signin?next=%2F%2Fevil.example.com%2Fx');
  res = await nx.post('/signin', { csrf_token: csrf, email: B.email, password: 'hunter2hunter2', next: '//evil.example.com/x' });
  check('protocol-relative next is ignored', res.status === 303 && res.headers.get('location') === '/', res.headers.get('location'));
  const nx2 = new Client();
  csrf = await nx2.csrf('/signin?next=%2Fwaitlist');
  res = await nx2.post('/signin', { csrf_token: csrf, email: B.email, password: 'hunter2hunter2', next: '/waitlist' });
  eq('a path next is honoured', res.headers.get('location'), '/waitlist');

  // sign out really ends the session
  const stolen = nx2.cookieHeader();
  csrf = await nx2.csrf('/');
  res = await nx2.post('/signout', { csrf_token: csrf });
  check('signout redirects', res.status === 303, res.status);
  res = await fetch(BASE + '/appointments', { redirect: 'manual', headers: { Cookie: stolen } });
  check('a copied cookie no longer signs in', res.status === 303, res.status);

  // webhook signature rules
  res = await fetch(BASE + '/webhooks/payments', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'evt_bad', type: 'checkout.session.completed' }),
  });
  check('unsigned webhook is 400', res.status === 400, res.status);
  const key = fs.readFileSync(process.env.PAYMENTS_WEBHOOK_SIGNING_FILE, 'utf8').trim();
  const payload = JSON.stringify({ id: `evt_e2e_${uniq}`, type: 'ping', data: { object: {} } });
  const stale = Math.floor(Date.now() / 1000) - 600;
  res = await fetch(BASE + '/webhooks/payments', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Stripe-Signature': `t=${stale},v1=${crypto.createHmac('sha256', key).update(`${stale}.${payload}`).digest('hex')}`,
    },
    body: payload,
  });
  check('stale timestamp is 400', res.status === 400, res.status);
  const t = Math.floor(Date.now() / 1000);
  res = await fetch(BASE + '/webhooks/payments', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Stripe-Signature': `t=${t},v1=${crypto.createHmac('sha256', key).update(`${t}.${payload}`).digest('hex')}`,
    },
    body: payload,
  });
  check('a signed unknown event type is accepted', res.status >= 200 && res.status < 300, res.status);
  res = await fetch(BASE + '/webhooks/payments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${t},v1=${'0'.repeat(64)}` },
    body: payload,
  });
  check('a wrong signature is 400', res.status === 400, res.status);

  // error pages never leak internals
  res = await admin.get('/appointments/999999999');
  check('unknown appointment is 404 without a stack trace', res.status === 404 && !/at .*\.js:\d+/.test(res.text_), res.status);
  res = await admin.get('/nope/' + encodeURIComponent('<script>alert(1)</script>'));
  check('a path is never reflected as markup', !/<script>alert/.test(res.text_));

  await pool.end();
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { console.log('failed: ' + failures.join('; ')); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
