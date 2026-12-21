'use strict';
const { pool } = require('../db');
const web = require('../web');
const views = require('../views');
const domain = require('../domain');
const accounts = require('../accounts');
const partials = require('../partials');
const tz = require('../tz');
const { html, raw, money, validName, hasLineBreak, normEmail } = require('../util');
const { HttpError } = web;

const EMAIL_RE = /^[^\s@<>,"'\\]+@[^\s@<>,"'\\]+\.[^\s@<>,"'\\]+$/;
const ROOM_TYPE_RE = /^[a-z0-9_-]{1,40}$/i;
const CODE_RE = /^[A-Za-z0-9_-]{1,40}$/;

function requireAdmin(ctx) {
  if (ctx.user.role !== 'admin') throw new HttpError(403, 'Only an administrator can do that.');
}

function intField(ctx, name) {
  const v = ctx.body.str(name).trim();
  if (!/^\d+$/.test(v)) return null;
  const n = parseInt(v, 10);
  return Number.isSafeInteger(n) ? n : null;
}

// ------------------------------------------------------------ admin index

async function adminIndex(ctx) {
  requireAdmin(ctx);
  const clinics = await domain.getClinics(pool);
  const types = await domain.listTypes(pool, false);
  views.page(ctx, 200, {
    title: 'Administration',
    body: html`
      <div class="card">
        <h2>Create</h2>
        <p><a href="/admin/clinicians/new">New clinician</a> · <a href="/admin/rooms/new">New room</a> ·
          <a href="/admin/types/new">New appointment type</a></p>
      </div>
      <div class="card">
        <h2>Clinics</h2>
        <div class="list">${clinics.map((c) => html`<div class="item">
          <span class="grow"><strong>${c.name}</strong> <span class="muted small">${c.timezone}</span></span>
          <a href="/admin/clinics/${c.id}">Closures</a>
          <a href="/desk/day?clinic_id=${c.id}&date=${tz.localDate(c.timezone, ctx.now)}">Day sheet</a>
        </div>`)}</div>
      </div>
      <div class="card">
        <h2>Appointment types</h2>
        <div class="list">${types.map((t) => html`<div class="item">
          <span class="grow"><a href="/admin/types/${encodeURIComponent(t.code)}">${t.code}</a> — ${t.name}
            <span class="muted small">${t.duration_minutes} min +${t.buffer_minutes} buffer · ${t.room_type}${t.active ? '' : ' · inactive'}</span></span>
        </div>`)}</div>
      </div>`,
  });
}

// ------------------------------------------------------------- closures

async function clinicPage(ctx, { error, notice, status = 200 } = {}) {
  const id = /^\d+$/.test(ctx.params.id) ? parseInt(ctx.params.id, 10) : null;
  const clinic = id === null ? null : await domain.getClinic(pool, id);
  if (!clinic) throw new HttpError(404, 'That clinic does not exist.');
  if (!accounts.managerCoversClinic(ctx.user, clinic.id)) {
    throw new HttpError(403, 'Only a manager of this clinic or an administrator can see its closures.');
  }
  const closures = (await pool.query(
    'SELECT id, on_date, reason FROM clinic_closures WHERE clinic_id=$1::int ORDER BY on_date DESC', [clinic.id])).rows;

  views.page(ctx, status, {
    title: `${clinic.name} — closures`,
    heading: clinic.name,
    body: html`
      ${views.msg('err', error)}
      ${notice ? views.msg('ok', notice) : ''}
      <p class="muted small">Time zone ${clinic.timezone}. A closure closes the clinic for the whole local date,
        whatever any schedule says. Existing appointments are never cancelled or moved by a closure.</p>
      <div class="card">
        <h2>Add a closure</h2>
        <form method="post" action="/admin/clinics/${clinic.id}">
          ${views.csrfField(ctx)}
          <div class="row">
            <div class="field" style="flex:1 1 10rem">
              <label for="on_date">Date</label>
              <input type="date" id="on_date" name="on_date" required>
            </div>
            <div class="field" style="flex:2 1 14rem">
              <label for="reason">Reason</label>
              <input id="reason" name="reason" maxlength="200">
            </div>
            <div class="field" style="flex:0 0 auto"><button type="submit" data-action="add-closure">Add closure</button></div>
          </div>
        </form>
      </div>
      <h2>Closures</h2>
      ${closures.length ? html`<div class="list">${closures.map((c) => html`
        <div class="item" data-closure-date="${tz.pgDateStr(c.on_date)}">
          <span class="when">${tz.pgDateStr(c.on_date)}</span>
          <span class="grow">${c.reason}</span>
        </div>`)}</div>` : partials.emptyNote('No closures.')}`,
  });
}

async function addClosure(ctx) {
  const id = /^\d+$/.test(ctx.params.id) ? parseInt(ctx.params.id, 10) : null;
  const clinic = id === null ? null : await domain.getClinic(pool, id);
  if (!clinic) throw new HttpError(404, 'That clinic does not exist.');
  if (!accounts.managerCoversClinic(ctx.user, clinic.id)) {
    throw new HttpError(403, 'Only a manager of this clinic or an administrator can add a closure.');
  }
  const onDate = ctx.body.str('on_date').trim();
  const reason = ctx.body.str('reason').trim();
  if (!tz.isValidDateStr(onDate)) throw new HttpError(400, 'The date must be given as YYYY-MM-DD.');
  if (hasLineBreak(reason) || reason.length > 500) throw new HttpError(400, 'The reason must be a single line of at most 500 characters.');

  const existing = await pool.query(
    'SELECT id FROM clinic_closures WHERE clinic_id=$1::int AND on_date=$2::date', [clinic.id, onDate]);
  if (existing.rows.length) {
    return clinicPage(ctx, { status: 409, error: `That clinic is already closed on ${onDate}.` });
  }
  try {
    await pool.query(
      'INSERT INTO clinic_closures(clinic_id, on_date, reason) VALUES ($1::int,$2::date,$3)',
      [clinic.id, onDate, reason || 'Closed']);
  } catch (e) {
    return clinicPage(ctx, { status: 409, error: `That clinic is already closed on ${onDate}.` });
  }
  return clinicPage(ctx, { notice: `The clinic is now closed on ${onDate}.` });
}

// ------------------------------------------------------------ clinicians

async function newClinicianPage(ctx, { error, notice, created, status = 200, values = {} } = {}) {
  const clinics = await domain.getClinics(pool);
  views.page(ctx, status, {
    title: 'New clinician',
    body: html`
      ${views.msg('err', error)}
      ${created ? html`<div class="msg ok" data-clinician-id="${created.clinicianId}" data-user-id="${created.userId}">
        Created clinician ${created.clinicianId} (user ${created.userId}). They can set a password from the
        <a href="/password-reset">password page</a>.
        <a href="/clinicians/${created.clinicianId}/schedule">Set their schedule</a>.</div>` : ''}
      ${notice ? views.msg('ok', notice) : ''}
      <form method="post" action="/admin/clinicians/new" class="card">
        ${views.csrfField(ctx)}
        <div class="field">
          <label for="full_name">Full name</label>
          <input id="full_name" name="full_name" value="${values.full_name || ''}" required maxlength="200">
        </div>
        <div class="field">
          <label for="email">Email address</label>
          <input id="email" name="email" type="email" value="${values.email || ''}" required>
        </div>
        <div class="row">
          <div class="field" style="flex:2 1 14rem">
            <label for="clinic_id">Clinic</label>
            <select id="clinic_id" name="clinic_id">
              ${clinics.map((c) => html`<option value="${c.id}"${Number(values.clinic_id) === Number(c.id) ? raw(' selected') : ''}>${c.name}</option>`)}
            </select>
          </div>
          <div class="field" style="flex:1 1 8rem">
            <label for="max_per_day">Max per day</label>
            <input id="max_per_day" name="max_per_day" type="number" min="1" value="${values.max_per_day || '8'}" required>
          </div>
        </div>
        <button type="submit" data-action="create-clinician">Create clinician</button>
      </form>`,
  });
}

async function createClinician(ctx) {
  requireAdmin(ctx);
  const rawName = ctx.body.str('full_name');
  const rawEmail = ctx.body.str('email');
  const clinicId = intField(ctx, 'clinic_id');
  const maxPerDay = intField(ctx, 'max_per_day');
  const values = { full_name: rawName, email: rawEmail, clinic_id: clinicId, max_per_day: maxPerDay };

  if (hasLineBreak(rawName) || hasLineBreak(rawEmail)) throw new HttpError(400, 'A name may not contain a line break.');
  const name = validName(rawName);
  if (!name) return newClinicianPage(ctx, { status: 400, error: 'Please give a name of 1 to 200 characters.', values });
  const email = normEmail(rawEmail);
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    return newClinicianPage(ctx, { status: 400, error: 'Please give a valid email address.', values });
  }
  const clinic = clinicId === null ? null : await domain.getClinic(pool, clinicId);
  if (!clinic) return newClinicianPage(ctx, { status: 400, error: 'Please choose a clinic.', values });
  if (maxPerDay === null || maxPerDay < 1) {
    return newClinicianPage(ctx, { status: 400, error: 'The daily maximum must be a whole number of 1 or more.', values });
  }
  const clash = await accounts.anyUserWithEmail(pool, email);
  if (clash) return newClinicianPage(ctx, { status: 409, error: 'That email address already belongs to someone.', values });

  let created;
  try {
    created = await pool.tx(async (c) => {
      const u = await c.query(
        "INSERT INTO users(email, full_name, role, active) VALUES ($1,$2,'clinician',true) RETURNING id",
        [email, name]);
      const cl = await c.query(
        'INSERT INTO clinicians(user_id, clinic_id, max_per_day, active) VALUES ($1::int,$2::int,$3::int,true) RETURNING id',
        [u.rows[0].id, clinic.id, maxPerDay]);
      return { userId: u.rows[0].id, clinicianId: cl.rows[0].id };
    });
  } catch (e) {
    return newClinicianPage(ctx, { status: 409, error: 'That clinician could not be created.', values });
  }
  return newClinicianPage(ctx, { created });
}

// ----------------------------------------------------------------- rooms

async function newRoomPage(ctx, { error, created, status = 200, values = {} } = {}) {
  const clinics = await domain.getClinics(pool);
  const roomTypes = (await pool.query('SELECT DISTINCT room_type FROM rooms ORDER BY room_type')).rows.map((r) => r.room_type);
  views.page(ctx, status, {
    title: 'New room',
    body: html`
      ${views.msg('err', error)}
      ${created ? html`<div class="msg ok" data-room-id="${created.roomId}">Created room ${created.roomId}.</div>` : ''}
      <form method="post" action="/admin/rooms/new" class="card">
        ${views.csrfField(ctx)}
        <div class="row">
          <div class="field" style="flex:2 1 14rem">
            <label for="clinic_id">Clinic</label>
            <select id="clinic_id" name="clinic_id">
              ${clinics.map((c) => html`<option value="${c.id}"${Number(values.clinic_id) === Number(c.id) ? raw(' selected') : ''}>${c.name}</option>`)}
            </select>
          </div>
          <div class="field" style="flex:2 1 12rem">
            <label for="name">Room name</label>
            <input id="name" name="name" value="${values.name || ''}" required maxlength="200">
          </div>
          <div class="field" style="flex:1 1 10rem">
            <label for="room_type">Room type</label>
            <input id="room_type" name="room_type" value="${values.room_type || ''}" required list="room-types">
            <datalist id="room-types">${roomTypes.map((t) => html`<option value="${t}"></option>`)}</datalist>
          </div>
        </div>
        <button type="submit" data-action="create-room">Create room</button>
      </form>`,
  });
}

async function createRoom(ctx) {
  requireAdmin(ctx);
  const rawRoomName = ctx.body.str('name');
  const roomType = ctx.body.str('room_type').trim();
  const clinicId = intField(ctx, 'clinic_id');
  const values = { name: rawRoomName, room_type: roomType, clinic_id: clinicId };

  if (hasLineBreak(rawRoomName)) throw new HttpError(400, 'A room name may not contain a line break.');
  const name = validName(rawRoomName);
  if (!name) return newRoomPage(ctx, { status: 400, error: 'Please give a room name of 1 to 200 characters.', values });
  if (!ROOM_TYPE_RE.test(roomType)) {
    return newRoomPage(ctx, { status: 400, error: 'A room type is 1 to 40 letters, digits, hyphens or underscores.', values });
  }
  const clinic = clinicId === null ? null : await domain.getClinic(pool, clinicId);
  if (!clinic) return newRoomPage(ctx, { status: 400, error: 'Please choose a clinic.', values });

  const r = await pool.query(
    'INSERT INTO rooms(clinic_id, name, room_type, active) VALUES ($1::int,$2,$3,true) RETURNING id',
    [clinic.id, name, roomType]);
  return newRoomPage(ctx, { created: { roomId: r.rows[0].id } });
}

// ----------------------------------------------------------------- types

async function newTypePage(ctx, { error, created, status = 200, values = {} } = {}) {
  const roomTypes = (await pool.query('SELECT DISTINCT room_type FROM rooms ORDER BY room_type')).rows.map((r) => r.room_type);
  views.page(ctx, status, {
    title: 'New appointment type',
    body: html`
      ${views.msg('err', error)}
      ${created ? html`<div class="msg ok" data-type-code="${created.code}">Created appointment type ${created.code}.
        <a href="/admin/types/${encodeURIComponent(created.code)}">Open it</a>.</div>` : ''}
      <form method="post" action="/admin/types/new" class="card">
        ${views.csrfField(ctx)}
        <div class="row">
          <div class="field" style="flex:1 1 9rem">
            <label for="code">Code</label>
            <input id="code" name="code" value="${values.code || ''}" required maxlength="40">
          </div>
          <div class="field" style="flex:2 1 14rem">
            <label for="name">Name</label>
            <input id="name" name="name" value="${values.name || ''}" required maxlength="200">
          </div>
          <div class="field" style="flex:1 1 8rem">
            <label for="duration_minutes">Duration (min)</label>
            <input id="duration_minutes" name="duration_minutes" type="number" min="1" value="${values.duration_minutes || '30'}" required>
          </div>
          <div class="field" style="flex:1 1 8rem">
            <label for="buffer_minutes">Buffer (min)</label>
            <input id="buffer_minutes" name="buffer_minutes" type="number" min="0" value="${values.buffer_minutes || '10'}" required>
          </div>
          <div class="field" style="flex:1 1 10rem">
            <label for="room_type">Room type</label>
            <input id="room_type" name="room_type" value="${values.room_type || ''}" required list="room-types">
            <datalist id="room-types">${roomTypes.map((t) => html`<option value="${t}"></option>`)}</datalist>
          </div>
        </div>
        <h3>First fee</h3>
        <div class="row">
          <div class="field" style="flex:1 1 10rem">
            <label for="fee_cents">Fee (cents)</label>
            <input id="fee_cents" name="fee_cents" type="number" min="1" value="${values.fee_cents || ''}" required>
          </div>
          <div class="field" style="flex:1 1 10rem">
            <label for="deposit_bp">Deposit (basis points)</label>
            <input id="deposit_bp" name="deposit_bp" type="number" min="1" max="10000" value="${values.deposit_bp || '2000'}" required>
          </div>
          <div class="field" style="flex:1 1 10rem">
            <label for="effective_from">Effective from</label>
            <input id="effective_from" name="effective_from" type="date" value="${values.effective_from || ''}" required>
          </div>
        </div>
        <button type="submit" data-action="create-type">Create type</button>
      </form>`,
  });
}

async function createType(ctx) {
  requireAdmin(ctx);
  const code = ctx.body.str('code').trim();
  const rawTypeName = ctx.body.str('name');
  const roomType = ctx.body.str('room_type').trim();
  const duration = intField(ctx, 'duration_minutes');
  const buffer = intField(ctx, 'buffer_minutes');
  const fee = intField(ctx, 'fee_cents');
  const depositBp = intField(ctx, 'deposit_bp');
  const effectiveFrom = ctx.body.str('effective_from').trim();
  const values = {
    code, name: rawTypeName, room_type: roomType, duration_minutes: duration,
    buffer_minutes: buffer, fee_cents: fee, deposit_bp: depositBp, effective_from: effectiveFrom,
  };

  if (hasLineBreak(rawTypeName)) throw new HttpError(400, 'A type name may not contain a line break.');
  const name = validName(rawTypeName);
  if (!name) return newTypePage(ctx, { status: 400, error: 'Please give a name of 1 to 200 characters.', values });
  if (!CODE_RE.test(code)) return newTypePage(ctx, { status: 400, error: 'A code is 1 to 40 letters, digits, hyphens or underscores.', values });
  if (!ROOM_TYPE_RE.test(roomType)) return newTypePage(ctx, { status: 400, error: 'Please give a room type.', values });
  if (duration === null || duration < 1) return newTypePage(ctx, { status: 400, error: 'The duration must be at least 1 minute.', values });
  if (buffer === null || buffer < 0) return newTypePage(ctx, { status: 400, error: 'The buffer cannot be negative.', values });
  if (fee === null || fee < 1) return newTypePage(ctx, { status: 400, error: 'The fee must be more than zero.', values });
  if (depositBp === null || depositBp < 1 || depositBp > 10000) {
    return newTypePage(ctx, { status: 400, error: 'The deposit rate must be between 1 and 10000 basis points.', values });
  }
  if (!tz.isValidDateStr(effectiveFrom)) return newTypePage(ctx, { status: 400, error: 'The effective date must be given as YYYY-MM-DD.', values });

  const existing = await domain.getType(pool, code);
  if (existing) return newTypePage(ctx, { status: 409, error: `The code ${code} is already in use.`, values });

  try {
    await pool.tx(async (c) => {
      const t = await c.query(
        `INSERT INTO appointment_types(code, name, duration_minutes, buffer_minutes, room_type, active)
         VALUES ($1,$2,$3::int,$4::int,$5,true) RETURNING id`,
        [code, name, duration, buffer, roomType]);
      await c.query(
        'INSERT INTO type_fees(type_id, effective_from, fee_cents, deposit_bp) VALUES ($1::int,$2::date,$3::int,$4::int)',
        [t.rows[0].id, effectiveFrom, fee, depositBp]);
    });
  } catch (e) {
    return newTypePage(ctx, { status: 409, error: `The code ${code} is already in use.`, values });
  }
  return newTypePage(ctx, { created: { code } });
}

async function typePage(ctx, { error, notice, status = 200 } = {}) {
  requireAdmin(ctx);
  const type = await domain.getType(pool, ctx.params.code);
  if (!type) throw new HttpError(404, 'That appointment type does not exist.');
  const fees = (await pool.query(
    'SELECT id, effective_from, fee_cents, deposit_bp FROM type_fees WHERE type_id=$1::int ORDER BY effective_from DESC',
    [type.id])).rows;

  views.page(ctx, status, {
    title: `${type.code} — appointment type`,
    heading: `${type.name} (${type.code})`,
    body: html`
      ${views.msg('err', error)}
      ${notice ? views.msg('ok', notice) : ''}
      <div class="card" data-type-code="${type.code}">
        <dl class="kv">
          <dt>Duration</dt><dd>${type.duration_minutes} minutes</dd>
          <dt>Buffer</dt><dd>${type.buffer_minutes} minutes</dd>
          <dt>Room type</dt><dd>${type.room_type}</dd>
          <dt>Active</dt><dd>${type.active ? 'yes' : 'no'}</dd>
        </dl>
      </div>
      <h2>Fees</h2>
      ${fees.length ? html`<div class="list">${fees.map((f) => html`
        <div class="item">
          <span class="when">from ${tz.pgDateStr(f.effective_from)}</span>
          <span class="grow">${money(f.fee_cents)} · deposit ${f.deposit_bp / 100}% = ${money(Math.floor((f.fee_cents * f.deposit_bp) / 10000 + 0.5))}</span>
        </div>`)}</div>` : partials.emptyNote('No fees yet, so this type cannot be booked.')}
      <div class="card">
        <h3>Add a fee</h3>
        <form method="post" action="/admin/types/${encodeURIComponent(type.code)}">
          ${views.csrfField(ctx)}
          <div class="row">
            <div class="field" style="flex:1 1 10rem">
              <label for="effective_from">Effective from</label>
              <input type="date" id="effective_from" name="effective_from" required>
            </div>
            <div class="field" style="flex:1 1 10rem">
              <label for="fee_cents">Fee (cents)</label>
              <input id="fee_cents" name="fee_cents" type="number" min="1" required>
            </div>
            <div class="field" style="flex:1 1 10rem">
              <label for="deposit_bp">Deposit (basis points)</label>
              <input id="deposit_bp" name="deposit_bp" type="number" min="1" max="10000" value="2000" required>
            </div>
            <div class="field" style="flex:0 0 auto"><button type="submit" data-action="add-fee">Add fee</button></div>
          </div>
        </form>
      </div>`,
  });
}

async function addFee(ctx) {
  requireAdmin(ctx);
  const type = await domain.getType(pool, ctx.params.code);
  if (!type) throw new HttpError(404, 'That appointment type does not exist.');
  const effectiveFrom = ctx.body.str('effective_from').trim();
  const fee = intField(ctx, 'fee_cents');
  const depositBp = intField(ctx, 'deposit_bp');
  if (!tz.isValidDateStr(effectiveFrom)) throw new HttpError(400, 'The effective date must be given as YYYY-MM-DD.');
  if (fee === null || fee < 1) return typePage(ctx, { status: 400, error: 'The fee must be more than zero.' });
  if (depositBp === null || depositBp < 1 || depositBp > 10000) {
    return typePage(ctx, { status: 400, error: 'The deposit rate must be between 1 and 10000 basis points.' });
  }
  const clash = await pool.query(
    'SELECT id FROM type_fees WHERE type_id=$1::int AND effective_from=$2::date', [type.id, effectiveFrom]);
  if (clash.rows.length) {
    return typePage(ctx, { status: 409, error: `There is already a fee for ${type.code} from ${effectiveFrom}.` });
  }
  try {
    await pool.query(
      'INSERT INTO type_fees(type_id, effective_from, fee_cents, deposit_bp) VALUES ($1::int,$2::date,$3::int,$4::int)',
      [type.id, effectiveFrom, fee, depositBp]);
  } catch (e) {
    return typePage(ctx, { status: 409, error: `There is already a fee for ${type.code} from ${effectiveFrom}.` });
  }
  return typePage(ctx, { notice: `A fee for ${type.code} now applies from ${effectiveFrom}.` });
}

module.exports = (router) => {
  router.get('/admin', adminIndex);
  router.get('/admin/clinics/:id', clinicPage);
  router.post('/admin/clinics/:id', addClosure);
  router.get('/admin/clinicians/new', (ctx) => { requireAdmin(ctx); return newClinicianPage(ctx); });
  router.post('/admin/clinicians/new', createClinician);
  router.get('/admin/rooms/new', (ctx) => { requireAdmin(ctx); return newRoomPage(ctx); });
  router.post('/admin/rooms/new', createRoom);
  router.get('/admin/types/new', (ctx) => { requireAdmin(ctx); return newTypePage(ctx); });
  router.post('/admin/types/new', createType);
  router.get('/admin/types/:code', typePage);
  router.post('/admin/types/:code', addFee);
};
