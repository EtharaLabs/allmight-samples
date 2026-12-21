'use strict';
const db = require('../db');
const tz = require('../tz');
const config = require('../config');
const payments = require('../payments');
const scanModel = require('../model/scan');
const checkout = require('../model/checkout');
const { isValidFreeText } = require('../util');

const MAX_BATCH = 1000;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validGate(v) {
  return typeof v === 'string' && isValidFreeText(v, 1, 40);
}

function validToken(v) {
  return typeof v === 'string' && v.length >= 1 && v.length <= 500 && !/[\u0000-\u001f]/.test(v);
}

module.exports = function register(router) {
  // ------------------------------------------------------------- healthz
  router.get('/healthz', async (ctx) => {
    let ok = false;
    try {
      const probe = db.query('select 1 as ok');
      const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 3000));
      const result = await Promise.race([probe.catch(() => null), timeout]);
      ok = !!(result && result.rows && result.rows.length);
    } catch (err) {
      ok = false;
    }
    ctx.send(ok ? 200 : 503, 'text/plain; charset=utf-8', ok ? 'ok\n' : 'database unavailable\n');
  });

  // ---------------------------------------------------------- online scan
  router.post('/api/scan', async (ctx) => {
    const device = await scanModel.authenticateDevice(ctx.header('authorization'));
    if (!device) {
      ctx.sendJson(401, { error: 'unauthorized' });
      return;
    }
    const body = ctx.json;
    if (!isPlainObject(body) || !validToken(body.token) || !validGate(body.gate)) {
      ctx.sendJson(400, { error: 'invalid request' });
      return;
    }
    const results = await scanModel.processScans(device, [{
      scanId: undefined,
      token: body.token,
      gate: body.gate,
      scannedAt: new Date(),
    }], false);
    ctx.sendJson(200, results[0]);
  }, { noCsrf: true, json: true });

  // --------------------------------------------------------- offline sync
  router.post('/api/scan/batch', async (ctx) => {
    const device = await scanModel.authenticateDevice(ctx.header('authorization'));
    if (!device) {
      ctx.sendJson(401, { error: 'unauthorized' });
      return;
    }
    const body = ctx.json;
    if (!isPlainObject(body) || !Array.isArray(body.scans) || body.scans.length > MAX_BATCH) {
      ctx.sendJson(400, { error: 'invalid request' });
      return;
    }
    const inputs = [];
    for (const row of body.scans) {
      if (!isPlainObject(row)) {
        ctx.sendJson(400, { error: 'invalid request' });
        return;
      }
      const scanId = row.scan_id;
      if (typeof scanId !== 'string' || scanId.length < 1 || scanId.length > 64) {
        ctx.sendJson(400, { error: 'invalid request' });
        return;
      }
      if (!validToken(row.token) || !validGate(row.gate)) {
        ctx.sendJson(400, { error: 'invalid request' });
        return;
      }
      const scannedAt = tz.parseRfc3339(row.scanned_at);
      if (!scannedAt) {
        ctx.sendJson(400, { error: 'invalid request' });
        return;
      }
      inputs.push({ scanId, token: row.token, gate: row.gate, scannedAt });
    }
    const results = await scanModel.processScans(device, inputs, true);
    ctx.sendJson(200, results);
  }, { noCsrf: true, json: true, maxBody: 4 * 1024 * 1024 });

  // ------------------------------------------------------------ webhooks
  router.post('/webhooks/payments', async (ctx) => {
    const secret = config.webhookSigningSecret();
    const signature = ctx.header('stripe-signature');
    const raw = ctx.rawBody || Buffer.alloc(0);
    if (!payments.verifySignature(raw, signature, secret, Date.now(), 300)) {
      ctx.sendJson(400, { error: 'invalid signature' });
      return;
    }
    let event;
    try {
      event = JSON.parse(raw.toString('utf8'));
    } catch (err) {
      ctx.sendJson(400, { error: 'invalid payload' });
      return;
    }
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      ctx.sendJson(400, { error: 'invalid payload' });
      return;
    }
    const providerEventId = typeof event.id === 'string' && event.id ? event.id : null;
    if (providerEventId) {
      const inserted = await db.one(
        `insert into app_webhook_events (provider_event_id, type) values ($1, $2)
         on conflict (provider_event_id) do nothing returning provider_event_id`,
        [providerEventId, event.type],
      );
      if (!inserted) {
        // Already handled: a repeat delivery changes nothing more.
        ctx.sendJson(200, { received: true, duplicate: true });
        return;
      }
    }
    try {
      await checkout.handleEvent(event);
    } catch (err) {
      process.stderr.write(`[seatwise] webhook ${event.type}: ${err && err.stack ? err.stack : err}\n`);
      if (providerEventId) {
        // Let the provider retry this delivery.
        await db.query('delete from app_webhook_events where provider_event_id = $1',
          [providerEventId]).catch(() => {});
      }
      ctx.sendJson(500, { error: 'processing failed' });
      return;
    }
    ctx.sendJson(200, { received: true });
  }, { noCsrf: true, json: true });
};
