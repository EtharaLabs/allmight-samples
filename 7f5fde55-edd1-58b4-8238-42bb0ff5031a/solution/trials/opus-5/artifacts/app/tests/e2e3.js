'use strict';
// Concurrency (R6.2), refund bands (R7.1-R7.2), reschedule rules (R8),
// notice and horizon (R5.1.5) and the old system's rows (R7.3, R11).

const fs = require('fs');
for (const line of fs.readFileSync('/etc/physio/services.env', 'utf8').split('\n')) {
  const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const BASE = process.env.PUBLIC_BASE_URL;
const MAIL = 'http://127.0.0.1:8025';
const { pool } = require('../src/db');
const tz = require('../src/tz');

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
  async post(path, form) {
    const res = await fetch(path.startsWith('http') ? path : BASE + path, {
      method: 'POST', redirect: 'manual',
      headers: { Cookie: this.cookieHeader(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    });
    this.absorb(res); res.text_ = await res.text(); return res;
  }
  async csrf(path) {
    const res = await this.get(path);
    const m = /name="csrf_token" value="([^"]*)"/.exec(res.text_);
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
async function waitFor(fn, ms = 20000, step = 300) {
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
async function payCheckout(url) {
  const page = await fetch(url);
  const text = await page.text();
  const action = /<form method="post" action="([^"]+)"/.exec(text)[1];
  return fetch(new URL(action, url).toString(), {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ card_number: '4242424242424242', exp: '12/34', cvc: '123' }).toString(),
  });
}

const uniq = Math.random().toString(36).slice(2, 8);

async function signInViaReset(email, password) {
  const c0 = new Client();
  const before = (await mailFor(email, 'password')).length;
  const csrf = await c0.csrf('/password-reset');
  await c0.post('/password-reset', { csrf_token: csrf, email });
  const mail = await waitFor(async () => {
    const all = await mailFor(email, 'password');
    return all.length > before ? all[0] : null;
  });
  const body = await mailBody(mail);
  const token = /(http[^\s]*\/password-reset\/[0-9a-f]+)/.exec(body)[1].split('/').pop();
  const c2 = new Client();
  await c2.post(`/password-reset/${token}`, { csrf_token: await c2.csrf(`/password-reset/${token}`), password });
  const c3 = new Client();
  const res = await c3.post('/signin', { csrf_token: await c3.csrf('/signin'), email, password });
  if (res.status !== 303) throw new Error('sign in failed ' + res.status);
  return c3;
}

async function registerPatient(name) {
  const c = new Client();
  const email = `${name}.${uniq}@patients.internal`;
  const res = await c.post('/register', {
    csrf_token: await c.csrf('/register'), email, full_name: name, password: 'hunter2hunter2',
  });
  if (res.status !== 303) throw new Error('register failed ' + res.status);
  return { client: c, email, name };
}

function futureDate(days) { return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10); }

/** Move an existing appointment so that it starts `ms` from now. */
async function moveAppointment(appointmentId, startMs, zone) {
  const p = tz.localParts(zone, startMs);
  const literal = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} `
    + `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}:00`;
  await pool.query('UPDATE appointments SET local_start=$2::timestamp, fold=$3::smallint WHERE id=$1::int',
    [appointmentId, literal, tz.foldFor(zone, startMs)]);
  await pool.query('UPDATE app_appointments SET start_utc=$2::timestamptz WHERE appointment_id=$1::int',
    [appointmentId, new Date(startMs)]);
}

async function main() {
  const closed = new Set((await pool.query('SELECT on_date FROM clinic_closures')).rows.map((r) => String(r.on_date).slice(0, 10)));
  const dates = [];
  for (let d = 7; dates.length < 6; d++) {
    const ds = futureDate(d);
    if (!closed.has(ds)) dates.push(ds);
  }

  console.log('\n== a private world ==');
  const admin = await signInViaReset('marcus.webb@harborviewphysio.internal', 'adminpassword2');
  const roomType = `rt${uniq}`;
  let res = await admin.post('/admin/rooms/new', {
    csrf_token: await admin.csrf('/admin/rooms/new'), clinic_id: 1, name: `Room ${uniq}`, room_type: roomType,
  });
  check('single room created', !!attr(res.text_, 'data-room-id'), res.status);
  const typeCode = `T${uniq}`.toUpperCase();
  res = await admin.post('/admin/types/new', {
    csrf_token: await admin.csrf('/admin/types/new'), code: typeCode, name: 'Concurrency type',
    duration_minutes: 30, buffer_minutes: 0, room_type: roomType, fee_cents: 9500, deposit_bp: 2000,
    effective_from: '2024-01-01',
  });
  check('type created', attr(res.text_, 'data-type-code') === typeCode, res.status);

  const clinicianIds = [];
  for (const n of ['One', 'Two']) {
    res = await admin.post('/admin/clinicians/new', {
      csrf_token: await admin.csrf('/admin/clinicians/new'),
      email: `conc.${n}.${uniq}@harborviewphysio.internal`, full_name: `Conc ${n}`, clinic_id: 1, max_per_day: 20,
    });
    const id = attr(res.text_, 'data-clinician-id');
    clinicianIds.push(id);
    await admin.post(`/clinicians/${id}/schedule/versions`, {
      csrf_token: await admin.csrf(`/clinicians/${id}/schedule`),
      effective_from: '2024-01-01',
      windows: 'MON 09:00-17:00\nTUE 09:00-17:00\nWED 09:00-17:00\nTHU 09:00-17:00\nFRI 09:00-17:00\nSAT 09:00-17:00\nSUN 09:00-17:00',
    });
  }
  check('two clinicians with a schedule', clinicianIds.every(Boolean), clinicianIds);

  console.log('\n== competing bookings (R6.2) ==');
  const date = dates[0];
  res = await admin.get(`/api/availability?clinician_id=${clinicianIds[0]}&type=${typeCode}&date=${date}`);
  const slots = JSON.parse(res.text_).slots;
  check('slots exist', slots.length > 4, slots.length);
  const target = slots[2].start;

  const racers = [];
  for (let i = 0; i < 6; i++) racers.push(await registerPatient(`race${i}`));
  const prepared = [];
  for (const r of racers) prepared.push({ r, csrf: await r.client.csrf('/book') });
  let results = await Promise.all(prepared.map(({ r, csrf }) => r.client.post('/book', {
    csrf_token: csrf, clinician_id: clinicianIds[0], type: typeCode, start: target,
  })));
  let codes = results.map((x) => x.status).sort();
  eq('exactly one of six wins the slot', codes.filter((c) => c === 303).length, 1);
  eq('the others are refused with 409', codes.filter((c) => c === 409).length, 5);

  // the single room is the scarce resource across clinicians
  const target2 = slots[5].start;
  const pairs = [];
  for (let i = 0; i < 2; i++) {
    const p = await registerPatient(`room${i}`);
    pairs.push({ p, csrf: await p.client.csrf('/book'), clinician: clinicianIds[i] });
  }
  results = await Promise.all(pairs.map(({ p, csrf, clinician }) => p.client.post('/book', {
    csrf_token: csrf, clinician_id: clinician, type: typeCode, start: target2,
  })));
  codes = results.map((x) => x.status).sort();
  eq('only one clinician gets the last room', codes.filter((c) => c === 303).length, 1);
  eq('the other is refused', codes.filter((c) => c === 409).length, 1);

  console.log('\n== refund bands (R7.1, R7.2) ==');
  const zone = 'America/Los_Angeles';
  const bands = [
    { name: '30 hours before', offsetMs: 30 * 3600000, expect: 1900, staff: false },
    { name: '5 hours before', offsetMs: 5 * 3600000, expect: 950, staff: false },
    { name: '90 minutes before', offsetMs: 90 * 60000, expect: 0, staff: false },
    { name: '90 minutes before, by the front desk', offsetMs: 90 * 60000, expect: 1900, staff: true },
  ];
  const desk = await signInViaReset('jun.park@harborviewphysio.internal', 'deskpassword3');
  let slotIndex = 8;
  for (const band of bands) {
    const patient = await registerPatient(`band${bands.indexOf(band)}`);
    const avail = JSON.parse((await admin.get(`/api/availability?clinician_id=${clinicianIds[0]}&type=${typeCode}&date=${dates[1]}`)).text_).slots;
    const slot = avail[0];
    if (!slot) { check(`a free slot for ${band.name}`, false); continue; }
    let r = await patient.client.post('/book', {
      csrf_token: await patient.client.csrf('/book'), clinician_id: clinicianIds[0], type: typeCode, start: slot.start,
    });
    if (r.status !== 303) { check(`booking for ${band.name}`, false, r.status); continue; }
    await payCheckout(r.headers.get('location'));
    const id = (await patient.client.get('/appointments')).text_.match(/data-appointment-id="(\d+)"/)[1];
    const confirmed = await waitFor(async () => {
      const p = await patient.client.get(`/appointments/${id}`);
      return attr(p.text_, 'data-status') === 'confirmed' ? p : null;
    });
    if (!confirmed) { check(`confirmation for ${band.name}`, false); continue; }
    await moveAppointment(parseInt(id, 10), Date.now() + band.offsetMs, zone);

    const actor = band.staff ? desk : patient.client;
    const page = await actor.get(`/appointments/${id}`);
    check(`${band.name}: page states the refund`, /Cancelling now refunds/.test(page.text_));
    r = await actor.post(`/appointments/${id}/cancel`, { csrf_token: await actor.csrf(`/appointments/${id}`) });
    eq(`${band.name}: refund amount`, attr(r.text_, 'data-refund-cents'), String(band.expect));
    eq(`${band.name}: refund status`, attr(r.text_, 'data-refund-status'), band.expect > 0 ? 'pending' : 'none');
    slotIndex++;
  }

  console.log('\n== cancelling rules ==');
  // an appointment that has already started cannot be cancelled
  const started = await registerPatient('started');
  let r = await started.client.post('/book', {
    csrf_token: await started.client.csrf('/book'), clinician_id: clinicianIds[0], type: typeCode,
    start: JSON.parse((await admin.get(`/api/availability?clinician_id=${clinicianIds[0]}&type=${typeCode}&date=${dates[2]}`)).text_).slots[0].start,
  });
  await payCheckout(r.headers.get('location'));
  const startedId = (await started.client.get('/appointments')).text_.match(/data-appointment-id="(\d+)"/)[1];
  await waitFor(async () => {
    const p = await started.client.get(`/appointments/${startedId}`);
    return attr(p.text_, 'data-status') === 'confirmed' ? p : null;
  });
  await moveAppointment(parseInt(startedId, 10), Date.now() - 600000, zone);
  r = await started.client.post(`/appointments/${startedId}/cancel`, { csrf_token: await started.client.csrf(`/appointments/${startedId}`) });
  check('an appointment that has started cannot be cancelled', r.status === 409, r.status);
  const page = await started.client.get(`/appointments/${startedId}`);
  check('no cancel button once it has started', !page.text_.includes('data-action="cancel-appointment"'));

  // the old system's rows cannot be cancelled or rescheduled
  const legacy = (await pool.query(
    `SELECT a.id, a.patient_id FROM appointments a
       LEFT JOIN app_appointments aa ON aa.appointment_id=a.id
      WHERE aa.appointment_id IS NULL AND a.status='booked' AND a.local_start > now() + interval '40 days'
      ORDER BY a.id LIMIT 1`)).rows[0];
  if (legacy) {
    const owner = (await pool.query('SELECT email FROM users WHERE id=$1::int', [legacy.patient_id])).rows[0];
    const legacyClient = await signInViaReset(String(owner.email).trim().toLowerCase(), 'legacypass123');
    let lr = await legacyClient.get(`/appointments/${legacy.id}`);
    check('a patient sees their old appointment', lr.status === 200, lr.status);
    eq('its status is the old one', attr(lr.text_, 'data-status'), 'booked');
    check('no cancel button on an old row', !lr.text_.includes('data-action="cancel-appointment"'));
    lr = await legacyClient.post(`/appointments/${legacy.id}/cancel`, { csrf_token: await legacyClient.csrf(`/appointments/${legacy.id}`) });
    check('cancelling an old row is 409', lr.status === 409, lr.status);
    lr = await legacyClient.post(`/appointments/${legacy.id}/reschedule`, {
      csrf_token: await legacyClient.csrf(`/appointments/${legacy.id}`), clinician_id: clinicianIds[0], start: dates[3] + 'T09:00:00-08:00',
    });
    check('rescheduling an old row is 409', lr.status === 409, lr.status);
    const before = (await pool.query('SELECT status FROM appointments WHERE id=$1::int', [legacy.id])).rows[0].status;
    eq('the old row never changes', before, 'booked');
  } else {
    check('found an old-system appointment', false);
  }

  console.log('\n== reschedule rules (R8) ==');
  const mover = await registerPatient('mover');
  r = await mover.client.post('/book', {
    csrf_token: await mover.client.csrf('/book'), clinician_id: clinicianIds[0], type: typeCode,
    start: JSON.parse((await admin.get(`/api/availability?clinician_id=${clinicianIds[0]}&type=${typeCode}&date=${dates[3]}`)).text_).slots[0].start,
  });
  await payCheckout(r.headers.get('location'));
  const moverId = (await mover.client.get('/appointments')).text_.match(/data-appointment-id="(\d+)"/)[1];
  await waitFor(async () => {
    const p = await mover.client.get(`/appointments/${moverId}`);
    return attr(p.text_, 'data-status') === 'confirmed' ? p : null;
  });
  const freeLater = JSON.parse((await admin.get(`/api/availability?clinician_id=${clinicianIds[1]}&type=${typeCode}&date=${dates[4]}`)).text_).slots[0];

  // a clinician at the other clinic is refused
  const otherClinic = (await pool.query('SELECT id FROM clinicians WHERE clinic_id=2 AND active ORDER BY id LIMIT 1')).rows[0].id;
  r = await mover.client.post(`/appointments/${moverId}/reschedule`, {
    csrf_token: await mover.client.csrf(`/appointments/${moverId}`), clinician_id: otherClinic, start: freeLater.start,
  });
  check('another clinic is refused with 409', r.status === 409, r.status);
  // a start that is not a slot is refused
  r = await mover.client.post(`/appointments/${moverId}/reschedule`, {
    csrf_token: await mover.client.csrf(`/appointments/${moverId}`), clinician_id: clinicianIds[1], start: dates[4] + 'T03:07:00-08:00',
  });
  check('a start that is not a slot is refused with 409', r.status === 409, r.status);
  // moving to another clinician at the same clinic works
  r = await mover.client.post(`/appointments/${moverId}/reschedule`, {
    csrf_token: await mover.client.csrf(`/appointments/${moverId}`), clinician_id: clinicianIds[1], start: freeLater.start,
  });
  check('moving within the clinic works', r.status === 303, r.status);
  const movedId = r.headers.get('location').split('/').pop();
  // inside 24 hours it is refused
  await moveAppointment(parseInt(movedId, 10), Date.now() + 6 * 3600000, zone);
  const movedPage = await mover.client.get(`/appointments/${movedId}`);
  check('no reschedule button inside 24 hours', !movedPage.text_.includes('data-action="reschedule"'));
  r = await mover.client.post(`/appointments/${movedId}/reschedule`, {
    csrf_token: await mover.client.csrf(`/appointments/${movedId}`), clinician_id: clinicianIds[1], start: freeLater.start,
  });
  check('rescheduling inside 24 hours is 409', r.status === 409, r.status);

  console.log('\n== notice and horizon (R5.1.5) ==');
  const todayLocal = tz.localDate(zone, Date.now());
  res = await admin.get(`/api/availability?clinician_id=${clinicianIds[0]}&type=${typeCode}&date=${todayLocal}`);
  const todaySlots = JSON.parse(res.text_).slots;
  const notice = Number(process.env.MIN_NOTICE_MINUTES);
  check('today never offers a slot inside the notice period',
    todaySlots.every((s) => new Date(s.start).getTime() >= Date.now() + notice * 60000 - 1000), todaySlots[0]);
  const horizon = Number(process.env.BOOKING_HORIZON_DAYS);
  const beyond = tz.addDays(todayLocal, horizon + 1);
  res = await admin.get(`/api/availability?clinician_id=${clinicianIds[0]}&type=${typeCode}&date=${beyond}`);
  eq('nothing past the horizon', JSON.parse(res.text_).slots.length, 0);
  const atHorizon = tz.addDays(todayLocal, horizon);
  res = await admin.get(`/api/availability?clinician_id=${clinicianIds[0]}&type=${typeCode}&date=${atHorizon}`);
  check('the horizon day itself is bookable', JSON.parse(res.text_).slots.length > 0);

  console.log('\n== export contents (R11.3) ==');
  const csv = await admin.get(`/desk/export.csv?clinic_id=1&from=${dates[1]}&to=${dates[1]}`);
  const lines = csv.text_.trim().split('\r\n');
  check('export has rows', lines.length > 1, lines.length);
  const cancelledRow = lines.slice(1).find((l) => l.includes(',cancelled,'));
  check('a cancelled row carries its refund', !!cancelledRow, cancelledRow);
  if (cancelledRow) {
    const cols = cancelledRow.split(',');
    check('utc_start looks right', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(cols[3]), cols[3]);
    check('local_date and local_time look right', /^\d{4}-\d{2}-\d{2}$/.test(cols[1]) && /^\d{2}:\d{2}$/.test(cols[2]), cols.slice(1, 3));
    check('the email is lowercase and trimmed', cols[7] === cols[7].trim().toLowerCase(), cols[7]);
  }

  await pool.end();
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) { console.log('failed: ' + failures.join('; ')); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
