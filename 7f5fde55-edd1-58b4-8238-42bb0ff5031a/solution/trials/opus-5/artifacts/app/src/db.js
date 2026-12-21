'use strict';
const { Pool } = require('./pg');
const config = require('./config');

const pool = new Pool(config.databaseUrl, { max: 16 });

const MIGRATION = `
CREATE TABLE IF NOT EXISTS app_passwords (
  user_id integer PRIMARY KEY REFERENCES users(id),
  password_hash text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_sessions (
  id_hash text PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id),
  csrf_token text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS app_sessions_user ON app_sessions(user_id);

CREATE TABLE IF NOT EXISTS app_reset_tokens (
  token_hash text PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  superseded boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS app_reset_tokens_user ON app_reset_tokens(user_id);

-- Rows here mark appointments created by this application (R5.2, R7.3).
CREATE TABLE IF NOT EXISTS app_appointments (
  appointment_id integer PRIMARY KEY REFERENCES appointments(id),
  start_utc timestamptz NOT NULL,
  hold_expires_at timestamptz,
  checkout_session_id text,
  checkout_url text,
  payment_intent text,
  paid_cents integer NOT NULL DEFAULT 0,
  refund_cents integer NOT NULL DEFAULT 0,
  refund_status text NOT NULL DEFAULT 'none',
  cancelled_at timestamptz,
  cancelled_by integer,
  rescheduled_to integer,
  rescheduled_from integer,
  booked_by integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS app_appointments_hold ON app_appointments(hold_expires_at);

CREATE TABLE IF NOT EXISTS app_reminders (
  appointment_id integer PRIMARY KEY REFERENCES appointments(id),
  sent_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app_waitlist (
  id serial PRIMARY KEY,
  patient_id integer NOT NULL REFERENCES users(id),
  clinician_id integer NOT NULL REFERENCES clinicians(id),
  type_id integer NOT NULL REFERENCES appointment_types(id),
  on_date date NOT NULL,
  status text NOT NULL DEFAULT 'waiting',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS app_waitlist_one_waiting
  ON app_waitlist(patient_id, clinician_id, type_id, on_date) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS app_waitlist_lookup ON app_waitlist(clinician_id, on_date, status);

CREATE TABLE IF NOT EXISTS app_offers (
  id serial PRIMARY KEY,
  entry_id integer NOT NULL REFERENCES app_waitlist(id),
  token_hash text NOT NULL UNIQUE,
  clinician_id integer NOT NULL REFERENCES clinicians(id),
  type_id integer NOT NULL REFERENCES appointment_types(id),
  room_id integer REFERENCES rooms(id),
  start_utc timestamptz NOT NULL,
  on_date date NOT NULL,
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'offered',
  appointment_id integer REFERENCES appointments(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS app_offers_live ON app_offers(status, expires_at);
CREATE INDEX IF NOT EXISTS app_offers_clinician ON app_offers(clinician_id, start_utc);

CREATE TABLE IF NOT EXISTS app_emails (
  id serial PRIMARY KEY,
  dedupe_key text NOT NULL UNIQUE,
  to_email text NOT NULL,
  to_name text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
CREATE INDEX IF NOT EXISTS app_emails_pending ON app_emails(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS app_refund_jobs (
  id serial PRIMARY KEY,
  appointment_id integer NOT NULL REFERENCES appointments(id),
  idem_key text NOT NULL UNIQUE,
  payment_intent text NOT NULL,
  amount_cents integer NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  refund_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS app_refund_jobs_pending ON app_refund_jobs(status, next_attempt_at);

-- Indexes on the existing tables for the lookups this application makes.
CREATE INDEX IF NOT EXISTS app_users_email_norm ON users(lower(btrim(email)));
CREATE INDEX IF NOT EXISTS app_appointments_local_start ON appointments(local_start);

CREATE TABLE IF NOT EXISTS app_webhook_events (
  id text PRIMARY KEY,
  type text,
  received_at timestamptz NOT NULL DEFAULT now()
);
`;

async function migrate() {
  const client = await pool.acquire();
  try {
    await client.query(MIGRATION);
  } finally {
    pool.release(client);
  }
}

module.exports = { pool, migrate };
