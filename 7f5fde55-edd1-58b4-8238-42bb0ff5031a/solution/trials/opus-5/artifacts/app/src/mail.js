'use strict';
// Minimal SMTP client. Typed text can never add, remove or change a header or
// recipient: every header value is stripped of CR/LF and encoded when needed.

const net = require('node:net');
const crypto = require('node:crypto');
const config = require('./config');

function stripBreaks(s) {
  return String(s === null || s === undefined ? '' : s).replace(/[\r\n\u0000]+/g, ' ');
}

const ATEXT = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~. ]+$/;

function encodeWord(s) {
  return '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
}

/** Header value: keep ASCII as-is, RFC 2047 encode anything else. */
function headerValue(s) {
  const v = stripBreaks(s);
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  return encodeWord(v);
}

function formatAddress(name, email) {
  const addr = stripBreaks(email).trim();
  const n = stripBreaks(name).trim();
  if (!n) return `<${addr}>`;
  // eslint-disable-next-line no-control-regex
  if (!/^[\x20-\x7e]*$/.test(n)) return `${encodeWord(n)} <${addr}>`;
  if (ATEXT.test(n) && n === n.trim()) return `${n} <${addr}>`;
  return `"${n.replace(/[\\"]/g, (c) => '\\' + c)}" <${addr}>`;
}

function buildMessage({ toName, toEmail, subject, body }) {
  const to = formatAddress(toName, toEmail);
  const date = new Date().toUTCString().replace('GMT', '+0000');
  const id = `<${crypto.randomUUID()}@harborviewphysio.internal>`;
  const headers = [
    `From: Harborview Physio <${stripBreaks(config.mailFrom).trim()}>`,
    `To: ${to}`,
    `Subject: ${headerValue(subject)}`,
    `Date: ${date}`,
    `Message-ID: ${id}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
  ];
  const text = String(body).replace(/\r?\n/g, '\r\n');
  return headers.join('\r\n') + '\r\n\r\n' + text + '\r\n';
}

function dotStuff(s) {
  return s.replace(/\r\n\./g, '\r\n..').replace(/^\./, '..');
}

class SmtpSession {
  constructor(sock) {
    this.sock = sock;
    this.buf = '';
    this.waiter = null;
    sock.setEncoding('utf8');
    sock.on('data', (d) => { this.buf += d; this._check(); });
    sock.on('error', (e) => { this._fail(e); });
    sock.on('close', () => { this._fail(new Error('smtp connection closed')); });
  }

  _fail(e) {
    this.error = e;
    if (this.waiter) { const w = this.waiter; this.waiter = null; clearTimeout(w.timer); w.reject(e); }
  }

  _check() {
    if (!this.waiter) return;
    const lines = this.buf.split('\r\n');
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\d{3} /.test(l)) {
        const consumed = lines.slice(0, i + 1).join('\r\n') + '\r\n';
        this.buf = this.buf.slice(consumed.length);
        const w = this.waiter; this.waiter = null; clearTimeout(w.timer);
        w.resolve({ code: parseInt(l.slice(0, 3), 10), text: consumed.trim() });
        return;
      }
    }
  }

  read(timeoutMs = 10000) {
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
      this.waiter.timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error('smtp timeout'));
      }, timeoutMs);
      this._check();
    });
  }

  async cmd(line, expect) {
    this.sock.write(line + '\r\n');
    const r = await this.read();
    if (expect && !expect.includes(Math.floor(r.code / 100))) {
      throw new Error(`smtp ${line.split(' ')[0]} failed: ${r.text}`);
    }
    return r;
  }
}

async function sendMail({ toName, toEmail, subject, body }) {
  const addr = stripBreaks(toEmail).trim();
  if (!addr || /[\s<>,]/.test(addr)) throw new Error('invalid recipient address');
  const message = buildMessage({ toName, toEmail: addr, subject, body });
  const sock = net.connect({ host: config.smtpHost, port: config.smtpPort });
  sock.setTimeout(20000, () => sock.destroy(new Error('smtp socket timeout')));
  const s = new SmtpSession(sock);
  try {
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    const hello = await s.read();
    if (Math.floor(hello.code / 100) !== 2) throw new Error('smtp greeting: ' + hello.text);
    try {
      await s.cmd('EHLO harborviewphysio.internal', [2]);
    } catch {
      await s.cmd('HELO harborviewphysio.internal', [2]);
    }
    await s.cmd(`MAIL FROM:<${stripBreaks(config.mailFrom).trim()}>`, [2]);
    await s.cmd(`RCPT TO:<${addr}>`, [2]);
    await s.cmd('DATA', [3]);
    sock.write(dotStuff(message));
    sock.write('\r\n.\r\n');
    const done = await s.read(20000);
    if (Math.floor(done.code / 100) !== 2) throw new Error('smtp DATA rejected: ' + done.text);
    try { await s.cmd('QUIT'); } catch { /* ignore */ }
  } finally {
    try { sock.destroy(); } catch { /* ignore */ }
  }
}

module.exports = { sendMail, formatAddress, buildMessage };
