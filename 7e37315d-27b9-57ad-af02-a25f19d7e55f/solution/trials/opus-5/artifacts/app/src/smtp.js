'use strict';
const net = require('net');
const crypto = require('crypto');

class SmtpError extends Error {}

function connectSmtp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(timeoutMs || 15000);
    const onError = (err) => {
      socket.destroy();
      reject(err instanceof Error ? err : new SmtpError(String(err)));
    };
    socket.once('error', onError);
    socket.once('timeout', () => onError(new SmtpError('smtp timeout')));
    socket.once('connect', () => {
      socket.removeListener('error', onError);
      resolve(socket);
    });
  });
}

class SmtpSession {
  constructor(socket) {
    this.socket = socket;
    this.buffer = '';
    this.waiters = [];
    this.fatal = null;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.buffer += chunk;
      this._pump();
    });
    socket.on('error', (err) => this._fail(err));
    socket.on('close', () => this._fail(new SmtpError('smtp connection closed')));
    socket.on('timeout', () => this._fail(new SmtpError('smtp timeout')));
  }

  _fail(err) {
    this.fatal = err;
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w.reject(err);
    try { this.socket.destroy(); } catch (e) { /* ignore */ }
  }

  _pump() {
    for (;;) {
      if (!this.waiters.length) return;
      // A complete reply ends with a line "NNN <text>" (space, not hyphen).
      const match = /^(?:\d{3}-[^\n]*\n)*(\d{3})(?: [^\n]*)?\r?\n/.exec(this.buffer);
      if (!match) return;
      const text = this.buffer.slice(0, match[0].length);
      this.buffer = this.buffer.slice(match[0].length);
      const code = parseInt(match[1], 10);
      const waiter = this.waiters.shift();
      waiter.resolve({ code, text });
    }
  }

  read() {
    if (this.fatal) return Promise.reject(this.fatal);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this._pump();
    });
  }

  async send(line, expect) {
    if (this.fatal) throw this.fatal;
    this.socket.write(line + '\r\n');
    const reply = await this.read();
    if (expect && !expect.includes(Math.floor(reply.code / 100) * 100) && !expect.includes(reply.code)) {
      throw new SmtpError(`smtp: unexpected reply to "${line.split(' ')[0]}": ${reply.text.trim()}`);
    }
    return reply;
  }

  close() {
    try { this.socket.end(); } catch (e) { /* ignore */ }
    try { this.socket.destroy(); } catch (e) { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Header construction
// ---------------------------------------------------------------------------

/** Remove anything that could start a new header line or a new recipient. */
function sanitizeHeaderText(s) {
  return String(s === null || s === undefined ? '' : s).replace(/[\r\n\u0000]+/g, ' ');
}

function isAscii(s) {
  return /^[\x20-\x7e]*$/.test(s);
}

function encodeWord(s) {
  return '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
}

function encodeHeaderValue(s) {
  const clean = sanitizeHeaderText(s);
  return isAscii(clean) ? clean : encodeWord(clean);
}

/** `Maria Lopez <maria@example.com>` with the display name safely quoted. */
function formatAddress(name, email) {
  const addr = sanitizeHeaderText(email).trim().replace(/[<>,;]/g, '');
  const display = sanitizeHeaderText(name).trim();
  if (!display) return `<${addr}>`;
  if (isAscii(display)) {
    const quoted = '"' + display.replace(/[\\"]/g, (c) => '\\' + c) + '"';
    return `${quoted} <${addr}>`;
  }
  return `${encodeWord(display)} <${addr}>`;
}

function foldBody(body) {
  const normalized = String(body === null || body === undefined ? '' : body)
    .replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return normalized.split('\n').map((line) => (line.startsWith('.') ? '.' + line : line)).join('\r\n');
}

function buildMessage({ from, toName, toEmail, subject, body, domain }) {
  const messageId = `<${crypto.randomUUID()}@${domain || 'seatwise.internal'}>`;
  const headers = [
    `From: ${formatAddress('Seatwise', from)}`,
    `To: ${formatAddress(toName, toEmail)}`,
    `Subject: ${encodeHeaderValue(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
  ];
  return headers.join('\r\n') + '\r\n\r\n' + foldBody(body) + '\r\n';
}

/** Send one message. Throws on any failure so the caller can retry. */
async function sendMail({ host, port, from, toName, toEmail, subject, body }) {
  const envelopeFrom = sanitizeHeaderText(from).trim();
  const envelopeTo = sanitizeHeaderText(toEmail).trim();
  if (!envelopeTo || /[\s<>,;]/.test(envelopeTo)) throw new SmtpError('invalid recipient address');
  const socket = await connectSmtp(host, port, 15000);
  const s = new SmtpSession(socket);
  try {
    const greeting = await s.read();
    if (Math.floor(greeting.code / 100) !== 2) throw new SmtpError('smtp greeting: ' + greeting.text.trim());
    try {
      await s.send('EHLO seatwise', [200]);
    } catch (err) {
      await s.send('HELO seatwise', [200]);
    }
    await s.send(`MAIL FROM:<${envelopeFrom}>`, [200]);
    await s.send(`RCPT TO:<${envelopeTo}>`, [200]);
    await s.send('DATA', [300]);
    const domain = envelopeFrom.includes('@') ? envelopeFrom.split('@')[1] : 'seatwise.internal';
    const message = buildMessage({ from: envelopeFrom, toName, toEmail: envelopeTo, subject, body, domain });
    s.socket.write(message);
    const done = await s.send('.', [200]);
    if (Math.floor(done.code / 100) !== 2) throw new SmtpError('smtp data: ' + done.text.trim());
    try {
      await s.send('QUIT');
    } catch (err) { /* the server may just close */ }
  } finally {
    s.close();
  }
}

module.exports = { sendMail, buildMessage, formatAddress, sanitizeHeaderText, SmtpError };
