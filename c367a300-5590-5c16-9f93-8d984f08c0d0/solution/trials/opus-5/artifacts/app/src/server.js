'use strict';
// Entry point: reads its configuration from the environment at run time,
// applies the application's own schema additions, serves HTTP and sends the
// queued year-end emails.

const nodeHttp = require('node:http');
const { Pool } = require('./pg');
const { applySchema } = require('./schema');
const { App, logError } = require('./app');
const http = require('./http');
const views = require('./views');
const mail = require('./mail');

function requireEnv(name) {
  const v = process.env[name];
  if (v === undefined || v === null || String(v).trim() === '') {
    throw new Error('the environment variable ' + name + ' is not set');
  }
  return String(v).trim();
}

function readConfig() {
  const port = Number(requireEnv('PORT'));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('PORT is not a usable port number');
  const smtpPort = Number(requireEnv('SMTP_PORT'));
  const ttl = Number(requireEnv('RESET_LINK_TTL_SECONDS'));
  const maxBytes = Number(requireEnv('IMPORT_MAX_BYTES'));
  return {
    databaseUrl: requireEnv('DATABASE_URL'),
    port,
    publicBaseUrl: requireEnv('PUBLIC_BASE_URL'),
    smtp: { host: requireEnv('SMTP_HOST'), port: smtpPort },
    mailFrom: requireEnv('MAIL_FROM'),
    resetLinkTtlSeconds: ttl,
    importMaxBytes: maxBytes,
  };
}

class Outbox {
  constructor(pool, config) {
    this.pool = pool;
    this.config = config;
    this.running = false;
    this.timer = null;
  }

  start() {
    const tick = () => {
      this.drain().catch((err) => logError('outbox', err));
    };
    this.timer = setInterval(tick, 2000);
    if (this.timer.unref) this.timer.unref();
    tick();
  }

  nudge() {
    setTimeout(() => {
      this.drain().catch((err) => logError('outbox', err));
    }, 0);
  }

  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const claimed = await this.pool.query(
          `UPDATE app_email_outbox SET status = 'sending', attempts = attempts + 1
            WHERE id = (SELECT id FROM app_email_outbox WHERE status = 'pending' ORDER BY id LIMIT 1)
            RETURNING id, to_name, to_email, subject, body`
        );
        if (!claimed.rows.length) break;
        const row = claimed.rows[0];
        try {
          await mail.sendMail(this.config.smtp, {
            envelopeFrom: this.config.mailFrom,
            envelopeTo: String(row.to_email).trim(),
            from: this.config.mailFrom,
            to: mail.formatAddress(row.to_name, row.to_email),
            subject: row.subject,
            body: row.body,
          });
          await this.pool.query("UPDATE app_email_outbox SET status = 'sent', sent_at = now() WHERE id = $1", [
            String(row.id),
          ]);
        } catch (err) {
          logError('sending year-end email', err);
          await this.pool.query(
            `UPDATE app_email_outbox SET status = CASE WHEN attempts >= 10 THEN 'failed' ELSE 'pending' END
              WHERE id = $1`,
            [String(row.id)]
          );
          break;
        }
      }
    } finally {
      this.running = false;
    }
  }
}

async function main() {
  const config = readConfig();
  const pool = new Pool(config.databaseUrl, 10);
  await applySchema(pool);
  const app = new App(pool, config);
  await app.init();
  const outbox = new Outbox(pool, config);
  app.onMailQueued = () => outbox.nudge();
  outbox.start();

  const server = nodeHttp.createServer((req, res) => {
    const started = Date.now();
    Promise.resolve()
      .then(() => app.handle(req, res))
      .catch((err) => {
        logError('request ' + req.method + ' ' + safePath(req.url), err);
        if (!res.headersSent) {
          // R11.8: never a stack trace, a database message or a file path.
          const ctx = { user: null, csrfField: '' };
          try {
            http.sendHtml(
              res,
              500,
              views.simpleErrorPage(ctx, 500, 'Something went wrong', 'The application could not finish that request. Nothing was changed.')
            );
          } catch (_) {
            try {
              res.end();
            } catch (_2) {
              /* ignore */
            }
          }
        } else {
          try {
            res.end();
          } catch (_) {
            /* ignore */
          }
        }
      })
      .finally(() => {
        void started;
      });
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 125000;
  server.keepAliveTimeout = 65000;
  server.listen(config.port, '0.0.0.0', () => {
    process.stdout.write('[lotbook] listening on 0.0.0.0:' + config.port + '\n');
  });

  const shutdown = () => {
    server.close(() => {
      pool.end();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('unhandledRejection', (err) => logError('unhandled rejection', err));
  process.on('uncaughtException', (err) => logError('uncaught exception', err));
}

function safePath(url) {
  const i = String(url || '').indexOf('?');
  return i < 0 ? String(url || '') : String(url).slice(0, i);
}

main().catch((err) => {
  process.stderr.write('[lotbook] failed to start: ' + (err && err.message ? err.message : String(err)) + '\n');
  process.exit(1);
});
