'use strict';
// A small SMTP client (no authentication, no TLS: the environment's SMTP
// server accepts everything) plus the outbox worker that guarantees one
// year-end email per recipient (R8.5).

const net = require('node:net');
const crypto = require('node:crypto');

// R11.5: typed text never introduces a header or a recipient.
function headerSafe(text) {
  return String(text === null || text === undefined ? '' : text).replace(/[\r\n]+/g, ' ');
}

function needsQuoting(name) {
  return /[(),.:;<>@\[\]\\"]/.test(name);
}

function formatAddress(name, email) {
  const n = headerSafe(name).trim();
  const e = headerSafe(email).trim();
  if (!n) return e;
  const quoted = needsQuoting(n) ? '"' + n.replace(/(["\\])/g, '\\$1') + '"' : n;
  return quoted + ' <' + e + '>';
}

function rfc2822Date(d) {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const p = (n) => String(n).padStart(2, '0');
  return (
    days[d.getUTCDay()] +
    ', ' +
    p(d.getUTCDate()) +
    ' ' +
    months[d.getUTCMonth()] +
    ' ' +
    d.getUTCFullYear() +
    ' ' +
    p(d.getUTCHours()) +
    ':' +
    p(d.getUTCMinutes()) +
    ':' +
    p(d.getUTCSeconds()) +
    ' +0000'
  );
}

class SmtpSession {
  constructor(host, port) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.buffer = '';
    this.pending = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      this.socket = sock;
      sock.setEncoding('utf8');
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('smtp connect timeout'));
      }, 10000);
      sock.on('error', (e) => {
        clearTimeout(timer);
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          p.reject(e);
        }
        reject(e);
      });
      sock.on('data', (chunk) => {
        this.buffer += chunk;
        this._drain();
      });
      sock.on('connect', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  _drain() {
    if (!this.pending) return;
    // A complete reply ends with a line "NNN <text>" (no hyphen after code).
    const lines = this.buffer.split(/\r?\n/);
    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i];
      if (/^\d{3} /.test(line)) {
        const consumed = lines.slice(0, i + 1).join('\r\n');
        this.buffer = this.buffer.slice(consumed.length).replace(/^\r?\n/, '');
        const p = this.pending;
        this.pending = null;
        p.resolve({ code: parseInt(line.slice(0, 3), 10), text: consumed });
        return;
      }
    }
  }

  read() {
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      const timer = setTimeout(() => {
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          p.reject(new Error('smtp read timeout'));
        }
      }, 15000);
      const wrap = this.pending;
      const origResolve = wrap.resolve;
      wrap.resolve = (v) => {
        clearTimeout(timer);
        origResolve(v);
      };
      const origReject = wrap.reject;
      wrap.reject = (e) => {
        clearTimeout(timer);
        origReject(e);
      };
      this._drain();
    });
  }

  async command(text, expect) {
    this.socket.write(text + '\r\n');
    const reply = await this.read();
    if (expect && !expect.includes(Math.floor(reply.code / 100))) {
      throw new Error('smtp command rejected: ' + text.split(' ')[0] + ' -> ' + reply.text);
    }
    return reply;
  }

  close() {
    try {
      this.socket.end();
    } catch (_) {
      /* ignore */
    }
  }
}

async function sendMail(config, message) {
  const session = new SmtpSession(config.host, config.port);
  await session.connect();
  const greeting = await session.read();
  if (Math.floor(greeting.code / 100) !== 2) throw new Error('smtp greeting: ' + greeting.text);
  try {
    try {
      await session.command('EHLO lotbook', [2]);
    } catch (_) {
      await session.command('HELO lotbook', [2]);
    }
    await session.command('MAIL FROM:<' + message.envelopeFrom + '>', [2]);
    await session.command('RCPT TO:<' + message.envelopeTo + '>', [2]);
    await session.command('DATA', [3]);
    const data = buildMessage(config, message);
    const stuffed = data
      .split(/\r\n/)
      .map((line) => (line.startsWith('.') ? '.' + line : line))
      .join('\r\n');
    session.socket.write(stuffed + '\r\n.\r\n');
    const reply = await session.read();
    if (Math.floor(reply.code / 100) !== 2) throw new Error('smtp data rejected: ' + reply.text);
    try {
      await session.command('QUIT', [2]);
    } catch (_) {
      /* ignore */
    }
  } finally {
    session.close();
  }
}

function buildMessage(config, message) {
  const id = crypto.randomBytes(12).toString('hex');
  const headers = [
    'From: ' + message.from,
    'To: ' + message.to,
    'Subject: ' + headerSafe(message.subject),
    'Date: ' + rfc2822Date(new Date()),
    'Message-ID: <' + id + '@lotbook.internal>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
  ];
  const body = String(message.body).replace(/\r?\n/g, '\r\n');
  return headers.join('\r\n') + '\r\n\r\n' + body;
}

module.exports = { sendMail, headerSafe, formatAddress };
