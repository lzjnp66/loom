/* 共享传输底座（零第三方依赖）：Keep-Alive Agent、HTTP/HTTPS CONNECT 代理、
 * DoH lookup、AbortSignal 取消、重定向、gzip/deflate/br 解压与 SSRF 防护。
 */

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { types } from 'node:util';
import zlib from 'node:zlib';

export const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';

export const KEEP_ALIVE_HTTP_AGENT = new http.Agent({
  keepAlive: true,
  maxSockets: 16,
  keepAliveMsecs: 15000,
});

export const KEEP_ALIVE_HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  maxSockets: 16,
  keepAliveMsecs: 15000,
});

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_REDIRECTS = 4;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

export function normalizeHostname(raw) {
  let host = String(raw || '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end > 0) host = host.slice(1, end);
  } else {
    const colonIdx = host.indexOf(':');
    if (colonIdx > 0 && !host.includes(':', colonIdx + 1)) {
      host = host.slice(0, colonIdx);
    }
  }
  const zoneIdx = host.indexOf('%');
  if (zoneIdx > 0) host = host.slice(0, zoneIdx);
  return host.replace(/\.+$/, '');
}

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  return false;
}

function extractMappedIPv4(low) {
  if (!low.startsWith('::ffff:')) return null;
  const rest = low.slice(7);
  if (net.isIPv4(rest)) return rest;
  const hexParts = rest.split(':');
  if (hexParts.length === 2) {
    const hi = parseInt(hexParts[0], 16);
    const lo = parseInt(hexParts[1], 16);
    if (Number.isFinite(hi) && Number.isFinite(lo)
      && /^[0-9a-f]{1,4}$/i.test(hexParts[0]) && /^[0-9a-f]{1,4}$/i.test(hexParts[1])) {
      return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    }
  }
  return null;
}

function isPrivateIPv6(ip) {
  const low = ip.toLowerCase();
  if (low === '::1' || low === '::' || low === '0:0:0:0:0:0:0:1' || low === '0:0:0:0:0:0:0:0') return true;
  const mappedV4 = extractMappedIPv4(low);
  if (mappedV4) return isPrivateIPv4(mappedV4);
  const firstSeg = low.split(':')[0];
  if (firstSeg) {
    const firstWord = parseInt(firstSeg, 16);
    if (Number.isFinite(firstWord)) {
      if ((firstWord & 0xfe00) === 0xfc00) return true; // fc00::/7
      if ((firstWord & 0xffc0) === 0xfe80) return true; // fe80::/10
    }
  }
  return false;
}

export function isPrivateIp(ip) {
  const norm = normalizeHostname(ip);
  if (!norm) return false;
  const ver = net.isIP(norm);
  if (ver === 4) return isPrivateIPv4(norm);
  if (ver === 6) return isPrivateIPv6(norm);
  return false;
}

export function isLoopbackHost(rawHost) {
  const host = normalizeHostname(rawHost);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const ver = net.isIP(host);
  if (ver === 4) return Number(host.split('.')[0]) === 127;
  if (ver === 6) {
    if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
    const mappedV4 = extractMappedIPv4(host);
    if (mappedV4) return Number(mappedV4.split('.')[0]) === 127;
  }
  return false;
}

export function isPrivateOrLoopbackHost(rawHost) {
  const host = normalizeHostname(rawHost);
  if (!host) return true;
  if (isLoopbackHost(host)) return true;
  if (isPrivateIp(host)) return true;
  return false;
}

function parseProxyUrl(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (low === 'off' || low === 'none' || low === '0' || low === 'false') return null;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    if (/^[a-zA-Z0-9.-]+:\d+$/.test(s)) s = 'http://' + s;
    else return null;
  }
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' || !u.hostname) return null;
    return u;
  } catch {
    return null;
  }
}

function isNoProxyHost(hostname, env) {
  const raw = String((env && (env.NO_PROXY || env.no_proxy)) || '').trim();
  if (!raw) return false;
  const host = normalizeHostname(hostname);
  if (!host) return false;
  const parts = raw.split(/[\s,;]+/).filter(Boolean);
  for (const part of parts) {
    const item = part.trim().toLowerCase();
    if (!item) continue;
    if (item === '*') return true;
    const clean = item.replace(/^\.+/, '');
    if (!clean) continue;
    if (host === clean || host.endsWith('.' + clean)) return true;
  }
  return false;
}

export function resolveHttpProxy(targetUrl, env = process.env) {
  let parsed;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl || ''));
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (isPrivateOrLoopbackHost(parsed.hostname)) return null;
  if (isNoProxyHost(parsed.hostname, env)) return null;

  const sourceEnv = env || {};
  if (sourceEnv.PENGUIN_HTTP_PROXY !== undefined) {
    const rawPenguin = String(sourceEnv.PENGUIN_HTTP_PROXY || '').trim();
    const low = rawPenguin.toLowerCase();
    if (low === 'off' || low === 'none' || low === '0') return null;
    if (rawPenguin) return parseProxyUrl(rawPenguin);
  }

  const candidate = (parsed.protocol === 'https:' ? (sourceEnv.HTTPS_PROXY || sourceEnv.https_proxy) : '')
    || sourceEnv.HTTP_PROXY
    || sourceEnv.http_proxy
    || '';
  return parseProxyUrl(candidate);
}

function proxyAuthHeader(proxyUrl) {
  if (!proxyUrl || (!proxyUrl.username && !proxyUrl.password)) return '';
  const user = decodeURIComponent(proxyUrl.username || '');
  const pass = decodeURIComponent(proxyUrl.password || '');
  return 'Basic ' + Buffer.from(user + ':' + pass, 'utf8').toString('base64');
}

function makeSsrfError(host) {
  const err = new Error('SSRF blocked address: ' + host);
  err.code = 'ERR_SSRF_BLOCKED';
  return err;
}

function makeAbortError(message = 'The operation was aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

export function makeSsrfSafeLookup({ lookup = null, allowLoopback = false } = {}) {
  const baseLookup = typeof lookup === 'function' ? lookup : dns.lookup;

  const isAllowedIp = (ip) => {
    const norm = normalizeHostname(ip);
    if (!net.isIP(norm)) return false;
    if (isLoopbackHost(norm)) return !!allowLoopback;
    if (isPrivateIp(norm)) return false;
    return true;
  };

  return function ssrfSafeLookup(hostname, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    opts = opts && typeof opts === 'object' ? opts : {};
    const wantAll = !!opts.all;
    const normHost = normalizeHostname(hostname);

    if (!normHost) {
      cb(makeSsrfError(hostname));
      return;
    }

    const literalVer = net.isIP(normHost);
    if (literalVer > 0) {
      if (!isAllowedIp(normHost)) {
        cb(makeSsrfError(normHost));
        return;
      }
      if (wantAll) cb(null, [{ address: normHost, family: literalVer }]);
      else cb(null, normHost, literalVer);
      return;
    }

    if (isLoopbackHost(normHost) && !allowLoopback) {
      cb(makeSsrfError(normHost));
      return;
    }

    baseLookup(normHost, opts, (err, address, family) => {
      if (err) {
        cb(err);
        return;
      }
      if (wantAll) {
        const list = Array.isArray(address) ? address : [];
        const filtered = [];
        for (const item of list) {
          if (!item) continue;
          const addr = typeof item === 'string' ? item : item.address;
          if (!addr || !isAllowedIp(addr)) continue;
          const fam = (typeof item === 'object' && item.family) || net.isIP(normalizeHostname(addr));
          filtered.push({ address: normalizeHostname(addr), family: fam });
        }
        if (filtered.length === 0) {
          cb(makeSsrfError(normHost));
          return;
        }
        cb(null, filtered);
        return;
      }

      const addr = typeof address === 'string' ? normalizeHostname(address) : '';
      if (!addr || !isAllowedIp(addr)) {
        cb(makeSsrfError(addr || normHost));
        return;
      }
      cb(null, addr, family || net.isIP(addr));
    });
  };
}

function assertSsrfTarget(urlObj, allowLoopback) {
  const host = normalizeHostname(urlObj.hostname);
  if (!host) throw makeSsrfError(urlObj.hostname || '');
  if (isLoopbackHost(host)) {
    if (!allowLoopback) throw makeSsrfError(host);
    return;
  }
  if (isPrivateIp(host)) throw makeSsrfError(host);
}

function normalizeReqHeaders(headers, { defaultAcceptEncoding = 'gzip, deflate, br' } = {}) {
  const out = {};
  if (headers && typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || v === null) continue;
      out[String(k).toLowerCase()] = Array.isArray(v) ? v.join('; ') : String(v);
    }
  }
  if (!out['user-agent']) out['user-agent'] = DEFAULT_UA;
  if (!out.accept) out.accept = '*/*';
  if (!out['accept-encoding'] && defaultAcceptEncoding) out['accept-encoding'] = defaultAcceptEncoding;
  return out;
}

function lowerHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null) out[String(k).toLowerCase()] = v;
  }
  return out;
}

function charsetOf(contentType) {
  const match = /charset\s*=\s*"?([\w.:-]+)"?/i.exec(contentType || '');
  return match ? match[1] : '';
}

function decodeText(buffer, encoding) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (!enc || enc === 'utf-8' || enc === 'utf8') return buffer.toString('utf8');
  try {
    return new TextDecoder(enc).decode(buffer);
  } catch {
    return buffer.toString('utf8');
  }
}

function decompressBuffer(buffer, contentEncoding, maxOutputLength) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return buffer;
  const enc = String(contentEncoding || '').toLowerCase().trim();
  if (!enc || enc === 'identity') return buffer;

  const opts = { maxOutputLength };
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buffer, opts);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buffer, opts);
    if (enc.includes('deflate')) {
      try {
        return zlib.inflateSync(buffer, opts);
      } catch (err) {
        if (err && err.code === 'ERR_BUFFER_TOO_LARGE') throw err;
        return zlib.inflateRawSync(buffer, opts);
      }
    }
    return buffer;
  } catch (err) {
    if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || err.code === 'ERR_OUT_OF_RANGE')) {
      throw new Error(`响应体超过 ${Math.round(maxOutputLength / (1024 * 1024))}MB 限制`);
    }
    return buffer;
  }
}

function prepareBody(body, method) {
  if (body === null || body === undefined || method === 'GET' || method === 'HEAD') return null;
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (types.isAnyArrayBuffer(body)) return Buffer.from(body);
  if (typeof body === 'string') return body;
  return JSON.stringify(body);
}

function openHopStream(urlObj, {
  method,
  headers,
  body,
  timeoutMs,
  lookup,
  signal,
  proxy,
  keepAlive,
}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(makeAbortError());
      return;
    }

    let settled = false;
    let timer = null;
    let req = null;
    let proxyReq = null;
    let rawSocket = null;
    let tlsSocket = null;
    let activeStream = null;
    let streamAttached = false;

    const cleanupSockets = () => {
      try { if (activeStream && !activeStream.destroyed) activeStream.destroy(); } catch { /* ignore */ }
      try { if (req) req.destroy(); } catch { /* ignore */ }
      try { if (tlsSocket) tlsSocket.destroy(); } catch { /* ignore */ }
      try { if (rawSocket) rawSocket.destroy(); } catch { /* ignore */ }
      try { if (proxyReq) proxyReq.destroy(); } catch { /* ignore */ }
    };

    const onAbort = () => {
      const err = makeAbortError();
      if (!settled) {
        fail(err);
      } else {
        cleanupSockets();
      }
    };

    const detachAbort = () => {
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      detachAbort();
      cleanupSockets();
      reject(err instanceof Error ? err : new Error(String(err || 'network error')));
    };

    const succeed = (res) => {
      if (settled) return;
      settled = true;
      activeStream = res;
      if (timer) clearTimeout(timer);

      // Keep tunnel sockets alive while the caller reads `res`; clean up when `res` ends/closes/errors.
      const release = () => {
        if (streamAttached) return;
        streamAttached = true;
        detachAbort();
        if (tlsSocket) {
          try { if (!tlsSocket.destroyed) tlsSocket.destroy(); } catch { /* ignore */ }
        }
        if (rawSocket) {
          try { if (!rawSocket.destroyed) rawSocket.destroy(); } catch { /* ignore */ }
        }
      };
      res.once('close', release);
      res.once('end', release);
      res.once('error', release);

      resolve({
        statusCode: res.statusCode || 0,
        statusMessage: res.statusMessage || '',
        headers: lowerHeaders(res.headers),
        stream: res,
        release,
      });
    };

    timer = setTimeout(() => {
      fail(new Error(`请求超时（${timeoutMs}ms）`));
    }, timeoutMs);

    if (!proxy) {
      const client = urlObj.protocol === 'https:' ? https : http;
      const agent = keepAlive
        ? (urlObj.protocol === 'https:' ? KEEP_ALIVE_HTTPS_AGENT : KEEP_ALIVE_HTTP_AGENT)
        : false;
      const opts = { method, headers, agent };
      if (lookup) opts.lookup = lookup;

      try {
        req = client.request(urlObj, opts, (res) => succeed(res));
      } catch (err) {
        fail(err);
        return;
      }
      req.on('error', fail);
      if (body !== null) req.write(body);
      req.end();
      return;
    }

    const auth = proxyAuthHeader(proxy);
    const proxyPort = Number(proxy.port) || 80;

    if (urlObj.protocol === 'http:') {
      const fwdHeaders = Object.assign({}, headers, { host: urlObj.host });
      if (auth) fwdHeaders['proxy-authorization'] = auth;
      try {
        req = http.request({
          hostname: proxy.hostname,
          port: proxyPort,
          method,
          path: urlObj.toString(),
          headers: fwdHeaders,
          agent: false,
        }, (res) => succeed(res));
      } catch (err) {
        fail(err);
        return;
      }
      req.on('error', fail);
      if (body !== null) req.write(body);
      req.end();
      return;
    }

    // HTTPS via HTTP CONNECT tunnel
    const authority = `${urlObj.hostname}:${urlObj.port || 443}`;
    const connectHeaders = { host: authority };
    if (auth) connectHeaders['proxy-authorization'] = auth;

    try {
      proxyReq = http.request({
        hostname: proxy.hostname,
        port: proxyPort,
        method: 'CONNECT',
        path: authority,
        headers: connectHeaders,
        agent: false,
      });
    } catch (err) {
      fail(err);
      return;
    }

    proxyReq.on('connect', (proxyRes, socket, head) => {
      rawSocket = socket;
      socket.on('error', (err) => {
        if (!settled) fail(err);
      });
      if (proxyRes.statusCode !== 200) {
        const err = new Error('代理 CONNECT 失败：HTTP ' + proxyRes.statusCode);
        err.upstreamStatus = proxyRes.statusCode;
        fail(err);
        return;
      }
      if (head && head.length) socket.unshift(head);

      try {
        tlsSocket = tls.connect({
          socket,
          servername: urlObj.hostname,
        });
      } catch (err) {
        fail(err);
        return;
      }
      tlsSocket.on('error', (err) => {
        if (!settled) fail(err);
      });

      try {
        const tunnelAgent = new https.Agent({ keepAlive: false });
        tunnelAgent.createConnection = () => tlsSocket;
        req = https.request(urlObj, {
          method,
          headers,
          agent: tunnelAgent,
        }, (res) => succeed(res));
      } catch (err) {
        fail(err);
        return;
      }
      req.on('error', fail);
      if (body !== null) req.write(body);
      req.end();
    });

    proxyReq.on('error', fail);
    proxyReq.end();
  });
}

function readStreamBody(stream, { method, maxBytes, truncateBytes = 0, signal }) {
  return new Promise((resolve, reject) => {
    if (method === 'HEAD') {
      stream.resume();
      resolve(Buffer.alloc(0));
      return;
    }
    if (signal && signal.aborted) {
      stream.destroy();
      reject(makeAbortError());
      return;
    }

    let settled = false;
    const chunks = [];
    let total = 0;

    const onAbort = () => {
      if (settled) return;
      settled = true;
      stream.destroy();
      reject(makeAbortError());
    };
    const detach = () => {
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    stream.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (truncateBytes > 0 && total >= truncateBytes) {
        chunks.push(chunk);
        settled = true;
        detach();
        const truncated = Buffer.concat(chunks).subarray(0, truncateBytes);
        resolve(truncated);
        stream.destroy();
        return;
      }
      if (total > maxBytes) {
        settled = true;
        detach();
        const err = new Error(`响应体超过 ${Math.round(maxBytes / (1024 * 1024))}MB 限制`);
        stream.destroy(err);
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      detach();
      resolve(Buffer.concat(chunks));
    });
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      detach();
      reject(err);
    });
    stream.on('close', () => {
      if (settled) return;
      settled = true;
      detach();
      reject(signal && signal.aborted ? makeAbortError() : new Error('连接已提前关闭'));
    });
  });
}

export async function openStreamTransport(targetUrl, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  idleTimeoutMs = 0,
  lookup = null,
  signal = null,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  followRedirect = true,
  ssrfProtect = false,
  allowLoopback = false,
  proxyUrl = undefined,
  defaultAcceptEncoding = 'identity',
} = {}) {
  if (signal && signal.aborted) throw makeAbortError();

  let current = targetUrl instanceof URL ? new URL(targetUrl.toString()) : new URL(String(targetUrl || ''));
  let currentMethod = String(method || 'GET').toUpperCase();
  let currentBody = prepareBody(body, currentMethod);
  let reqHeaders = normalizeReqHeaders(headers, { defaultAcceptEncoding });
  let redirectsLeft = Number.isInteger(Number(maxRedirects)) ? Math.max(0, Number(maxRedirects)) : DEFAULT_MAX_REDIRECTS;
  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;

  const effectiveEnv = proxyUrl !== undefined
    ? { PENGUIN_HTTP_PROXY: proxyUrl ? String(proxyUrl) : 'off', NO_PROXY: process.env.NO_PROXY || process.env.no_proxy || '' }
    : process.env;

  while (true) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw new Error('仅支持 http/https 协议');
    }
    if (ssrfProtect) assertSsrfTarget(current, allowLoopback);

    const effectiveLookup = ssrfProtect
      ? makeSsrfSafeLookup({ lookup, allowLoopback })
      : lookup;
    const proxy = resolveHttpProxy(current, effectiveEnv);

    const hop = await openHopStream(current, {
      method: currentMethod,
      headers: reqHeaders,
      body: currentBody,
      timeoutMs: effectiveTimeout,
      lookup: effectiveLookup,
      signal,
      proxy,
      keepAlive: !proxy,
    });

    if (followRedirect && hop.statusCode >= 300 && hop.statusCode < 400 && hop.headers.location) {
      hop.stream.destroy();
      hop.release();
      if (redirectsLeft <= 0) throw new Error('too many redirects');
      redirectsLeft--;
      current = new URL(String(hop.headers.location), current);
      if (hop.statusCode === 301 || hop.statusCode === 302 || hop.statusCode === 303) {
        if (currentMethod !== 'GET' && currentMethod !== 'HEAD') {
          currentMethod = 'GET';
          currentBody = null;
          delete reqHeaders['content-length'];
          delete reqHeaders['content-type'];
        }
      }
      continue;
    }

    if (idleTimeoutMs > 0) {
      hop.stream.setTimeout(idleTimeoutMs, () => {
        hop.stream.destroy(new Error('upstream idle for ' + idleTimeoutMs + 'ms'));
      });
    }

    return {
      url: current.toString(),
      statusCode: hop.statusCode,
      statusMessage: hop.statusMessage,
      headers: hop.headers,
      stream: hop.stream,
    };
  }
}

export async function requestTransport(targetUrl, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  lookup = null,
  signal = null,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  maxBytes = DEFAULT_MAX_BYTES,
  truncateOn200Bytes = 0,
  followRedirect = true,
  binary = false,
  encoding = '',
  decompress = true,
  ssrfProtect = false,
  allowLoopback = false,
  proxyUrl = undefined,
} = {}) {
  const upperMethod = String(method || 'GET').toUpperCase();
  const limitBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : DEFAULT_MAX_BYTES;
  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;

  const hop = await openStreamTransport(targetUrl, {
    method: upperMethod,
    headers,
    body,
    timeoutMs: effectiveTimeout,
    idleTimeoutMs: effectiveTimeout,
    lookup,
    signal,
    maxRedirects,
    followRedirect,
    ssrfProtect,
    allowLoopback,
    proxyUrl,
    defaultAcceptEncoding: decompress === false ? 'identity' : 'gzip, deflate, br',
  });

  const truncateBytes = (hop.statusCode === 200 && truncateOn200Bytes > 0) ? truncateOn200Bytes : 0;
  const rawCompressed = await readStreamBody(hop.stream, {
    method: upperMethod,
    maxBytes: limitBytes,
    truncateBytes,
    signal,
  });

  const rawBuffer = decompress === false
    ? rawCompressed
    : decompressBuffer(rawCompressed, hop.headers['content-encoding'], limitBytes);

  const decodedBody = binary
    ? rawBuffer
    : decodeText(rawBuffer, encoding || charsetOf(hop.headers['content-type']));

  return {
    url: hop.url,
    statusCode: hop.statusCode,
    statusMessage: hop.statusMessage,
    headers: hop.headers,
    body: decodedBody,
    rawBuffer,
  };
}
