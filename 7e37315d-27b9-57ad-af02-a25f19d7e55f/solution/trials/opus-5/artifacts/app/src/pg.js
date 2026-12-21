'use strict';
// A dependency-free PostgreSQL client speaking the v3 wire protocol.
// Supports SCRAM-SHA-256 and cleartext/md5 authentication, the simple query
// protocol (for DDL batches) and the extended query protocol (for parameters).

const net = require('net');
const crypto = require('crypto');

const PROTOCOL_VERSION = 196608; // 3.0

// ---------------------------------------------------------------------------
// Writer helpers
// ---------------------------------------------------------------------------

class Writer {
  constructor() {
    this.chunks = [];
    this.length = 0;
  }
  byte(b) {
    this.chunks.push(Buffer.from([b]));
    this.length += 1;
    return this;
  }
  int16(n) {
    const b = Buffer.alloc(2);
    b.writeInt16BE(n, 0);
    this.chunks.push(b);
    this.length += 2;
    return this;
  }
  int32(n) {
    const b = Buffer.alloc(4);
    b.writeInt32BE(n, 0);
    this.chunks.push(b);
    this.length += 4;
    return this;
  }
  cstring(s) {
    const b = Buffer.from(String(s), 'utf8');
    this.chunks.push(b, Buffer.from([0]));
    this.length += b.length + 1;
    return this;
  }
  raw(buf) {
    this.chunks.push(buf);
    this.length += buf.length;
    return this;
  }
  buffer() {
    return Buffer.concat(this.chunks, this.length);
  }
}

function message(type, bodyWriter) {
  const body = bodyWriter.buffer();
  const head = Buffer.alloc(type ? 5 : 4);
  let off = 0;
  if (type) {
    head.write(type, 0, 'latin1');
    off = 1;
  }
  head.writeInt32BE(body.length + 4, off);
  return Buffer.concat([head, body]);
}

// ---------------------------------------------------------------------------
// SCRAM-SHA-256
// ---------------------------------------------------------------------------

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}
function xorBuffers(a, b) {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i];
  return out;
}
function saslPrep(password) {
  // The passwords used here are ASCII; normalise to NFKC which is the common
  // case of SASLprep for such inputs.
  try {
    return password.normalize('NFKC');
  } catch (err) {
    return password;
  }
}

// ---------------------------------------------------------------------------
// Value decoding
// ---------------------------------------------------------------------------

const OID = {
  BOOL: 16,
  BYTEA: 17,
  INT8: 20,
  INT2: 21,
  INT4: 23,
  TEXT: 25,
  OID: 26,
  JSON: 114,
  FLOAT4: 700,
  FLOAT8: 701,
  VARCHAR: 1043,
  DATE: 1082,
  TIME: 1083,
  TIMESTAMP: 1114,
  TIMESTAMPTZ: 1184,
  NUMERIC: 1700,
  JSONB: 3802,
};

function decodeValue(text, oid) {
  if (text === null) return null;
  switch (oid) {
    case OID.BOOL:
      return text === 't';
    case OID.INT2:
    case OID.INT4:
    case OID.OID:
      return parseInt(text, 10);
    case OID.INT8: {
      const n = Number(text);
      return Number.isSafeInteger(n) ? n : BigInt(text);
    }
    case OID.FLOAT4:
    case OID.FLOAT8:
    case OID.NUMERIC:
      return Number(text);
    case OID.BYTEA:
      return text.startsWith('\\x') ? Buffer.from(text.slice(2), 'hex') : Buffer.from(text, 'utf8');
    case OID.JSON:
    case OID.JSONB:
      try {
        return JSON.parse(text);
      } catch (err) {
        return text;
      }
    case OID.TIMESTAMPTZ: {
      // The session runs with TimeZone=UTC, so the server renders these with a
      // +00 offset.
      let iso = text.replace(' ', 'T');
      const m = /([+-])(\d\d)(?::?(\d\d))?(?::?(\d\d))?$/.exec(iso);
      if (m) {
        iso = iso.slice(0, m.index) + m[1] + m[2] + ':' + (m[3] || '00');
      } else if (!iso.endsWith('Z')) {
        iso += 'Z';
      }
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? text : d;
    }
    default:
      return text;
  }
}

function encodeParam(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('cannot bind non-finite number');
    return String(v);
  }
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'boolean') return v ? 't' : 'f';
  if (v instanceof Date) return v.toISOString().replace('T', ' ').replace('Z', '+00');
  if (Buffer.isBuffer(v)) return '\\x' + v.toString('hex');
  if (Array.isArray(v)) {
    return '{' + v.map((x) => {
      if (x === null || x === undefined) return 'NULL';
      const s = encodeParam(x);
      return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    }).join(',') + '}';
  }
  return JSON.stringify(v);
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

class DatabaseError extends Error {
  constructor(fields) {
    super(fields.M || 'database error');
    this.name = 'DatabaseError';
    this.severity = fields.S;
    this.code = fields.C;
    this.detail = fields.D;
    this.constraintName = fields.n;
    this.fields = fields;
  }
}

class Connection {
  constructor(options) {
    this.options = options;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.connected = false;
    this.closed = false;
    this.queue = []; // pending operations
    this.current = null;
    this.readyState = null;
    this.serverParams = {};
    this.onErrorHandlers = [];
  }

  connect() {
    if (this._connectPromise) return this._connectPromise;
    this._connectPromise = new Promise((resolve, reject) => {
      const { host, port } = this.options;
      const socket = net.connect({ host, port });
      this.socket = socket;
      socket.setNoDelay(true);
      let settled = false;
      const fail = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
        this._destroy(err);
      };
      socket.on('error', fail);
      socket.on('close', () => fail(new Error('database connection closed')));
      socket.on('connect', () => {
        const w = new Writer();
        w.int32(PROTOCOL_VERSION);
        const params = {
          user: this.options.user,
          database: this.options.database,
          application_name: 'seatwise',
          client_encoding: 'UTF8',
          DateStyle: 'ISO, MDY',
          TimeZone: 'UTC',
        };
        for (const [k, v] of Object.entries(params)) {
          if (v === undefined || v === null || v === '') continue;
          w.cstring(k).cstring(v);
        }
        w.byte(0);
        socket.write(message(null, w));
      });
      socket.on('data', (chunk) => {
        this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
        try {
          this._drain(() => {
            if (!settled) {
              settled = true;
              this.connected = true;
              resolve(this);
            }
          });
        } catch (err) {
          fail(err);
        }
      });
    });
    return this._connectPromise;
  }

  _destroy(err) {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    try {
      if (this.socket) this.socket.destroy();
    } catch (e) { /* ignore */ }
    const pending = this.current ? [this.current, ...this.queue] : [...this.queue];
    this.current = null;
    this.queue = [];
    for (const op of pending) {
      if (op && op.reject) op.reject(err || new Error('connection closed'));
    }
    for (const h of this.onErrorHandlers) h(err);
  }

  _drain(onReady) {
    for (;;) {
      if (this.buffer.length < 5) return;
      const type = String.fromCharCode(this.buffer[0]);
      const len = this.buffer.readInt32BE(1);
      if (this.buffer.length < len + 1) return;
      const body = this.buffer.subarray(5, len + 1);
      this.buffer = this.buffer.subarray(len + 1);
      this._handle(type, body, onReady);
    }
  }

  _handle(type, body, onReady) {
    switch (type) {
      case 'R':
        this._handleAuth(body);
        return;
      case 'S': {
        const parts = readCStrings(body, 2);
        this.serverParams[parts[0]] = parts[1];
        return;
      }
      case 'K':
        this.backendPid = body.readInt32BE(0);
        this.backendKey = body.readInt32BE(4);
        return;
      case 'Z':
        this.readyState = String.fromCharCode(body[0]);
        if (!this.connected) {
          if (onReady) onReady();
          return;
        }
        this._finishCurrent();
        return;
      case 'T': {
        const fields = [];
        let off = 2;
        const count = body.readInt16BE(0);
        for (let i = 0; i < count; i++) {
          const end = body.indexOf(0, off);
          const name = body.toString('utf8', off, end);
          off = end + 1;
          const tableOid = body.readInt32BE(off);
          const columnId = body.readInt16BE(off + 4);
          const dataTypeOid = body.readInt32BE(off + 6);
          off += 18;
          fields.push({ name, tableOid, columnId, dataTypeOid });
        }
        if (this.current) {
          this.current.fields = fields;
          this.current.rows = this.current.rows || [];
        }
        return;
      }
      case 'D': {
        if (!this.current) return;
        const count = body.readInt16BE(0);
        let off = 2;
        const fields = this.current.fields || [];
        const row = {};
        for (let i = 0; i < count; i++) {
          const size = body.readInt32BE(off);
          off += 4;
          let value = null;
          if (size >= 0) {
            value = body.toString('utf8', off, off + size);
            off += size;
          }
          const f = fields[i];
          const name = f ? f.name : String(i);
          row[name] = decodeValue(value, f ? f.dataTypeOid : OID.TEXT);
        }
        (this.current.rows = this.current.rows || []).push(row);
        return;
      }
      case 'C': {
        if (!this.current) return;
        const tag = body.toString('utf8', 0, body.length - 1);
        this.current.commandTags = this.current.commandTags || [];
        this.current.commandTags.push(tag);
        const m = /(\d+)$/.exec(tag);
        this.current.rowCount = m ? parseInt(m[1], 10) : 0;
        // A simple-query batch may deliver several result sets; keep the last.
        if (this.current.simple) {
          this.current.resultSets = this.current.resultSets || [];
          this.current.resultSets.push(this.current.rows || []);
          this.current.rows = [];
          this.current.fields = null;
        }
        return;
      }
      case 'E': {
        const err = new DatabaseError(readErrorFields(body));
        if (this.current) this.current.error = err;
        else this._destroy(err);
        return;
      }
      case 'N':
        return; // notice
      case 'I': // EmptyQueryResponse
      case '1':
      case '2':
      case '3':
      case 'n':
        return;
      case 's':
        return;
      case 'A':
        return; // notification
      case 'G':
      case 'H':
      case 'W':
        this._destroy(new Error('unsupported copy protocol'));
        return;
      default:
        return;
    }
  }

  _handleAuth(body) {
    const code = body.readInt32BE(0);
    const socket = this.socket;
    if (code === 0) return; // AuthenticationOk
    if (code === 3) {
      // Cleartext
      const w = new Writer().cstring(this.options.password || '');
      socket.write(message('p', w));
      return;
    }
    if (code === 5) {
      // MD5
      const salt = body.subarray(4, 8);
      const inner = crypto.createHash('md5')
        .update((this.options.password || '') + this.options.user, 'utf8').digest('hex');
      const outer = crypto.createHash('md5')
        .update(Buffer.concat([Buffer.from(inner, 'utf8'), salt])).digest('hex');
      socket.write(message('p', new Writer().cstring('md5' + outer)));
      return;
    }
    if (code === 10) {
      // SASL
      const mechanisms = readCStringList(body.subarray(4));
      if (!mechanisms.includes('SCRAM-SHA-256')) {
        this._destroy(new Error('server requires an unsupported SASL mechanism'));
        return;
      }
      const clientNonce = crypto.randomBytes(18).toString('base64');
      this.scram = { clientNonce, clientFirstBare: `n=,r=${clientNonce}` };
      const data = Buffer.from('n,,' + this.scram.clientFirstBare, 'utf8');
      const w = new Writer().cstring('SCRAM-SHA-256').int32(data.length).raw(data);
      socket.write(message('p', w));
      return;
    }
    if (code === 11) {
      // SASLContinue
      const serverFirst = body.toString('utf8', 4);
      const attrs = parseScramAttrs(serverFirst);
      const salt = Buffer.from(attrs.s, 'base64');
      const iterations = parseInt(attrs.i, 10);
      const nonce = attrs.r;
      if (!nonce.startsWith(this.scram.clientNonce)) {
        this._destroy(new Error('SCRAM nonce mismatch'));
        return;
      }
      const password = saslPrep(this.options.password || '');
      const saltedPassword = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
      const clientKey = hmac(saltedPassword, 'Client Key');
      const storedKey = sha256(clientKey);
      const clientFinalWithoutProof = `c=biws,r=${nonce}`;
      const authMessage = `${this.scram.clientFirstBare},${serverFirst},${clientFinalWithoutProof}`;
      const clientSignature = hmac(storedKey, authMessage);
      const proof = xorBuffers(clientKey, clientSignature).toString('base64');
      const serverKey = hmac(saltedPassword, 'Server Key');
      this.scram.serverSignature = hmac(serverKey, authMessage).toString('base64');
      const data = Buffer.from(`${clientFinalWithoutProof},p=${proof}`, 'utf8');
      socket.write(message('p', new Writer().raw(data)));
      return;
    }
    if (code === 12) {
      const attrs = parseScramAttrs(body.toString('utf8', 4));
      if (attrs.v !== this.scram.serverSignature) {
        this._destroy(new Error('SCRAM server signature mismatch'));
      }
      return;
    }
    this._destroy(new Error('unsupported authentication request ' + code));
  }

  _finishCurrent() {
    const op = this.current;
    this.current = null;
    if (op) {
      if (op.error) op.reject(op.error);
      else {
        op.resolve({
          rows: op.simple ? (op.resultSets && op.resultSets.length ? op.resultSets[op.resultSets.length - 1] : []) : (op.rows || []),
          resultSets: op.resultSets,
          rowCount: op.rowCount || 0,
          fields: op.fields || [],
        });
      }
    }
    this._next();
  }

  _next() {
    if (this.current || this.queue.length === 0 || this.closed) return;
    const op = this.queue.shift();
    this.current = op;
    try {
      this.socket.write(op.payload);
    } catch (err) {
      this.current = null;
      op.reject(err);
      this._next();
    }
  }

  _enqueue(payload, simple) {
    if (this.closed) return Promise.reject(new Error('connection closed'));
    return new Promise((resolve, reject) => {
      this.queue.push({ payload, resolve, reject, simple: !!simple, rows: [], fields: null });
      this._next();
    });
  }

  simpleQuery(sql) {
    return this._enqueue(message('Q', new Writer().cstring(sql)), true);
  }

  query(sql, params) {
    const values = (params || []).map(encodeParam);
    const parse = message('P', new Writer().cstring('').cstring(sql).int16(0));
    const bindW = new Writer();
    bindW.cstring('').cstring('');
    bindW.int16(0); // all parameters in text format
    bindW.int16(values.length);
    for (const v of values) {
      if (v === null) {
        bindW.int32(-1);
      } else {
        const b = Buffer.from(String(v), 'utf8');
        bindW.int32(b.length).raw(b);
      }
    }
    bindW.int16(0); // all results in text format
    const bind = message('B', bindW);
    const describe = message('D', new Writer().byte(0x50).cstring('')); // 'P'
    const execute = message('E', new Writer().cstring('').int32(0));
    const sync = message('S', new Writer());
    return this._enqueue(Buffer.concat([parse, bind, describe, execute, sync]), false);
  }

  end() {
    if (this.closed) return;
    try {
      this.socket.write(message('X', new Writer()));
    } catch (err) { /* ignore */ }
    this._destroy(new Error('connection ended'));
  }
}

function readCStrings(buf, count) {
  const out = [];
  let off = 0;
  for (let i = 0; i < count; i++) {
    const end = buf.indexOf(0, off);
    out.push(buf.toString('utf8', off, end === -1 ? buf.length : end));
    off = (end === -1 ? buf.length : end) + 1;
  }
  return out;
}

function readCStringList(buf) {
  const out = [];
  let off = 0;
  while (off < buf.length) {
    const end = buf.indexOf(0, off);
    if (end === -1 || end === off) break;
    out.push(buf.toString('utf8', off, end));
    off = end + 1;
  }
  return out;
}

function readErrorFields(buf) {
  const fields = {};
  let off = 0;
  while (off < buf.length) {
    const code = buf[off];
    if (code === 0) break;
    const end = buf.indexOf(0, off + 1);
    fields[String.fromCharCode(code)] = buf.toString('utf8', off + 1, end === -1 ? buf.length : end);
    off = (end === -1 ? buf.length : end) + 1;
  }
  return fields;
}

function parseScramAttrs(s) {
  const out = {};
  for (const part of s.split(',')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Connection URL parsing
// ---------------------------------------------------------------------------

function parseDatabaseUrl(url) {
  const u = new URL(url);
  return {
    host: decodeURIComponent(u.hostname || '127.0.0.1'),
    port: u.port ? parseInt(u.port, 10) : 5432,
    user: decodeURIComponent(u.username || 'postgres'),
    password: decodeURIComponent(u.password || ''),
    database: decodeURIComponent((u.pathname || '/postgres').slice(1)) || 'postgres',
  };
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

class Pool {
  constructor(url, size) {
    this.options = parseDatabaseUrl(url);
    this.size = size || 8;
    this.idle = [];
    this.all = new Set();
    this.waiters = [];
    this.pendingCreates = 0;
  }

  async acquire(timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 10000);
    for (;;) {
      while (this.idle.length) {
        const conn = this.idle.pop();
        if (!conn.closed) return conn;
        this.all.delete(conn);
      }
      if (this.all.size + this.pendingCreates < this.size) {
        this.pendingCreates++;
        try {
          const conn = new Connection(this.options);
          conn.onErrorHandlers.push(() => {
            this.all.delete(conn);
            const i = this.idle.indexOf(conn);
            if (i >= 0) this.idle.splice(i, 1);
          });
          await conn.connect();
          this.all.add(conn);
          return conn;
        } finally {
          this.pendingCreates--;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('timed out waiting for a database connection');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          const i = this.waiters.indexOf(resolve);
          if (i >= 0) this.waiters.splice(i, 1);
          resolve();
        }, Math.min(remaining, 250));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  release(conn) {
    if (!conn || conn.closed) {
      if (conn) this.all.delete(conn);
    } else {
      this.idle.push(conn);
    }
    const waiter = this.waiters.shift();
    if (waiter) waiter();
  }

  async query(sql, params) {
    const conn = await this.acquire();
    try {
      return await conn.query(sql, params);
    } finally {
      this.release(conn);
    }
  }

  async simpleQuery(sql) {
    const conn = await this.acquire();
    try {
      return await conn.simpleQuery(sql);
    } finally {
      this.release(conn);
    }
  }

  async withConnection(fn) {
    const conn = await this.acquire();
    try {
      return await fn(conn);
    } finally {
      this.release(conn);
    }
  }

  async end() {
    for (const conn of this.all) conn.end();
    this.all.clear();
    this.idle = [];
  }
}

module.exports = { Pool, Connection, DatabaseError, parseDatabaseUrl, OID };
