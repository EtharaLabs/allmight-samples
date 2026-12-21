'use strict';
// Minimal PostgreSQL client (wire protocol v3) with SCRAM-SHA-256 / MD5 auth.
// Zero dependencies: the deployment machine has no network, so no npm packages.

const net = require('node:net');
const crypto = require('node:crypto');

const OID = {
  BOOL: 16, INT8: 20, INT2: 21, INT4: 23, TEXT: 25, JSON: 114, FLOAT4: 700,
  FLOAT8: 701, VARCHAR: 1043, DATE: 1082, TIME: 1083, TIMESTAMP: 1114,
  TIMESTAMPTZ: 1184, NUMERIC: 1700, JSONB: 3802,
};

function parseTimestamptz(s) {
  // Session TZ is UTC, so text looks like '2026-12-14 12:00:00.123+00'
  const m = /^(\d+)-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(\.\d+)?([+-]\d\d)?(:?\d\d)?$/.exec(s);
  if (!m) return new Date(s);
  const ms = m[7] ? Math.round(parseFloat(m[7]) * 1000) : 0;
  let t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms);
  if (m[8]) {
    const sign = m[8][0] === '-' ? -1 : 1;
    const oh = parseInt(m[8].slice(1), 10);
    const om = m[9] ? parseInt(m[9].replace(':', ''), 10) : 0;
    t -= sign * (oh * 60 + om) * 60000;
  }
  return new Date(t);
}

function decode(oid, str) {
  switch (oid) {
    case OID.BOOL: return str === 't';
    case OID.INT2: case OID.INT4: return parseInt(str, 10);
    case OID.INT8: {
      const n = Number(str);
      return Number.isSafeInteger(n) ? n : BigInt(str);
    }
    case OID.FLOAT4: case OID.FLOAT8: case OID.NUMERIC: return Number(str);
    case OID.JSON: case OID.JSONB: try { return JSON.parse(str); } catch { return str; }
    case OID.TIMESTAMPTZ: return parseTimestamptz(str);
    default: return str;
  }
}

function encodeParam(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('non-finite number parameter');
    return String(v);
  }
  if (typeof v === 'bigint') return v.toString();
  return String(v);
}

class Writer {
  constructor() { this.chunks = []; }
  static msg(code, bodyBuf) {
    const head = Buffer.allocUnsafe(code ? 5 : 4);
    let off = 0;
    if (code) { head.writeUInt8(code.charCodeAt(0), 0); off = 1; }
    head.writeInt32BE(bodyBuf.length + 4, off);
    return Buffer.concat([head, bodyBuf]);
  }
}

function cstr(s) { return Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]); }

class PgError extends Error {
  constructor(fields) {
    super(fields.M || 'postgres error');
    this.name = 'PgError';
    this.code = fields.C;
    this.detail = fields.D;
    this.constraint = fields.n;
    this.fields = fields;
  }
}

class Connection {
  constructor(cfg) {
    this.cfg = cfg;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.ready = false;
    this.closed = false;
    this.current = null;        // { resolve, reject, rows, fields, command }
    this.queue = [];
    this.connectPromise = null;
    this.serverParams = {};
    this.onError = null;
  }

  connect() {
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise((resolve, reject) => {
      const sock = net.connect({ host: this.cfg.host, port: this.cfg.port });
      this.sock = sock;
      sock.setNoDelay(true);
      let settled = false;
      const fail = (err) => {
        if (!settled) { settled = true; reject(err); }
        this.destroy(err);
      };
      this._authResolve = () => { if (!settled) { settled = true; resolve(this); } };
      this._authReject = fail;
      sock.on('error', fail);
      sock.on('close', () => fail(new Error('postgres connection closed')));
      sock.on('data', (d) => {
        try { this._onData(d); } catch (e) { fail(e); }
      });
      sock.on('connect', () => {
        const params = {
          user: this.cfg.user,
          database: this.cfg.database,
          client_encoding: 'UTF8',
          TimeZone: 'UTC',
          application_name: 'harborview',
        };
        const parts = [];
        const ver = Buffer.allocUnsafe(4); ver.writeInt32BE(196608, 0);
        parts.push(ver);
        for (const [k, v] of Object.entries(params)) { parts.push(cstr(k), cstr(v)); }
        parts.push(Buffer.from([0]));
        const body = Buffer.concat(parts);
        sock.write(Writer.msg(null, body));
      });
    });
    return this.connectPromise;
  }

  destroy(err) {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    try { this.sock && this.sock.destroy(); } catch { /* ignore */ }
    const e = err || new Error('connection destroyed');
    if (this.current) { const c = this.current; this.current = null; c.reject(e); }
    while (this.queue.length) this.queue.shift().reject(e);
    if (this.onError) this.onError(e);
  }

  _send(buf) {
    if (this.closed) throw new Error('connection closed');
    this.sock.write(buf);
  }

  _onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 5) return;
      const code = String.fromCharCode(this.buf[0]);
      const len = this.buf.readInt32BE(1);
      if (this.buf.length < len + 1) return;
      const body = this.buf.subarray(5, len + 1);
      this.buf = this.buf.subarray(len + 1);
      this._handle(code, body);
    }
  }

  _handle(code, body) {
    switch (code) {
      case 'R': return this._auth(body);
      case 'S': {
        const parts = body.toString('utf8').split('\0');
        this.serverParams[parts[0]] = parts[1];
        return;
      }
      case 'K': return;
      case 'Z': {
        this.ready = true;
        this.txStatus = String.fromCharCode(body[0]);
        if (this._authResolve) { const r = this._authResolve; this._authResolve = null; this._authReject = null; r(); }
        if (this.current) {
          const c = this.current; this.current = null;
          if (c.error) c.reject(c.error);
          else c.resolve({ rows: c.rows, rowCount: c.rowCount, command: c.command });
        }
        this._pump();
        return;
      }
      case 'T': {
        const n = body.readInt16BE(0);
        let off = 2;
        const fields = [];
        for (let i = 0; i < n; i++) {
          const end = body.indexOf(0, off);
          const name = body.toString('utf8', off, end);
          off = end + 1;
          const oid = body.readInt32BE(off + 6);
          off += 18;
          fields.push({ name, oid });
        }
        if (this.current) this.current.fields = fields;
        return;
      }
      case 'D': {
        if (!this.current) return;
        const fields = this.current.fields || [];
        const n = body.readInt16BE(0);
        let off = 2;
        const row = {};
        for (let i = 0; i < n; i++) {
          const l = body.readInt32BE(off); off += 4;
          let val;
          if (l === -1) val = null;
          else { val = decode(fields[i] ? fields[i].oid : OID.TEXT, body.toString('utf8', off, off + l)); off += l; }
          const key = fields[i] ? fields[i].name : String(i);
          row[key] = val;
        }
        this.current.rows.push(row);
        return;
      }
      case 'C': {
        if (!this.current) return;
        const tag = body.toString('utf8', 0, body.length - 1);
        this.current.command = tag;
        const m = /(\d+)$/.exec(tag);
        this.current.rowCount = m ? parseInt(m[1], 10) : this.current.rows.length;
        return;
      }
      case 'E': {
        const fields = {};
        let off = 0;
        while (off < body.length && body[off] !== 0) {
          const t = String.fromCharCode(body[off]);
          const end = body.indexOf(0, off + 1);
          fields[t] = body.toString('utf8', off + 1, end);
          off = end + 1;
        }
        const err = new PgError(fields);
        if (this._authReject) { const r = this._authReject; this._authReject = null; this._authResolve = null; r(err); return; }
        if (this.current) this.current.error = err;
        else this.destroy(err);
        return;
      }
      case 'N': return; // notice
      case 'A': return; // notification
      case '1': case '2': case '3': case 'n': case 's': case 'I': case 't': return;
      case 'G': case 'H': case 'W': {
        this.destroy(new Error('COPY not supported'));
        return;
      }
      default: return;
    }
  }

  _auth(body) {
    const t = body.readInt32BE(0);
    if (t === 0) return; // ok
    if (t === 3) { // cleartext
      this._send(Writer.msg('p', cstr(this.cfg.password)));
      return;
    }
    if (t === 5) { // md5
      const salt = body.subarray(4, 8);
      const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
      const inner = md5(Buffer.from(this.cfg.password + this.cfg.user, 'utf8'));
      const outer = 'md5' + md5(Buffer.concat([Buffer.from(inner, 'utf8'), salt]));
      this._send(Writer.msg('p', cstr(outer)));
      return;
    }
    if (t === 10) { // SASL
      const mechs = body.toString('utf8', 4).split('\0').filter(Boolean);
      if (!mechs.includes('SCRAM-SHA-256')) throw new Error('unsupported SASL mechanisms: ' + mechs.join(','));
      this.scram = {};
      this.scram.clientNonce = crypto.randomBytes(18).toString('base64');
      this.scram.gs2 = 'n,,';
      this.scram.clientFirstBare = 'n=,r=' + this.scram.clientNonce;
      const resp = Buffer.from(this.scram.gs2 + this.scram.clientFirstBare, 'utf8');
      const lenBuf = Buffer.allocUnsafe(4); lenBuf.writeInt32BE(resp.length, 0);
      this._send(Writer.msg('p', Buffer.concat([cstr('SCRAM-SHA-256'), lenBuf, resp])));
      return;
    }
    if (t === 11) { // SASL continue
      const serverFirst = body.toString('utf8', 4);
      const attrs = {};
      for (const kv of serverFirst.split(',')) attrs[kv[0]] = kv.slice(2);
      const salt = Buffer.from(attrs.s, 'base64');
      const iters = parseInt(attrs.i, 10);
      const nonce = attrs.r;
      if (!nonce.startsWith(this.scram.clientNonce)) throw new Error('SCRAM nonce mismatch');
      const saltedPassword = crypto.pbkdf2Sync(Buffer.from(this.cfg.password, 'utf8'), salt, iters, 32, 'sha256');
      const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
      const clientKey = hmac(saltedPassword, 'Client Key');
      const storedKey = crypto.createHash('sha256').update(clientKey).digest();
      const clientFinalWithoutProof = 'c=' + Buffer.from(this.scram.gs2, 'utf8').toString('base64') + ',r=' + nonce;
      const authMessage = this.scram.clientFirstBare + ',' + serverFirst + ',' + clientFinalWithoutProof;
      const clientSig = hmac(storedKey, authMessage);
      const proof = Buffer.allocUnsafe(32);
      for (let i = 0; i < 32; i++) proof[i] = clientKey[i] ^ clientSig[i];
      const serverKey = hmac(saltedPassword, 'Server Key');
      this.scram.serverSignature = hmac(serverKey, authMessage).toString('base64');
      const final = clientFinalWithoutProof + ',p=' + proof.toString('base64');
      this._send(Writer.msg('p', Buffer.from(final, 'utf8')));
      return;
    }
    if (t === 12) { // SASL final
      const data = body.toString('utf8', 4);
      const v = /(^|,)v=([^,]*)/.exec(data);
      if (!v || v[2] !== this.scram.serverSignature) throw new Error('SCRAM server signature mismatch');
      return;
    }
    throw new Error('unsupported authentication request ' + t);
  }

  query(text, params) {
    return new Promise((resolve, reject) => {
      this.queue.push({ text, params: params || [], resolve, reject });
      this._pump();
    });
  }

  _pump() {
    if (this.current || !this.ready || this.closed || !this.queue.length) return;
    const job = this.queue.shift();
    this.current = { resolve: job.resolve, reject: job.reject, rows: [], fields: [], rowCount: 0, command: null, error: null };
    this.ready = false;
    try {
      const { text, params } = job;
      if (!params.length) {
        this._send(Writer.msg('Q', cstr(text)));
        return;
      }
      // Extended protocol
      const parse = Buffer.concat([cstr(''), cstr(text), (() => { const b = Buffer.allocUnsafe(2); b.writeInt16BE(0, 0); return b; })()]);
      const encoded = params.map(encodeParam);
      const bindParts = [cstr(''), cstr('')];
      const fmt = Buffer.allocUnsafe(2); fmt.writeInt16BE(0, 0); bindParts.push(fmt);
      const cnt = Buffer.allocUnsafe(2); cnt.writeInt16BE(encoded.length, 0); bindParts.push(cnt);
      for (const p of encoded) {
        if (p === null) { const n = Buffer.allocUnsafe(4); n.writeInt32BE(-1, 0); bindParts.push(n); }
        else {
          const v = Buffer.from(p, 'utf8');
          const n = Buffer.allocUnsafe(4); n.writeInt32BE(v.length, 0);
          bindParts.push(n, v);
        }
      }
      const rfmt = Buffer.allocUnsafe(2); rfmt.writeInt16BE(0, 0); bindParts.push(rfmt);
      const describe = Buffer.concat([Buffer.from('P'), cstr('')]);
      const execBody = Buffer.concat([cstr(''), (() => { const b = Buffer.allocUnsafe(4); b.writeInt32BE(0, 0); return b; })()]);
      this._send(Buffer.concat([
        Writer.msg('P', parse),
        Writer.msg('B', Buffer.concat(bindParts)),
        Writer.msg('D', describe),
        Writer.msg('E', execBody),
        Writer.msg('S', Buffer.alloc(0)),
      ]));
    } catch (e) {
      const c = this.current; this.current = null;
      c.reject(e);
      this.destroy(e);
    }
  }
}

class Pool {
  constructor(url, opts = {}) {
    const u = new URL(url);
    this.cfg = {
      host: decodeURIComponent(u.hostname),
      port: u.port ? parseInt(u.port, 10) : 5432,
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.replace(/^\//, '')) || decodeURIComponent(u.username),
    };
    this.max = opts.max || 10;
    this.conns = [];
    this.idle = [];
    this.waiters = [];
  }

  async _create() {
    const c = new Connection(this.cfg);
    c.onError = () => {
      this.conns = this.conns.filter((x) => x !== c);
      this.idle = this.idle.filter((x) => x !== c);
    };
    this.conns.push(c);
    try {
      await c.connect();
    } catch (e) {
      this.conns = this.conns.filter((x) => x !== c);
      throw e;
    }
    return c;
  }

  async acquire(timeoutMs = 15000) {
    for (;;) {
      const c = this.idle.pop();
      if (c && !c.closed) return c;
      if (c) continue;
      if (this.conns.length < this.max) return await this._create();
      const conn = await new Promise((resolve, reject) => {
        const w = { resolve, reject };
        this.waiters.push(w);
        w.timer = setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== w);
          reject(new Error('timed out waiting for a database connection'));
        }, timeoutMs);
      });
      if (conn && !conn.closed) return conn;
    }
  }

  release(c) {
    if (!c || c.closed) {
      const w = this.waiters.shift();
      if (w) { clearTimeout(w.timer); this._create().then(w.resolve, w.reject); }
      return;
    }
    const w = this.waiters.shift();
    if (w) { clearTimeout(w.timer); w.resolve(c); return; }
    this.idle.push(c);
  }

  async query(text, params) {
    const c = await this.acquire();
    try {
      return await c.query(text, params);
    } finally {
      this.release(c);
    }
  }

  async tx(fn) {
    const c = await this.acquire();
    let done = false;
    const client = {
      query: (t, p) => c.query(t, p),
    };
    try {
      await c.query('BEGIN');
      const r = await fn(client);
      await c.query('COMMIT');
      done = true;
      return r;
    } catch (e) {
      if (!done && !c.closed) {
        try { await c.query('ROLLBACK'); } catch { /* ignore */ }
      }
      throw e;
    } finally {
      this.release(c);
    }
  }

  async end() {
    for (const c of this.conns.slice()) c.destroy(new Error('pool closed'));
  }
}

module.exports = { Pool, Connection, PgError, OID };
