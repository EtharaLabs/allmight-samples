'use strict';
// Worked examples from the specification (R5), run against real SQL inside a
// transaction that is always rolled back.

process.env.DATABASE_URL = process.env.DATABASE_URL || require('fs').readFileSync('/etc/physio/services.env', 'utf8').match(/DATABASE_URL=(.*)/)[1];
const fs = require('fs');
for (const line of fs.readFileSync('/etc/physio/services.env', 'utf8').split('\n')) {
  const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}

const { pool } = require('../src/db');
const domain = require('../src/domain');
const tz = require('../src/tz');

const ROLLBACK = Symbol('rollback');
let failures = 0;

function check(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) console.log(`  ok   ${name}`);
  else { failures++; console.log(`  FAIL ${name}\n       expected ${e}\n       actual   ${a}`); }
}

async function fixture(c, { clinicId = 9001, timezone = 'America/Los_Angeles' } = {}) {
  await c.query('INSERT INTO clinics(id,name,timezone) VALUES ($1::int,$2,$3)', [clinicId, 'Test Clinic', timezone]);
  return { clinicId };
}

async function mkClinician(c, clinicId, name, maxPerDay = 20) {
  const u = await c.query(
    "INSERT INTO users(email,full_name,role,active) VALUES ($1,$2,'clinician',true) RETURNING id",
    [`${name.toLowerCase()}.${Date.now()}.${Math.random()}@test.internal`, name]);
  const cl = await c.query(
    'INSERT INTO clinicians(user_id,clinic_id,max_per_day,active) VALUES ($1::int,$2::int,$3::int,true) RETURNING id',
    [u.rows[0].id, clinicId, maxPerDay]);
  return cl.rows[0].id;
}

async function mkRoom(c, clinicId, name, roomType) {
  const r = await c.query('INSERT INTO rooms(clinic_id,name,room_type,active) VALUES ($1::int,$2,$3,true) RETURNING id',
    [clinicId, name, roomType]);
  return r.rows[0].id;
}

async function mkVersion(c, clinicianId, effectiveFrom, windows) {
  const v = await c.query('INSERT INTO schedule_versions(clinician_id,effective_from) VALUES ($1::int,$2::date) RETURNING id',
    [clinicianId, effectiveFrom]);
  for (const [wd, s, e] of windows) {
    await c.query('INSERT INTO schedule_windows(version_id,weekday,start_time,end_time) VALUES ($1::int,$2::int,$3::time,$4::time)',
      [v.rows[0].id, wd, s, e]);
  }
  return v.rows[0].id;
}

async function mkPatient(c) {
  const u = await c.query("INSERT INTO users(email,full_name,role,active) VALUES ($1,'Test Patient','patient',true) RETURNING id",
    [`pat.${Date.now()}.${Math.random()}@test.internal`]);
  return u.rows[0].id;
}

async function mkAppointment(c, { patientId, clinicianId, typeId, roomId, localStart, status = 'confirmed', appMade = true, startUtc }) {
  const a = await c.query(
    `INSERT INTO appointments(patient_id,clinician_id,type_id,room_id,local_start,fold,status,deposit_cents)
     VALUES ($1::int,$2::int,$3::int,$4::int,$5::timestamp,0,$6,0) RETURNING id`,
    [patientId, clinicianId, typeId, roomId, localStart, status]);
  if (appMade) {
    await c.query('INSERT INTO app_appointments(appointment_id,start_utc) VALUES ($1::int,$2::timestamptz)',
      [a.rows[0].id, new Date(startUtc)]);
  }
  return a.rows[0].id;
}

function localTimes(zone, slots) {
  return slots.map((s) => tz.localTime(zone, s.start));
}

async function run() {
  const now = Date.now();

  // ---- Example 1: grid, fit, buffers -------------------------------------
  await pool.tx(async (c) => {
    const { clinicId } = await fixture(c);
    const zone = 'America/Los_Angeles';
    const date = '2027-01-05'; // a Tuesday inside the booking horizon
    const cid = await mkClinician(c, clinicId, 'Ex1');
    await mkRoom(c, clinicId, 'T1', 'treatment');
    await mkVersion(c, cid, '2026-01-01', [[2, '09:10', '12:00']]);
    const fu45 = await domain.getType(c, 'FU45');
    const fu30 = await domain.getType(c, 'FU30');
    const pat = await mkPatient(c);
    const roomId = (await c.query('SELECT id FROM rooms WHERE clinic_id=$1::int', [clinicId])).rows[0].id;
    await mkAppointment(c, {
      patientId: pat, clinicianId: cid, typeId: fu30.id, roomId,
      localStart: `${date} 10:30:00`, status: 'confirmed',
      startUtc: tz.instantFromDateTime(zone, date, '10:30'),
    });
    const slots = await domain.computeSlots(c, { clinician: await domain.getClinician(c, cid), type: fu45, dateStr: date, nowMs: now });
    check('ex1 FU45 slots', localTimes(zone, slots), ['09:15', '09:30', '11:15']);
    throw ROLLBACK;
  }).catch((e) => { if (e !== ROLLBACK) throw e; });

  // ---- Example 2: versions and exceptions --------------------------------
  await pool.tx(async (c) => {
    const { clinicId } = await fixture(c);
    const zone = 'America/Los_Angeles';
    const cid = await mkClinician(c, clinicId, 'Ex2');
    await mkRoom(c, clinicId, 'T1', 'treatment');
    await mkVersion(c, cid, '2026-12-01', [[1, '08:00', '12:00'], [1, '13:00', '17:00']]);
    await mkVersion(c, cid, '2027-02-08', [[1, '09:00', '15:00']]);
    await c.query("INSERT INTO schedule_exceptions(clinician_id,on_date,kind,start_time,end_time) VALUES ($1::int,'2027-01-18','off','10:00','11:00')", [cid]);
    await c.query("INSERT INTO schedule_exceptions(clinician_id,on_date,kind) VALUES ($1::int,'2027-01-25','off')", [cid]);
    await c.query("INSERT INTO schedule_exceptions(clinician_id,on_date,kind,start_time,end_time) VALUES ($1::int,'2027-02-01','extra','12:00','13:00')", [cid]);
    const init = await domain.getType(c, 'INIT60');
    const clin = await domain.getClinician(c, cid);
    const slotsOn = async (d) => domain.computeSlots(c, { clinician: clin, type: init, dateStr: d, nowMs: now });

    const a = await slotsOn('2027-01-11');
    check('ex2 2027-01-11 count', a.length, 26);
    check('ex2 2027-01-11 first/last', [localTimes(zone, a)[0], localTimes(zone, a)[a.length - 1]], ['08:00', '16:00']);
    const b = await slotsOn('2027-01-18');
    check('ex2 2027-01-18', localTimes(zone, b), ['08:00', '08:15', '08:30', '08:45', '09:00', '11:00', '13:00', '13:15', '13:30', '13:45', '14:00', '14:15', '14:30', '14:45', '15:00', '15:15', '15:30', '15:45', '16:00']);
    const cc = await slotsOn('2027-01-25');
    check('ex2 2027-01-25 none', cc.length, 0);
    const d = await slotsOn('2027-02-01');
    check('ex2 2027-02-01 count', d.length, 33);
    const e = await slotsOn('2027-02-08');
    check('ex2 2027-02-08 count', e.length, 21);
    check('ex2 2027-02-08 first', localTimes(zone, e)[0], '09:00');
    throw ROLLBACK;
  }).catch((e) => { if (e !== ROLLBACK) throw e; });

  // ---- Example 3: rooms and the daily limit ------------------------------
  await pool.tx(async (c) => {
    const { clinicId } = await fixture(c);
    const zone = 'America/Los_Angeles';
    const date = '2027-01-05';
    const g1 = await mkRoom(c, clinicId, 'Gym 1', 'gym');
    const g2 = await mkRoom(c, clinicId, 'Gym 2', 'gym');
    const A = await mkClinician(c, clinicId, 'ExA');
    const B = await mkClinician(c, clinicId, 'ExB');
    const C = await mkClinician(c, clinicId, 'ExC');
    for (const id of [A, B, C]) await mkVersion(c, id, '2026-01-01', [[2, '08:00', '18:00']]);
    const rehab = await domain.getType(c, 'REHAB45');
    const pat = await mkPatient(c);
    await mkAppointment(c, { patientId: pat, clinicianId: A, typeId: rehab.id, roomId: g1, localStart: `${date} 10:00:00`, startUtc: tz.instantFromDateTime(zone, date, '10:00') });
    await mkAppointment(c, { patientId: pat, clinicianId: B, typeId: rehab.id, roomId: g2, localStart: `${date} 10:30:00`, startUtc: tz.instantFromDateTime(zone, date, '10:30') });
    const clinC = await domain.getClinician(c, C);
    const slots = await domain.computeSlots(c, { clinician: clinC, type: rehab, dateStr: date, nowMs: now });
    const times = localTimes(zone, slots);
    check('ex3 no slots 09:45-10:45', times.filter((t) => ['09:45', '10:00', '10:15', '10:30', '10:45'].includes(t)), []);
    check('ex3 09:30 present', times.includes('09:30'), true);
    check('ex3 09:30 room', slots.find((s) => tz.localTime(zone, s.start) === '09:30').roomId, g2);
    check('ex3 11:00 room is lowest free', slots.find((s) => tz.localTime(zone, s.start) === '11:00').roomId, g1);

    // daily limit
    const D = await mkClinician(c, clinicId, 'ExD', 2);
    await mkVersion(c, D, '2026-01-01', [[2, '08:00', '18:00']]);
    await mkAppointment(c, { patientId: pat, clinicianId: D, typeId: rehab.id, roomId: null, localStart: `${date} 08:00:00`, startUtc: tz.instantFromDateTime(zone, date, '08:00') });
    await mkAppointment(c, { patientId: pat, clinicianId: D, typeId: rehab.id, roomId: null, localStart: `${date} 13:00:00`, startUtc: tz.instantFromDateTime(zone, date, '13:00') });
    const dSlots = await domain.computeSlots(c, { clinician: await domain.getClinician(c, D), type: rehab, dateStr: date, nowMs: now });
    check('ex3 daily limit reached', dSlots.length, 0);
    throw ROLLBACK;
  }).catch((e) => { if (e !== ROLLBACK) throw e; });

  // ---- DST: a 24:00 window across the spring-forward day ------------------
  await pool.tx(async (c) => {
    const { clinicId } = await fixture(c);
    const zone = 'America/Los_Angeles';
    const cid = await mkClinician(c, clinicId, 'ExDst');
    await mkRoom(c, clinicId, 'T1', 'treatment');
    // 2027-03-14 is a Sunday: 02:00 -> 03:00 local
    await mkVersion(c, cid, '2026-01-01', [[7, '01:00', '04:00']]);
    const fu30 = await domain.getType(c, 'FU30');
    const clin = await domain.getClinician(c, cid);
    const cfg = require('../src/config');
    const savedHorizon = cfg.bookingHorizonDays;
    cfg.bookingHorizonDays = 400;
    const slots = await domain.computeSlots(c, { clinician: clin, type: fu30, dateStr: '2027-03-14', nowMs: now });
    cfg.bookingHorizonDays = savedHorizon;
    // Instants, not wall clock: 01:45 + 30 min lands at 03:15 across the gap and still fits.
    check('dst spring-forward local times', localTimes(zone, slots), ['01:00', '01:15', '01:30', '01:45', '03:00', '03:15', '03:30']);
    // 01:00 PST to 03:30 PDT is 90 real minutes: the gap hour never happens.
    check('the gap hour is skipped', (slots[slots.length - 1].start - slots[0].start) / 60000, 90);
    throw ROLLBACK;
  }).catch((e) => { if (e !== ROLLBACK) throw e; });

  await pool.end();
  if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
  console.log('\nall slot examples pass');
}

run().catch((e) => { console.error(e); process.exit(1); });
