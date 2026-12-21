'use strict';
// The application's own schema additions.  Applied idempotently on every start;
// nothing here drops, renames or empties anything that was already on file.

const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS app_config (
     key text PRIMARY KEY,
     value text NOT NULL
   )`,

  `CREATE TABLE IF NOT EXISTS app_credentials (
     user_id integer PRIMARY KEY REFERENCES users(id),
     algo text NOT NULL,
     salt text NOT NULL,
     hash text NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,

  // Session identifiers are never stored: only their SHA-256 digest (R11.6).
  `CREATE TABLE IF NOT EXISTS app_sessions (
     token_hash text PRIMARY KEY,
     user_id integer NOT NULL REFERENCES users(id),
     created_at timestamptz NOT NULL DEFAULT now(),
     last_seen_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS app_sessions_user ON app_sessions (user_id)`,

  // Likewise reset tokens are stored only as digests.
  `CREATE TABLE IF NOT EXISTS app_reset_tokens (
     token_hash text PRIMARY KEY,
     user_id integer NOT NULL REFERENCES users(id),
     requested_at timestamptz NOT NULL DEFAULT now(),
     expires_at timestamptz NOT NULL,
     consumed boolean NOT NULL DEFAULT false,
     superseded boolean NOT NULL DEFAULT false
   )`,
  `CREATE INDEX IF NOT EXISTS app_reset_tokens_user ON app_reset_tokens (user_id)`,

  // Transactions the application records.  Ids come from app_txn_id_seq, which
  // always continues past every legacy id (R6.1).
  `CREATE TABLE IF NOT EXISTS app_transactions (
     id bigint PRIMARY KEY,
     account_id integer NOT NULL REFERENCES accounts(id),
     security_id integer NOT NULL REFERENCES securities(id),
     kind text NOT NULL,
     trade_date date NOT NULL,
     quantity numeric(30,12),
     amount numeric(20,2),
     split_new integer,
     split_old integer,
     to_account_id integer REFERENCES accounts(id),
     ref text,
     memo text,
     description text,
     import_id integer,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS app_transactions_account ON app_transactions (account_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS app_transactions_account_ref
     ON app_transactions (account_id, ref) WHERE ref IS NOT NULL`,

  // Specific lots named by a hand-entered sale (R3.4 / R6.4).
  `CREATE TABLE IF NOT EXISTS app_sale_lots (
     txn_id bigint NOT NULL REFERENCES app_transactions(id) ON DELETE CASCADE,
     lot_id bigint NOT NULL,
     quantity numeric(30,12) NOT NULL,
     PRIMARY KEY (txn_id, lot_id)
   )`,

  `CREATE TABLE IF NOT EXISTS app_imports (
     id serial PRIMARY KEY,
     account_id integer NOT NULL REFERENCES accounts(id),
     filename text NOT NULL,
     imported_count integer NOT NULL,
     duplicate_count integer NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS app_imports_account ON app_imports (account_id)`,

  // Tax-year locks recorded by this application (R8.3).
  `CREATE TABLE IF NOT EXISTS app_year_locks (
     household_id integer NOT NULL REFERENCES households(id),
     year integer NOT NULL,
     locked_by integer REFERENCES users(id),
     locked_by_name text NOT NULL DEFAULT '',
     locked_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (household_id, year)
   )`,
  `ALTER TABLE app_year_locks ADD COLUMN IF NOT EXISTS locked_by_name text NOT NULL DEFAULT ''`,

  // Byte-for-byte frozen exports of a locked year (R8.3).
  `CREATE TABLE IF NOT EXISTS app_frozen_reports (
     household_id integer NOT NULL REFERENCES households(id),
     year integer NOT NULL,
     kind text NOT NULL,
     content text NOT NULL,
     PRIMARY KEY (household_id, year, kind)
   )`,

  // The figures frozen for a locked year, per security (R8.4).
  `CREATE TABLE IF NOT EXISTS app_frozen_figures (
     household_id integer NOT NULL REFERENCES households(id),
     year integer NOT NULL,
     security_id integer NOT NULL REFERENCES securities(id),
     short_cents bigint NOT NULL,
     long_cents bigint NOT NULL,
     disallowed_cents bigint NOT NULL,
     dividends_cents bigint NOT NULL,
     PRIMARY KEY (household_id, year, security_id)
   )`,

  // The adjustments that a locked year froze for each earlier year (R8.4).
  `CREATE TABLE IF NOT EXISTS app_frozen_adjustments (
     household_id integer NOT NULL REFERENCES households(id),
     locked_year integer NOT NULL,
     source_year integer NOT NULL,
     security_id integer NOT NULL REFERENCES securities(id),
     category text NOT NULL,
     cents bigint NOT NULL,
     PRIMARY KEY (household_id, locked_year, source_year, security_id, category)
   )`,

  // One row per recipient of a year-end summary; the unique key makes the mail
  // go out exactly once however often locking is retried or the app restarts.
  `CREATE TABLE IF NOT EXISTS app_email_outbox (
     id serial PRIMARY KEY,
     household_id integer NOT NULL REFERENCES households(id),
     year integer NOT NULL,
     user_id integer NOT NULL REFERENCES users(id),
     to_name text NOT NULL,
     to_email text NOT NULL,
     subject text NOT NULL,
     body text NOT NULL,
     status text NOT NULL DEFAULT 'pending',
     attempts integer NOT NULL DEFAULT 0,
     created_at timestamptz NOT NULL DEFAULT now(),
     sent_at timestamptz,
     UNIQUE (household_id, year, user_id)
   )`,
  `CREATE INDEX IF NOT EXISTS app_email_outbox_pending ON app_email_outbox (status)`,

  // Corporate actions recorded by this application go into corporate_actions
  // itself (R10.1 allows that); this records who recorded them and when.
  `CREATE TABLE IF NOT EXISTS app_corporate_action_meta (
     action_id integer PRIMARY KEY,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
];

async function applySchema(pool) {
  await pool.withClient(async (c) => {
    for (const sql of STATEMENTS) {
      await c.query(sql);
    }
    // Transaction ids continue past every legacy and application id.
    await c.query(`CREATE SEQUENCE IF NOT EXISTS app_txn_id_seq AS bigint MINVALUE 1`);
    await c.query(
      `SELECT setval('app_txn_id_seq', GREATEST(
          (SELECT COALESCE(max(id), 0) FROM legacy_transactions),
          (SELECT COALESCE(max(id), 0) FROM app_transactions),
          (SELECT last_value FROM app_txn_id_seq WHERE is_called),
          1), true)`
    );
    // Corporate-action ids likewise.
    await c.query(`CREATE SEQUENCE IF NOT EXISTS app_corpaction_id_seq AS integer MINVALUE 1`);
    await c.query(
      `SELECT setval('app_corpaction_id_seq', GREATEST(
          (SELECT COALESCE(max(id), 0) FROM corporate_actions),
          (SELECT last_value FROM app_corpaction_id_seq WHERE is_called),
          1), true)`
    );
  });
}

module.exports = { applySchema };
