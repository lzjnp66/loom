/* One LX user-API script, one process, one vm context.
 *
 * The script only ever sees `lx` (the documented LX Music user-API v2 surface) and a handful of
 * plain JavaScript globals. No require, no process, no fs, no fetch: everything it wants from
 * the network goes back over IPC to the kernel side, which decides whether the host is allowed.
 *
 * The parent (core/lx.mjs) kills this process on a timeout, so a script that loops forever or
 * blocks costs one restart, never the wallpaper.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { types } from 'node:util';
import vm from 'node:vm';
import zlib from 'node:zlib';

const scriptFile = process.argv[2];
let source;
try {
  source = fs.readFileSync(scriptFile, 'utf8');
} catch (error) {
  process.send({ type: 'fatal', message: 'cannot read script: ' + ((error && error.message) || error) });
  process.exit(2);
}

const EVENT_NAMES = { request: 'request', inited: 'inited', updateAlert: 'updateAlert' };
const scriptMeta = parseScriptMeta(source);

let handler = null;
let httpSeq = 0;
const pendingHttp = new Map();
const askContext = new AsyncLocalStorage();
const activeAsks = new Map(); // askId -> { askId, cancelled: false, httpIds: Set }

function makeAbortError(message = 'request aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  err.noCooldown = true;
  return err;
}

function toBuffer(value, encoding) {
  if (Buffer.isBuffer(value)) return value;
  if (value && typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
    return Buffer.from(value.data);
  }
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (types.isAnyArrayBuffer(value)) {
    return Buffer.from(value);
  }
  if (Array.isArray(value)) {
    return Buffer.from(value);
  }
  if (typeof value === 'string') {
    return Buffer.from(value, encoding || 'utf-8');
  }
  if (value === undefined || value === null) return Buffer.alloc(0);
  return Buffer.from(String(value), encoding || 'utf-8');
}

function reviveIpcBuffer(val) {
  if (Buffer.isBuffer(val)) return val;
  if (val && typeof val === 'object' && val.type === 'Buffer' && Array.isArray(val.data)) {
    return Buffer.from(val.data);
  }
  return val;
}

function normalizePemPublicKey(key) {
  const raw = Buffer.isBuffer(key) ? key.toString('utf8') : String(key || '').trim();
  if (raw.includes('-----BEGIN')) return raw;
  const b64 = raw.replace(/\s+/g, '');
  const lines = b64.match(/.{1,64}/g) || [b64];
  return '-----BEGIN PUBLIC KEY-----\n' + lines.join('\n') + '\n-----END PUBLIC KEY-----';
}

const lx = {
  version: '2.0.0',
  env: 'desktop',
  currentScriptInfo: {
    name: scriptMeta.name,
    description: scriptMeta.description,
    version: scriptMeta.version,
    author: scriptMeta.author,
    homepage: scriptMeta.homepage,
    rawScript: source,
  },
  EVENT_NAMES,

  on(name, callback) {
    if (name === EVENT_NAMES.request && typeof callback === 'function') handler = callback;
  },

  send(name, payload) {
    if (name === EVENT_NAMES.inited) {
      const p = payload && typeof payload === 'object' ? payload : {};
      process.send({
        type: 'inited',
        payload: {
          status: p.status !== false,
          openDevTools: !!p.openDevTools,
          sources: p.sources || {},
        },
      });
    } else if (name === EVENT_NAMES.updateAlert) {
      process.send({ type: 'updateAlert', payload });
    }
  },

  // Callback style, exactly like LX: (err, { statusCode, statusMessage, headers, body, raw }).
  request(url, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    const ctx = askContext.getStore();
    if (ctx && ctx.cancelled) {
      if (typeof cb === 'function') {
        queueMicrotask(() => askContext.run(ctx, () => cb(makeAbortError(), null)));
      }
      return () => {};
    }
    const id = ++httpSeq;
    const askId = ctx ? ctx.askId : 0;
    const binary = !!(opts && opts.binary);
    if (typeof cb === 'function') pendingHttp.set(id, { cb, binary, ctx });
    if (ctx) ctx.httpIds.add(id);
    process.send({ type: 'http', id, askId, url: String(url), options: plainOptions(opts) });
    return () => {
      const entry = pendingHttp.get(id);
      pendingHttp.delete(id);
      if (entry && entry.ctx) entry.ctx.httpIds.delete(id);
      try { process.send({ type: 'http-cancel', id }); } catch { /* parent gone */ }
    };
  },

  utils: {
    buffer: {
      from: (value, encoding) => toBuffer(value, encoding),
      bufToString: (buffer, encoding) => toBuffer(buffer).toString(encoding || 'utf-8'),
      alloc: (size, fill, encoding) => Buffer.alloc(size, fill, encoding),
      concat: (list, totalLength) => Buffer.concat(
        (Array.isArray(list) ? list : []).map((item) => toBuffer(item)),
        totalLength,
      ),
      isBuffer: (obj) => Buffer.isBuffer(obj),
    },
    crypto: {
      md5: (str) => crypto.createHash('md5').update(toBuffer(str)).digest('hex'),
      randomBytes: (size) => crypto.randomBytes(size),
      aesEncrypt: (buffer, mode, key, iv) => {
        const alg = String(mode || 'aes-128-cbc').toLowerCase();
        const data = toBuffer(buffer);
        const keyBuf = toBuffer(key);
        const isEcb = alg.includes('ecb');
        const ivBuf = (isEcb || iv === undefined || iv === null || iv === '')
          ? Buffer.alloc(0)
          : toBuffer(iv);
        const cipher = crypto.createCipheriv(alg, keyBuf, ivBuf);
        return Buffer.concat([cipher.update(data), cipher.final()]);
      },
      rsaEncrypt: (buffer, key, padding) => {
        const data = toBuffer(buffer);
        const pemKey = normalizePemPublicKey(key);
        let pad = crypto.constants.RSA_PKCS1_PADDING;
        if (typeof padding === 'number') {
          pad = padding;
        } else if (typeof padding === 'string') {
          const upper = padding.toUpperCase();
          if (upper.includes('NO_PADDING')) pad = crypto.constants.RSA_NO_PADDING;
          else if (upper.includes('OAEP')) pad = crypto.constants.RSA_PKCS1_OAEP_PADDING;
        }
        return crypto.publicEncrypt({ key: pemKey, padding: pad }, data);
      },
    },
    zlib: {
      inflate: (buffer) => new Promise((resolve, reject) => {
        zlib.inflate(toBuffer(buffer), (err, out) => (err ? reject(err) : resolve(out)));
      }),
      deflate: (buffer) => new Promise((resolve, reject) => {
        zlib.deflate(toBuffer(buffer), (err, out) => (err ? reject(err) : resolve(out)));
      }),
    },
  },
};

const sandbox = {
  lx,
  console: scriptConsole(),
  setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
  URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa,
};
const context = vm.createContext(sandbox);

process.on('message', (message) => {
  if (!message || !message.type) return;

  if (message.type === 'cancel-ask') {
    const ctx = activeAsks.get(message.id);
    if (!ctx) return;
    ctx.cancelled = true;
    activeAsks.delete(message.id);
    const httpIds = Array.from(ctx.httpIds);
    ctx.httpIds.clear();
    for (const httpId of httpIds) {
      const entry = pendingHttp.get(httpId);
      pendingHttp.delete(httpId);
      if (entry && typeof entry.cb === 'function') {
        try { askContext.run(ctx, () => entry.cb(makeAbortError(), null)); } catch { /* ignore */ }
      }
    }
    return;
  }

  if (message.type === 'http-result') {
    const entry = pendingHttp.get(message.id);
    pendingHttp.delete(message.id);
    if (!entry) return;
    const { cb, binary, ctx } = entry;
    if (ctx) ctx.httpIds.delete(message.id);
    const invoke = (fn) => (ctx ? askContext.run(ctx, fn) : fn());
    if (ctx && ctx.cancelled) return invoke(() => cb(makeAbortError(), null));
    if (message.err) {
      const err = message.aborted ? makeAbortError(message.err) : new Error(message.err);
      return invoke(() => cb(err, null));
    }
    let body = reviveIpcBuffer(message.body);
    let raw = message.raw !== undefined ? reviveIpcBuffer(message.raw) : body;
    if (binary) {
      if (!Buffer.isBuffer(body) && body !== null && body !== undefined) body = toBuffer(body);
      if (!Buffer.isBuffer(raw) && raw !== null && raw !== undefined) raw = toBuffer(raw);
    }
    const bytes = typeof message.bytes === 'number'
      ? message.bytes
      : (Buffer.isBuffer(raw) ? raw.length : (typeof raw === 'string' ? Buffer.byteLength(raw) : 0));
    const respObj = {
      statusCode: message.statusCode,
      statusMessage: message.statusMessage || '',
      headers: message.headers || {},
      bytes,
      body,
      raw,
    };
    return invoke(() => cb(null, respObj, body));
  }

  if (message.type === 'ask') {
    const ctx = { askId: message.id, cancelled: false, httpIds: new Set() };
    activeAsks.set(message.id, ctx);
    askContext.run(ctx, () => {
      Promise.resolve()
        .then(() => {
          if (!handler) throw new Error('script did not register a request handler');
          return handler(message.payload);
        })
        .then((value) => {
          activeAsks.delete(message.id);
          if (ctx.cancelled) return;
          process.send({ type: 'result', id: message.id, ok: true, value: value === undefined ? null : value });
        })
        .catch((error) => {
          activeAsks.delete(message.id);
          if (ctx.cancelled) return;
          process.send({
            type: 'error', id: message.id,
            message: String((error && error.message) || error),
          });
        });
    });
  }
});

process.on('uncaughtException', (error) => fatal(error));
process.on('unhandledRejection', (error) => fatal(error));
// The kernel went away (or killed us): do not linger as an orphan our restart could double up with.
process.on('disconnect', () => process.exit(0));

try {
  // Synchronous runs only: an endless loop at load time is cut here, an endless await by the parent.
  vm.runInContext(source, context, { filename: scriptFile, timeout: 10000 });
} catch (error) {
  fatal(error);
}

function fatal(error) {
  try { process.send({ type: 'fatal', message: String((error && error.stack) || error) }); } catch { /* parent gone */ }
  process.exit(1);
}

function hasHeader(headers, name) {
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return true;
  }
  return false;
}

function buildMultipart(formData) {
  const boundary = '----LoomLxBoundary' + crypto.randomBytes(8).toString('hex');
  const chunks = [];
  for (const [key, val] of Object.entries(formData)) {
    if (val === undefined || val === null) continue;
    let partVal = val;
    let filename = '';
    let contentType = '';
    if (val && typeof val === 'object' && !Buffer.isBuffer(val) && !ArrayBuffer.isView(val)
      && !types.isAnyArrayBuffer(val) && val.value !== undefined) {
      partVal = val.value;
      if (val.options && typeof val.options === 'object') {
        filename = val.options.filename ? String(val.options.filename) : '';
        contentType = val.options.contentType ? String(val.options.contentType) : '';
      }
    }
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${String(key).replace(/"/g, '_')}"`;
    if (filename) header += `; filename="${filename.replace(/"/g, '_')}"`;
    header += '\r\n';
    if (contentType) header += `Content-Type: ${contentType}\r\n`;
    header += '\r\n';
    chunks.push(Buffer.from(header, 'utf8'));
    chunks.push(Buffer.isBuffer(partVal) || ArrayBuffer.isView(partVal) || types.isAnyArrayBuffer(partVal)
      ? toBuffer(partVal)
      : Buffer.from(String(partVal), 'utf8'));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { boundary, body: Buffer.concat(chunks) };
}

function plainOptions(options) {
  const out = {};
  if (!options || typeof options !== 'object') return out;
  if (options.method) out.method = String(options.method);
  if (options.timeout !== undefined && Number.isFinite(Number(options.timeout))) {
    out.timeout = Number(options.timeout);
  }
  if (options.follow_max !== undefined && options.follow_max !== null && Number.isFinite(Number(options.follow_max))) {
    out.follow_max = Math.max(0, Math.floor(Number(options.follow_max)));
  }
  if (options.binary !== undefined) out.binary = !!options.binary;

  out.headers = {};
  if (options.headers && typeof options.headers === 'object') {
    for (const [key, value] of Object.entries(options.headers)) {
      if (value === undefined || value === null) continue;
      out.headers[String(key)] = String(value);
    }
  }

  if (options.form && typeof options.form === 'object') {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(options.form)) {
      if (v !== undefined && v !== null) params.append(k, String(v));
    }
    out.body = params.toString();
    if (!hasHeader(out.headers, 'content-type')) {
      out.headers['content-type'] = 'application/x-www-form-urlencoded';
    }
  } else if (options.formData && typeof options.formData === 'object') {
    const { boundary, body } = buildMultipart(options.formData);
    out.body = body;
    if (!hasHeader(out.headers, 'content-type')) {
      out.headers['content-type'] = 'multipart/form-data; boundary=' + boundary;
    }
  } else if (options.body !== undefined && options.body !== null) {
    if (Buffer.isBuffer(options.body) || ArrayBuffer.isView(options.body) || types.isAnyArrayBuffer(options.body)) {
      out.body = toBuffer(options.body);
    } else if (options.body && typeof options.body === 'object' && options.body.type === 'Buffer' && Array.isArray(options.body.data)) {
      out.body = Buffer.from(options.body.data);
    } else if (typeof options.body === 'object') {
      out.body = JSON.stringify(options.body);
      if (!hasHeader(out.headers, 'content-type')) {
        out.headers['content-type'] = 'application/json';
      }
    } else {
      out.body = String(options.body);
    }
  }
  return out;
}

function parseScriptMeta(raw) {
  const meta = { name: '', description: '', version: '', author: '', homepage: '' };
  const head = String(raw || '').split(/\r?\n/).slice(0, 80).join('\n');
  for (const match of head.matchAll(/^\s*(?:\/\*\*?|\*|\/\/)\s*@(name|description|version|author|homepage)\b[:\s]*(.*)$/gmi)) {
    const key = match[1].toLowerCase();
    const val = String(match[2] || '').replace(/\*\/\s*$/, '').trim();
    if (!meta[key] && val) meta[key] = val;
  }
  return meta;
}

function scriptConsole() {
  const emit = (level) => (...args) => {
    const ctx = askContext.getStore();
    if (ctx && ctx.cancelled) return;
    try {
      process.send({ type: 'log', level, message: args.map((a) => {
        try { return typeof a === 'string' ? a : JSON.stringify(a); } catch { return String(a); }
      }).join(' ') });
    } catch { /* parent gone */ }
  };
  return { log: emit('log'), info: emit('info'), warn: emit('warn'), error: emit('error'), debug: emit('debug') };
}
