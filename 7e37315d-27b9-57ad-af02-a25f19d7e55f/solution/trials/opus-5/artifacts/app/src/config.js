'use strict';
const fs = require('fs');

const SERVICES_FILE = process.env.SEATWISE_SERVICES_FILE || '/etc/seatwise/services.env';

function parseEnvFile(text) {
  const out = {};
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && ((value[0] === '"' && value.endsWith('"')) || (value[0] === "'" && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

let fileValues = {};
try {
  fileValues = parseEnvFile(fs.readFileSync(SERVICES_FILE, 'utf8'));
} catch (err) {
  fileValues = {};
}

function get(name, fallback) {
  if (process.env[name] !== undefined && process.env[name] !== '') return process.env[name];
  if (fileValues[name] !== undefined) return fileValues[name];
  return fallback;
}

function num(name, fallback) {
  const raw = get(name, undefined);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function stripTrailingSlash(u) {
  if (!u) return u;
  return u.endsWith('/') ? u.slice(0, -1) : u;
}

const config = {
  servicesFile: SERVICES_FILE,
  databaseUrl: get('DATABASE_URL', ''),
  port: num('PORT', 8080),
  publicBaseUrl: stripTrailingSlash(get('PUBLIC_BASE_URL', 'http://127.0.0.1:8080')),
  smtpHost: get('SMTP_HOST', '127.0.0.1'),
  smtpPort: num('SMTP_PORT', 1025),
  paymentsApiUrl: stripTrailingSlash(get('PAYMENTS_API_URL', 'http://127.0.0.1:4242')),
  paymentsWebhookSigningFile: get('PAYMENTS_WEBHOOK_SIGNING_FILE', ''),
  mailFrom: get('MAIL_FROM', 'tickets@seatwise.internal'),
  holdTtlSeconds: num('HOLD_TTL_SECONDS', 600),
  waitlistOfferTtlSeconds: num('WAITLIST_OFFER_TTL_SECONDS', 1800),
  accountLinkTtlSeconds: num('ACCOUNT_LINK_TTL_SECONDS', 3600),
  ticketSigningKey: get('TICKET_SIGNING_KEY', ''),
  get,
  num,
};

let cachedSigningSecret = null;
let cachedSigningSecretAt = 0;
config.webhookSigningSecret = function webhookSigningSecret() {
  const now = Date.now();
  if (cachedSigningSecret !== null && now - cachedSigningSecretAt < 5000) return cachedSigningSecret;
  try {
    cachedSigningSecret = fs.readFileSync(config.paymentsWebhookSigningFile, 'utf8').trim();
    cachedSigningSecretAt = now;
  } catch (err) {
    if (cachedSigningSecret === null) cachedSigningSecret = '';
  }
  return cachedSigningSecret;
};

module.exports = config;
