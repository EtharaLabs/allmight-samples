'use strict';
const { pool } = require('../db');
const web = require('../web');
const views = require('../views');
const accounts = require('../accounts');
const domain = require('../domain');
const booking = require('../booking');
const notify = require('../notify');
const partials = require('../partials');
const tz = require('../tz');
const config = require('../config');
const {
  html, validName, hasLineBreak, safeNextPath, hashPassword, verifyPassword,
  randomToken, sha256hex, normEmail,
} = require('../util');
const { HttpError } = web;

const EMAIL_RE = /^[^\s@<>,"'\\]+@[^\s@<>,"'\\]+\.[^\s@<>,"'\\]+$/;

function validEmail(v) {
  if (typeof v !== 'string') return null;
  const e = normEmail(v);
  if (!e || e.length > 254 || !EMAIL_RE.test(e)) return null;
  return e;
}

function homePath() { return '/'; }

// ------------------------------------------------------------------ home

async function home(ctx) {
  const user = ctx.user;
  const role = user.role;
  let body;

  if (role === 'patient') {
    const rows = (await pool.query(
      `${booking.APPT_SELECT} WHERE a.patient_id = $1::int ORDER BY a.local_start DESC LIMIT 200`,
      [user.id])).rows.map((r) => booking.decorate(r, ctx.now));
    const upcoming = rows
      .filter((r) => r.startMs >= ctx.now && ['confirmed', 'held', 'booked'].includes(r.effectiveStatus))
      .sort((a, b) => a.startMs - b.startMs).slice(0, 5);
    const clinicians = await domain.listClinicians(pool, null);
    const types = await domain.listTypes(pool, true);
    const clinics = await domain.getClinics(pool);
    const defaultZone = clinics.length ? clinics[0].timezone : 'UTC';
    body = html`
      <p class="muted">Book a physiotherapy appointment, manage the ones you have, and join the waitlist when a day is full.</p>
      <h2>Next appointments</h2>
      ${upcoming.length
        ? html`<div class="list">${upcoming.map((a) => partials.appointmentItem(a, { showClinician: true }))}</div>`
        : partials.emptyNote('You have no upcoming appointments.')}
      <p><a href="/appointments">All my appointments</a></p>
      <h2>Find a time</h2>
      ${partials.searchForm(ctx, {
        clinicians: clinicians.filter((c) => c.active), types, date: tz.localDate(defaultZone, ctx.now),
      })}`;
  } else if (role === 'clinician') {
    const c = ctx.clinician;
    const today = c ? tz.localDate((await domain.getClinician(pool, c.id)).timezone, ctx.now) : '';
    body = html`
      <div class="card">
        <h2>Your day</h2>
        <p><a href="/clinician/day?date=${today}">Today's day sheet (${today})</a></p>
        ${c ? html`<p><a href="/clinicians/${c.id}/schedule">Your working schedule</a></p>` : ''}
      </div>`;
  } else if (accounts.isStaff(user)) {
    const clinics = await domain.getClinics(pool);
    const mine = user.role === 'admin' ? clinics : clinics.filter((cl) => Number(cl.id) === Number(user.clinic_id));
    body = html`
      <div class="card">
        <h2>Front desk</h2>
        <div class="list">
          ${mine.map((cl) => html`<div class="item">
            <span class="grow"><strong>${cl.name}</strong></span>
            <a href="/desk/day?clinic_id=${cl.id}&date=${tz.localDate(cl.timezone, ctx.now)}">Day sheet</a>
            <a href="/desk/reminders?clinic_id=${cl.id}&date=${tz.localDate(cl.timezone, ctx.now)}">Reminders</a>
            <a href="/desk/export.csv?clinic_id=${cl.id}&from=${tz.localDate(cl.timezone, ctx.now)}&to=${tz.localDate(cl.timezone, ctx.now)}">Export today</a>
            ${accounts.managerCoversClinic(user, cl.id) ? html`<a href="/admin/clinics/${cl.id}">Closures</a>` : ''}
          </div>`)}
        </div>
        <p><a href="/desk/book">Book for a patient</a></p>
        ${user.role === 'admin' ? html`<p><a href="/admin">Administration</a></p>` : ''}
      </div>`;
  } else {
    body = html`<p>Welcome.</p>`;
  }

  views.page(ctx, 200, { title: 'Harborview Physio', heading: `Hello, ${user.full_name}`, body });
}

// -------------------------------------------------------------- register

function registerForm(ctx, { error, values = {} } = {}) {
  return html`
    ${views.msg('err', error)}
    <form method="post" action="/register" class="card">
      ${views.csrfField(ctx)}
      <div class="field">
        <label for="full_name">Full name</label>
        <input id="full_name" name="full_name" value="${values.full_name || ''}" required maxlength="200">
      </div>
      <div class="field">
        <label for="email">Email address</label>
        <input id="email" name="email" type="email" value="${values.email || ''}" required>
      </div>
      <div class="field">
        <label for="password">Password (at least 10 characters)</label>
        <input id="password" name="password" type="password" required minlength="10" autocomplete="new-password">
      </div>
      <button type="submit" data-action="register">Create account</button>
    </form>
    <p class="small">Already have an account? <a href="/signin">Sign in</a>. Staff and existing patients can
      <a href="/password-reset">set a password</a>.</p>`;
}

async function registerGet(ctx) {
  if (ctx.user) return ctx.redirect(303, homePath());
  views.page(ctx, 200, { title: 'Create an account', body: registerForm(ctx) });
}

async function registerPost(ctx) {
  const rawName = ctx.body.str('full_name');
  const rawEmail = ctx.body.str('email');
  const password = ctx.body.str('password');
  const values = { full_name: rawName, email: rawEmail };

  if (hasLineBreak(rawName) || hasLineBreak(rawEmail)) {
    throw new HttpError(400, 'A name may not contain a line break.');
  }
  const name = validName(rawName);
  if (!name) {
    return views.page(ctx, 400, { title: 'Create an account', body: registerForm(ctx, { error: 'Please give a name of 1 to 200 characters.', values }) });
  }
  const email = validEmail(rawEmail);
  if (!email) {
    return views.page(ctx, 400, { title: 'Create an account', body: registerForm(ctx, { error: 'Please give a valid email address.', values }) });
  }
  if (typeof password !== 'string' || password.length < 10) {
    return views.page(ctx, 400, { title: 'Create an account', body: registerForm(ctx, { error: 'The password must be at least 10 characters.', values }) });
  }
  const existing = await accounts.anyUserWithEmail(pool, email);
  if (existing) {
    return views.page(ctx, 409, {
      title: 'Create an account',
      body: registerForm(ctx, { error: 'That email address already has an account. Try signing in, or set a password instead.', values }),
    });
  }

  let userId;
  try {
    const r = await pool.query(
      "INSERT INTO users(email, full_name, role, active) VALUES ($1,$2,'patient',true) RETURNING id",
      [email, name]);
    userId = r.rows[0].id;
  } catch (e) {
    return views.page(ctx, 409, {
      title: 'Create an account',
      body: registerForm(ctx, { error: 'That email address already has an account.', values }),
    });
  }
  await pool.query('INSERT INTO app_passwords(user_id, password_hash) VALUES ($1::int,$2)', [userId, hashPassword(password)]);
  await web.startSession(ctx, userId);
  ctx.redirect(303, homePath());
}

// ---------------------------------------------------------------- signin

function signinForm(ctx, { error, email = '', next = '' } = {}) {
  return html`
    ${views.msg('err', error)}
    <form method="post" action="/signin" class="card">
      ${views.csrfField(ctx)}
      <input type="hidden" name="next" value="${next}">
      <div class="field">
        <label for="email">Email address</label>
        <input id="email" name="email" type="email" value="${email}" required autocomplete="username">
      </div>
      <div class="field">
        <label for="password">Password</label>
        <input id="password" name="password" type="password" required autocomplete="current-password">
      </div>
      <button type="submit" data-action="signin">Sign in</button>
    </form>
    <p class="small"><a href="/password-reset">Set or reset your password</a> &middot;
      <a href="/register">Create a patient account</a></p>`;
}

async function signinGet(ctx) {
  const next = ctx.query.str('next');
  if (ctx.user) return ctx.redirect(303, safeNextPath(next) || homePath());
  views.page(ctx, 200, { title: 'Sign in', body: signinForm(ctx, { next }) });
}

async function signinPost(ctx) {
  const email = normEmail(ctx.body.str('email'));
  const password = ctx.body.str('password');
  const next = ctx.body.str('next');
  const deny = () => views.page(ctx, 400, {
    title: 'Sign in',
    body: signinForm(ctx, { error: 'We could not sign you in with that email address and password.', email: ctx.body.str('email'), next }),
  });

  const account = await accounts.accountForEmail(pool, email);
  if (!account) return deny();
  const r = await pool.query('SELECT password_hash FROM app_passwords WHERE user_id=$1::int', [account.id]);
  if (!r.rows.length) return deny();
  if (!verifyPassword(password, r.rows[0].password_hash)) return deny();

  // R2.4: always a brand-new identifier; the old one never becomes signed in.
  const old = ctx.cookies[web.SESSION_COOKIE];
  if (old) await pool.query('DELETE FROM app_sessions WHERE id_hash=$1', [sha256hex(old)]);
  await web.startSession(ctx, account.id);
  ctx.redirect(303, safeNextPath(next) || homePath());
}

async function signout(ctx) {
  await web.endSession(ctx);
  ctx.redirect(303, '/signin');
}

// -------------------------------------------------------- password reset

const RESET_SAME_MESSAGE = 'If that address has an account, we have sent it a link to set a password. Please check your email.';

function resetRequestForm(ctx, { notice } = {}) {
  return html`
    ${notice ? views.msg('ok', notice) : ''}
    <form method="post" action="/password-reset" class="card">
      ${views.csrfField(ctx)}
      <div class="field">
        <label for="email">Email address</label>
        <input id="email" name="email" type="email" required>
      </div>
      <button type="submit" data-action="request-reset">Send me a link</button>
    </form>
    <p class="small">Staff and patients from the old booking system use this to choose a password for the first time.</p>`;
}

async function resetRequestGet(ctx) {
  views.page(ctx, 200, { title: 'Set or reset your password', body: resetRequestForm(ctx) });
}

async function resetRequestPost(ctx) {
  const email = normEmail(ctx.body.str('email'));
  const account = email ? await accounts.accountForEmail(pool, email) : null;
  if (account) {
    const token = randomToken(32);
    const tokenHash = sha256hex(token);
    const expires = new Date(Date.now() + config.resetTtl * 1000);
    await pool.tx(async (c) => {
      await c.query(
        'UPDATE app_reset_tokens SET superseded = true WHERE user_id=$1::int AND used_at IS NULL AND superseded = false',
        [account.id]);
      await c.query(
        'INSERT INTO app_reset_tokens(token_hash, user_id, expires_at) VALUES ($1,$2::int,$3::timestamptz)',
        [tokenHash, account.id, expires]);
      await notify.passwordReset(c, { user: account, token, tokenHash, expiresAtMs: expires.getTime() });
    });
  }
  views.page(ctx, 200, { title: 'Set or reset your password', body: resetRequestForm(ctx, { notice: RESET_SAME_MESSAGE }) });
}

async function findResetToken(token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{16,128}$/.test(token)) return null;
  const r = await pool.query(
    `SELECT t.token_hash, t.user_id, t.expires_at, t.used_at, t.superseded,
            u.full_name, u.email, u.active
       FROM app_reset_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1`,
    [sha256hex(token)]);
  return r.rows[0] || null;
}

function tokenUsable(row) {
  return row && !row.used_at && !row.superseded && row.expires_at.getTime() > Date.now() && row.active;
}

function setPasswordForm(ctx, token, error) {
  return html`
    ${views.msg('err', error)}
    <form method="post" action="/password-reset/${token}" class="card">
      ${views.csrfField(ctx)}
      <div class="field">
        <label for="password">New password (at least 10 characters)</label>
        <input id="password" name="password" type="password" required minlength="10" autocomplete="new-password">
      </div>
      <button type="submit" data-action="set-password">Set password</button>
    </form>`;
}

const DEAD_LINK = 'This link is no longer valid. Please ask for a new one.';

async function resetTokenGet(ctx) {
  const token = ctx.params.token;
  const row = await findResetToken(token);
  if (!row) throw new HttpError(404, 'That link does not exist.');
  if (!tokenUsable(row)) {
    return views.page(ctx, 200, {
      title: 'Set your password',
      body: html`${views.msg('err', DEAD_LINK)}<p><a href="/password-reset">Ask for a new link</a></p>`,
    });
  }
  views.page(ctx, 200, { title: 'Set your password', body: setPasswordForm(ctx, encodeURIComponent(token)) });
}

async function resetTokenPost(ctx) {
  const token = ctx.params.token;
  const row = await findResetToken(token);
  if (!row) throw new HttpError(404, 'That link does not exist.');
  if (!tokenUsable(row)) {
    return views.page(ctx, 400, {
      title: 'Set your password',
      body: html`${views.msg('err', DEAD_LINK)}<p><a href="/password-reset">Ask for a new link</a></p>`,
    });
  }
  const password = ctx.body.str('password');
  if (typeof password !== 'string' || password.length < 10) {
    return views.page(ctx, 400, {
      title: 'Set your password',
      body: setPasswordForm(ctx, encodeURIComponent(token), 'The password must be at least 10 characters.'),
    });
  }
  const hash = hashPassword(password);
  const applied = await pool.tx(async (c) => {
    const upd = await c.query(
      `UPDATE app_reset_tokens SET used_at = now()
        WHERE token_hash=$1 AND used_at IS NULL AND superseded = false AND expires_at > now()
        RETURNING user_id`, [sha256hex(token)]);
    if (!upd.rows.length) return false;
    const userId = upd.rows[0].user_id;
    await c.query(
      `INSERT INTO app_passwords(user_id, password_hash, updated_at) VALUES ($1::int,$2,now())
       ON CONFLICT (user_id) DO UPDATE SET password_hash = EXCLUDED.password_hash, updated_at = now()`,
      [userId, hash]);
    await c.query('DELETE FROM app_sessions WHERE user_id=$1::int', [userId]);
    return true;
  });
  if (!applied) {
    return views.page(ctx, 400, {
      title: 'Set your password',
      body: html`${views.msg('err', DEAD_LINK)}<p><a href="/password-reset">Ask for a new link</a></p>`,
    });
  }
  // Every session of that account is signed out, including this browser's.
  ctx.clearCookie(web.SESSION_COOKIE);
  ctx.user = null;
  ctx.session = null;
  views.page(ctx, 200, {
    title: 'Password set',
    body: html`${views.msg('ok', 'Your password is set and every other session has been signed out.')}
      <p><a href="/signin">Sign in</a></p>`,
  });
}

// --------------------------------------------------------------- profile

function profileForm(ctx, { error, notice } = {}) {
  return html`
    ${views.msg('err', error)}
    ${notice ? views.msg('ok', notice) : ''}
    <form method="post" action="/profile" class="card">
      ${views.csrfField(ctx)}
      <div class="field">
        <label for="full_name">Display name</label>
        <input id="full_name" name="full_name" value="${ctx.user.full_name}" required maxlength="200">
      </div>
      <button type="submit" data-action="save-profile">Save</button>
    </form>
    <dl class="kv card">
      <dt>Email address</dt><dd class="break">${normEmail(ctx.user.email)}</dd>
      <dt>Role</dt><dd>${ctx.user.role.replace('_', ' ')}</dd>
    </dl>`;
}

async function profileGet(ctx) {
  views.page(ctx, 200, { title: 'Your profile', body: profileForm(ctx) });
}

async function profilePost(ctx) {
  const rawName = ctx.body.str('full_name');
  if (hasLineBreak(rawName)) throw new HttpError(400, 'A name may not contain a line break.');
  const name = validName(rawName);
  if (!name) {
    return views.page(ctx, 400, { title: 'Your profile', body: profileForm(ctx, { error: 'Please give a name of 1 to 200 characters.' }) });
  }
  // R2.6: only the display name changes, whatever else the request carries.
  await pool.query('UPDATE users SET full_name=$2 WHERE id=$1::int', [ctx.user.id, name]);
  ctx.user.full_name = name;
  views.page(ctx, 200, { title: 'Your profile', body: profileForm(ctx, { notice: 'Your display name has been saved.' }) });
}

module.exports = (router) => {
  router.get('/', home);
  router.get('/register', registerGet, { anon: true });
  router.post('/register', registerPost, { anon: true });
  router.get('/signin', signinGet, { anon: true });
  router.post('/signin', signinPost, { anon: true });
  router.post('/signout', signout);
  router.get('/password-reset', resetRequestGet, { anon: true });
  router.post('/password-reset', resetRequestPost, { anon: true });
  router.get('/password-reset/:token', resetTokenGet, { anon: true });
  router.post('/password-reset/:token', resetTokenPost, { anon: true });
  router.get('/profile', profileGet);
  router.post('/profile', profilePost);
};
