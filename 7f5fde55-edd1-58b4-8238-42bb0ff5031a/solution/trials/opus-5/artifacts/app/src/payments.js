'use strict';
// Client for the Stripe-compatible payment provider named in PAYMENTS_API_URL.

const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');
const config = require('./config');

function formEncode(obj, prefix, out) {
  out = out || [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object' && !Array.isArray(v)) formEncode(v, key, out);
    else if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (typeof item === 'object') formEncode(item, `${key}[${i}]`, out);
        else out.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`);
      });
    } else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

function request(method, path, body, headers = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const url = new URL(config.paymentsApiUrl + path);
    const mod = url.protocol === 'https:' ? https : http;
    let payload = null;
    const hdrs = Object.assign({ Accept: 'application/json' }, headers);
    if (body) {
      payload = Buffer.from(formEncode(body).join('&'), 'utf8');
      hdrs['Content-Type'] = 'application/x-www-form-urlencoded';
      hdrs['Content-Length'] = payload.length;
    }
    const req = mod.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: hdrs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        if (res.statusCode >= 200 && res.statusCode < 300) resolve({ status: res.statusCode, body: json, text, headers: res.headers });
        else {
          const err = new Error(`payments ${method} ${path} -> ${res.statusCode}: ${text.slice(0, 300)}`);
          err.status = res.statusCode;
          err.body = json;
          reject(err);
        }
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('payments request timed out')); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function createCheckoutSession({ amountCents, productName, customerEmail, appointmentId, successUrl, cancelUrl, idempotencyKey }) {
  const body = {
    mode: 'payment',
    success_url: successUrl,
    cancel_url: cancelUrl,
    customer_email: customerEmail,
    metadata: { appointment_id: String(appointmentId) },
    line_items: [{
      price_data: {
        currency: 'usd',
        unit_amount: amountCents,
        product_data: { name: productName },
      },
      quantity: 1,
    }],
  };
  const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {};
  const r = await request('POST', '/v1/checkout/sessions', body, headers);
  return r.body;
}

async function expireSession(id) {
  if (!id) return null;
  const r = await request('POST', `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`, {});
  return r.body;
}

async function getSession(id) {
  const r = await request('GET', `/v1/checkout/sessions/${encodeURIComponent(id)}`);
  return r.body;
}

async function createRefund({ paymentIntent, amountCents, appointmentId, idempotencyKey }) {
  const body = {
    payment_intent: paymentIntent,
    amount: amountCents,
    metadata: { appointment_id: String(appointmentId) },
  };
  const r = await request('POST', '/v1/refunds', body, { 'Idempotency-Key': idempotencyKey });
  return r.body;
}

async function registerWebhook(url) {
  const r = await request('POST', '/v1/webhook_endpoints', { url });
  return r.body;
}

module.exports = { createCheckoutSession, expireSession, getSession, createRefund, registerWebhook, request };
