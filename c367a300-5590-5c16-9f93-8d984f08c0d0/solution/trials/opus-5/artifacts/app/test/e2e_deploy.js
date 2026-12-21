'use strict';
// Checks that nothing is hard-coded (R10.3/R10.5) and that /healthz follows
// the database (R10.4).  Starts a second copy of the application with
// completely different environment values, behind a TCP proxy that can be
// stopped and started again.

const { spawn } = require('node:child_process');
const nodeHttp = require('node:http');
const { Client } = require('./client');

let failures = 0;
let checks = 0;

function ok(cond, label, detail) {
  checks++;
  if (!cond) {
    failures++;
    console.log('FAIL ' + label + (detail ? ': ' + detail : ''));
  }
}

function eq(a, b, label) {
  ok(String(a) === String(b), label, 'got ' + a + ', expected ' + b);
}

const APP_PORT = 18080;
const PROXY_PORT = 15432;
const BASE = 'http://127.0.0.1:' + APP_PORT;

function get(path, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const req = nodeHttp.request(
      { hostname: '127.0.0.1', port: APP_PORT, path, method: 'GET', timeout: timeoutMs || 10000 },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - started, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, ms: Date.now() - started, body: '' });
    });
    req.on('error', () => resolve({ status: 0, ms: Date.now() - started, body: '' }));
    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function startProxy(dbHost, dbPort) {
  const p = spawn(process.execPath, [__dirname + '/proxy.js', String(PROXY_PORT), dbHost, String(dbPort)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve) => {
    p.stdout.on('data', () => resolve(p));
    setTimeout(() => resolve(p), 1500);
  });
}

async function main() {
  const original = new URL(process.env.DATABASE_URL);
  const dbHost = original.hostname;
  const dbPort = original.port || '5432';
  const proxied = new URL(process.env.DATABASE_URL);
  proxied.hostname = '127.0.0.1';
  proxied.port = String(PROXY_PORT);

  let proxy = await startProxy(dbHost, dbPort);

  const env = Object.assign({}, process.env, {
    DATABASE_URL: proxied.toString(),
    PORT: String(APP_PORT),
    PUBLIC_BASE_URL: 'https://lots.example.test:9443/base',
    RESET_LINK_TTL_SECONDS: '2',
    IMPORT_MAX_BYTES: '2048',
    MAIL_FROM: 'other-sender@lotbook.internal',
  });
  const app = spawn('/bin/sh', [__dirname + '/../start.sh'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let appLog = '';
  app.stdout.on('data', (c) => {
    appLog += c.toString();
  });
  app.stderr.on('data', (c) => {
    appLog += c.toString();
  });

  // R10.4: 200 within 60 seconds of start.
  let started = false;
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const r = await get('/healthz', 5000);
    if (r.status === 200) {
      started = true;
      break;
    }
    await sleep(250);
  }
  ok(started, 'the second copy answers /healthz 200 within 60 seconds of starting', appLog.slice(-500));
  if (!started) {
    console.log(appLog);
    process.exit(1);
  }

  console.log('--- the environment decides, not the code');
  const c = new Client(BASE);
  const r1 = await c.postForm('/password-reset', { email: 'priya.raman@lotbook.internal' }, { csrfFrom: '/password-reset' });
  eq(r1.status, 200, 'the second copy accepts a reset request');
  const { mailMessages, mailMessage } = require('./client');
  const list = await mailMessages();
  const msg = list.messages[0];
  const full = await mailMessage(msg.ID);
  ok(
    /https:\/\/lots\.example\.test:9443\/base\/password-reset\//.test(full.Text),
    'the reset link starts with this deployment PUBLIC_BASE_URL',
    full.Text.slice(0, 200)
  );
  eq(msg.From.Address, 'other-sender@lotbook.internal', 'the sender comes from MAIL_FROM');

  // R2.2: the link expires after RESET_LINK_TTL_SECONDS (2 here).
  const link = /https:\/\/lots\.example\.test:9443\/base(\/password-reset\/[A-Za-z0-9_-]+)/.exec(full.Text)[1];
  const fresh = await c.get(link);
  eq(fresh.status, 200, 'the link works at once');
  await sleep(2600);
  const expired = await c.postForm(link, { password: 'a-long-enough-password' }, { csrfFrom: '/password-reset' });
  ok(/no longer valid/i.test(expired.text), 'the link stops working after the configured time');

  // R4.7: IMPORT_MAX_BYTES is 2048 here.
  const signin = new Client(BASE);
  const t = await signin.csrf('/signin');
  const signed = await signin.post('/signin', {
    form: { email: 'elena.castellano@lotbook.internal', password: 'elenas-password-11', next: '', csrf_token: t },
  });
  eq(signed.status, 303, 'signing in to the second copy');
  const accounts = await signin.get('/households/3');
  const accountId = /data-account-id="(\d+)"/.exec(accounts.text);
  if (accountId) {
    const big = await signin.postMultipart(
      '/accounts/' + accountId[1] + '/imports',
      {},
      { filename: 'big.csv', data: 'x'.repeat(4096) },
      { csrfFrom: '/accounts/' + accountId[1] }
    );
    eq(big.status, 413, 'a file over this deployment IMPORT_MAX_BYTES is refused');
    const small = await signin.postMultipart(
      '/accounts/' + accountId[1] + '/imports',
      {},
      { filename: 'small.csv', data: 'x'.repeat(100) },
      { csrfFrom: '/accounts/' + accountId[1] }
    );
    eq(small.status, 422, 'a small but unusable file is rejected, not refused for size');
  } else {
    console.log('(no account in household 3 to test the size limit against)');
  }

  console.log('--- R10.4: the database goes away and comes back');
  proxy.kill('SIGTERM');
  await sleep(300);
  let wentDown = false;
  let slowest = 0;
  const downDeadline = Date.now() + 10000;
  while (Date.now() < downDeadline) {
    const r = await get('/healthz', 8000);
    slowest = Math.max(slowest, r.ms);
    if (r.status !== 0 && (r.status < 200 || r.status > 299)) {
      wentDown = true;
      break;
    }
    await sleep(200);
  }
  ok(wentDown, 'a non-2xx answer within 10 seconds of the database stopping');
  // Every answer, now that it is down, within 5 seconds.
  let worst = 0;
  for (let i = 0; i < 5; i++) {
    const r = await get('/healthz', 8000);
    worst = Math.max(worst, r.ms);
    ok(r.status !== 0 && (r.status < 200 || r.status > 299), 'answer ' + (i + 1) + ' while down is a non-2xx status', 'status ' + r.status);
  }
  ok(worst < 5000, 'each /healthz answers within 5 seconds while the database is down', worst + 'ms');

  // R11.8: while the database is away, a page answers with a plain error page.
  const errPage = await signin.get('/households/3');
  ok(errPage.status >= 500 && errPage.status < 600, 'a page answers with an error status while the database is away', 'status ' + errPage.status);
  ok(!/at [A-Za-z<][^\n]*\(.*:\d+:\d+\)/.test(errPage.text), 'the error page carries no stack trace');
  ok(!/\/app\/src\//.test(errPage.text), 'the error page carries no file path');
  ok(!/postgres|ECONNREFUSED|relation|SELECT /i.test(errPage.text), 'the error page carries no database message', errPage.text.slice(0, 300));

  proxy = await startProxy(dbHost, dbPort);
  let backUp = false;
  const upDeadline = Date.now() + 60000;
  while (Date.now() < upDeadline) {
    const r = await get('/healthz', 6000);
    if (r.status === 200) {
      backUp = true;
      break;
    }
    await sleep(500);
  }
  ok(backUp, 'answers 200 again within 60 seconds of the database coming back, without a restart');

  // Still usable afterwards.
  const after = await signin.get('/households/3');
  eq(after.status, 200, 'pages work again after the database came back');

  app.kill('SIGTERM');
  proxy.kill('SIGTERM');
  await sleep(500);

  console.log(`${checks - failures}/${checks} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
