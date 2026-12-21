'use strict';
// R2 and R11: passwords, sessions, reset links and CSRF tokens.
// Nothing here ever writes a password, a session identifier or a reset token
// anywhere: only salted hashes and digests reach the database (R11.6).

const crypto = require('node:crypto');

const SESSION_COOKIE = 'lb_session';
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 };

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function randomToken(bytes) {
  return crypto.randomBytes(bytes || 32).toString('base64url');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('base64');
  const hash = crypto
    .scryptSync(Buffer.from(password, 'utf8'), Buffer.from(salt, 'base64'), SCRYPT_PARAMS.keylen, {
      N: SCRYPT_PARAMS.N,
      r: SCRYPT_PARAMS.r,
      p: SCRYPT_PARAMS.p,
      maxmem: 64 * 1024 * 1024,
    })
    .toString('base64');
  return { algo: 'scrypt-16384-8-1', salt, hash };
}

function verifyPassword(password, record) {
  if (!record) return false;
  try {
    const expected = Buffer.from(record.hash, 'base64');
    const actual = crypto.scryptSync(Buffer.from(password, 'utf8'), Buffer.from(record.salt, 'base64'), expected.length, {
      N: SCRYPT_PARAMS.N,
      r: SCRYPT_PARAMS.r,
      p: SCRYPT_PARAMS.p,
      maxmem: 64 * 1024 * 1024,
    });
    return crypto.timingSafeEqual(expected, actual);
  } catch (_) {
    return false;
  }
}

function normaliseEmail(text) {
  return String(text === null || text === undefined ? '' : text).trim().toLowerCase();
}

class Auth {
  constructor(pool) {
    this.pool = pool;
    this.secret = null;
  }

  async init() {
    const existing = await this.pool.query("SELECT value FROM app_config WHERE key = 'csrf_secret'");
    if (existing.rows.length) {
      this.secret = existing.rows[0].value;
      return;
    }
    const secret = crypto.randomBytes(32).toString('base64');
    await this.pool.query(
      "INSERT INTO app_config (key, value) VALUES ('csrf_secret', $1) ON CONFLICT (key) DO NOTHING",
      [secret]
    );
    const row = await this.pool.query("SELECT value FROM app_config WHERE key = 'csrf_secret'");
    this.secret = row.rows[0].value;
  }

  csrfToken(sessionTokenHash) {
    return crypto.createHmac('sha256', this.secret).update('csrf:' + sessionTokenHash).digest('base64url');
  }

  checkCsrf(sessionTokenHash, provided) {
    if (!sessionTokenHash) return true; // no session: nothing to protect
    if (typeof provided !== 'string' || !provided) return false;
    const expected = this.csrfToken(sessionTokenHash);
    const a = Buffer.from(expected);
    const b = Buffer.from(provided);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async findActiveUserByEmail(email) {
    const r = await this.pool.query(
      `SELECT id, household_id, email, full_name, role, active FROM users
        WHERE lower(btrim(email)) = $1 AND active = true LIMIT 1`,
      [normaliseEmail(email)]
    );
    return r.rows[0] || null;
  }

  async getUser(id) {
    const r = await this.pool.query(
      'SELECT id, household_id, email, full_name, role, active FROM users WHERE id = $1',
      [String(id)]
    );
    return r.rows[0] || null;
  }

  async startSession(userId) {
    const token = randomToken(32);
    await this.pool.query('INSERT INTO app_sessions (token_hash, user_id) VALUES ($1, $2)', [sha256(token), String(userId)]);
    return token;
  }

  async sessionUser(token) {
    if (!token) return null;
    const hash = sha256(token);
    const r = await this.pool.query(
      `SELECT u.id, u.household_id, u.email, u.full_name, u.role, u.active
         FROM app_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1`,
      [hash]
    );
    const user = r.rows[0];
    if (!user || !user.active) return null;
    return { user, tokenHash: hash };
  }

  async endSession(token) {
    if (!token) return;
    await this.pool.query('DELETE FROM app_sessions WHERE token_hash = $1', [sha256(token)]);
  }

  async endAllSessions(userId) {
    await this.pool.query('DELETE FROM app_sessions WHERE user_id = $1', [String(userId)]);
  }

  async createResetToken(userId, ttlSeconds) {
    const token = randomToken(32);
    await this.pool.transaction(async (c) => {
      // A newer link invalidates every older one (R2.2).
      await c.query('UPDATE app_reset_tokens SET superseded = true WHERE user_id = $1 AND consumed = false', [String(userId)]);
      await c.query(
        `INSERT INTO app_reset_tokens (token_hash, user_id, expires_at)
         VALUES ($1, $2, now() + ($3 || ' seconds')::interval)`,
        [sha256(token), String(userId), String(ttlSeconds)]
      );
    });
    return token;
  }

  // Returns {state:'ok'|'unknown'|'invalid', row}
  async lookupResetToken(token) {
    const r = await this.pool.query(
      `SELECT token_hash, user_id, consumed, superseded, (expires_at <= now()) AS expired
         FROM app_reset_tokens WHERE token_hash = $1`,
      [sha256(token)]
    );
    const row = r.rows[0];
    if (!row) return { state: 'unknown' };
    if (row.consumed || row.superseded || row.expired) return { state: 'invalid', row };
    return { state: 'ok', row };
  }

  async consumeResetToken(token, password) {
    const hash = sha256(token);
    return this.pool.transaction(async (c) => {
      const r = await c.query(
        `UPDATE app_reset_tokens SET consumed = true
          WHERE token_hash = $1 AND consumed = false AND superseded = false AND expires_at > now()
          RETURNING user_id`,
        [hash]
      );
      if (!r.rows.length) return null;
      const userId = r.rows[0].user_id;
      const rec = hashPassword(password);
      await c.query(
        `INSERT INTO app_credentials (user_id, algo, salt, hash, updated_at)
         VALUES ($1,$2,$3,$4, now())
         ON CONFLICT (user_id) DO UPDATE SET algo = EXCLUDED.algo, salt = EXCLUDED.salt,
             hash = EXCLUDED.hash, updated_at = now()`,
        [String(userId), rec.algo, rec.salt, rec.hash]
      );
      // Setting a new password signs out every existing session (R2.2).
      await c.query('DELETE FROM app_sessions WHERE user_id = $1', [String(userId)]);
      await c.query('UPDATE app_reset_tokens SET superseded = true WHERE user_id = $1 AND consumed = false', [String(userId)]);
      return userId;
    });
  }

  async credentialsFor(userId) {
    const r = await this.pool.query('SELECT algo, salt, hash FROM app_credentials WHERE user_id = $1', [String(userId)]);
    return r.rows[0] || null;
  }
}

module.exports = { Auth, SESSION_COOKIE, sha256, randomToken, hashPassword, verifyPassword, normaliseEmail };
