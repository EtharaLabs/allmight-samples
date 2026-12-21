'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const { pool } = require('../db');
const config = require('../config');
const booking = require('../booking');

const TOLERANCE_SECONDS = 300;

/** The signing key is read from its file every time and never stored (R14.5). */
function signingKeys() {
  const raw = fs.readFileSync(config.webhookSigningFile);
  const text = raw.toString('utf8');
  const trimmed = text.trim();
  const keys = [trimmed];
  if (text !== trimmed) keys.push(text);
  return keys;
}

function verify(rawBody, header) {
  if (typeof header !== 'string' || !header) return false;
  let t = null;
  const sigs = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) return false;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') {
      if (!/^\d+$/.test(v)) return false;
      t = parseInt(v, 10);
    } else if (k === 'v1') {
      if (!/^[0-9a-fA-F]+$/.test(v)) return false;
      sigs.push(v.toLowerCase());
    }
  }
  if (t === null || !sigs.length) return false;
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - t) > TOLERANCE_SECONDS) return false;

  const payload = Buffer.concat([Buffer.from(`${t}.`, 'utf8'), rawBody]);
  for (const key of signingKeys()) {
    const expected = crypto.createHmac('sha256', key).update(payload).digest('hex');
    for (const s of sigs) {
      if (s.length === expected.length
        && crypto.timingSafeEqual(Buffer.from(s, 'utf8'), Buffer.from(expected, 'utf8'))) return true;
    }
  }
  return false;
}

async function handle(ctx) {
  const header = ctx.req.headers['stripe-signature'];
  if (!verify(ctx.rawBody, Array.isArray(header) ? header[0] : header)) {
    return ctx.json(400, { error: 'invalid signature' });
  }
  let event;
  try {
    event = JSON.parse(ctx.rawBody.toString('utf8'));
  } catch {
    return ctx.json(400, { error: 'invalid payload' });
  }
  if (!event || typeof event !== 'object' || typeof event.id !== 'string' || !event.id) {
    return ctx.json(400, { error: 'invalid event' });
  }

  try {
    await pool.tx(async (c) => {
      // Each event id takes effect at most once (R6.6).
      const first = await c.query(
        'INSERT INTO app_webhook_events(id, type) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING RETURNING id',
        [event.id, String(event.type || '')]);
      if (!first.rows.length) return;
      const obj = event.data && event.data.object ? event.data.object : null;
      if (!obj) return;
      if (event.type === 'checkout.session.completed') {
        await booking.applyCheckoutCompleted(c, obj);
      } else if (event.type === 'refund.created') {
        await booking.applyRefundCreated(c, obj);
      }
      // Any other event type is accepted and ignored.
    });
  } catch (e) {
    console.error('[webhook] processing failed', event.id, e.message);
    return ctx.json(500, { error: 'processing failed' });
  }
  ctx.json(200, { received: true });
}

module.exports = (router) => {
  router.post('/webhooks/payments', handle, { anon: true, csrf: false, rawBody: true, skipSession: true });
};
module.exports.verify = verify;
