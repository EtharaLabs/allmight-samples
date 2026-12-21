'use strict';
// Routing, authorisation and every handler.

const { Dec, formatQuantity, formatAmount } = require('./num');
const dates = require('./dates');
const http = require('./http');
const views = require('./views');
const { esc } = require('./html');
const data = require('./data');
const engineMod = require('./engine');
const reports = require('./reports');
const locks = require('./locks');
const validate = require('./validate');
const importer = require('./importer');
const { Auth, SESSION_COOKIE } = require('./auth');
const { verifyPassword } = require('./auth');
const mail = require('./mail');

const WRITE_LOCK_CLASS = 554433;

class Mutex {
  constructor() {
    this.chain = Promise.resolve();
  }
  run(fn) {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

class App {
  constructor(pool, config) {
    this.pool = pool;
    this.config = config;
    this.auth = new Auth(pool);
    this.mutexes = new Map();
  }

  async init() {
    await this.auth.init();
  }

  mutex(householdId) {
    let m = this.mutexes.get(householdId);
    if (!m) {
      m = new Mutex();
      this.mutexes.set(householdId, m);
    }
    return m;
  }

  // ------------------------------------------------------------ dispatch

  async handle(req, res) {
    const bare = { res, user: null, csrfField: '' };
    let url;
    try {
      url = new URL(req.url, 'http://placeholder.invalid');
    } catch (_) {
      return http.sendHtml(
        res,
        400,
        views.simpleErrorPage(bare, 400, 'Bad request', 'That address could not be understood.')
      );
    }
    const path = decodePath(url.pathname);
    if (path === null) {
      return this.notFound(bare);
    }

    if (path === '/healthz') return this.healthz(res);

    const cookies = http.parseCookies(req.headers.cookie);
    const sessionToken = cookies.get(SESSION_COOKIE) || null;
    let session = null;
    try {
      session = await this.auth.sessionUser(sessionToken);
    } catch (err) {
      throw err;
    }
    const ctx = {
      req,
      res,
      url,
      path,
      query: http.parseQuery(url.search),
      user: session ? session.user : null,
      tokenHash: session ? session.tokenHash : null,
      sessionToken,
      csrfField: '',
      form: new Map(),
      files: [],
    };
    ctx.csrfToken = ctx.tokenHash ? this.auth.csrfToken(ctx.tokenHash) : '';
    ctx.csrfField =
      '<input type="hidden" name="csrf_token" value="' + esc(ctx.csrfToken) + '" data-csrf>';

    if (req.method === 'POST') {
      const ok = await this.readForm(ctx);
      if (!ok) return;
      if (!ctx.bodyTooLarge && ctx.user && !this.auth.checkCsrf(ctx.tokenHash, ctx.form.get('csrf_token'))) {
        return this.forbidden(ctx, 'This form was not sent from a page of this site, so nothing was changed.');
      }
    } else if (req.method !== 'GET' && req.method !== 'HEAD') {
      return http.sendHtml(res, 405, views.simpleErrorPage(ctx, 405, 'Method not allowed', 'That method is not supported here.'));
    }

    return this.route(ctx);
  }

  async readForm(ctx) {
    const req = ctx.req;
    const type = String(req.headers['content-type'] || '');
    const isMultipart = /multipart\/form-data/i.test(type);
    const limit = isMultipart ? this.config.importMaxBytes + 1024 * 1024 : 2 * 1024 * 1024;
    let body;
    try {
      body = await http.readBody(req, limit);
    } catch (err) {
      if (err && err.tooLarge) {
        // Routing carries on so the import page can answer 413 in its own
        // shape; there is no body, hence no token to check.
        ctx.bodyTooLarge = true;
        ctx.form = new Map();
        ctx.files = [];
        return true;
      }
      http.sendHtml(ctx.res, 400, views.simpleErrorPage(ctx, 400, 'Bad request', 'The request could not be read.'));
      return false;
    }
    if (isMultipart) {
      const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(type);
      const boundary = m ? (m[1] || m[2]).trim() : null;
      if (!boundary) {
        http.sendHtml(ctx.res, 400, views.simpleErrorPage(ctx, 400, 'Bad request', 'The upload could not be read.'));
        return false;
      }
      const parsed = http.parseMultipart(body, boundary);
      ctx.form = parsed.fields;
      ctx.files = parsed.files;
    } else {
      ctx.form = http.parseUrlEncoded(body);
    }
    return true;
  }

  async route(ctx) {
    const { path, req } = ctx;
    const method = req.method === 'HEAD' ? 'GET' : req.method;

    if (path === '/signin') {
      if (method === 'GET') return this.getSignin(ctx);
      if (method === 'POST') return this.postSignin(ctx);
    }
    if (path === '/signout' && method === 'POST') return this.postSignout(ctx);
    if (path === '/password-reset') {
      if (method === 'GET') return this.getPasswordReset(ctx);
      if (method === 'POST') return this.postPasswordReset(ctx);
    }
    const resetMatch = /^\/password-reset\/([^/]+)$/.exec(path);
    if (resetMatch) {
      const token = resetMatch[1];
      if (method === 'GET') return this.getSetPassword(ctx, token);
      if (method === 'POST') return this.postSetPassword(ctx, token);
    }

    if (!ctx.user) return this.requireSignIn(ctx);

    if (ctx.bodyTooLarge) {
      const importPath = /^\/accounts\/(\d+)\/imports$/.exec(path);
      if (importPath) return this.importTooLarge(ctx, Number(importPath[1]), 'the file');
      return http.sendHtml(
        ctx.res,
        413,
        views.simpleErrorPage(ctx, 413, 'That is too large', 'The request is larger than this installation allows, so nothing was changed.')
      );
    }

    if (path === '/' && method === 'GET') return this.getHome(ctx);
    if (path === '/profile') {
      if (method === 'GET') return this.getProfile(ctx);
      if (method === 'POST') return this.postProfile(ctx);
    }

    let m;
    if ((m = /^\/households\/(\d+)$/.exec(path)) && method === 'GET') return this.getHousehold(ctx, Number(m[1]));
    if ((m = /^\/households\/(\d+)\/accounts$/.exec(path)) && method === 'POST') return this.postAccount(ctx, Number(m[1]));
    if ((m = /^\/households\/(\d+)\/securities$/.exec(path))) {
      if (method === 'GET') return this.getSecurities(ctx, Number(m[1]));
      if (method === 'POST') return this.postSecurity(ctx, Number(m[1]));
    }
    if ((m = /^\/households\/(\d+)\/corporate-actions$/.exec(path))) {
      if (method === 'GET') return this.getCorporateActions(ctx, Number(m[1]));
      if (method === 'POST') return this.postCorporateAction(ctx, Number(m[1]));
    }
    if ((m = /^\/households\/(\d+)\/transfers$/.exec(path))) {
      if (method === 'GET') return this.getTransfers(ctx, Number(m[1]));
      if (method === 'POST') return this.postTransfer(ctx, Number(m[1]));
    }
    if ((m = /^\/households\/(\d+)\/unrealized\.csv$/.exec(path)) && method === 'GET') {
      return this.getUnrealizedCsv(ctx, Number(m[1]));
    }
    if ((m = /^\/households\/(\d+)\/reports\/(\d{1,4})$/.exec(path)) && method === 'GET') {
      return this.getYear(ctx, Number(m[1]), Number(m[2]));
    }
    if ((m = /^\/households\/(\d+)\/reports\/(\d{1,4})\/lock$/.exec(path)) && method === 'POST') {
      return this.postLock(ctx, Number(m[1]), Number(m[2]));
    }
    if ((m = /^\/households\/(\d+)\/reports\/(\d{1,4})\/summary\.csv$/.exec(path)) && method === 'GET') {
      return this.getYearCsv(ctx, Number(m[1]), Number(m[2]), 'summary');
    }
    if ((m = /^\/households\/(\d+)\/reports\/(\d{1,4})\/realized\.csv$/.exec(path)) && method === 'GET') {
      return this.getYearCsv(ctx, Number(m[1]), Number(m[2]), 'realized');
    }

    if ((m = /^\/accounts\/(\d+)$/.exec(path)) && method === 'GET') return this.getAccount(ctx, Number(m[1]));
    if ((m = /^\/accounts\/(\d+)\/lots$/.exec(path)) && method === 'GET') return this.getLots(ctx, Number(m[1]));
    if ((m = /^\/accounts\/(\d+)\/imports$/.exec(path)) && method === 'POST') return this.postImport(ctx, Number(m[1]));
    if ((m = /^\/accounts\/(\d+)\/transactions\/new$/.exec(path)) && method === 'GET') {
      return this.getNewTransaction(ctx, Number(m[1]));
    }
    if ((m = /^\/accounts\/(\d+)\/transactions$/.exec(path)) && method === 'POST') {
      return this.postTransaction(ctx, Number(m[1]));
    }
    if ((m = /^\/accounts\/(\d+)\/method$/.exec(path)) && method === 'POST') return this.postMethod(ctx, Number(m[1]));

    return this.notFound(ctx);
  }

  // ------------------------------------------------------------- helpers

  notFound(ctx) {
    return http.sendHtml(
      ctx.res,
      404,
      views.simpleErrorPage(ctx, 404, 'Page not found', 'There is nothing at that address.')
    );
  }

  forbidden(ctx, message) {
    return http.sendHtml(
      ctx.res,
      403,
      views.simpleErrorPage(ctx, 403, 'Not allowed', message || 'You are not allowed to do that, and nothing was changed.')
    );
  }

  requireSignIn(ctx) {
    const wanted = ctx.url.pathname + (ctx.url.search || '');
    const target = '/signin?next=' + encodeURIComponent(wanted);
    return http.redirect(ctx.res, target, 303);
  }

  async healthz(res) {
    try {
      const result = await Promise.race([
        this.pool.query('SELECT 1 AS ok', [], { timeoutMs: 3000 }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3500)),
      ]);
      if (result && result.rows && result.rows.length) return http.sendText(res, 200, 'ok');
      return http.sendText(res, 503, 'unavailable');
    } catch (_) {
      return http.sendText(res, 503, 'unavailable');
    }
  }

  async visibleHouseholdIds(user) {
    if (user.role === 'advisor' || user.role === 'preparer') {
      const r = await this.pool.query('SELECT household_id FROM assignments WHERE user_id = $1', [String(user.id)]);
      return r.rows.map((x) => x.household_id);
    }
    return user.household_id === null || user.household_id === undefined ? [] : [user.household_id];
  }

  async canSee(user, householdId) {
    const ids = await this.visibleHouseholdIds(user);
    return ids.includes(householdId);
  }

  canEdit(user, householdId) {
    return (user.role === 'owner' || user.role === 'member') && user.household_id === householdId;
  }

  async canLock(user, householdId) {
    if (user.role === 'owner' && user.household_id === householdId) return true;
    if (user.role === 'preparer') return this.canSee(user, householdId);
    return false;
  }

  async household(householdId) {
    const r = await this.pool.query('SELECT id, name FROM households WHERE id = $1', [String(householdId)]);
    return r.rows[0] || null;
  }

  async accountRow(accountId) {
    const r = await this.pool.query(
      'SELECT id, household_id, name, broker, account_number, lot_method, account_type FROM accounts WHERE id = $1',
      [String(accountId)]
    );
    return r.rows[0] || null;
  }

  async yearList(householdId, state) {
    const years = new Set();
    const current = Number(dates.todayUTC().slice(0, 4));
    const r = await this.pool.query(
      `SELECT min(extract(year from t.trade_date))::int AS lo, max(extract(year from t.trade_date))::int AS hi
         FROM (SELECT trade_date, account_id FROM legacy_transactions
               UNION ALL SELECT trade_date, account_id FROM app_transactions) t
         JOIN accounts a ON a.id = t.account_id WHERE a.household_id = $1`,
      [String(householdId)]
    );
    const lo = r.rows[0] && r.rows[0].lo ? r.rows[0].lo : current - 1;
    const hi = r.rows[0] && r.rows[0].hi ? r.rows[0].hi : current;
    let from = Math.min(lo, current - 1);
    let to = Math.max(hi, current);
    if (state.lockThrough !== null) {
      from = Math.min(from, state.lockThrough);
      to = Math.max(to, state.lockThrough + 1);
    }
    for (let y = from; y <= to; y++) years.add(y);
    return Array.from(years)
      .sort((a, b) => b - a)
      .map((y) => ({ year: y, locked: locks.isLocked(state, y) }));
  }

  // -------------------------------------------------------------- sign in

  safeNext(value) {
    if (typeof value !== 'string' || value.length === 0) return null;
    if (value[0] !== '/') return null;
    if (value.length > 1 && (value[1] === '/' || value[1] === '\\')) return null;
    for (const ch of value) {
      const code = ch.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) return null;
    }
    return value;
  }

  getSignin(ctx) {
    const next = ctx.query.get('next') || '';
    return http.sendHtml(ctx.res, 200, views.signinPage(ctx, { next }));
  }

  async postSignin(ctx) {
    const email = ctx.form.get('email') || '';
    const password = ctx.form.get('password') || '';
    const next = ctx.form.get('next') || '';
    const refusal = 'That email address and password do not match an active user.';

    const user = await this.auth.findActiveUserByEmail(email);
    let ok = false;
    if (user) {
      const cred = await this.auth.credentialsFor(user.id);
      ok = verifyPassword(String(password), cred);
    }
    if (!ok) {
      return http.sendHtml(ctx.res, 401, views.signinPage(ctx, { message: refusal, next, email: '' }));
    }
    const token = await this.auth.startSession(user.id);
    const target = this.safeNext(next) || '/';
    return http.redirect(ctx.res, target, 303, {
      'Set-Cookie': http.cookieHeader(SESSION_COOKIE, token, { sameSite: 'Lax' }),
    });
  }

  async postSignout(ctx) {
    await this.auth.endSession(ctx.sessionToken);
    return http.redirect(ctx.res, '/signin', 303, {
      'Set-Cookie': http.cookieHeader(SESSION_COOKIE, '', { maxAge: 0 }),
    });
  }

  getPasswordReset(ctx) {
    return http.sendHtml(ctx.res, 200, views.passwordResetPage(ctx, {}));
  }

  async postPasswordReset(ctx) {
    const email = ctx.form.get('email') || '';
    const message =
      'If that email address belongs to an active user, a link that sets a new password is on its way to it. The link can be used once.';
    const user = await this.auth.findActiveUserByEmail(email);
    if (user) {
      const token = await this.auth.createResetToken(user.id, this.config.resetLinkTtlSeconds);
      const link = this.config.publicBaseUrl.replace(/\/+$/, '') + '/password-reset/' + token;
      const subject = 'Set your Lotbook password';
      const body =
        'Hello ' +
        mail.headerSafe(user.full_name) +
        ',\n\nOpen this link to set a new Lotbook password:\n\n' +
        link +
        '\n\nThe link works once and expires in ' +
        Math.round(this.config.resetLinkTtlSeconds / 60) +
        ' minutes. Asking for another link makes this one stop working.\n' +
        'If you did not ask for this, nothing has changed and you can ignore this email.\n';
      try {
        await mail.sendMail(this.config.smtp, {
          envelopeFrom: this.config.mailFrom,
          envelopeTo: String(user.email).trim(),
          from: this.config.mailFrom,
          to: mail.formatAddress(user.full_name, user.email),
          subject,
          body,
        });
      } catch (err) {
        logError('password reset email', err);
      }
    }
    return http.sendHtml(ctx.res, 200, views.passwordResetPage(ctx, { message, messageKind: 'ok' }));
  }

  async getSetPassword(ctx, token) {
    const found = await this.auth.lookupResetToken(token);
    if (found.state === 'unknown') return this.notFound(ctx);
    if (found.state === 'invalid') {
      return http.sendHtml(
        ctx.res,
        200,
        views.setPasswordPage(ctx, {
          valid: false,
          message: 'This link is no longer valid. It may have been used already, expired, or been replaced by a newer link.',
        })
      );
    }
    return http.sendHtml(
      ctx.res,
      200,
      views.setPasswordPage(ctx, { valid: true, action: '/password-reset/' + encodeURIComponent(token) })
    );
  }

  async postSetPassword(ctx, token) {
    const found = await this.auth.lookupResetToken(token);
    if (found.state === 'unknown') return this.notFound(ctx);
    if (found.state === 'invalid') {
      return http.sendHtml(
        ctx.res,
        200,
        views.setPasswordPage(ctx, {
          valid: false,
          message: 'This link is no longer valid. It may have been used already, expired, or been replaced by a newer link.',
        })
      );
    }
    const password = String(ctx.form.get('password') || '');
    if (Array.from(password).length < 10) {
      return http.sendHtml(
        ctx.res,
        422,
        views.setPasswordPage(ctx, {
          valid: true,
          action: '/password-reset/' + encodeURIComponent(token),
          message: 'The password must be at least 10 characters.',
        })
      );
    }
    const userId = await this.auth.consumeResetToken(token, password);
    if (!userId) {
      return http.sendHtml(
        ctx.res,
        200,
        views.setPasswordPage(ctx, { valid: false, message: 'This link is no longer valid.' })
      );
    }
    return http.sendHtml(
      ctx.res,
      200,
      views.signinPage(ctx, {
        message: 'Your password is set. Sign in with it below.',
        messageKind: 'ok',
        next: '',
      }),
      { 'Set-Cookie': http.cookieHeader(SESSION_COOKIE, '', { maxAge: 0 }) }
    );
  }

  // ----------------------------------------------------------- households

  async getHome(ctx) {
    const ids = await this.visibleHouseholdIds(ctx.user);
    let households = [];
    if (ids.length) {
      const r = await this.pool.query(
        'SELECT id, name FROM households WHERE id = ANY(string_to_array($1, \',\')::int[]) ORDER BY id',
        [ids.join(',')]
      );
      households = r.rows;
    }
    return http.sendHtml(ctx.res, 200, views.homePage(ctx, households));
  }

  getProfile(ctx) {
    const canEditName = ['owner', 'member', 'viewer'].includes(ctx.user.role);
    return http.sendHtml(ctx.res, 200, views.profilePage(ctx, { canEditName }));
  }

  async postProfile(ctx) {
    const canEditName = ['owner', 'member', 'viewer'].includes(ctx.user.role);
    if (!canEditName) return this.forbidden(ctx, 'Your role cannot change a display name.');
    const fullName = String(ctx.form.get('full_name') || '');
    const len = Array.from(fullName).length;
    if (len < 1 || len > 120) {
      return http.sendHtml(
        ctx.res,
        422,
        views.profilePage(ctx, { canEditName, errors: ['The display name must be 1 to 120 characters.'], fullName })
      );
    }
    await this.pool.query('UPDATE users SET full_name = $1 WHERE id = $2', [fullName, String(ctx.user.id)]);
    ctx.user = Object.assign({}, ctx.user, { full_name: fullName });
    return http.sendHtml(
      ctx.res,
      200,
      views.profilePage(ctx, { canEditName, message: 'Your display name is saved.', messageKind: 'ok' })
    );
  }

  async getHousehold(ctx, hid, extra) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    const h = await this.household(hid);
    if (!h) return this.notFound(ctx);
    const d = await data.loadHousehold(this.pool, hid);
    const state = await locks.loadLockState(this.pool, hid);
    const years = await this.yearList(hid, state);
    return http.sendHtml(
      ctx.res,
      (extra && extra.status) || 200,
      views.householdPage(
        ctx,
        Object.assign(
          {
            household: h,
            accounts: d.accounts,
            canEdit: this.canEdit(ctx.user, hid),
            years,
          },
          extra || {}
        )
      )
    );
  }

  async postAccount(ctx, hid) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    if (!this.canEdit(ctx.user, hid)) return this.forbidden(ctx, 'Your role cannot add accounts.');
    const checked = validate.validateAccount(ctx.form);
    if (checked.errors) return this.getHousehold(ctx, hid, { errors: checked.errors, status: 422 });
    const v = checked.value;
    const clash = await this.pool.query(
      'SELECT id FROM accounts WHERE broker = $1 AND btrim(account_number) = $2',
      [v.broker, v.accountNumber]
    );
    if (clash.rows.length) {
      return this.getHousehold(ctx, hid, {
        errors: ['That broker and account number are already on file.'],
        status: 409,
      });
    }
    let created;
    try {
      created = await this.pool.query(
        `INSERT INTO accounts (household_id, name, broker, account_number, lot_method, opened_on, account_type)
         VALUES ($1,$2,$3,$4,$5, CURRENT_DATE, $6) RETURNING id`,
        [String(hid), v.name, v.broker, v.accountNumber, v.lotMethod, v.accountType]
      );
    } catch (err) {
      if (err && err.code === '23505') {
        return this.getHousehold(ctx, hid, {
          errors: ['That broker and account number are already on file.'],
          status: 409,
        });
      }
      throw err;
    }
    data.bumpVersion(hid);
    return http.redirect(ctx.res, '/accounts/' + created.rows[0].id, 303);
  }

  async getSecurities(ctx, hid, extra) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    const h = await this.household(hid);
    if (!h) return this.notFound(ctx);
    const d = await data.loadHousehold(this.pool, hid);
    const securities = d.securities.slice().sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : a.id - b.id));
    return http.sendHtml(
      ctx.res,
      (extra && extra.status) || 200,
      views.securitiesPage(
        ctx,
        Object.assign({ household: h, securities, canEdit: this.canEdit(ctx.user, hid) }, extra || {})
      )
    );
  }

  async postSecurity(ctx, hid) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    if (!this.canEdit(ctx.user, hid)) return this.forbidden(ctx, 'Your role cannot add securities.');
    const checked = validate.validateSecurity(ctx.form);
    if (checked.errors) return this.getSecurities(ctx, hid, { errors: checked.errors, status: 422 });
    const v = checked.value;
    const clash = await this.pool.query(
      'SELECT id FROM securities WHERE household_id = $1 AND (upper(symbol) = $2 OR upper(isin) = $3)',
      [String(hid), v.symbol, v.isin]
    );
    if (clash.rows.length) {
      return this.getSecurities(ctx, hid, {
        errors: ['A security of this household already uses that symbol or ISIN.'],
        status: 409,
      });
    }
    try {
      await this.pool.query(
        'INSERT INTO securities (household_id, symbol, isin, name, currency) VALUES ($1,$2,$3,$4,$5)',
        [String(hid), v.symbol, v.isin, v.name, v.currency]
      );
    } catch (err) {
      if (err && err.code === '23505') {
        return this.getSecurities(ctx, hid, {
          errors: ['A security of this household already uses that symbol or ISIN.'],
          status: 409,
        });
      }
      throw err;
    }
    data.bumpVersion(hid);
    return this.getSecurities(ctx, hid, { message: 'The security ' + v.symbol + ' is added.', messageKind: 'ok' });
  }

  // ---------------------------------------------------- corporate actions

  async getCorporateActions(ctx, hid, extra) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    const h = await this.household(hid);
    if (!h) return this.notFound(ctx);
    const d = await data.loadHousehold(this.pool, hid);
    const actions = d.actions
      .slice()
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id))
      .map((a) => {
        const sec = d.securitiesById.get(a.securityId);
        let details = '';
        if (a.kind === 'spinoff') {
          const ns = d.securitiesById.get(a.new_security_id);
          details =
            (ns ? ns.symbol : '?') + ' at ' + formatQuantity(a.ratio) + ' per share; values ' +
            formatQuantity(a.parent_fmv) + ' / ' + formatQuantity(a.new_fmv) +
            '; cash in lieu ' + formatQuantity(a.cash_in_lieu_price);
        } else if (a.kind === 'merger') {
          const acq = a.acquirer_security_id ? d.securitiesById.get(a.acquirer_security_id) : null;
          details =
            (acq ? acq.symbol + ' at ' + formatQuantity(a.shares_per_share) + ' per share' : 'cash only') +
            '; cash ' + formatQuantity(a.cash_per_share || Dec.zero()) + ' per share' +
            (acq && a.acquirer_fmv ? '; acquirer value ' + formatQuantity(a.acquirer_fmv) : '');
        } else {
          details = formatQuantity(a.amount_per_share) + ' per share';
        }
        return {
          id: a.id,
          kind: a.kind,
          kindLabel: a.kind === 'spinoff' ? 'Spin-off' : a.kind === 'merger' ? 'Merger' : 'Return of capital',
          date: a.date,
          symbol: sec ? sec.symbol : '',
          details,
        };
      });
    const securities = d.securities.slice().sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
    return http.sendHtml(
      ctx.res,
      (extra && extra.status) || 200,
      views.corporateActionsPage(
        ctx,
        Object.assign({ household: h, actions, securities, canEdit: this.canEdit(ctx.user, hid) }, extra || {})
      )
    );
  }

  async postCorporateAction(ctx, hid) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    if (!this.canEdit(ctx.user, hid)) return this.forbidden(ctx, 'Your role cannot record corporate actions.');
    const d = await data.loadHousehold(this.pool, hid);
    const checked = validate.validateCorporateAction(ctx.form, d);
    if (checked.errors) return this.getCorporateActions(ctx, hid, { errors: checked.errors, status: 422 });
    const v = checked.value;

    const outcome = await this.mutex(hid).run(async () => {
      const fresh = await data.loadHousehold(this.pool, hid);
      const baseline = data.compute(fresh);
      const baseShorts = new Set(baseline.shorts.map((s) => s.id));
      const idRow = await this.pool.query("SELECT nextval('app_corpaction_id_seq')::bigint AS id");
      const newId = Number(idRow.rows[0].id);
      const candidate = {
        id: newId,
        householdId: hid,
        securityId: v.securityId,
        kind: v.kind,
        date: v.actionDate,
        new_security_id: v.newSecurityId,
        ratio: v.ratio,
        parent_fmv: v.parentFmv,
        new_fmv: v.newFmv,
        cash_in_lieu_price: v.cashInLieuPrice,
        acquirer_security_id: v.acquirerSecurityId,
        shares_per_share: v.sharesPerShare,
        cash_per_share: v.cashPerShare,
        acquirer_fmv: v.acquirerFmv,
        amount_per_share: v.amountPerShare,
      };
      const trial = data.compute(fresh, { actions: [candidate] });
      const newShorts = trial.shorts.filter((s) => !baseShorts.has(s.id));
      if (newShorts.length) {
        return { errors: ['Recording this corporate action would leave ' + newShorts.length + ' later transaction(s) short of shares.'] };
      }
      await this.pool.query(
        `INSERT INTO corporate_actions (id, household_id, security_id, kind, action_date, new_security_id,
            ratio, parent_fmv, new_fmv, cash_in_lieu_price, acquirer_security_id, shares_per_share,
            cash_per_share, acquirer_fmv, amount_per_share)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          String(newId),
          String(hid),
          String(v.securityId),
          v.kind,
          v.actionDate,
          v.newSecurityId === null ? null : String(v.newSecurityId),
          v.ratio ? v.ratio.toString() : null,
          v.parentFmv ? v.parentFmv.toString() : null,
          v.newFmv ? v.newFmv.toString() : null,
          v.cashInLieuPrice ? v.cashInLieuPrice.toString() : null,
          v.acquirerSecurityId === null ? null : String(v.acquirerSecurityId),
          v.sharesPerShare ? v.sharesPerShare.toString() : null,
          v.cashPerShare ? v.cashPerShare.toString() : null,
          v.acquirerFmv ? v.acquirerFmv.toString() : null,
          v.amountPerShare ? v.amountPerShare.toString() : null,
        ]
      );
      await this.pool.query('INSERT INTO app_corporate_action_meta (action_id) VALUES ($1) ON CONFLICT DO NOTHING', [String(newId)]);
      data.bumpVersion(hid);
      return { ok: true };
    });

    if (outcome.errors) return this.getCorporateActions(ctx, hid, { errors: outcome.errors, status: 422 });
    return http.redirect(ctx.res, '/households/' + hid + '/corporate-actions', 303);
  }

  // ------------------------------------------------------------ transfers

  async getTransfers(ctx, hid, extra) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    const h = await this.household(hid);
    if (!h) return this.notFound(ctx);
    const d = await data.loadHousehold(this.pool, hid);
    const transfers = d.transactions
      .filter((t) => t.kind === 'transfer')
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id))
      .map((t) => {
        const from = d.accountsById.get(t.accountId);
        const to = d.accountsById.get(t.toAccountId);
        const sec = d.securitiesById.get(t.securityId);
        return {
          id: t.id,
          date: t.date,
          symbol: sec ? sec.symbol : '',
          from: from ? from.name : '',
          to: to ? to.name : '',
        };
      });
    return http.sendHtml(
      ctx.res,
      (extra && extra.status) || 200,
      views.transfersPage(
        ctx,
        Object.assign(
          {
            household: h,
            accounts: d.accounts,
            securities: d.securities.slice().sort((a, b) => (a.symbol < b.symbol ? -1 : 1)),
            transfers,
            canEdit: this.canEdit(ctx.user, hid),
          },
          extra || {}
        )
      )
    );
  }

  async postTransfer(ctx, hid) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    if (!this.canEdit(ctx.user, hid)) return this.forbidden(ctx, 'Your role cannot record transfers.');
    const d = await data.loadHousehold(this.pool, hid);
    const errors = [];
    const fromId = intOrNull(ctx.form.get('from_account_id'));
    const toId = intOrNull(ctx.form.get('to_account_id'));
    const secId = intOrNull(ctx.form.get('security_id'));
    const tradeDate = dates.parseISO(String(ctx.form.get('trade_date') || ''));
    const from = fromId === null ? null : d.accountsById.get(fromId);
    const to = toId === null ? null : d.accountsById.get(toId);
    const sec = secId === null ? null : d.securitiesById.get(secId);
    if (!from) errors.push('Choose a source account of this household.');
    if (!to) errors.push('Choose a destination account of this household.');
    if (from && to && from.id === to.id) errors.push('A transfer needs two different accounts.');
    if (!sec) errors.push('Choose a security of this household.');
    if (!tradeDate) errors.push('The trade date must be a date like 2025-01-31.');
    if (from && to && from.account_type !== to.account_type) {
      errors.push('Shares cannot be transferred between a taxable account and an IRA.');
    }
    if (errors.length) return this.getTransfers(ctx, hid, { errors, status: 422 });

    const outcome = await this.mutex(hid).run(async () => {
      const fresh = await data.loadHousehold(this.pool, hid);
      const baseline = data.compute(fresh);
      const baseShorts = new Set(baseline.shorts.map((s) => s.id));
      const idRow = await this.pool.query("SELECT nextval('app_txn_id_seq')::bigint AS id");
      const newId = Number(idRow.rows[0].id);
      const candidate = {
        id: newId,
        accountId: from.id,
        securityId: sec.id,
        kind: 'transfer',
        date: tradeDate,
        quantity: Dec.zero(),
        amount: Dec.zero(),
        splitNew: null,
        splitOld: null,
        toAccountId: to.id,
        ref: null,
        memo: null,
      };
      const trial = data.compute(fresh, { transactions: [candidate] });
      const newShorts = trial.shorts.filter((s) => !baseShorts.has(s.id));
      if (newShorts.length) {
        return {
          errors: [
            newShorts.some((s) => s.id === newId)
              ? 'That account holds no shares of ' + sec.symbol + ' on ' + tradeDate + '.'
              : 'This transfer would leave a later transaction short of shares.',
          ],
        };
      }
      await this.pool.query(
        `INSERT INTO app_transactions (id, account_id, security_id, kind, trade_date, quantity, amount,
            split_new, split_old, to_account_id, ref, memo)
         VALUES ($1,$2,$3,'transfer',$4,NULL,NULL,NULL,NULL,$5,NULL,NULL)`,
        [String(newId), String(from.id), String(sec.id), tradeDate, String(to.id)]
      );
      data.bumpVersion(hid);
      return { ok: true };
    });

    if (outcome.errors) return this.getTransfers(ctx, hid, { errors: outcome.errors, status: 422 });
    return this.getTransfers(ctx, hid, { message: 'The transfer is recorded.', messageKind: 'ok' });
  }

  // ------------------------------------------------------------- accounts

  async getAccount(ctx, aid, extra) {
    const acc = await this.accountRow(aid);
    if (!acc) return this.notFound(ctx);
    if (!(await this.canSee(ctx.user, acc.household_id))) return this.forbidden(ctx);
    const d = await data.loadHousehold(this.pool, acc.household_id);
    const h = d.household;
    const importRows = await this.pool.query(
      `SELECT filename, imported_count, duplicate_count, to_char(created_at, 'YYYY-MM-DD HH24:MI') AS created_at_text
         FROM app_imports WHERE account_id = $1 ORDER BY id DESC`,
      [String(aid)]
    );
    const methodChanges = (d.methodChanges.get(aid) || [])
      .slice()
      .sort((a, b) => (a.effective_from < b.effective_from ? 1 : a.effective_from > b.effective_from ? -1 : b.id - a.id));
    const transactions = d.transactions
      .filter((t) => t.accountId === aid)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id))
      .map((t) => {
        const sec = d.securitiesById.get(t.securityId);
        let quantityText = '';
        if (t.kind === 'split') quantityText = (t.splitNew || '') + ':' + (t.splitOld || '');
        else if (t.kind !== 'dividend' && t.kind !== 'transfer') quantityText = formatQuantity(t.quantity);
        let amountText = '';
        if (t.kind !== 'split' && t.kind !== 'transfer') {
          amountText = formatAmount(t.amount) + ' ' + (sec ? sec.currency : '');
        }
        let note = t.memo || t.description || '';
        if (t.kind === 'transfer') {
          const to = d.accountsById.get(t.toAccountId);
          note = 'Moved to ' + (to ? to.name : 'another account') + (note ? ' - ' + note : '');
        }
        return {
          id: t.id,
          kind: t.kind,
          kindLabel: kindLabel(t.kind),
          date: t.date,
          symbol: sec ? sec.symbol : '',
          ref: t.ref,
          quantityText,
          amountText,
          note,
        };
      });
    return http.sendHtml(
      ctx.res,
      (extra && extra.status) || 200,
      views.accountPage(
        ctx,
        Object.assign(
          {
            account: acc,
            household: h,
            canEdit: this.canEdit(ctx.user, acc.household_id),
            currentMethod: currentMethodFor(d, acc, dates.todayUTC()),
            methodChanges,
            imports: importRows.rows,
            transactions,
          },
          extra || {}
        )
      )
    );
  }

  async getLots(ctx, aid) {
    const acc = await this.accountRow(aid);
    if (!acc) return this.notFound(ctx);
    if (!(await this.canSee(ctx.user, acc.household_id))) return this.forbidden(ctx);
    const d = await data.loadHousehold(this.pool, acc.household_id);
    const result = data.compute(d);
    const today = dates.todayUTC();
    const lots = [];
    for (const [key, list] of result.lotLists) {
      if (Number(key.split(':')[0]) !== aid) continue;
      for (const lot of list) {
        if (!lot.qty.isPositive()) continue;
        const sec = d.securitiesById.get(lot.securityId);
        lots.push({
          lotId: lot.lotId,
          symbol: sec ? sec.symbol : '',
          quantityText: formatQuantity(lot.qty),
          basis: lot.basis,
          acqDate: lot.acqDate,
          holdStart: lot.holdStart,
          washAdjusted: lot.washAdjusted,
          long: dates.isLongTerm(lot.holdStart, today),
          _order: list.indexOf(lot),
        });
      }
    }
    lots.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : a._order - b._order));
    return http.sendHtml(ctx.res, 200, views.lotsPage(ctx, { account: acc, lots, today }));
  }

  async postMethod(ctx, aid) {
    const acc = await this.accountRow(aid);
    if (!acc) return this.notFound(ctx);
    if (!(await this.canSee(ctx.user, acc.household_id))) return this.forbidden(ctx);
    if (!this.canEdit(ctx.user, acc.household_id)) return this.forbidden(ctx, 'Your role cannot change the lot method.');
    const checked = validate.validateMethodChange(ctx.form);
    if (checked.errors) return this.getAccount(ctx, aid, { errors: checked.errors, status: 422 });
    await this.pool.query(
      'INSERT INTO lot_method_changes (account_id, effective_from, lot_method) VALUES ($1,$2,$3)',
      [String(aid), checked.value.effectiveFrom, checked.value.lotMethod]
    );
    data.bumpVersion(acc.household_id);
    return this.getAccount(ctx, aid, {
      message: 'From ' + checked.value.effectiveFrom + ' this account sells by ' + checked.value.lotMethod + '.',
      messageKind: 'ok',
    });
  }

  async getNewTransaction(ctx, aid, extra) {
    const acc = await this.accountRow(aid);
    if (!acc) return this.notFound(ctx);
    if (!(await this.canSee(ctx.user, acc.household_id))) return this.forbidden(ctx);
    if (!this.canEdit(ctx.user, acc.household_id)) return this.forbidden(ctx, 'Your role cannot record transactions.');
    const d = await data.loadHousehold(this.pool, acc.household_id);
    const kind = String((extra && extra.kind) || ctx.query.get('kind') || 'buy').toLowerCase();
    const securityIdText = String((extra && extra.securityId) || ctx.query.get('security_id') || '');
    const securityId = /^\d+$/.test(securityIdText) ? Number(securityIdText) : null;
    const securities = d.securities.slice().sort((a, b) => (a.symbol < b.symbol ? -1 : 1));

    let lots = [];
    let selectedSymbol = '';
    if (kind === 'sell' && securityId !== null && d.securitiesById.has(securityId)) {
      const result = data.compute(d);
      const list = result.lotLists.get(aid + ':' + securityId) || [];
      const grouped = new Map();
      for (const lot of list) {
        if (!lot.qty.isPositive()) continue;
        let g = grouped.get(lot.lotId);
        if (!g) {
          g = { lotId: lot.lotId, qty: Dec.zero(), basis: 0n, acqDate: lot.acqDate, holdStart: lot.holdStart };
          grouped.set(lot.lotId, g);
        }
        g.qty = g.qty.add(lot.qty);
        g.basis += lot.basis;
        if (lot.holdStart < g.holdStart) g.holdStart = lot.holdStart;
      }
      lots = Array.from(grouped.values()).map((g) => ({
        lotId: g.lotId,
        quantityText: formatQuantity(g.qty),
        basis: g.basis,
        acqDate: g.acqDate,
        holdStart: g.holdStart,
      }));
      const sec = d.securitiesById.get(securityId);
      selectedSymbol = sec ? sec.symbol : '';
    }

    const today = dates.todayUTC();
    return http.sendHtml(
      ctx.res,
      (extra && extra.status) || 200,
      views.newTransactionPage(
        ctx,
        Object.assign(
          {
            account: acc,
            securities,
            kind: ['buy', 'sell', 'reinvest', 'dividend', 'split'].includes(kind) ? kind : 'buy',
            securityId,
            selectedSymbol,
            lots,
            currentMethod: currentMethodFor(d, acc, today),
          },
          extra || {}
        )
      )
    );
  }

  async postTransaction(ctx, aid) {
    const acc = await this.accountRow(aid);
    if (!acc) return this.notFound(ctx);
    if (!(await this.canSee(ctx.user, acc.household_id))) return this.forbidden(ctx);
    if (!this.canEdit(ctx.user, acc.household_id)) return this.forbidden(ctx, 'Your role cannot record transactions.');
    const hid = acc.household_id;
    const d = await data.loadHousehold(this.pool, hid);
    const checked = validate.validateTransaction(ctx.form, acc, d);
    const formValues = {
      kind: String(ctx.form.get('kind') || 'buy'),
      securityId: ctx.form.get('security_id') || '',
      tradeDate: ctx.form.get('trade_date') || '',
      quantity: ctx.form.get('quantity') || '',
      price: ctx.form.get('price') || '',
      fee: ctx.form.get('fee') || '',
      amount: ctx.form.get('amount') || '',
      ratio: ctx.form.get('ratio') || '',
      memo: ctx.form.get('memo') || '',
    };
    if (checked.errors) {
      return this.getNewTransaction(ctx, aid, Object.assign({ errors: checked.errors, status: 422 }, formValues));
    }
    const v = checked.value;

    const outcome = await this.mutex(hid).run(async () => {
      const fresh = await data.loadHousehold(this.pool, hid);
      const baseline = data.compute(fresh);
      const baseShorts = new Set(baseline.shorts.map((s) => s.id));
      const idRow = await this.pool.query("SELECT nextval('app_txn_id_seq')::bigint AS id");
      const newId = Number(idRow.rows[0].id);
      const candidate = {
        id: newId,
        accountId: aid,
        securityId: v.securityId,
        kind: v.kind,
        date: v.tradeDate,
        quantity: v.quantity,
        amount: v.amount,
        splitNew: v.splitNew,
        splitOld: v.splitOld,
        toAccountId: null,
        ref: null,
        memo: v.memo,
      };
      const extraSaleLots = new Map();
      if (v.lotPicks.length) extraSaleLots.set(newId, v.lotPicks);
      const trial = data.compute(fresh, { transactions: [candidate], saleLots: extraSaleLots });
      const newShorts = trial.shorts.filter((s) => !baseShorts.has(s.id));
      if (newShorts.length) {
        return {
          errors: [
            newShorts.some((s) => s.id === newId)
              ? 'This account does not hold those shares on ' + v.tradeDate + '.'
              : 'Recording this would leave a later transaction short of shares.',
          ],
        };
      }
      await this.pool.transaction(async (c) => {
        await c.query(
          `INSERT INTO app_transactions (id, account_id, security_id, kind, trade_date, quantity, amount,
              split_new, split_old, to_account_id, ref, memo)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,NULL,$10)`,
          [
            String(newId),
            String(aid),
            String(v.securityId),
            v.kind,
            v.tradeDate,
            v.kind === 'split' || v.kind === 'dividend' ? null : v.quantity.toString(),
            v.kind === 'split' ? null : v.amount.toString(),
            v.splitNew === null ? null : String(v.splitNew),
            v.splitOld === null ? null : String(v.splitOld),
            v.memo,
          ]
        );
        for (const p of v.lotPicks) {
          await c.query('INSERT INTO app_sale_lots (txn_id, lot_id, quantity) VALUES ($1,$2,$3)', [
            String(newId),
            String(p.lotId),
            p.qty.toString(),
          ]);
        }
      });
      data.bumpVersion(hid);
      return { ok: true };
    });

    if (outcome.errors) {
      return this.getNewTransaction(ctx, aid, Object.assign({ errors: outcome.errors, status: 422 }, formValues));
    }
    return http.redirect(ctx.res, '/accounts/' + aid, 303);
  }

  // -------------------------------------------------------------- imports

  // R4.7: over the size this installation allows, nothing is imported.
  async importTooLarge(ctx, aid, filename) {
    const acc = await this.accountRow(aid);
    if (!acc) return this.notFound(ctx);
    if (!(await this.canSee(ctx.user, acc.household_id))) return this.forbidden(ctx);
    if (!this.canEdit(ctx.user, acc.household_id)) return this.forbidden(ctx, 'Your role cannot import statements.');
    return this.getAccount(ctx, aid, {
      status: 413,
      importResult: {
        status: 'rejected',
        filename,
        errors: [
          {
            line: 0,
            message:
              'The file is larger than the ' + this.config.importMaxBytes + ' bytes this installation allows, so nothing was imported.',
          },
        ],
      },
    });
  }

  async postImport(ctx, aid) {
    const acc = await this.accountRow(aid);
    if (!acc) return this.notFound(ctx);
    if (!(await this.canSee(ctx.user, acc.household_id))) return this.forbidden(ctx);
    if (!this.canEdit(ctx.user, acc.household_id)) return this.forbidden(ctx, 'Your role cannot import statements.');
    const hid = acc.household_id;
    const file = ctx.files.find((f) => f.name === 'file') || ctx.files[0];
    if (!file) {
      return this.getAccount(ctx, aid, { errors: ['Choose a statement file to import.'], status: 422 });
    }
    const filename = String(file.filename || 'statement.csv');
    if (file.data.length > this.config.importMaxBytes) {
      return this.importTooLarge(ctx, aid, filename);
    }

    const outcome = await this.mutex(hid).run(async () => {
      const fresh = await data.loadHousehold(this.pool, hid);
      const existing = new Map();
      for (const t of fresh.transactions) {
        if (t.accountId !== aid || !t.ref) continue;
        existing.set(t.ref, t);
      }
      const parsed = importer.parseStatement(file.data, acc, fresh, existing);
      if (parsed.errors) return { errors: parsed.errors };

      const rows = parsed.rows;
      let ids = [];
      if (rows.length) {
        const idRows = await this.pool.query(
          "SELECT nextval('app_txn_id_seq')::bigint AS id FROM generate_series(1, $1)",
          [String(rows.length)]
        );
        ids = idRows.rows.map((r) => Number(r.id));
      }
      const candidates = rows.map((row, i) => ({
        id: ids[i],
        accountId: aid,
        securityId: row.securityId,
        kind: row.kind,
        date: row.date,
        quantity: row.quantity,
        amount: row.amount,
        splitNew: row.splitNew,
        splitOld: row.splitOld,
        toAccountId: null,
        ref: row.ref,
        memo: null,
        description: row.description,
      }));
      const lineById = new Map(candidates.map((c, i) => [c.id, rows[i].line]));

      const baseline = data.compute(fresh);
      const baseShorts = new Set(baseline.shorts.map((s) => s.id));
      const trial = data.compute(fresh, { transactions: candidates });
      const newShorts = trial.shorts.filter((s) => !baseShorts.has(s.id));
      if (newShorts.length) {
        const errs = newShorts.map((s) => ({
          line: lineById.has(s.id) ? lineById.get(s.id) : 0,
          message:
            s.kind === 'transfer'
              ? 'This transfer would have no shares to move once the file is applied.'
              : 'This sale would be short of shares once the file is applied.',
        }));
        errs.sort((a, b) => a.line - b.line);
        return { errors: errs };
      }

      await this.pool.transaction(async (c) => {
        await c.query('SELECT pg_advisory_xact_lock($1, $2)', [String(WRITE_LOCK_CLASS), String(hid)]);
        const imp = await c.query(
          'INSERT INTO app_imports (account_id, filename, imported_count, duplicate_count) VALUES ($1,$2,$3,$4) RETURNING id',
          [String(aid), filename, String(candidates.length), String(parsed.duplicates)]
        );
        const importId = imp.rows[0].id;
        for (const cand of candidates) {
          await c.query(
            `INSERT INTO app_transactions (id, account_id, security_id, kind, trade_date, quantity, amount,
                split_new, split_old, to_account_id, ref, memo, description, import_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,$10,NULL,$11,$12)`,
            [
              String(cand.id),
              String(aid),
              String(cand.securityId),
              cand.kind,
              cand.date,
              cand.kind === 'split' || cand.kind === 'dividend' ? null : cand.quantity.toString(),
              cand.kind === 'split' ? null : cand.amount.toString(),
              cand.splitNew === null ? null : String(cand.splitNew),
              cand.splitOld === null ? null : String(cand.splitOld),
              cand.ref,
              cand.description,
              String(importId),
            ]
          );
        }
      });
      data.bumpVersion(hid);
      return { ok: true, imported: candidates.length, duplicates: parsed.duplicates };
    });

    if (outcome.errors) {
      return this.getAccount(ctx, aid, {
        status: 422,
        importResult: { status: 'rejected', filename, errors: outcome.errors },
      });
    }
    return this.getAccount(ctx, aid, {
      importResult: {
        status: 'imported',
        filename,
        imported: outcome.imported,
        duplicates: outcome.duplicates,
      },
    });
  }

  // -------------------------------------------------------------- reports

  async getYear(ctx, hid, year, extra) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    const h = await this.household(hid);
    if (!h) return this.notFound(ctx);
    const d = await data.loadHousehold(this.pool, hid);
    const result = data.compute(d);
    const state = await locks.loadLockState(this.pool, hid);
    const view = await locks.yearView(this.pool, d, result, state, year);
    const locked = locks.isLocked(state, year);
    const years = await this.yearList(hid, state);
    const mayLock = await this.canLock(ctx.user, hid);
    const yearEnded = dates.todayUTC() > String(year) + '-12-31';
    const inOrder = state.lockThrough === null || year === state.lockThrough + 1;
    let lockHint = 'Only an owner of this household or an assigned tax preparer can lock a tax year.';
    if (mayLock && !yearEnded) lockHint = 'A tax year can be locked only once it has ended.';
    else if (mayLock && !inOrder) lockHint = 'Tax years are locked in order: ' + (state.lockThrough + 1) + ' is next.';
    let lockedBy = null;
    if (locked) {
      const row = state.appYears.get(year);
      // The name is the one recorded when the year was locked, so the page of
      // a locked year does not change afterwards (R8.3).
      if (row && row.locked_by_name) lockedBy = row.locked_by_name;
    }
    return http.sendHtml(
      ctx.res,
      (extra && extra.status) || 200,
      views.yearPage(
        ctx,
        Object.assign(
          {
            household: h,
            year,
            locked,
            lockedBy,
            totals: view.totals,
            rows: view.rows,
            years,
            canLock: mayLock && yearEnded && inOrder && !locked,
            lockHint,
          },
          extra || {}
        )
      )
    );
  }

  async getYearCsv(ctx, hid, year, kind) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    const h = await this.household(hid);
    if (!h) return this.notFound(ctx);
    const d = await data.loadHousehold(this.pool, hid);
    const result = data.compute(d);
    const state = await locks.loadLockState(this.pool, hid);
    const view = await locks.yearView(this.pool, d, result, state, year);
    const content = kind === 'summary' ? view.summaryCsv : view.realizedCsv;
    return http.sendCsv(ctx.res, kind + '-' + year + '.csv', content);
  }

  async getUnrealizedCsv(ctx, hid) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    const h = await this.household(hid);
    if (!h) return this.notFound(ctx);
    const d = await data.loadHousehold(this.pool, hid);
    const result = data.compute(d);
    return http.sendCsv(ctx.res, 'unrealized.csv', reports.unrealizedCsv(result, d));
  }

  async postLock(ctx, hid, year) {
    if (!(await this.canSee(ctx.user, hid))) return this.forbidden(ctx);
    if (!(await this.canLock(ctx.user, hid))) return this.forbidden(ctx, 'Your role cannot lock a tax year.');
    const d = await data.loadHousehold(this.pool, hid);

    const outcome = await this.mutex(hid).run(async () => {
      const fresh = await data.loadHousehold(this.pool, hid);
      const result = data.compute(fresh);
      return locks.lockYear(this.pool, fresh, result, year, ctx.user);
    });

    if (!outcome.ok) {
      const message =
        outcome.reason === 'not-ended'
          ? 'That tax year has not ended yet, so it cannot be locked.'
          : outcome.reason === 'already-locked'
            ? 'That tax year is already locked.'
            : 'Tax years are locked in order; an earlier year is still open.';
      return this.getYear(ctx, hid, year, { errors: [message], status: 409 });
    }
    data.bumpVersion(hid);
    if (this.onMailQueued) this.onMailQueued();
    return this.getYear(ctx, hid, year, {
      message: 'Tax year ' + year + ' is locked. A summary email is on its way to everyone in the household.',
      messageKind: 'ok',
    });
  }
}

function intOrNull(value) {
  const t = String(value === undefined || value === null ? '' : value).trim();
  return /^\d+$/.test(t) ? Number(t) : null;
}

function kindLabel(kind) {
  switch (kind) {
    case 'buy':
      return 'Buy';
    case 'sell':
      return 'Sell';
    case 'reinvest':
      return 'Reinvest';
    case 'dividend':
      return 'Dividend';
    case 'split':
      return 'Split';
    case 'transfer':
      return 'Transfer';
    default:
      return kind;
  }
}

function currentMethodFor(d, account, date) {
  const changes = d.methodChanges.get(account.id) || [];
  let best = null;
  for (const c of changes) {
    if (c.effective_from <= date) {
      if (!best || c.effective_from > best.effective_from || (c.effective_from === best.effective_from && c.id > best.id)) {
        best = c;
      }
    }
  }
  return best ? best.lot_method : account.lot_method;
}

function decodePath(pathname) {
  try {
    const decoded = decodeURIComponent(pathname);
    for (const ch of decoded) {
      const code = ch.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) return null;
    }
    return decoded;
  } catch (_) {
    return null;
  }
}

function logError(where, err) {
  // R11.6: never log a password, token or session identifier.
  process.stderr.write('[lotbook] ' + where + ': ' + (err && err.message ? err.message : String(err)) + '\n');
}

module.exports = { App, logError };
