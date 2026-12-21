'use strict';
// Minimal PostgreSQL wire-protocol client (protocol 3.0) using only Node builtins.
// Supports trust / cleartext / MD5 / SCRAM-SHA-256 authentication, simple and
// extended (parameterised) queries, all results decoded as text.

const net = require('node:net');
const crypto = require('node:crypto');

function parseDatabaseUrl(url) {
  const u = new URL(url);
  const db = decodeURIComponent(u.pathname.replace(/^\//, '')) || 'postgres';
  return {
    host: decodeURIComponent(u.hostname) || '127.0.0.1',
    port: u.port ? Number(u.port) : 5432,
    user: decodeURIComponent(u.username) || 'postgres',
    password: decodeURIComponent(u.password || ''),
    database: db,
  };
}

class Writer {
  constructor() {
    this.chunks = [];
  }
  int32(n) {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32BE(n, 0);
    this.chunks.push(b);
    return this;
  }
  int16(n) {
    const b = Buffer.allocUnsafe(2);
    b.writeInt16BE(n, 0);
    this.chunks.push(b);
    return this;
  }
  byte(n) {
    this.chunks.push(Buffer.from([n]));
    return this;
  }
  cstring(s) {
    this.chunks.push(Buffer.from(String(s), 'utf8'), Buffer.from([0]));
    return this;
  }
  raw(buf) {
    this.chunks.push(buf);
    return this;
  }
  build(type) {
    const body = Buffer.concat(this.chunks);
    const len = Buffer.allocUnsafe(4);
    len.writeInt32BE(body.length + 4, 0);
    if (type) return Buffer.concat([Buffer.from(type, 'latin1'), len, body]);
    return Buffer.concat([len, body]);
  }
}

class PgError extends Error {
  constructor(fields) {
    super(fields.M || 'postgres error');
    this.name = 'PgError';
    this.code = fields.C;
    this.fields = fields;
  }
}

const CONNECT_TIMEOUT_MS = 2500;

class Connection {
  constructor(config) {
    this.config = config;
    this.socket = null;
    this.buf = Buffer.alloc(0);
    this.ready = false;
    this.dead = false;
    this.queue = [];
    this.current = null;
    this.connPromise = null;
    this.onReadyResolve = null;
    this.onReadyReject = null;
  }

  connect() {
    if (this.connPromise) return this.connPromise;
    this.connPromise = new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        this._destroy(err);
        reject(err);
      };
      const sock = net.createConnection({
        host: this.config.host,
        port: this.config.port,
      });
      this.socket = sock;
      sock.setNoDelay(true);
      const timer = setTimeout(() => fail(new Error('postgres connect timeout')), CONNECT_TIMEOUT_MS);
      sock.on('error', (err) => {
        clearTimeout(timer);
        fail(err);
        this._failAll(err);
      });
      sock.on('close', () => {
        clearTimeout(timer);
        const err = new Error('postgres connection closed');
        fail(err);
        this._failAll(err);
      });
      sock.on('connect', () => {
        const w = new Writer();
        w.int32(196608);
        w.cstring('user').cstring(this.config.user);
        w.cstring('database').cstring(this.config.database);
        w.cstring('application_name').cstring('lotbook');
        w.cstring('client_encoding').cstring('UTF8');
        w.cstring('DateStyle').cstring('ISO, MDY');
        w.byte(0);
        sock.write(w.build(null));
      });
      sock.on('data', (chunk) => {
        this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
        try {
          this._process();
        } catch (err) {
          fail(err);
          this._failAll(err);
        }
      });
      this.onReadyResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(this);
      };
      this.onReadyReject = fail;
    });
    return this.connPromise;
  }

  _destroy(err) {
    this.dead = true;
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch (_) {
        /* ignore */
      }
    }
  }

  _failAll(err) {
    this.dead = true;
    const cur = this.current;
    this.current = null;
    const q = this.queue.splice(0, this.queue.length);
    if (cur) cur.reject(err);
    for (const item of q) item.reject(err);
    if (this.onReadyReject) {
      const r = this.onReadyReject;
      this.onReadyReject = null;
      r(err);
    }
  }

  _write(buf) {
    if (this.dead || !this.socket) throw new Error('postgres connection is not usable');
    this.socket.write(buf);
  }

  _process() {
    for (;;) {
      if (this.buf.length < 5) return;
      const type = String.fromCharCode(this.buf[0]);
      const len = this.buf.readInt32BE(1);
      if (this.buf.length < len + 1) return;
      const body = this.buf.subarray(5, len + 1);
      this.buf = this.buf.subarray(len + 1);
      this._message(type, body);
    }
  }

  _message(type, body) {
    switch (type) {
      case 'R':
        this._auth(body);
        break;
      case 'S': // ParameterStatus
      case 'K': // BackendKeyData
      case 'N': // NoticeResponse
        break;
      case 'Z': { // ReadyForQuery
        this.ready = true;
        if (this.onReadyResolve) {
          const r = this.onReadyResolve;
          this.onReadyResolve = null;
          this.onReadyReject = null;
          r();
        }
        const cur = this.current;
        if (cur) {
          this.current = null;
          if (cur.timer) clearTimeout(cur.timer);
          if (cur.error) cur.reject(cur.error);
          else cur.resolve(cur.results.length === 1 ? cur.results[0] : cur.results);
        }
        this._next();
        break;
      }
      case 'T': { // RowDescription
        const n = body.readInt16BE(0);
        let off = 2;
        const fields = [];
        for (let i = 0; i < n; i++) {
          const end = body.indexOf(0, off);
          const name = body.subarray(off, end).toString('utf8');
          off = end + 1;
          const typeOid = body.readInt32BE(off + 6);
          off += 18;
          fields.push({ name, typeOid });
        }
        if (this.current) this.current.fields = fields;
        break;
      }
      case 'D': { // DataRow
        const cur = this.current;
        const n = body.readInt16BE(0);
        let off = 2;
        const row = {};
        const fields = (cur && cur.fields) || [];
        for (let i = 0; i < n; i++) {
          const l = body.readInt32BE(off);
          off += 4;
          let val = null;
          if (l >= 0) {
            val = body.subarray(off, off + l).toString('utf8');
            off += l;
          }
          const f = fields[i];
          const key = f ? f.name : String(i);
          row[key] = val === null ? null : decodeValue(val, f ? f.typeOid : 0);
        }
        if (cur) cur.rows.push(row);
        break;
      }
      case 'C': { // CommandComplete
        const cur = this.current;
        if (cur) {
          const tag = body.subarray(0, body.length - 1).toString('utf8');
          const m = /(\d+)$/.exec(tag);
          cur.results.push({
            command: tag.split(' ')[0],
            rowCount: m ? Number(m[1]) : cur.rows.length,
            rows: cur.rows,
            fields: cur.fields || [],
          });
          cur.rows = [];
          cur.fields = null;
        }
        break;
      }
      case 'I': { // EmptyQueryResponse
        const cur = this.current;
        if (cur) {
          cur.results.push({ command: '', rowCount: 0, rows: [], fields: [] });
          cur.rows = [];
        }
        break;
      }
      case 'E': { // ErrorResponse
        const fields = {};
        let off = 0;
        while (off < body.length && body[off] !== 0) {
          const code = String.fromCharCode(body[off]);
          const end = body.indexOf(0, off + 1);
          fields[code] = body.subarray(off + 1, end).toString('utf8');
          off = end + 1;
        }
        const err = new PgError(fields);
        if (this.current) this.current.error = err;
        else if (this.onReadyReject) {
          const r = this.onReadyReject;
          this.onReadyReject = null;
          r(err);
        }
        break;
      }
      case '1': // ParseComplete
      case '2': // BindComplete
      case '3': // CloseComplete
      case 'n': // NoData
      case 's': // PortalSuspended
      case 'A': // NotificationResponse
      case 'G':
      case 'H':
        break;
      default:
        break;
    }
  }

  _auth(body) {
    const kind = body.readInt32BE(0);
    const cfg = this.config;
    if (kind === 0) return; // ok
    if (kind === 3) {
      const w = new Writer();
      w.cstring(cfg.password);
      this._write(w.build('p'));
      return;
    }
    if (kind === 5) {
      const salt = body.subarray(4, 8);
      const inner = crypto.createHash('md5').update(cfg.password + cfg.user, 'utf8').digest('hex');
      const outer = crypto.createHash('md5').update(Buffer.concat([Buffer.from(inner, 'utf8'), salt])).digest('hex');
      const w = new Writer();
      w.cstring('md5' + outer);
      this._write(w.build('p'));
      return;
    }
    if (kind === 10) {
      // SASL: pick SCRAM-SHA-256
      const mechs = body.subarray(4).toString('utf8').split('\0').filter(Boolean);
      if (!mechs.includes('SCRAM-SHA-256')) throw new Error('unsupported SASL mechanisms: ' + mechs.join(','));
      const nonce = crypto.randomBytes(18).toString('base64');
      this.scram = { nonce, clientFirstBare: 'n=,r=' + nonce };
      const data = Buffer.from('n,,' + this.scram.clientFirstBare, 'utf8');
      const w = new Writer();
      w.cstring('SCRAM-SHA-256');
      w.int32(data.length);
      w.raw(data);
      this._write(w.build('p'));
      return;
    }
    if (kind === 11) {
      const serverFirst = body.subarray(4).toString('utf8');
      const attrs = {};
      for (const part of serverFirst.split(',')) {
        const i = part.indexOf('=');
        attrs[part.slice(0, i)] = part.slice(i + 1);
      }
      const salt = Buffer.from(attrs.s, 'base64');
      const iterations = parseInt(attrs.i, 10);
      const rnonce = attrs.r;
      const saltedPassword = crypto.pbkdf2Sync(
        Buffer.from(saslPrep(this.config.password), 'utf8'),
        salt,
        iterations,
        32,
        'sha256'
      );
      const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg, 'utf8').digest();
      const clientKey = hmac(saltedPassword, 'Client Key');
      const storedKey = crypto.createHash('sha256').update(clientKey).digest();
      const clientFinalNoProof = 'c=biws,r=' + rnonce;
      const authMessage = this.scram.clientFirstBare + ',' + serverFirst + ',' + clientFinalNoProof;
      const clientSig = hmac(storedKey, authMessage);
      const proof = Buffer.alloc(clientKey.length);
      for (let i = 0; i < clientKey.length; i++) proof[i] = clientKey[i] ^ clientSig[i];
      const serverKey = hmac(saltedPassword, 'Server Key');
      this.scram.serverSignature = crypto.createHmac('sha256', serverKey).update(authMessage, 'utf8').digest('base64');
      const data = Buffer.from(clientFinalNoProof + ',p=' + proof.toString('base64'), 'utf8');
      const w = new Writer();
      w.raw(data);
      this._write(w.build('p'));
      return;
    }
    if (kind === 12) return; // SASL final; signature verification optional
    throw new Error('unsupported postgres authentication method ' + kind);
  }

  _next() {
    if (this.current || !this.queue.length || this.dead) return;
    const item = this.queue.shift();
    this.current = item;
    item.rows = [];
    item.results = [];
    item.fields = null;
    item.error = null;
    try {
      this._write(item.payload);
    } catch (err) {
      this.current = null;
      item.reject(err);
      return;
    }
    if (item.timeoutMs) {
      item.timer = setTimeout(() => {
        const err = new Error('postgres query timeout');
        this._destroy(err);
        this._failAll(err);
      }, item.timeoutMs);
    }
  }

  query(text, params, opts) {
    const options = opts || {};
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(new Error('postgres connection is not usable'));
      let payload;
      if (!params || params.length === 0) {
        payload = new Writer().cstring(text).build('Q');
      } else {
        const parse = new Writer().cstring('').cstring(text).int16(0).build('P');
        const bind = new Writer();
        bind.cstring('').cstring('');
        bind.int16(0); // all params text
        bind.int16(params.length);
        for (const p of params) {
          if (p === null || p === undefined) {
            bind.int32(-1);
          } else {
            const b = Buffer.from(typeof p === 'string' ? p : stringifyParam(p), 'utf8');
            bind.int32(b.length);
            bind.raw(b);
          }
        }
        bind.int16(0); // all results text
        const bindBuf = bind.build('B');
        const describe = new Writer().byte(0x50).cstring('').build('D');
        const exec = new Writer().cstring('').int32(0).build('E');
        const sync = new Writer().build('S');
        payload = Buffer.concat([parse, bindBuf, describe, exec, sync]);
      }
      this.queue.push({
        payload,
        resolve,
        reject,
        timeoutMs: options.timeoutMs || 0,
      });
      this._next();
    });
  }

  end() {
    this.dead = true;
    try {
      if (this.socket) this.socket.end();
    } catch (_) {
      /* ignore */
    }
  }
}

function stringifyParam(p) {
  if (typeof p === 'boolean') return p ? 't' : 'f';
  if (typeof p === 'number') {
    if (!Number.isFinite(p)) throw new Error('cannot bind non-finite number');
    return String(p);
  }
  if (typeof p === 'bigint') return p.toString();
  if (p instanceof Date) return p.toISOString();
  return String(p);
}

const OID_BOOL = 16;
const OID_INT2 = 21;
const OID_INT4 = 23;
const OID_INT8 = 20;
const OID_DATE = 1082;

function decodeValue(text, oid) {
  switch (oid) {
    case OID_BOOL:
      return text === 't';
    case OID_INT2:
    case OID_INT4:
      return parseInt(text, 10);
    case OID_INT8: {
      const n = Number(text);
      return Number.isSafeInteger(n) ? n : text;
    }
    case OID_DATE:
      return text; // already YYYY-MM-DD with ISO DateStyle
    default:
      return text;
  }
}

class Pool {
  constructor(url, size) {
    this.config = parseDatabaseUrl(url);
    this.size = size || 8;
    this.idle = [];
    this.all = new Set();
    this.waiters = [];
  }

  async acquire() {
    for (;;) {
      for (const c of this.all) {
        if (c.dead) this.all.delete(c);
      }
      this.idle = this.idle.filter((c) => !c.dead);
      while (this.idle.length) {
        const c = this.idle.pop();
        if (!c.dead) return c;
        this.all.delete(c);
      }
      if (this.all.size < this.size) {
        const c = new Connection(this.config);
        this.all.add(c);
        try {
          await c.connect();
        } catch (err) {
          this.all.delete(c);
          throw err;
        }
        return c;
      }
      await new Promise((resolve) => this.waiters.push(resolve));
    }
  }

  release(conn) {
    if (!conn) return;
    if (conn.dead) {
      this.all.delete(conn);
    } else {
      this.idle.push(conn);
    }
    const w = this.waiters.shift();
    if (w) w();
  }

  async withClient(fn) {
    const conn = await this.acquire();
    try {
      return await fn(conn);
    } finally {
      this.release(conn);
    }
  }

  async query(text, params, opts) {
    return this.withClient((c) => c.query(text, params, opts));
  }

  async transaction(fn) {
    const conn = await this.acquire();
    try {
      await conn.query('BEGIN');
      let result;
      try {
        result = await fn(conn);
      } catch (err) {
        try {
          if (!conn.dead) await conn.query('ROLLBACK');
        } catch (_) {
          /* ignore */
        }
        throw err;
      }
      await conn.query('COMMIT');
      return result;
    } finally {
      this.release(conn);
    }
  }

  end() {
    for (const c of this.all) c.end();
    this.all.clear();
    this.idle = [];
  }
}

// RFC 4013 SASLprep, reduced to what matters for ASCII-ish passwords.
function saslPrep(password) {
  if (/^[\x21-\x7e]*$/.test(password)) return password;
  return password.normalize('NFKC');
}

module.exports = { Pool, Connection, PgError, parseDatabaseUrl };
