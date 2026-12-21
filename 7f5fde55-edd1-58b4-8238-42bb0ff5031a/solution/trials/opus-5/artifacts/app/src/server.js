'use strict';
const http = require('node:http');
const config = require('./config');
const { pool, migrate } = require('./db');
const web = require('./web');
const views = require('./views');
const workers = require('./workers');
const { html } = require('./util');

const { Ctx, Router, HttpError, readBody, parseBody, loadSession, checkCsrf } = web;

const router = new Router();
require('./routes/auth')(router);
require('./routes/booking')(router);
require('./routes/appointments')(router);
require('./routes/clinical')(router);
require('./routes/desk')(router);
require('./routes/admin')(router);
require('./routes/webhook')(router);

// ---------------------------------------------------------------- health

let lastHealthy = 0;
async function healthz(ctx) {
  const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), 3000));
  let ok = false;
  try {
    const r = await Promise.race([
      pool.query('SELECT 1 AS ok').then(() => 'ok', (e) => e),
      timeout,
    ]);
    ok = r === 'ok';
  } catch { ok = false; }
  if (ok) {
    lastHealthy = Date.now();
    ctx.text(200, 'ok');
  } else {
    ctx.text(503, 'database unavailable');
  }
}

// ---------------------------------------------------------------- errors

function errorPage(ctx, status, message) {
  const titles = {
    400: 'Bad request', 403: 'Not allowed', 404: 'Page not found',
    405: 'Method not allowed', 409: 'Conflict', 413: 'Request too large',
    500: 'Something went wrong', 502: 'Service unavailable',
  };
  const title = titles[status] || 'Error';
  const body = html`${views.msg('err', message || title)}
    <p><a href="/">Back to the home page</a></p>`;
  if (ctx.finished) return;
  try {
    views.page(ctx, status, { title, body });
  } catch {
    ctx.send(status, 'text/plain; charset=utf-8', `${status} ${title}`);
  }
}

// -------------------------------------------------------------- dispatch

async function handle(ctx) {
  if (ctx.path === '/healthz') return healthz(ctx);
  if (ctx.path === '/static/app.css') {
    return ctx.send(200, 'text/css; charset=utf-8', views.CSS);
  }
  if (ctx.path === '/favicon.ico') return ctx.send(204, 'image/x-icon', Buffer.alloc(0));

  const match = router.match(ctx.method, ctx.path);
  if (!match) throw new HttpError(404, 'That page does not exist.');
  if (match.methodNotAllowed) throw new HttpError(405, 'That method is not allowed here.');

  ctx.params = match.params;
  const { route } = match;

  if (ctx.method === 'POST' || ctx.method === 'PUT' || ctx.method === 'PATCH' || ctx.method === 'DELETE') {
    ctx.rawBody = await readBody(ctx.req);
    if (!route.opts.rawBody) parseBody(ctx);
  }

  if (!route.opts.skipSession) await loadSession(ctx);

  if (!route.opts.anon && !ctx.user) {
    const next = encodeURIComponent(ctx.path + (ctx.url.search || ''));
    return ctx.redirect(303, `/signin?next=${next}`);
  }

  if ((ctx.method === 'POST' || ctx.method === 'DELETE') && route.opts.csrf !== false) {
    checkCsrf(ctx);
  }

  return route.handler(ctx);
}

const server = http.createServer((req, res) => {
  const ctx = new Ctx(req, res);
  handle(ctx).catch((err) => {
    if (err instanceof HttpError) {
      errorPage(ctx, err.status, err.publicMessage);
      return;
    }
    console.error('[error]', req.method, req.url, err && err.stack ? err.stack : err);
    errorPage(ctx, 500, 'Something went wrong on our side. Please try again.');
  }).catch(() => {
    try { if (!ctx.finished) res.end(); } catch { /* ignore */ }
  });
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

async function ensureSchema() {
  for (let attempt = 0; ; attempt++) {
    try {
      await migrate();
      console.log('[startup] schema ready');
      return;
    } catch (e) {
      console.error('[startup] schema not ready yet:', e.message);
      await new Promise((r) => setTimeout(r, Math.min(2000 + attempt * 500, 10000)));
    }
  }
}

async function main() {
  // Listen first so /healthz can answer even while the database is still coming up.
  await new Promise((resolve) => server.listen(config.port, '0.0.0.0', resolve));
  console.log(`[startup] listening on 0.0.0.0:${config.port}`);
  await ensureSchema();
  workers.start();
  workers.registerWebhookEndpoint().catch((e) => console.error('[startup] webhook registration', e.message));
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[startup] failed', e);
    process.exit(1);
  });
}

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

module.exports = { server, main, router };
