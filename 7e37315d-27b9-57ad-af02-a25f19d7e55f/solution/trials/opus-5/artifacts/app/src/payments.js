'use strict';
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');
const config = require('./config');

function flatten(prefix, value, out) {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => flatten(`${prefix}[${i}]`, v, out));
  } else if (typeof value === 'object' && !(value instanceof Date)) {
    for (const [k, v] of Object.entries(value)) flatten(`${prefix}[${k}]`, v, out);
  } else {
    out.push([prefix, String(value)]);
  }
}

function formEncode(obj) {
  const out = [];
  for (const [k, v] of Object.entries(obj || {})) flatten(k, v, out);
  return out.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

function request(method, path, params, extraHeaders, timeoutMs) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(config.paymentsApiUrl + path);
    } catch (err) {
      reject(err);
      return;
    }
    const body = params ? formEncode(params) : null;
    const headers = Object.assign({
      Accept: 'application/json',
      'User-Agent': 'seatwise/1.0',
    }, extraHeaders || {});
    if (body !== null) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch (err) { /* non-JSON body */ }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ status: res.statusCode, body: json, text, headers: res.headers });
        } else {
          const err = new Error(`payments ${method} ${path} -> ${res.statusCode}`);
          err.status = res.statusCode;
          err.body = json;
          reject(err);
        }
      });
    });
    req.setTimeout(timeoutMs || 15000, () => {
      req.destroy(new Error(`payments ${method} ${path} timed out`));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function createCheckoutSession({ amountTotal, productName, successUrl, cancelUrl, metadata, customerEmail, idempotencyKey }) {
  const params = {
    mode: 'payment',
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata: metadata || {},
    line_items: [{
      price_data: {
        currency: 'usd',
        unit_amount: amountTotal,
        product_data: { name: productName },
      },
      quantity: 1,
    }],
  };
  if (customerEmail) params.customer_email = customerEmail;
  const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {};
  const res = await request('POST', '/v1/checkout/sessions', params, headers);
  return res.body;
}

async function getCheckoutSession(id) {
  const res = await request('GET', `/v1/checkout/sessions/${encodeURIComponent(id)}`, null);
  return res.body;
}

async function expireCheckoutSession(id) {
  const res = await request('POST', `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`, {});
  return res.body;
}

async function createRefund({ paymentIntent, amount, metadata, idempotencyKey }) {
  const params = { payment_intent: paymentIntent };
  if (amount !== null && amount !== undefined) params.amount = amount;
  if (metadata) params.metadata = metadata;
  const res = await request('POST', '/v1/refunds', params,
    { 'Idempotency-Key': idempotencyKey }, 7000);
  return res.body;
}

/** Read a refund back, so a lost `refund.created` event cannot strand it. */
async function getRefund(id) {
  const res = await request('GET', `/v1/refunds/${encodeURIComponent(id)}`, null, null, 7000);
  return res.body;
}

async function registerWebhookEndpoint(url) {
  const res = await request('POST', '/v1/webhook_endpoints', { url });
  return res.body;
}

async function ping() {
  return request('GET', '/v1/webhook_endpoints', null, {}, 5000);
}

/**
 * Verify a `Stripe-Signature` header (R8.2).
 * @returns {boolean}
 */
function verifySignature(rawBody, signatureHeader, secret, nowMs, toleranceSeconds) {
  if (!signatureHeader || typeof signatureHeader !== 'string' || !secret) return false;
  let timestamp = null;
  const candidates = [];
  for (const part of signatureHeader.split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') timestamp = v;
    else if (k === 'v1') candidates.push(v);
  }
  if (timestamp === null || !/^\d{1,15}$/.test(timestamp) || candidates.length === 0) return false;
  const tsSeconds = Number(timestamp);
  const nowSeconds = Math.floor((nowMs === undefined ? Date.now() : nowMs) / 1000);
  const tolerance = toleranceSeconds === undefined ? 300 : toleranceSeconds;
  if (Math.abs(nowSeconds - tsSeconds) > tolerance) return false;
  const payload = Buffer.concat([
    Buffer.from(timestamp + '.', 'utf8'),
    Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8'),
  ]);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest();
  for (const c of candidates) {
    if (!/^[0-9a-fA-F]+$/.test(c)) continue;
    let given;
    try {
      given = Buffer.from(c, 'hex');
    } catch (err) {
      continue;
    }
    if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return true;
  }
  return false;
}

module.exports = {
  request,
  formEncode,
  createCheckoutSession,
  getCheckoutSession,
  expireCheckoutSession,
  createRefund,
  getRefund,
  registerWebhookEndpoint,
  verifySignature,
  ping,
};
