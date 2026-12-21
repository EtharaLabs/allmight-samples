'use strict';
// Puts the database back the way the deployment hands it over, so the
// end-to-end tests can be run again.  Only rows this application added are
// removed; nothing that was already on file is touched.

const { Pool } = require('../src/pg');

async function main() {
  const pool = new Pool(process.env.DATABASE_URL, 2);
  const statements = [
    'DELETE FROM app_sale_lots',
    'DELETE FROM app_transactions',
    'DELETE FROM app_imports',
    'DELETE FROM app_email_outbox',
    'DELETE FROM app_frozen_adjustments',
    'DELETE FROM app_frozen_figures',
    'DELETE FROM app_frozen_reports',
    'DELETE FROM app_year_locks',
    'DELETE FROM app_corporate_action_meta',
    'DELETE FROM corporate_actions WHERE id > 768',
    'DELETE FROM lot_method_changes WHERE id > 5',
    'DELETE FROM securities WHERE id > 35',
    'DELETE FROM accounts WHERE id > 9',
    "UPDATE users SET full_name = 'Priya Raman' WHERE id = 1",
  ];
  for (const sql of statements) {
    try {
      await pool.query(sql);
    } catch (err) {
      console.log('skip: ' + sql + ' (' + err.message + ')');
    }
  }
  await pool.query(
    `SELECT setval('app_txn_id_seq', (SELECT max(id) FROM legacy_transactions), true)`
  );
  await pool.query(`SELECT setval('app_corpaction_id_seq', (SELECT max(id) FROM corporate_actions), true)`);
  console.log('database reset');
  pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
