'use strict';
const db = require('../db');
const config = require('../config');
const secrets = require('../secrets');
const accounts = require('../model/accounts');
const emails = require('../model/emails');
const mailer = require('../mailer');
const { html } = require('../html');
const { csrf, notFound } = require('./helpers');
const { normEmail, trimEmail, isValidEmail, isValidName, safeNextPath } = require('../util');

const SESSION_COOKIE = 'sw_session';
const MIN_PASSWORD = 10;
const SAME_RESET_MESSAGE =
  'If that address belongs to an account here, we have sent it a link to set a new password.';

function page(ctx, status, title, inner, flash) {
  ctx.page(status, title, inner, flash ? { flash: [flash] } : undefined);
}

function signupForm(ctx, values, error) {
  const v = values || {};
  return html`
    <div class="panel" style="max-width:34rem">
      <h1>Create an account</h1>
      ${error ? html`<div class="flash error">${error}</div>` : ''}
      <form method="post" action="/signup">
        ${csrf(ctx)}
        <label for="email">Email address</label>
        <input id="email" name="email" type="email" value="${v.email || ''}" autocomplete="email" required>
        <label for="full_name">Full name</label>
        <input id="full_name" name="full_name" type="text" value="${v.full_name || ''}" autocomplete="name" required>
        <label for="password">Password (at least ${String(MIN_PASSWORD)} characters)</label>
        <input id="password" name="password" type="password" autocomplete="new-password" required>
        <p><button data-action="signup" type="submit">Create account</button></p>
      </form>
      <p class="small muted">Already have an account? <a href="/signin">Sign in</a>.</p>
    </div>`;
}

function signinForm(ctx, values, error, next) {
  const v = values || {};
  const action = next ? `/signin?next=${encodeURIComponent(next)}` : '/signin';
  return html`
    <div class="panel" style="max-width:34rem">
      <h1>Sign in</h1>
      ${error ? html`<div class="flash error">${error}</div>` : ''}
      <form method="post" action="${action}">
        ${csrf(ctx)}
        <label for="email">Email address</label>
        <input id="email" name="email" type="email" value="${v.email || ''}" autocomplete="email" required>
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required>
        <p><button data-action="signin" type="submit">Sign in</button></p>
      </form>
      <p class="small muted">
        <a href="/password-reset">Forgot your password?</a> ·
        <a href="/signup">Create an account</a>
      </p>
    </div>`;
}

module.exports = function register(router) {
  // -------------------------------------------------------------- sign up
  router.get('/signup', async (ctx) => {
    if (ctx.user) {
      ctx.redirect('/tickets', 303);
      return;
    }
    page(ctx, 200, 'Create an account', signupForm(ctx, {}));
  }, { noCsrf: true });

  router.post('/signup', async (ctx) => {
    const email = trimEmail(ctx.form.email);
    const fullName = typeof ctx.form.full_name === 'string' ? ctx.form.full_name : '';
    const password = typeof ctx.form.password === 'string' ? ctx.form.password : '';
    const values = { email, full_name: fullName };

    if (!isValidEmail(email)) {
      page(ctx, 400, 'Create an account', signupForm(ctx, values, 'Enter a valid email address.'));
      return;
    }
    if (!isValidName(fullName)) {
      page(ctx, 400, 'Create an account',
        signupForm(ctx, values, 'Enter a full name of 1 to 100 characters without control characters.'));
      return;
    }
    if (password.length < MIN_PASSWORD) {
      page(ctx, 400, 'Create an account',
        signupForm(ctx, values, `Choose a password of at least ${MIN_PASSWORD} characters.`));
      return;
    }

    const norm = normEmail(email);
    const existing = await accounts.findByEmail(norm);
    if (existing && existing.verified) {
      page(ctx, 400, 'Create an account',
        signupForm(ctx, values, 'That email address already has an account. Sign in instead.'));
      return;
    }
    if (existing && existing.has_membership) {
      page(ctx, 400, 'Create an account', signupForm(ctx, values,
        'That email address already belongs to an organization member. '
        + 'Use "Forgot your password?" to set a password for it.'));
      return;
    }

    const passwordHash = secrets.hashPassword(password);
    try {
      await db.transaction(async (tx) => {
        let userId;
        if (existing) {
          await accounts.updateUnverified(tx, existing.id, { fullName, passwordHash });
          await accounts.invalidateLinks(tx, 'verify', existing.id);
          userId = existing.id;
        } else {
          userId = await accounts.createUnverified(tx, { email, fullName, passwordHash });
        }
        const token = await accounts.issueLink(tx, { kind: 'verify', userId, emailNorm: norm });
        const link = await tx.one(
          'select id from app_links where token_hash = $1', [secrets.hashToken(token)]);
        await emails.sendVerification(tx, { toEmail: email, toName: fullName, token, linkId: link.id });
      });
    } catch (err) {
      if (err && err.code === '23505') {
        page(ctx, 400, 'Create an account',
          signupForm(ctx, values, 'That email address already has an account. Sign in instead.'));
        return;
      }
      throw err;
    }
    mailer.scheduleFlush();
    page(ctx, 200, 'Check your email', html`
      <div class="panel" style="max-width:34rem">
        <h1>Check your email</h1>
        <p>We have sent a verification link to <strong>${email}</strong>.
           Follow it to finish creating your account.</p>
        <p class="small muted">The link expires in
           ${String(Math.round(config.accountLinkTtlSeconds / 60))} minutes.</p>
      </div>`);
  }, { noCsrf: true });

  // -------------------------------------------------------------- verify
  router.get('/verify/:token', async (ctx) => {
    const link = await accounts.findLink(ctx.params.token);
    if (!link || link.kind !== 'verify') {
      notFound(ctx, 'That verification link is not one of ours.');
      return;
    }
    const stillGood = !link.used_at && !link.invalidated_at && !link.expired;
    if (!stillGood) {
      page(ctx, 400, 'Link no longer valid', html`
        <div class="panel" style="max-width:34rem">
          <h1>That link is no longer valid</h1>
          <p>Verification links work once and expire. Sign up again to get a new one.</p>
          <p><a class="btn secondary" href="/signup">Create an account</a></p>
        </div>`);
      return;
    }
    const done = await db.transaction(async (tx) => {
      const used = await accounts.consumeLink(tx, link.id);
      if (!used) return false;
      await accounts.markVerified(tx, link.user_id);
      return true;
    });
    if (!done) {
      page(ctx, 400, 'Link no longer valid', html`
        <div class="panel"><h1>That link is no longer valid</h1>
        <p>It has already been used.</p></div>`);
      return;
    }
    page(ctx, 200, 'Email verified', html`
      <div class="panel" style="max-width:34rem">
        <h1>Email verified</h1>
        <p>Your address is confirmed. You can sign in now.</p>
        <p><a class="btn" href="/signin">Sign in</a></p>
      </div>`);
  });

  // ------------------------------------------------------- password reset
  router.get('/password-reset', async (ctx) => {
    page(ctx, 200, 'Reset your password', html`
      <div class="panel" style="max-width:34rem">
        <h1>Reset your password</h1>
        <p class="muted">Enter your address and we will send a link to set a new password.</p>
        <form method="post" action="/password-reset">
          ${csrf(ctx)}
          <label for="email">Email address</label>
          <input id="email" name="email" type="email" autocomplete="email" required>
          <p><button data-action="request-reset" type="submit">Send reset link</button></p>
        </form>
      </div>`);
  }, { noCsrf: true });

  router.post('/password-reset', async (ctx) => {
    const email = trimEmail(ctx.form.email);
    const norm = normEmail(email);
    if (isValidEmail(email)) {
      const user = await accounts.findByEmail(norm);
      if (user && (user.verified || user.has_membership)) {
        await db.transaction(async (tx) => {
          await accounts.invalidateLinks(tx, 'reset', user.id);
          const token = await accounts.issueLink(tx, { kind: 'reset', userId: user.id, emailNorm: norm });
          const link = await tx.one(
            'select id from app_links where token_hash = $1', [secrets.hashToken(token)]);
          await emails.sendPasswordReset(tx, {
            toEmail: String(user.email).trim(),
            toName: user.full_name,
            token,
            linkId: link.id,
          });
        });
        mailer.scheduleFlush();
      }
    }
    // R2.3: identical status and wording whatever the address is.
    page(ctx, 200, 'Reset your password', html`
      <div class="panel" style="max-width:34rem">
        <h1>Check your email</h1>
        <p>${SAME_RESET_MESSAGE}</p>
      </div>`);
  }, { noCsrf: true });

  router.get('/password-reset/:token', async (ctx) => {
    const link = await accounts.findLink(ctx.params.token);
    if (!link || link.kind !== 'reset') {
      notFound(ctx, 'That reset link is not one of ours.');
      return;
    }
    if (link.used_at || link.invalidated_at || link.expired) {
      page(ctx, 400, 'Link no longer valid', html`
        <div class="panel" style="max-width:34rem">
          <h1>That link is no longer valid</h1>
          <p>Reset links work once, expire, and stop working when a newer one is sent.</p>
          <p><a class="btn secondary" href="/password-reset">Ask for a new link</a></p>
        </div>`);
      return;
    }
    page(ctx, 200, 'Choose a new password', html`
      <div class="panel" style="max-width:34rem">
        <h1>Choose a new password</h1>
        <form method="post" action="/password-reset/${ctx.params.token}">
          ${csrf(ctx)}
          <label for="password">New password (at least ${String(MIN_PASSWORD)} characters)</label>
          <input id="password" name="password" type="password" autocomplete="new-password" required>
          <p><button data-action="set-password" type="submit">Set password</button></p>
        </form>
      </div>`);
  }, { noCsrf: true });

  router.post('/password-reset/:token', async (ctx) => {
    const link = await accounts.findLink(ctx.params.token);
    if (!link || link.kind !== 'reset') {
      notFound(ctx, 'That reset link is not one of ours.');
      return;
    }
    const password = typeof ctx.form.password === 'string' ? ctx.form.password : '';
    if (link.used_at || link.invalidated_at || link.expired) {
      page(ctx, 400, 'Link no longer valid', html`
        <div class="panel" style="max-width:34rem">
          <h1>That link is no longer valid</h1>
          <p>Reset links work once, expire, and stop working when a newer one is sent.</p>
          <p><a class="btn secondary" href="/password-reset">Ask for a new link</a></p>
        </div>`);
      return;
    }
    if (password.length < MIN_PASSWORD) {
      page(ctx, 400, 'Choose a new password', html`
        <div class="panel" style="max-width:34rem">
          <h1>Choose a new password</h1>
          <div class="flash error">Choose a password of at least ${String(MIN_PASSWORD)} characters.</div>
          <form method="post" action="/password-reset/${ctx.params.token}">
            ${csrf(ctx)}
            <label for="password">New password</label>
            <input id="password" name="password" type="password" autocomplete="new-password" required>
            <p><button data-action="set-password" type="submit">Set password</button></p>
          </form>
        </div>`);
      return;
    }
    const passwordHash = secrets.hashPassword(password);
    const done = await db.transaction(async (tx) => {
      const used = await accounts.consumeLink(tx, link.id);
      if (!used) return false;
      await accounts.setPassword(tx, link.user_id, passwordHash);
      // R2.3: every existing session of that account ends.
      await accounts.destroyAllSessions(tx, link.user_id);
      return true;
    });
    if (!done) {
      page(ctx, 400, 'Link no longer valid', html`
        <div class="panel"><h1>That link is no longer valid</h1></div>`);
      return;
    }
    ctx.setCookie(SESSION_COOKIE, '', { maxAge: 0 });
    ctx.flash('Your password is set. Sign in with it now.', 'ok');
    ctx.redirect('/signin', 303);
  }, { noCsrf: true });

  // -------------------------------------------------------------- sign in
  router.get('/signin', async (ctx) => {
    const next = safeNextPath(ctx.query.get('next'));
    if (ctx.user) {
      ctx.redirect(next || '/tickets', 303);
      return;
    }
    page(ctx, 200, 'Sign in', signinForm(ctx, {}, null, next));
  }, { noCsrf: true });

  router.post('/signin', async (ctx) => {
    const next = safeNextPath(ctx.query.get('next') || ctx.form.next);
    const email = trimEmail(ctx.form.email);
    const password = typeof ctx.form.password === 'string' ? ctx.form.password : '';
    const generic = 'That email address and password do not match an account.';

    const user = await accounts.findByEmail(normEmail(email));
    const ok = user && user.password_hash && secrets.verifyPassword(password, user.password_hash);
    if (!ok) {
      page(ctx, 400, 'Sign in', signinForm(ctx, { email }, generic, next));
      return;
    }
    if (!user.verified) {
      page(ctx, 400, 'Sign in', signinForm(ctx, { email },
        'Verify your email address first. Check your inbox for the verification link.', next));
      return;
    }
    // R2.6: always a brand-new session identifier.
    const token = await accounts.createSession(user.id);
    ctx.setCookie(SESSION_COOKIE, token, { sameSite: 'Lax' });
    ctx.redirect(next || '/tickets', 303);
  }, { noCsrf: true });

  router.post('/signout', async (ctx) => {
    if (ctx.sessionToken) await accounts.destroySession(ctx.sessionToken);
    ctx.setCookie(SESSION_COOKIE, '', { maxAge: 0 });
    ctx.user = null;
    ctx.session = null;
    ctx.flash('You are signed out.', 'ok');
    ctx.redirect('/', 303);
  });
};
