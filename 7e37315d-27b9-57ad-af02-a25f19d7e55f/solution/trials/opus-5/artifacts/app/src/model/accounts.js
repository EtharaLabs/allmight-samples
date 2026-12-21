'use strict';
const db = require('../db');
const secrets = require('../secrets');
const config = require('../config');
const { emailNormSql, normEmail, trimEmail } = require('../util');

const NORM = emailNormSql('u.email');

const USER_COLUMNS = `
  u.id, u.email, u.full_name,
  ${NORM} as email_norm,
  coalesce(c.verified, false) as verified,
  c.password_hash,
  exists (select 1 from memberships m where m.user_id = u.id) as has_membership
`;

async function findByEmail(email, conn) {
  const runner = conn || db;
  return runner.one(
    `select ${USER_COLUMNS} from users u
       left join app_credentials c on c.user_id = u.id
      where ${NORM} = $1`,
    [normEmail(email)],
  );
}

async function findById(id, conn) {
  const runner = conn || db;
  return runner.one(
    `select ${USER_COLUMNS} from users u
       left join app_credentials c on c.user_id = u.id
      where u.id = $1`,
    [id],
  );
}

async function createUnverified(tx, { email, fullName, passwordHash }) {
  const user = await tx.one(
    `insert into users (email, full_name, created_at) values ($1, $2, now()) returning id`,
    [trimEmail(email), fullName],
  );
  await tx.query(
    `insert into app_credentials (user_id, password_hash, verified)
     values ($1, $2, false)
     on conflict (user_id) do update set password_hash = excluded.password_hash, updated_at = now()`,
    [user.id, passwordHash],
  );
  return user.id;
}

async function updateUnverified(tx, userId, { fullName, passwordHash }) {
  await tx.query(`update users set full_name = $2 where id = $1`, [userId, fullName]);
  await tx.query(
    `insert into app_credentials (user_id, password_hash, verified)
     values ($1, $2, false)
     on conflict (user_id) do update
       set password_hash = excluded.password_hash, verified = false, updated_at = now()`,
    [userId, passwordHash],
  );
}

async function setPassword(tx, userId, passwordHash) {
  await tx.query(
    `insert into app_credentials (user_id, password_hash, verified)
     values ($1, $2, true)
     on conflict (user_id) do update
       set password_hash = excluded.password_hash, verified = true, updated_at = now()`,
    [userId, passwordHash],
  );
}

async function markVerified(tx, userId) {
  await tx.query(
    `insert into app_credentials (user_id, verified) values ($1, true)
     on conflict (user_id) do update set verified = true, updated_at = now()`,
    [userId],
  );
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

async function createSession(userId, conn) {
  const runner = conn || db;
  const token = secrets.randomToken(32);
  await runner.query(
    `insert into app_sessions (token_hash, user_id) values ($1, $2)`,
    [secrets.hashToken(token), userId],
  );
  return token;
}

async function loadSession(token) {
  if (!token) return null;
  const tokenHash = secrets.hashToken(token);
  const row = await db.one(
    `select s.id, s.token_hash, ${USER_COLUMNS}
       from app_sessions s
       join users u on u.id = s.user_id
       left join app_credentials c on c.user_id = u.id
      where s.token_hash = $1`,
    [tokenHash],
  );
  if (!row) return null;
  return { sessionId: row.id, tokenHash: row.token_hash, user: row };
}

async function destroySession(token) {
  if (!token) return;
  await db.query(`delete from app_sessions where token_hash = $1`, [secrets.hashToken(token)]);
}

async function destroyAllSessions(tx, userId) {
  await (tx || db).query(`delete from app_sessions where user_id = $1`, [userId]);
}

// ---------------------------------------------------------------------------
// One-time links (verification, password reset, invitations)
// ---------------------------------------------------------------------------

async function issueLink(tx, { kind, userId, emailNorm, organizationId, role, ttlSeconds }) {
  const token = secrets.randomToken(32);
  const ttl = ttlSeconds === null ? null : (ttlSeconds === undefined ? config.accountLinkTtlSeconds : ttlSeconds);
  await tx.query(
    `insert into app_links (kind, token_hash, user_id, email_norm, organization_id, role, expires_at)
     values ($1, $2, $3, $4, $5, $6, case when $7::text is null then null
       else now() + ($7 || ' seconds')::interval end)`,
    [kind, secrets.hashToken(token), userId || null, emailNorm || null,
      organizationId || null, role || null, ttl === null ? null : String(ttl)],
  );
  return token;
}

async function invalidateLinks(tx, kind, userId) {
  await tx.query(
    `update app_links set invalidated_at = now()
      where kind = $1 and user_id = $2 and used_at is null and invalidated_at is null`,
    [kind, userId],
  );
}

async function findLink(token, conn) {
  if (!token) return null;
  const runner = conn || db;
  return runner.one(
    `select *, (expires_at is not null and expires_at <= now()) as expired
       from app_links where token_hash = $1`,
    [secrets.hashToken(token)],
  );
}

async function consumeLink(tx, id) {
  const row = await tx.one(
    `update app_links set used_at = now()
      where id = $1 and used_at is null and invalidated_at is null
        and (expires_at is null or expires_at > now())
      returning id`,
    [id],
  );
  return !!row;
}

module.exports = {
  findByEmail,
  findById,
  createUnverified,
  updateUnverified,
  setPassword,
  markVerified,
  createSession,
  loadSession,
  destroySession,
  destroyAllSessions,
  issueLink,
  invalidateLinks,
  findLink,
  consumeLink,
  USER_COLUMNS,
};
