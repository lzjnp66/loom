/* 共享规则引擎（§3.5 影视 + §3.6 阅读共用底座，零第三方 npm 依赖）。
 *
 * 能力：
 *   1. 严格静态域名白名单（allowedHosts + baseUrl，通配符不匹配私网/回环 IP）与受控 HTTP 请求；
 *   2. 规则语法求值：JSONPath（$. / @json:）、手写 HTML/CSS 选择器（@css:）、正则（@regex:）、
 *      沙箱脚本（@js: / <js>...</js>）、备选回退链（||）、模板变量（{{var}}）、尾部替换（##正则##替换）；
 *   3. 懒启动子进程沙箱管理器（createRuleRunner），首次执行 @js: 才 fork rule-host.mjs。
 */

import { fork } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
const MAX_BODY_BYTES = 8 * 1024 * 1024;
export const DEFAULT_HTTP_TIMEOUT_MS = 15000;
export const MIN_HTTP_TIMEOUT_MS = 1000;
export const MAX_HTTP_TIMEOUT_MS = 60000;
const DEFAULT_MAX_REDIRECTS = 4;
const KEEP_ALIVE_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });
const KEEP_ALIVE_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });

export function normalizeHttpTimeoutMs(raw, ...rest) {
  const fallback = rest.length > 0 ? rest[0] : DEFAULT_HTTP_TIMEOUT_MS;
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(MIN_HTTP_TIMEOUT_MS, Math.min(MAX_HTTP_TIMEOUT_MS, Math.round(n)));
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

// ---------------------------------------------------------------- 白名单与出网校验

export function normalizeHostname(raw) {
  let host = String(raw || '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  // strip port if someone passed host:port
  const colonIdx = host.indexOf(':');
  if (colonIdx > 0 && !host.includes(':', colonIdx + 1)) {
    host = host.slice(0, colonIdx);
  }
  return host.replace(/\.+$/, '');
}

/**
 * 判断主机名是否属于回环 / 私网 / 链路本地 / CGNAT 地址。
 * 通配符 `*.domain` 禁止匹配此类主机，仅当字面量写进白名单才放行。
 */
export function isPrivateOrLoopbackHost(rawHost) {
  const host = normalizeHostname(rawHost);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;

  const ipVer = net.isIP(host);
  if (ipVer === 4) return isPrivateIPv4(host);
  if (ipVer === 6) return isPrivateIPv6(host);
  return false;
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
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  return false;
}

function isPrivateIPv6(ip) {
  const low = ip.toLowerCase();
  if (low === '::1' || low === '::' || low === '0:0:0:0:0:0:0:1' || low === '0:0:0:0:0:0:0:0') return true;
  if (low.startsWith('::ffff:')) {
    const v4 = low.slice(7);
    if (net.isIPv4(v4)) return isPrivateIPv4(v4);
    const hexParts = v4.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const mapped = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isPrivateIPv4(mapped);
      }
    }
  }
  const firstSeg = low.split(':')[0];
  if (firstSeg) {
    const firstWord = parseInt(firstSeg, 16);
    if (Number.isFinite(firstWord)) {
      if ((firstWord & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((firstWord & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    }
  }
  return false;
}

export function normalizeAllowedHosts(sourceOrList) {
  const list = [];
  const seen = new Set();
  const add = (entry) => {
    const raw = String(entry || '').trim().toLowerCase();
    if (!raw) return;
    let val = raw;
    if (/^https?:\/\//i.test(val)) {
      try { val = new URL(val).hostname.toLowerCase(); } catch { return; }
    }
    if (val.startsWith('[')) {
      const end = val.indexOf(']');
      if (end > 0) val = val.slice(1, end);
    } else {
      const colon = val.indexOf(':');
      if (colon > 0 && !val.includes(':', colon + 1)) val = val.slice(0, colon);
    }
    val = val.replace(/\.+$/, '');
    if (!val || seen.has(val)) return;
    seen.add(val);
    list.push(val);
  };

  if (Array.isArray(sourceOrList)) {
    for (const item of sourceOrList) add(item);
  } else if (sourceOrList && typeof sourceOrList === 'object') {
    if (sourceOrList.baseUrl) add(sourceOrList.baseUrl);
    if (Array.isArray(sourceOrList.allowedHosts)) {
      for (const item of sourceOrList.allowedHosts) add(item);
    }
  } else if (typeof sourceOrList === 'string') {
    add(sourceOrList);
  }
  return list;
}

export function isHostAllowed(urlOrHost, allowedList) {
  let host = '';
  if (urlOrHost instanceof URL) {
    host = normalizeHostname(urlOrHost.hostname);
  } else if (/^https?:\/\//i.test(String(urlOrHost || ''))) {
    try { host = normalizeHostname(new URL(String(urlOrHost)).hostname); } catch { return false; }
  } else {
    host = normalizeHostname(urlOrHost);
  }
  if (!host) return false;

  const list = Array.isArray(allowedList) ? allowedList : normalizeAllowedHosts(allowedList);
  const isPrivate = isPrivateOrLoopbackHost(host);

  for (const patternRaw of list) {
    const pattern = String(patternRaw || '').trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      if (!suffix || !suffix.includes('.')) continue;
      if (isPrivate) continue; // 通配符绝不匹配私网/回环 IP 或 localhost
      if (host === suffix || host.endsWith('.' + suffix)) return true;
      continue;
    }
    if (host === pattern) return true;
  }
  return false;
}

export function createHostBlockedError(host, sourceId, message) {
  const err = new Error(message || `域名未在白名单中：${host}`);
  err.code = 'HOST_BLOCKED';
  err.blockedHost = host;
  err.sourceId = sourceId || '';
  return err;
}

export function assertUrlAllowed(rawUrl, allowedList, sourceId = '', log = null) {
  let parsed;
  try {
    parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl || ''));
  } catch {
    const err = new Error('无效的 URL：' + String(rawUrl || ''));
    err.code = 'BAD_URL';
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('仅支持 http/https 协议：' + parsed.protocol);
    err.code = 'BAD_PROTOCOL';
    throw err;
  }
  const host = normalizeHostname(parsed.hostname);
  if (!isHostAllowed(parsed, allowedList)) {
    if (typeof log === 'function') {
      log(`video: blocked host ${host} (source ${sourceId || 'unknown'})`);
    }
    throw createHostBlockedError(host, sourceId, `域名 ${host} 不在白名单 allowedHosts 内`);
  }
  return parsed;
}

// ---------------------------------------------------------------- 受控 HTTP 客户端

export async function fetchAllowed({
  url,
  method = 'GET',
  headers = {},
  body = null,
  allowedHosts = [],
  sourceId = '',
  log = null,
  lookup = null,
  transport = null,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
  proxyUrl = undefined,
}) {
  let current = assertUrlAllowed(url, allowedHosts, sourceId, log);
  let redirectsLeft = maxRedirects;
  let currentMethod = String(method || 'GET').toUpperCase();
  let currentBody = body;
  const effectiveTimeout = normalizeHttpTimeoutMs(timeoutMs, DEFAULT_HTTP_TIMEOUT_MS);

  while (true) {
    const reqHeaders = Object.assign(
      { 'user-agent': DEFAULT_UA, accept: '*/*', 'accept-encoding': 'gzip, deflate, br' },
      lowerHeaders(headers)
    );
    const res = transport
      ? await transport(current.toString(), { method: currentMethod, headers: reqHeaders, body: currentBody, timeoutMs: effectiveTimeout, lookup })
      : await nodeHttpRequest(current, { method: currentMethod, headers: reqHeaders, body: currentBody, timeoutMs: effectiveTimeout, lookup, proxyUrl });

    const status = Number(res.statusCode) || 0;
    const resHeaders = lowerHeaders(res.headers || {});
    if (status >= 300 && status < 400 && resHeaders.location) {
      if (redirectsLeft <= 0) {
        const err = new Error('重定向次数过多');
        err.code = 'TOO_MANY_REDIRECTS';
        throw err;
      }
      redirectsLeft--;
      current = assertUrlAllowed(new URL(resHeaders.location, current), allowedHosts, sourceId, log);
      if (status === 301 || status === 302 || status === 303) {
        if (currentMethod !== 'GET' && currentMethod !== 'HEAD') {
          currentMethod = 'GET';
          currentBody = null;
        }
      }
      continue;
    }

    const rawBuf = Buffer.isBuffer(res.body)
      ? res.body
      : Buffer.from(res.body == null ? '' : String(res.body), 'utf8');
    const buf = decompressHttpBuffer(rawBuf, resHeaders['content-encoding']);
    const text = decodeHttpBuffer(buf, resHeaders['content-type']);
    return {
      url: current.toString(),
      statusCode: status,
      headers: resHeaders,
      body: text,
      buffer: buf,
    };
  }
}

function decompressHttpBuffer(buffer, contentEncoding) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return buffer;
  const enc = String(contentEncoding || '').toLowerCase().trim();
  if (!enc || enc === 'identity') return buffer;

  const opts = { maxOutputLength: MAX_BODY_BYTES };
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
      throw new Error(`响应体超过 ${Math.round(MAX_BODY_BYTES / (1024 * 1024))}MB 限制`);
    }
    return buffer;
  }
}

function lowerHeaders(hdrs) {
  const out = {};
  if (!hdrs || typeof hdrs !== 'object') return out;
  for (const [k, v] of Object.entries(hdrs)) {
    if (v !== undefined && v !== null) out[String(k).toLowerCase()] = Array.isArray(v) ? v.join('; ') : String(v);
  }
  return out;
}

export function decodeHttpBuffer(buffer, contentType) {
  let match = /charset\s*=\s*"?([\w.:-]+)"?/i.exec(contentType || '');
  if (!match) {
    const head = buffer.subarray(0, 2048).toString('latin1');
    match = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head);
  }
  const encoding = match ? match[1].toLowerCase() : 'utf-8';
  if (!encoding || encoding === 'utf-8' || encoding === 'utf8') return buffer.toString('utf8');
  try {
    return new TextDecoder(encoding).decode(buffer);
  } catch {
    return buffer.toString('utf8');
  }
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

export function requestWithProxy(targetUrl, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  lookup = null,
  maxBytes = MAX_BODY_BYTES,
  proxyUrl = undefined,
} = {}) {
  const urlObj = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl || ''));
  const upperMethod = String(method || 'GET').toUpperCase();
  const limitBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : MAX_BODY_BYTES;
  const effectiveTimeout = normalizeHttpTimeoutMs(timeoutMs, DEFAULT_HTTP_TIMEOUT_MS);

  const effectiveEnv = proxyUrl !== undefined
    ? { PENGUIN_HTTP_PROXY: proxyUrl ? String(proxyUrl) : 'off', NO_PROXY: process.env.NO_PROXY || process.env.no_proxy || '' }
    : process.env;
  const proxy = resolveHttpProxy(urlObj, effectiveEnv);

  if (!proxy) {
    return new Promise((resolve, reject) => {
      const client = urlObj.protocol === 'https:' ? https : http;
      const agent = urlObj.protocol === 'https:' ? KEEP_ALIVE_HTTPS_AGENT : KEEP_ALIVE_HTTP_AGENT;
      const opts = { method: upperMethod, headers, agent };
      if (lookup) opts.lookup = lookup;

      const req = client.request(urlObj, opts, (res) => {
        if (upperMethod === 'HEAD') {
          res.resume();
          resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.alloc(0) });
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > limitBytes) {
            res.destroy(new Error(`响应体超过 ${Math.round(limitBytes / (1024 * 1024))}MB 限制`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', reject);
      });
      req.setTimeout(effectiveTimeout, () => {
        req.destroy(new Error(`请求超时（${effectiveTimeout}ms）`));
      });
      req.on('error', reject);
      if (body !== null && body !== undefined && upperMethod !== 'GET' && upperMethod !== 'HEAD') {
        req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
      }
      req.end();
    });
  }

  const auth = proxyAuthHeader(proxy);
  const proxyPort = Number(proxy.port) || 80;

  if (urlObj.protocol === 'http:') {
    return new Promise((resolve, reject) => {
      const fwdHeaders = Object.assign({}, headers, { host: urlObj.host });
      if (auth) fwdHeaders['proxy-authorization'] = auth;
      const req = http.request({
        hostname: proxy.hostname,
        port: proxyPort,
        method: upperMethod,
        path: urlObj.toString(),
        headers: fwdHeaders,
        agent: false,
      }, (res) => {
        if (upperMethod === 'HEAD') {
          res.resume();
          resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.alloc(0) });
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > limitBytes) {
            res.destroy(new Error(`响应体超过 ${Math.round(limitBytes / (1024 * 1024))}MB 限制`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on('error', reject);
      });
      req.setTimeout(effectiveTimeout, () => req.destroy(new Error(`请求超时（${effectiveTimeout}ms）`)));
      req.on('error', reject);
      if (body !== null && body !== undefined && upperMethod !== 'GET' && upperMethod !== 'HEAD') {
        req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
      }
      req.end();
    });
  }

  // HTTPS via HTTP CONNECT tunnel
  return new Promise((resolve, reject) => {
    const authority = `${urlObj.hostname}:${urlObj.port || 443}`;
    const connectHeaders = { host: authority };
    if (auth) connectHeaders['proxy-authorization'] = auth;

    let settled = false;
    let proxyReq = null;
    let innerReq = null;
    let rawSocket = null;
    let tlsSocket = null;

    const cleanup = () => {
      try { if (innerReq) innerReq.destroy(); } catch { /* ignore */ }
      try { if (tlsSocket) tlsSocket.destroy(); } catch { /* ignore */ }
      try { if (rawSocket) rawSocket.destroy(); } catch { /* ignore */ }
      try { if (proxyReq) proxyReq.destroy(); } catch { /* ignore */ }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err || '代理请求失败')));
    };

    const succeed = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (tlsSocket) tlsSocket.destroy(); } catch { /* ignore */ }
      try { if (rawSocket) rawSocket.destroy(); } catch { /* ignore */ }
      resolve(val);
    };

    const timer = setTimeout(() => fail(new Error(`请求超时（${effectiveTimeout}ms）`)), effectiveTimeout);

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
      socket.on('error', fail);
      if (proxyRes.statusCode !== 200) {
        fail(new Error('代理 CONNECT 失败：HTTP ' + proxyRes.statusCode));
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
      tlsSocket.on('error', fail);

      try {
        innerReq = https.request(urlObj, {
          method: upperMethod,
          headers,
          agent: false,
          createConnection: () => tlsSocket,
        }, (res) => {
          if (upperMethod === 'HEAD') {
            res.resume();
            succeed({ statusCode: res.statusCode, headers: res.headers, body: Buffer.alloc(0) });
            return;
          }
          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            total += chunk.length;
            if (total > limitBytes) {
              const err = new Error(`响应体超过 ${Math.round(limitBytes / (1024 * 1024))}MB 限制`);
              res.destroy(err);
              fail(err);
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            succeed({
              statusCode: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
          res.on('error', fail);
        });
        innerReq.on('error', fail);
        if (body !== null && body !== undefined && upperMethod !== 'GET' && upperMethod !== 'HEAD') {
          innerReq.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
        }
        innerReq.end();
      } catch (err) {
        fail(err);
      }
    });

    proxyReq.on('error', fail);
    proxyReq.end();
  });
}

function nodeHttpRequest(targetUrl, { method, headers, body, timeoutMs, lookup, proxyUrl }) {
  return requestWithProxy(targetUrl, { method, headers, body, timeoutMs, lookup, proxyUrl });
}

// ---------------------------------------------------------------- 模板与 URL 工具

const URL_ENCODE_VARS = new Set(['key', 'categoryId', 'detailId', 'q', 'wd']);

export function renderTemplate(tpl, vars = {}, { encodeKeys = false } = {}) {
  if (tpl == null) return '';
  return String(tpl).replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_m, name) => {
    const val = vars[name];
    if (val === undefined || val === null) return '';
    const str = String(val);
    if (encodeKeys && URL_ENCODE_VARS.has(name)) return encodeURIComponent(str);
    return str;
  });
}

export function renderUrlTemplate(tpl, vars = {}) {
  return renderTemplate(tpl, vars, { encodeKeys: true });
}

export function resolveUrl(raw, baseUrl) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) {
    const proto = baseUrl && /^https:/i.test(baseUrl) ? 'https:' : 'http:';
    return proto + s;
  }
  if (!baseUrl) return s;
  try {
    return new URL(s, baseUrl).toString();
  } catch {
    return s;
  }
}

// ---------------------------------------------------------------- JSONPath

export function evalJsonPath(data, rawExpr) {
  if (rawExpr == null) return undefined;
  let expr = String(rawExpr).trim();
  if (expr.startsWith('@json:')) expr = expr.slice(6).trim();
  const parsed = typeof data === 'string' ? tryParseJson(data) : data;
  if (parsed === undefined || parsed === null) return undefined;
  if (expr === '$' || expr === '') return parsed;

  const tokens = tokenizeJsonPath(expr);
  if (!tokens) return undefined;

  let current = [parsed];
  let hadWildcard = false;

  for (const tok of tokens) {
    const next = [];
    for (const item of current) {
      if (item === null || item === undefined) continue;
      if (tok.type === 'prop') {
        if (typeof item === 'object' && tok.key in item) {
          next.push(item[tok.key]);
        }
      } else if (tok.type === 'index') {
        if (Array.isArray(item)) {
          const idx = tok.index < 0 ? item.length + tok.index : tok.index;
          if (idx >= 0 && idx < item.length) next.push(item[idx]);
        }
      } else if (tok.type === 'wildcard') {
        hadWildcard = true;
        if (Array.isArray(item)) {
          for (const elem of item) next.push(elem);
        } else if (typeof item === 'object') {
          for (const val of Object.values(item)) next.push(val);
        }
      }
    }
    current = next;
    if (!current.length) break;
  }

  if (hadWildcard) return current;
  return current.length ? current[0] : undefined;
}

function tryParseJson(text) {
  const t = String(text || '').trim();
  if (!t || (!t.startsWith('{') && !t.startsWith('['))) return undefined;
  try { return JSON.parse(t); } catch { return undefined; }
}

function tokenizeJsonPath(expr) {
  let s = expr;
  if (s.startsWith('$.')) s = s.slice(2);
  else if (s.startsWith('$[')) s = s.slice(1);
  else if (s.startsWith('$')) s = s.slice(1);

  const tokens = [];
  let i = 0;
  while (i < s.length) {
    if (s[i] === '.') { i++; continue; }
    if (s[i] === '[') {
      const end = s.indexOf(']', i + 1);
      if (end < 0) return null;
      const inner = s.slice(i + 1, end).trim();
      if (inner === '*') {
        tokens.push({ type: 'wildcard' });
      } else if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) {
        tokens.push({ type: 'prop', key: inner.slice(1, -1) });
      } else if (/^-?\d+$/.test(inner)) {
        tokens.push({ type: 'index', index: Number(inner) });
      } else {
        tokens.push({ type: 'prop', key: inner });
      }
      i = end + 1;
      continue;
    }
    let end = i;
    while (end < s.length && s[end] !== '.' && s[end] !== '[') end++;
    const key = s.slice(i, end);
    if (key === '*') tokens.push({ type: 'wildcard' });
    else if (key) tokens.push({ type: 'prop', key });
    i = end;
  }
  return tokens;
}

// ---------------------------------------------------------------- 轻量 HTML 解析与 CSS 选择器

export function decodeHtmlEntities(str) {
  return String(str == null ? '' : str).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, code) => {
    const low = code.toLowerCase();
    if (low in ENTITIES) return ENTITIES[low];
    if (low.startsWith('#x')) {
      const n = parseInt(low.slice(2), 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    if (low.startsWith('#')) {
      const n = parseInt(low.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return m;
  });
}

export function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null, text: '' };
  const stack = [root];
  const raw = String(html == null ? '' : html);
  let pos = 0;

  while (pos < raw.length) {
    const lt = raw.indexOf('<', pos);
    if (lt < 0) {
      pushText(stack[stack.length - 1], raw.slice(pos));
      break;
    }
    if (lt > pos) {
      pushText(stack[stack.length - 1], raw.slice(pos, lt));
    }
    if (raw.startsWith('<!--', lt)) {
      const end = raw.indexOf('-->', lt + 4);
      pos = end < 0 ? raw.length : end + 3;
      continue;
    }
    if (raw.startsWith('<!', lt) || raw.startsWith('<?', lt)) {
      const end = raw.indexOf('>', lt + 2);
      pos = end < 0 ? raw.length : end + 1;
      continue;
    }
    const gt = findTagEnd(raw, lt + 1);
    if (gt < 0) {
      pushText(stack[stack.length - 1], raw.slice(lt));
      break;
    }
    const tagBody = raw.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!tagBody) continue;

    if (tagBody.startsWith('/')) {
      const closeName = tagBody.slice(1).trim().toLowerCase();
      for (let s = stack.length - 1; s >= 1; s--) {
        if (stack[s].tag === closeName) {
          stack.length = s;
          break;
        }
      }
      continue;
    }

    const selfClosing = tagBody.endsWith('/');
    const cleanBody = selfClosing ? tagBody.slice(0, -1).trim() : tagBody;
    const spaceMatch = /^([a-zA-Z0-9:-]+)([\s\S]*)$/.exec(cleanBody);
    if (!spaceMatch) continue;

    const tagName = spaceMatch[1].toLowerCase();
    const attrs = parseAttrs(spaceMatch[2]);
    const parent = stack[stack.length - 1];
    const node = { tag: tagName, attrs, children: [], parent, text: '' };
    parent.children.push(node);

    // script / style raw text
    if (!selfClosing && (tagName === 'script' || tagName === 'style')) {
      const closeRe = new RegExp(`</${tagName}\\s*>`, 'i');
      const m = closeRe.exec(raw.slice(pos));
      if (m) {
        node.text = raw.slice(pos, pos + m.index);
        pos += m.index + m[0].length;
      } else {
        node.text = raw.slice(pos);
        pos = raw.length;
      }
      continue;
    }

    if (!selfClosing && !VOID_TAGS.has(tagName)) {
      stack.push(node);
    }
  }
  return root;
}

function pushText(parent, chunk) {
  if (!chunk) return;
  parent.children.push({ tag: '#text', text: chunk, attrs: {}, children: [], parent });
}

function findTagEnd(str, start) {
  let quote = '';
  for (let i = start; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseAttrs(raw) {
  const attrs = {};
  const re = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
    attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

function nodeText(node) {
  if (!node) return '';
  if (node.tag === '#text') return decodeHtmlEntities(node.text);
  if (node.tag === 'script' || node.tag === 'style') return node.text || '';
  let out = '';
  for (const child of node.children) out += nodeText(child);
  return out;
}

function nodeInnerHtml(node) {
  if (!node) return '';
  if (node.tag === '#text') return node.text;
  let out = '';
  for (const child of node.children) {
    if (child.tag === '#text') {
      out += child.text;
    } else {
      const attrStr = Object.entries(child.attrs)
        .map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`)
        .join('');
      if (VOID_TAGS.has(child.tag)) out += `<${child.tag}${attrStr}>`;
      else out += `<${child.tag}${attrStr}>${nodeInnerHtml(child)}</${child.tag}>`;
    }
  }
  return out;
}

function nodeOuterHtml(node) {
  if (!node) return '';
  if (node.tag === '#root') return nodeInnerHtml(node);
  if (node.tag === '#text') return node.text;
  const attrStr = Object.entries(node.attrs)
    .map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`)
    .join('');
  if (VOID_TAGS.has(node.tag)) return `<${node.tag}${attrStr}>`;
  return `<${node.tag}${attrStr}>${nodeInnerHtml(node)}</${node.tag}>`;
}

export function selectHtml(htmlOrNode, rawSelector, { list = false } = {}) {
  const root = (htmlOrNode && typeof htmlOrNode === 'object' && htmlOrNode.tag)
    ? htmlOrNode
    : parseHtml(htmlOrNode);

  let sel = String(rawSelector || '').trim();
  if (sel.startsWith('@css:')) sel = sel.slice(5).trim();

  // 提取尾部取值指令：@text / @html / @outerHtml / @href / @src / @attr:<name>
  let extract = null;
  const extMatch = /\s*@(text|html|outerHtml|href|src|attr:[a-zA-Z0-9_-]+)\s*$/.exec(sel);
  if (extMatch) {
    extract = extMatch[1];
    sel = sel.slice(0, extMatch.index).trim();
  }

  const matched = sel ? querySelectorAllNodes(root, sel) : (root.tag === '#root' ? root.children.filter((c) => c.tag !== '#text') : [root]);

  const readNode = (node) => {
    if (!extract) return node;
    if (extract === 'text') return nodeText(node).replace(/\s+/g, ' ').trim();
    if (extract === 'html') return nodeInnerHtml(node);
    if (extract === 'outerHtml') return nodeOuterHtml(node);
    if (extract === 'href') return node.attrs.href || '';
    if (extract === 'src') return node.attrs.src || '';
    if (extract.startsWith('attr:')) return node.attrs[extract.slice(5).toLowerCase()] || '';
    return '';
  };

  if (list) return matched.map(readNode);
  if (!matched.length) return extract ? '' : null;
  return readNode(matched[0]);
}

function querySelectorAllNodes(root, selectorText) {
  const groups = splitOutside(selectorText, ',');
  const results = [];
  const seen = new Set();

  for (const group of groups) {
    const chain = parseSelectorChain(group.trim());
    if (!chain.length) continue;
    const allElements = [];
    collectElements(root, allElements);
    for (const el of allElements) {
      if (matchesChain(el, chain, root) && !seen.has(el)) {
        seen.add(el);
        results.push(el);
      }
    }
  }
  return results;
}

function collectElements(node, out) {
  if (!node || !node.children) return;
  for (const child of node.children) {
    if (child.tag && !child.tag.startsWith('#')) {
      out.push(child);
      collectElements(child, out);
    }
  }
}

function splitOutside(text, sep) {
  const out = [];
  let quote = '';
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '(') depth++;
    else if ((ch === ']' || ch === ')') && depth > 0) depth--;
    else if (ch === sep && depth === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

function parseSelectorChain(text) {
  const parts = [];
  let i = 0;
  let combinator = null;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) break;
    if (text[i] === '>') {
      combinator = '>';
      i++;
      continue;
    }
    let quote = '';
    let bracket = 0;
    let paren = 0;
    const start = i;
    while (i < text.length) {
      const ch = text[i];
      if (quote) {
        if (ch === quote && text[i - 1] !== '\\') quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '[') bracket++;
      else if (ch === ']' && bracket > 0) bracket--;
      else if (ch === '(') paren++;
      else if (ch === ')' && paren > 0) paren--;
      else if (bracket === 0 && paren === 0 && (/\s/.test(ch) || ch === '>')) {
        break;
      }
      i++;
    }
    const compoundRaw = text.slice(start, i);
    if (compoundRaw) {
      parts.push({ combinator: combinator || (parts.length ? ' ' : null), compound: parseCompound(compoundRaw) });
      combinator = null;
    }
  }
  return parts;
}

function parseCompound(raw) {
  const spec = { tag: null, id: null, classes: [], attrs: [], pseudos: [] };
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '#') {
      i++;
      const m = /^([a-zA-Z0-9_-]+)/.exec(raw.slice(i));
      if (m) { spec.id = m[1]; i += m[1].length; } else break;
    } else if (ch === '.') {
      i++;
      const m = /^([a-zA-Z0-9_-]+)/.exec(raw.slice(i));
      if (m) { spec.classes.push(m[1]); i += m[1].length; } else break;
    } else if (ch === '[') {
      const end = raw.indexOf(']', i + 1);
      if (end < 0) break;
      const body = raw.slice(i + 1, end).trim();
      const am = /^([a-zA-Z0-9_:-]+)(?:\s*(\*=|\^=|\$=|=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/.exec(body);
      if (am) {
        spec.attrs.push({
          name: am[1].toLowerCase(),
          op: am[2] || null,
          val: am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : (am[5] !== undefined ? am[5].trim() : '')),
        });
      }
      i = end + 1;
    } else if (ch === ':') {
      i++;
      const pm = /^([a-zA-Z0-9_-]+)(?:\(([^)]*)\))?/.exec(raw.slice(i));
      if (pm) {
        spec.pseudos.push({ name: pm[1].toLowerCase(), arg: (pm[2] || '').trim() });
        i += pm[0].length;
      } else break;
    } else if (ch === '*') {
      spec.tag = '*';
      i++;
    } else {
      const tm = /^([a-zA-Z0-9_-]+)/.exec(raw.slice(i));
      if (tm) { spec.tag = tm[1].toLowerCase(); i += tm[1].length; } else break;
    }
  }
  return spec;
}

function matchesCompound(el, spec) {
  if (!el || !el.tag || el.tag.startsWith('#')) return false;
  if (spec.tag && spec.tag !== '*' && el.tag !== spec.tag) return false;
  if (spec.id && el.attrs.id !== spec.id) return false;
  if (spec.classes.length) {
    const classSet = new Set(String(el.attrs.class || '').split(/\s+/).filter(Boolean));
    for (const cls of spec.classes) {
      if (!classSet.has(cls)) return false;
    }
  }
  for (const attr of spec.attrs) {
    if (!(attr.name in el.attrs)) return false;
    const actual = String(el.attrs[attr.name] || '');
    if (attr.op === '=' && actual !== attr.val) return false;
    if (attr.op === '*=' && !actual.includes(attr.val)) return false;
    if (attr.op === '^=' && !actual.startsWith(attr.val)) return false;
    if (attr.op === '$=' && !actual.endsWith(attr.val)) return false;
  }
  if (spec.pseudos.length) {
    const siblings = el.parent ? el.parent.children.filter((c) => c.tag && !c.tag.startsWith('#')) : [el];
    const index1 = siblings.indexOf(el) + 1;
    for (const ps of spec.pseudos) {
      if (ps.name === 'first-child' && index1 !== 1) return false;
      if (ps.name === 'last-child' && index1 !== siblings.length) return false;
      if (ps.name === 'nth-child') {
        const n = parseInt(ps.arg, 10);
        if (!Number.isFinite(n) || index1 !== n) return false;
      }
    }
  }
  return true;
}

function matchesChain(el, chain, root) {
  let idx = chain.length - 1;
  if (!matchesCompound(el, chain[idx].compound)) return false;
  let cur = el;
  while (idx > 0) {
    const comb = chain[idx].combinator;
    const targetSpec = chain[idx - 1].compound;
    if (comb === '>') {
      cur = cur.parent;
      if (!cur || cur === root || !matchesCompound(cur, targetSpec)) return false;
      idx--;
    } else {
      let anc = cur.parent;
      let found = null;
      while (anc && anc !== root) {
        if (matchesCompound(anc, targetSpec)) { found = anc; break; }
        anc = anc.parent;
      }
      if (!found) return false;
      cur = found;
      idx--;
    }
  }
  return true;
}

// ---------------------------------------------------------------- 正则与清洗

export function evalRegex(input, rawExpr, { list = false } = {}) {
  let expr = String(rawExpr == null ? '' : rawExpr).trim();
  if (expr.startsWith('@regex:')) expr = expr.slice(7).trim();
  if (!expr) return list ? [] : '';

  let pattern = expr;
  let flags = '';
  if (expr.startsWith('/') && expr.lastIndexOf('/') > 0) {
    const lastSlash = expr.lastIndexOf('/');
    pattern = expr.slice(1, lastSlash);
    flags = expr.slice(lastSlash + 1);
  }
  const text = typeof input === 'string' ? input : JSON.stringify(input == null ? '' : input);
  if (list) {
    const reFlags = flags.includes('g') ? flags : flags + 'g';
    const re = new RegExp(pattern, reFlags);
    const out = [];
    let m;
    while ((m = re.exec(text)) !== null) {
      out.push(m[1] !== undefined ? m[1] : m[0]);
      if (m[0] === '') re.lastIndex++;
    }
    return out;
  }
  const re = new RegExp(pattern, flags);
  const m = re.exec(text);
  if (!m) return '';
  return m[1] !== undefined ? m[1] : m[0];
}

export function applyReplace(value, pattern, replacement = '') {
  if (!pattern) return value;
  const re = new RegExp(pattern, 'g');
  const rep = String(replacement == null ? '' : replacement)
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t');
  const clean = (item) => (typeof item === 'string' ? item.replace(re, rep) : item);
  if (Array.isArray(value)) return value.map(clean);
  if (typeof value === 'string') return clean(value);
  return value;
}

function splitTrailingReplace(rule) {
  // 匹配规则尾部的 ##pattern##replacement（replacement 允许为空）
  const idx = rule.indexOf('##');
  if (idx < 0) return { expr: rule, replace: null };
  // 若前面有 @js: 或 <js>，不拆内部代码里的字符
  const trimmed = rule.trim();
  if (trimmed.startsWith('@js:') || (trimmed.startsWith('<js>') && trimmed.endsWith('</js>'))) {
    return { expr: rule, replace: null };
  }
  const rest = rule.slice(idx + 2);
  const second = rest.indexOf('##');
  if (second < 0) return { expr: rule, replace: null };
  return {
    expr: rule.slice(0, idx).trim(),
    replace: {
      pattern: rest.slice(0, second),
      replacement: rest.slice(second + 2),
    },
  };
}

export function splitFallback(rule) {
  const str = String(rule || '');
  const parts = [];
  let quote = '';
  let inJsTag = false;
  let start = 0;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote && str[i - 1] !== '\\') quote = '';
      continue;
    }
    if (!inJsTag && str.startsWith('<js>', i)) {
      inJsTag = true;
      i += 3;
      continue;
    }
    if (inJsTag && str.startsWith('</js>', i)) {
      inJsTag = false;
      i += 4;
      continue;
    }
    if (inJsTag) continue;
    if (str.slice(start, i).trimStart().startsWith('@js:')) continue;
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '|' && str[i + 1] === '|') {
      parts.push(str.slice(start, i).trim());
      i++;
      start = i + 1;
    }
  }
  parts.push(str.slice(start).trim());
  return parts.filter(Boolean);
}

// ---------------------------------------------------------------- 统一规则求值

export async function evalRule(rule, ctx = {}, opts = {}) {
  if (rule == null || rule === '') return undefined;
  if (typeof rule !== 'string') return rule;

  const trimmed = rule.trim();
  if (!trimmed) return '';

  // 1. 备选回退链 ||
  const branches = splitFallback(trimmed);
  if (branches.length > 1) {
    for (const branch of branches) {
      const val = await evalRule(branch, ctx, opts);
      if (!isEmptyResult(val)) return val;
    }
    return '';
  }

  // 2. @js: / <js>...</js>
  if (trimmed.startsWith('@js:') || (trimmed.startsWith('<js>') && trimmed.endsWith('</js>'))) {
    const code = trimmed.startsWith('@js:')
      ? trimmed.slice(4).trim()
      : trimmed.slice(4, -5).trim();
    if (!opts.ruleRunner) {
      throw new Error('执行 @js: 规则需要传入 ruleRunner');
    }
    return opts.ruleRunner.exec(code, ctx);
  }

  // 3. 拆分尾部 ##正则##替换
  const { expr, replace } = splitTrailingReplace(trimmed);
  let value;

  if (expr.startsWith('$.') || expr === '$' || expr.startsWith('@json:')) {
    value = evalJsonPath(ctx.result, expr);
  } else if (expr.startsWith('@css:') || /^@(text|html|outerHtml|href|src|attr:[a-zA-Z0-9_-]+)$/i.test(expr)) {
    value = selectHtml(ctx.result, expr, { list: !!opts.list });
  } else if (expr.startsWith('@regex:')) {
    value = evalRegex(ctx.result, expr, { list: !!opts.list });
  } else if (expr.includes('{{')) {
    value = renderTemplate(expr, ctx, { encodeKeys: !!opts.encodeUrl });
  } else {
    value = expr;
  }

  if (replace) {
    value = applyReplace(value, replace.pattern, replace.replacement);
  }
  return value;
}

function isEmptyResult(val) {
  if (val === undefined || val === null) return true;
  if (typeof val === 'string') return val.trim() === '';
  if (Array.isArray(val)) return val.length === 0;
  return false;
}

// ---------------------------------------------------------------- 子进程沙箱管理器

let execSeq = 0;

export function createRuleRunner({
  log = null,
  lookup = null,
  transport = null,
  webviewBridge = null,
  syncTimeoutMs = 10000,
  askTimeoutMs = 25000,
} = {}) {
  const hostScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rule-host.mjs');
  let child = null;
  let closed = false;
  const activeProcs = new Set();
  const pending = new Map();

  function ensureChild() {
    if (closed) throw new Error('ruleRunner 已关闭');
    if (child && child.connected) return child;
    const proc = fork(hostScript, [], { silent: true });
    child = proc;
    activeProcs.add(proc);
    proc.stdout.on('data', (chunk) => {
      if (typeof log === 'function') log('rule-host: ' + String(chunk).trim());
    });
    proc.stderr.on('data', (chunk) => {
      if (typeof log === 'function') log('rule-host err: ' + String(chunk).trim());
    });
    proc.on('message', (msg) => onChildMessage(proc, msg));
    proc.on('exit', (code) => {
      activeProcs.delete(proc);
      for (const [id, entry] of pending) {
        if (entry.proc !== proc) continue;
        pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(new Error(`规则沙箱进程已退出 (code=${code})`));
      }
      if (child === proc) child = null;
    });
    return proc;
  }

  function onChildMessage(proc, msg) {
    if (!msg || !msg.type) return;
    if (msg.type === 'log') {
      if (typeof log === 'function') log('rule-js: ' + msg.message);
      return;
    }
    if (msg.type === 'http') {
      handleChildHttp(proc, msg);
      return;
    }
    if (msg.type === 'result' || msg.type === 'error') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.type === 'result') entry.resolve(msg.value);
      else {
        const err = new Error(msg.message || '规则脚本执行出错');
        if (msg.code) err.code = msg.code;
        if (msg.blockedHost) err.blockedHost = msg.blockedHost;
        entry.reject(err);
      }
    }
  }

  async function handleChildHttp(proc, msg) {
    const entry = pending.get(msg.execId);
    const allowedHosts = entry ? entry.allowedHosts : [];
    const sourceId = entry ? entry.sourceId : '';
    const reply = (payload) => {
      if (!proc || !proc.connected) return;
      try { proc.send(Object.assign({ type: 'http-result', id: msg.reqId }, payload)); } catch { /* gone */ }
    };
    try {
      const mergedHeaders = Object.assign(
        {},
        entry && entry.headers ? entry.headers : {},
        msg.options && msg.options.headers ? msg.options.headers : {}
      );
      const reqOpts = {
        url: msg.url,
        method: (msg.options && msg.options.method) || 'GET',
        headers: mergedHeaders,
        body: msg.options ? msg.options.body : null,
        allowedHosts,
        sourceId,
        log,
        lookup,
        transport,
        timeoutMs: normalizeHttpTimeoutMs((msg.options && msg.options.timeout) || (entry && entry.timeoutMs), DEFAULT_HTTP_TIMEOUT_MS),
      };
      const res = webviewBridge && webviewBridge.isAvailable()
        ? await webviewBridge.fetchWithShield({ ...reqOpts, interactive: false, fetchAllowedFn: fetchAllowed })
        : await fetchAllowed(reqOpts);
      reply({ statusCode: res.statusCode, headers: res.headers, body: res.body });
    } catch (err) {
      reply({
        err: String((err && err.message) || err),
        code: err && err.code ? err.code : '',
        blockedHost: err && err.blockedHost ? err.blockedHost : '',
      });
    }
  }

  function exec(code, ctx = {}) {
    if (closed) return Promise.reject(new Error('ruleRunner 已关闭'));
    const proc = ensureChild();
    const id = ++execSeq;
    const allowedHosts = normalizeAllowedHosts(ctx.allowedHosts || ctx.baseUrl || []);
    const sourceId = ctx.sourceId || '';
    const headers = ctx.headers || {};
    const sourceTimeoutMs = normalizeHttpTimeoutMs(ctx.timeoutMs, undefined);
    const effectiveAskTimeout = sourceTimeoutMs
      ? Math.max(askTimeoutMs, Math.min(sourceTimeoutMs + 5000, MAX_HTTP_TIMEOUT_MS + 10000))
      : askTimeoutMs;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        if (typeof log === 'function') log(`rule-host: exec #${id} timed out (${effectiveAskTimeout}ms), killing`);
        try { proc.kill(); } catch { /* gone */ }
        if (child === proc) child = null;
        const err = new Error(`规则脚本执行超时（${Math.round(effectiveAskTimeout / 1000)} 秒）`);
        err.code = 'RULE_TIMEOUT';
        reject(err);
      }, effectiveAskTimeout);

      pending.set(id, { proc, resolve, reject, timer, allowedHosts, sourceId, headers, timeoutMs: sourceTimeoutMs });
      proc.send({
        type: 'exec',
        id,
        code: String(code || ''),
        syncTimeoutMs,
        ctx: {
          result: sanitizeResultForIpc(ctx.result),
          baseUrl: ctx.baseUrl || '',
          key: ctx.key || '',
          page: ctx.page != null ? ctx.page : 1,
          categoryId: ctx.categoryId != null ? ctx.categoryId : '',
          detailId: ctx.detailId != null ? ctx.detailId : '',
          episodeUrl: ctx.episodeUrl || '',
        },
      });
    });
  }

  function close() {
    closed = true;
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('ruleRunner 已关闭'));
    }
    pending.clear();
    for (const p of activeProcs) {
      try { p.kill(); } catch { /* gone */ }
    }
    activeProcs.clear();
    child = null;
  }

  return {
    exec,
    close,
    hasChild: () => !!child,
  };
}

function sanitizeResultForIpc(val) {
  if (val === undefined) return null;
  if (val && typeof val === 'object' && typeof val.tag === 'string' && Array.isArray(val.children)) {
    return nodeOuterHtml(val);
  }
  return val;
}
