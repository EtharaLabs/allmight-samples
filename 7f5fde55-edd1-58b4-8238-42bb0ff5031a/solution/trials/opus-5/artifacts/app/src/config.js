'use strict';

function req(name) {
  const v = process.env[name];
  if (v === undefined || v === '') throw new Error(`missing required environment variable ${name}`);
  return v;
}
function num(name, dflt) {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (dflt === undefined) throw new Error(`missing required environment variable ${name}`);
    return dflt;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`environment variable ${name} is not a number`);
  return n;
}

const config = {
  databaseUrl: req('DATABASE_URL'),
  port: num('PORT', 8080),
  publicBaseUrl: req('PUBLIC_BASE_URL').replace(/\/+$/, ''),
  smtpHost: req('SMTP_HOST'),
  smtpPort: num('SMTP_PORT', 25),
  paymentsApiUrl: req('PAYMENTS_API_URL').replace(/\/+$/, ''),
  webhookSigningFile: req('PAYMENTS_WEBHOOK_SIGNING_FILE'),
  mailFrom: req('MAIL_FROM'),
  resetTtl: num('RESET_LINK_TTL_SECONDS', 3600),
  holdTtl: num('HOLD_TTL_SECONDS', 900),
  offerTtl: num('OFFER_TTL_SECONDS', 1800),
  minNoticeMinutes: num('MIN_NOTICE_MINUTES', 120),
  bookingHorizonDays: num('BOOKING_HORIZON_DAYS', 60),
};

module.exports = config;
