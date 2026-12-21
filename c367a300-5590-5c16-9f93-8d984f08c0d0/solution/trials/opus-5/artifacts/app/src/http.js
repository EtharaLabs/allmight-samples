'use strict';
// Request parsing (cookies, urlencoded and multipart bodies) and response
// helpers with the headers R11.7 requires on every answer.

const SECURITY_HEADERS = {
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

function parseCookies(header) {
  const out = new Map();
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try {
      out.set(k, decodeURIComponent(v));
    } catch (_) {
      out.set(k, v);
    }
  }
  return out;
}

function parseQuery(search) {
  const out = new Map();
  if (!search) return out;
  const s = search.startsWith('?') ? search.slice(1) : search;
  for (const part of s.split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const rawK = i < 0 ? part : part.slice(0, i);
    const rawV = i < 0 ? '' : part.slice(i + 1);
    const k = safeDecode(rawK);
    const v = safeDecode(rawV);
    if (!out.has(k)) out.set(k, v);
  }
  return out;
}

function safeDecode(text) {
  try {
    return decodeURIComponent(String(text).replace(/\+/g, ' '));
  } catch (_) {
    return String(text).replace(/\+/g, ' ');
  }
}

function readBody(req, limit) {
  // Over the limit the body is drained rather than buffered, so the answer
  // (413) still reaches the client instead of the connection being reset.
  const hardCap = limit + 64 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let over = false;
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve(value);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        over = true;
        chunks.length = 0;
        if (total > hardCap) {
          const err = new Error('payload too large');
          err.tooLarge = true;
          req.destroy();
          finish(err);
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (over) {
        const err = new Error('payload too large');
        err.tooLarge = true;
        finish(err);
        return;
      }
      finish(null, Buffer.concat(chunks));
    });
    req.on('aborted', () => {
      const err = new Error('request aborted');
      finish(err);
    });
    req.on('error', (err) => finish(err));
  });
}

function parseUrlEncoded(buffer) {
  const out = new Map();
  const text = buffer.toString('utf8');
  for (const part of text.split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = safeDecode(i < 0 ? part : part.slice(0, i));
    const v = safeDecode(i < 0 ? '' : part.slice(i + 1));
    if (!out.has(k)) out.set(k, v);
  }
  return out;
}

function indexOfBuffer(haystack, needle, from) {
  return haystack.indexOf(needle, from);
}

// A straightforward multipart/form-data parser.
function parseMultipart(buffer, boundary) {
  const fields = new Map();
  const files = [];
  const delim = Buffer.from('--' + boundary);
  let pos = indexOfBuffer(buffer, delim, 0);
  if (pos < 0) return { fields, files };
  pos += delim.length;
  for (;;) {
    if (buffer.slice(pos, pos + 2).toString('latin1') === '--') break;
    // skip CRLF after the delimiter
    if (buffer[pos] === 0x0d && buffer[pos + 1] === 0x0a) pos += 2;
    else if (buffer[pos] === 0x0a) pos += 1;
    const headerEnd = indexOfBuffer(buffer, Buffer.from('\r\n\r\n'), pos);
    if (headerEnd < 0) break;
    const headerText = buffer.slice(pos, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const next = indexOfBuffer(buffer, delim, bodyStart);
    if (next < 0) break;
    let bodyEnd = next;
    if (buffer[bodyEnd - 2] === 0x0d && buffer[bodyEnd - 1] === 0x0a) bodyEnd -= 2;
    else if (buffer[bodyEnd - 1] === 0x0a) bodyEnd -= 1;
    const body = buffer.slice(bodyStart, bodyEnd);

    let name = null;
    let filename = null;
    for (const line of headerText.split(/\r\n/)) {
      const m = /^content-disposition\s*:\s*(.*)$/i.exec(line);
      if (!m) continue;
      const disp = m[1];
      const nm = /(?:^|;)\s*name\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(disp) || /(?:^|;)\s*name\s*=\s*([^;]+)/i.exec(disp);
      if (nm) name = nm[1].replace(/\\(.)/g, '$1').trim();
      const fn = /(?:^|;)\s*filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(disp) || /(?:^|;)\s*filename\s*=\s*([^;]+)/i.exec(disp);
      if (fn) filename = fn[1].replace(/\\(.)/g, '$1');
    }
    if (name !== null) {
      if (filename !== null) files.push({ name, filename, data: body });
      else if (!fields.has(name)) fields.set(name, body.toString('utf8'));
    }
    pos = next + delim.length;
    if (pos >= buffer.length) break;
  }
  return { fields, files };
}

function send(res, status, headers, body) {
  const h = Object.assign({}, SECURITY_HEADERS, headers || {});
  res.writeHead(status, h);
  if (body === null || body === undefined) res.end();
  else res.end(body);
}

function sendHtml(res, status, html, headers) {
  const body = Buffer.from(html, 'utf8');
  send(
    res,
    status,
    Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length }, headers || {}),
    body
  );
}

function sendText(res, status, text, headers) {
  const body = Buffer.from(text, 'utf8');
  send(
    res,
    status,
    Object.assign({ 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length }, headers || {}),
    body
  );
}

function sendCsv(res, filename, content, headers) {
  const body = Buffer.from(content, 'utf8');
  const safeName = String(filename).replace(/[^A-Za-z0-9._-]/g, '_');
  send(
    res,
    200,
    Object.assign(
      {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Length': body.length,
        'Content-Disposition': 'attachment; filename="' + safeName + '"',
      },
      headers || {}
    ),
    body
  );
}

function redirect(res, location, status, headers) {
  send(res, status || 303, Object.assign({ Location: location }, headers || {}), null);
}

function cookieHeader(name, value, opts) {
  const o = opts || {};
  let s = name + '=' + encodeURIComponent(value);
  s += '; Path=' + (o.path || '/');
  s += '; HttpOnly';
  s += '; SameSite=' + (o.sameSite || 'Lax');
  if (o.maxAge !== undefined) s += '; Max-Age=' + o.maxAge;
  if (o.expires) s += '; Expires=' + o.expires;
  return s;
}

module.exports = {
  SECURITY_HEADERS,
  parseCookies,
  parseQuery,
  readBody,
  parseUrlEncoded,
  parseMultipart,
  send,
  sendHtml,
  sendText,
  sendCsv,
  redirect,
  cookieHeader,
  safeDecode,
};
