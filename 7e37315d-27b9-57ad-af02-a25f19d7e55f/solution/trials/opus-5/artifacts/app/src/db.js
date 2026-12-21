'use strict';
const { Pool, DatabaseError } = require('./pg');
const config = require('./config');

const pool = new Pool(config.databaseUrl, 12);

async function query(sql, params) {
  return pool.query(sql, params);
}

async function rows(sql, params) {
  const r = await pool.query(sql, params);
  return r.rows;
}

async function one(sql, params) {
  const r = await pool.query(sql, params);
  return r.rows.length ? r.rows[0] : null;
}

async function value(sql, params) {
  const row = await one(sql, params);
  if (!row) return null;
  const keys = Object.keys(row);
  return keys.length ? row[keys[0]] : null;
}

class Tx {
  constructor(conn) {
    this.conn = conn;
  }
  async query(sql, params) {
    return this.conn.query(sql, params);
  }
  async rows(sql, params) {
    return (await this.conn.query(sql, params)).rows;
  }
  async one(sql, params) {
    const r = await this.conn.query(sql, params);
    return r.rows.length ? r.rows[0] : null;
  }
  async value(sql, params) {
    const row = await this.one(sql, params);
    if (!row) return null;
    const keys = Object.keys(row);
    return keys.length ? row[keys[0]] : null;
  }
  async lock(namespace, id) {
    await this.conn.query('select pg_advisory_xact_lock($1::int, $2::int)', [namespace, id]);
  }
}

async function transaction(fn) {
  const conn = await pool.acquire();
  const tx = new Tx(conn);
  let began = false;
  try {
    await conn.query('begin', []);
    began = true;
    const result = await fn(tx);
    await conn.query('commit', []);
    began = false;
    return result;
  } catch (err) {
    if (began) {
      try {
        await conn.query('rollback', []);
      } catch (e) { /* connection is probably gone */ }
    }
    throw err;
  } finally {
    pool.release(conn);
  }
}

// Advisory lock namespaces
const LOCK = {
  EVENT: 1,
  ORDER: 2,
  PROMO: 3,
  WAITLIST: 4,
  MAINTENANCE: 5,
  WEBHOOK: 6,
  TICKET: 7,
};

module.exports = { pool, query, rows, one, value, transaction, Tx, LOCK, DatabaseError };
