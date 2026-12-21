'use strict';
const db = require('./db');
const config = require('./config');
const smtp = require('./smtp');

let flushTimer = null;
let flushing = false;

/**
 * Queue one message. `dedupeKey` makes delivery exactly-once across retries
 * and restarts (R17.2).
 */
async function queue(conn, { dedupeKey, toEmail, toName, subject, body }) {
  const runner = conn || db;
  await runner.query(
    `insert into app_emails (dedupe_key, to_email, to_name, subject, body)
     values ($1, $2, $3, $4, $5)
     on conflict (dedupe_key) do nothing`,
    [dedupeKey, String(toEmail || '').trim(), String(toName || ''), String(subject || ''), String(body || '')],
  );
}

async function flush() {
  if (flushing) return;
  flushing = true;
  try {
    for (let round = 0; round < 50; round++) {
      const pending = await db.rows(
        `select id, to_email, to_name, subject, body, attempts from app_emails
          where status = 'queued' and next_attempt_at <= now()
          order by id limit 25`,
      );
      if (!pending.length) return;
      for (const mail of pending) {
        // Claim the row so a concurrent flush cannot take it too.
        const claimed = await db.one(
          `update app_emails set status = 'sending', attempts = attempts + 1
            where id = $1 and status = 'queued' returning id`,
          [mail.id],
        );
        if (!claimed) continue;
        try {
          await smtp.sendMail({
            host: config.smtpHost,
            port: config.smtpPort,
            from: config.mailFrom,
            toName: mail.to_name,
            toEmail: mail.to_email,
            subject: mail.subject,
            body: mail.body,
          });
          await db.query(`update app_emails set status = 'sent', sent_at = now() where id = $1`, [mail.id]);
        } catch (err) {
          const delay = Math.min(60, 2 ** Math.min(mail.attempts, 5));
          await db.query(
            `update app_emails
                set status = 'queued',
                    next_attempt_at = now() + ($2 || ' seconds')::interval,
                    last_error = $3
              where id = $1`,
            [mail.id, String(delay), String(err && err.message ? err.message : err).slice(0, 500)],
          );
        }
      }
    }
  } catch (err) {
    // Swallow: the ticker will try again.
  } finally {
    flushing = false;
  }
}

/** Ask for a flush very soon (keeps delivery well inside the 30 s budget). */
function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, 20);
  if (flushTimer.unref) flushTimer.unref();
}

module.exports = { queue, flush, scheduleFlush };
