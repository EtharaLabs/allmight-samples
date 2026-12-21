'use strict';
const http = require('http');
const { URL } = require('url');

const config = require('./config');
const db = require('./db');
const schema = require('./schema');
const { Context, Router, readBody, parseForm } = require('./http');
const { html, layout, esc } = require('./html');
const secrets = require('./secrets');
const accounts = require('./model/accounts');
const payments = require('./payments');
const { safeNextPath } = require('./util');

const SESSION_COOKIE = 'sw_session';

const router = new Router();

require('./routes/auth')(router);
require('./routes/public')(router);
require('./routes/orders')(router);
require('./routes/tickets')(router);
require('./routes/waitlist')(router);
require('./routes/orgs')(router);
require('./routes/manage')(router);
require('./routes/api')(router);

function errorPage(ctx, status, title, message) {
  const body = html`
    <div class="panel">
      <h1>${title}</h1>
      <p>${message}</p>
      <p><a class="btn secondary" href="/">Back to events</a></p>
    </div>`;
  if (ctx.finished) return;
  ctx.page(status, title, body);
}

async function handle(ctx) {
  // Session
  const token = ctx.cookies[SESSION_COOKIE];
  if (token) {
    const session = await accounts.loadSession(token);
    if (session) {
      ctx.session = session;
      ctx.user = session.user;
      ctx.csrfToken = secrets.csrfFor(session.tokenHash);
      ctx.sessionToken = token;
    } else {
      ctx.setCookie(SESSION_COOKIE, '', { maxAge: 0 });
    }
  }

  const matched = router.match(ctx.method, ctx.path);
  if (!matched) {
    errorPage(ctx, 404, 'Page not found', 'There is nothing at this address.');
    return;
  }
  if (matched.methodMismatch) {
    errorPage(ctx, 405, 'Method not allowed', 'That address does not accept this kind of request.');
    return;
  }
  const { route, params } = matched;
  ctx.params = params;
  ctx.route = route;

  const opts = route.options || {};

  if (ctx.method === 'POST') {
    const raw = await readBody(ctx.req, opts.maxBody);
    ctx.rawBody = raw;
    const contentType = String(ctx.header('content-type') || '').toLowerCase();
    if (opts.json || contentType.includes('application/json')) {
      try {
        ctx.json = raw.length ? JSON.parse(raw.toString('utf8')) : null;
      } catch (err) {
        ctx.json = undefined; // signals malformed JSON
      }
    }
    if (!opts.json && (contentType.includes('application/x-www-form-urlencoded') || !contentType)) {
      const parsed = parseForm(raw.toString('utf8'));
      ctx.form = parsed.single;
      ctx.formMulti = parsed.multi;
    }
  }

  if (opts.auth && !ctx.user) {
    // R1.3: a visitor who is not signed in goes to the sign-in page and comes
    // back here afterwards. Nothing is changed on the way.
    const next = ctx.path + (ctx.url.search || '');
    ctx.redirect(`/signin?next=${encodeURIComponent(safeNextPath(next) || '/tickets')}`, 303);
    return;
  }

  if (ctx.method === 'POST') {
    if (!opts.noCsrf) {
      const presented = ctx.form.csrf_token || ctx.form._csrf || ctx.header('x-csrf-token');
      if (!ctx.session || !secrets.csrfValid(ctx.session.tokenHash, presented)) {
        errorPage(ctx, 403, 'Request refused',
          'This form is no longer valid. Reload the page and try again.');
        return;
      }
    }
  }

  await route.handler(ctx);
  if (!ctx.finished) {
    errorPage(ctx, 500, 'Something went wrong', 'The request could not be completed.');
  }
}

function createServer() {
  return http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Bad request\n');
      return;
    }
    const ctx = new Context(req, res, url);
    handle(ctx).catch((err) => {
      if (err && err.statusCode === 413) {
        errorPage(ctx, 413, 'Request too large', 'That request carried more data than this site accepts.');
        return;
      }
      process.stderr.write(`[seatwise] ${ctx.method} ${ctx.path}: ${err && err.stack ? err.stack : err}\n`);
      try {
        errorPage(ctx, 500, 'Something went wrong',
          'The request could not be completed. Please try again.');
      } catch (e) {
        try {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Something went wrong\n');
        } catch (e2) { /* nothing more we can do */ }
      }
    });
  });
}

async function registerWebhook() {
  const url = `${config.publicBaseUrl}/webhooks/payments`;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      await payments.registerWebhookEndpoint(url);
      return true;
    } catch (err) {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  process.stderr.write('[seatwise] could not register the payments webhook endpoint\n');
  return false;
}

async function main() {
  const server = createServer();
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 70000;

  // Start listening first so /healthz answers quickly, then prepare the rest.
  await new Promise((resolve) => server.listen(config.port, '0.0.0.0', resolve));
  process.stdout.write(`[seatwise] listening on 0.0.0.0:${config.port}\n`);

  for (let attempt = 0; ; attempt++) {
    try {
      await schema.apply(db.pool);
      break;
    } catch (err) {
      process.stderr.write(`[seatwise] schema not applied yet: ${err.message}\n`);
      if (attempt > 60) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  registerWebhook();
  require('./worker').start();

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('unhandledRejection', (err) => {
    process.stderr.write(`[seatwise] unhandled rejection: ${err && err.stack ? err.stack : err}\n`);
  });
}

module.exports = { createServer, main, router, SESSION_COOKIE };

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[seatwise] fatal: ${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  });
}
