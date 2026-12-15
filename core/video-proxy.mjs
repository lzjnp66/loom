/* 影视会话代理与 m3u8 改写/去插播广告（§5 白名单执行点 #2 + §6 会话代理）。
 *
 * 原则：
 *   - Cookie / Referer / Authorization 等防盗链请求头只保存在边车内存 session 中，绝不拼进 URL；
 *   - 入口 URL、每一跳 302 重定向、m3u8 内解析出的变体列表/分片/KEY/MAP 一律过所属源 allowedHosts；
 *   - 越界返回 403 JSON { ok: false, error, blockedHost, sourceId }。
 */

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { assertUrlAllowed, normalizeAllowedHosts, resolveHttpProxy, resolveUrl } from './rule-engine.mjs';

const VIDEO_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });
const VIDEO_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 15000 });

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
const SESSION_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_SESSIONS = 64;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 4;

const AD_HINT_RE = /(?:\/ads?\/|[/_-]ad[/_.-]|advert|guanggao)/i;

// ---------------------------------------------------------------- m3u8 去插播广告

export function filterM3u8Ads(text, baseUrl, adFilter = {}) {
  const raw = String(text || '');
  const lines = raw.split(/\r?\n/);
  if (!lines.some((l) => l.startsWith('#EXTINF'))) {
    return { text: raw, removedCount: 0, removedDurationSec: 0 };
  }

  const patterns = normalizePatterns(adFilter && adFilter.patterns);
  const useDiscontinuity = !adFilter || adFilter.discontinuity !== false;

  const headerLines = [];
  const footerLines = [];
  const segments = [];

  let inBody = false;
  let pendingTags = [];
  let groupIndex = 0;

  for (const lineRaw of lines) {
    const line = lineRaw.trim();
    if (!line) continue;

    if (line === '#EXT-X-ENDLIST') {
      footerLines.push(lineRaw);
      continue;
    }

    if (!inBody) {
      if (isSegmentTag(line) || !line.startsWith('#')) {
        inBody = true;
      } else {
        headerLines.push(lineRaw);
        continue;
      }
    }

    if (line === '#EXT-X-DISCONTINUITY') {
      groupIndex++;
      continue;
    }

    if (line.startsWith('#')) {
      pendingTags.push(lineRaw);
    } else {
      const absUrl = resolveUrl(line, baseUrl);
      const duration = extractExtinfDuration(pendingTags);
      segments.push({
        group: groupIndex,
        tags: pendingTags,
        uriLine: lineRaw,
        absUrl,
        duration,
        signature: urlSignature(absUrl),
        patternHit: matchesAdPattern(absUrl, line, patterns),
      });
      pendingTags = [];
    }
  }

  if (!segments.length) {
    return { text: raw, removedCount: 0, removedDurationSec: 0 };
  }

  // 分组统计用于 #EXT-X-DISCONTINUITY 插播广告判定
  const groupStats = new Map();
  let totalDuration = 0;
  for (const seg of segments) {
    totalDuration += seg.duration;
    let g = groupStats.get(seg.group);
    if (!g) {
      g = { group: seg.group, duration: 0, count: 0, sigDur: new Map(), adHint: false };
      groupStats.set(seg.group, g);
    }
    g.duration += seg.duration;
    g.count++;
    g.sigDur.set(seg.signature, (g.sigDur.get(seg.signature) || 0) + seg.duration);
    if (AD_HINT_RE.test(seg.absUrl)) g.adHint = true;
  }

  // 主片特征签名：累计时长最大的 host+目录前缀
  const sigTotals = new Map();
  for (const seg of segments) {
    sigTotals.set(seg.signature, (sigTotals.get(seg.signature) || 0) + seg.duration);
  }
  let mainSig = '';
  let maxSigDur = -1;
  for (const [sig, dur] of sigTotals) {
    if (dur > maxSigDur) { maxSigDur = dur; mainSig = sig; }
  }

  const groupIds = Array.from(groupStats.keys()).sort((a, b) => a - b);
  const removedGroups = new Set();

  if (useDiscontinuity && groupIds.length >= 2) {
    for (let idx = 0; idx < groupIds.length; idx++) {
      const gid = groupIds[idx];
      const g = groupStats.get(gid);
      const gMainSig = dominantSigOf(g.sigDur);
      if (gMainSig === mainSig && !g.adHint) continue;

      const prevIsMain = idx > 0 && dominantSigOf(groupStats.get(groupIds[idx - 1]).sigDur) === mainSig;
      const nextIsMain = idx < groupIds.length - 1 && dominantSigOf(groupStats.get(groupIds[idx + 1]).sigDur) === mainSig;
      const share = totalDuration > 0 ? g.duration / totalDuration : 0;

      if (g.adHint || (g.duration <= 45 && share < 0.25) || (prevIsMain && nextIsMain && g.duration <= 60)) {
        removedGroups.add(gid);
      }
    }
  }

  const kept = [];
  let removedCount = 0;
  let removedDurationSec = 0;
  let removedSinceLastKept = false;

  for (const seg of segments) {
    if (seg.patternHit || removedGroups.has(seg.group)) {
      removedCount++;
      removedDurationSec += seg.duration;
      if (kept.length > 0) removedSinceLastKept = true;
      continue;
    }
    kept.push({ seg, afterRemoval: removedSinceLastKept });
    removedSinceLastKept = false;
  }

  // 全部被过滤时退回原始列表，防止误杀导致无法播放
  if (!kept.length) {
    return { text: raw, removedCount: 0, removedDurationSec: 0 };
  }

  const outLines = [...headerLines];
  let lastGroup = kept[0].seg.group;
  for (let i = 0; i < kept.length; i++) {
    const { seg, afterRemoval } = kept[i];
    if (i > 0 && (seg.group !== lastGroup || afterRemoval)) {
      outLines.push('#EXT-X-DISCONTINUITY');
    }
    lastGroup = seg.group;
    for (const tag of seg.tags) outLines.push(tag);
    outLines.push(seg.uriLine);
  }
  for (const f of footerLines) outLines.push(f);

  return {
    text: outLines.join('\n') + (raw.endsWith('\n') ? '\n' : ''),
    removedCount,
    removedDurationSec: Math.round(removedDurationSec * 100) / 100,
  };
}

function isSegmentTag(line) {
  return line.startsWith('#EXTINF:')
    || line.startsWith('#EXT-X-BYTERANGE:')
    || line.startsWith('#EXT-X-DISCONTINUITY')
    || line.startsWith('#EXT-X-KEY:')
    || line.startsWith('#EXT-X-MAP:')
    || line.startsWith('#EXT-X-PROGRAM-DATE-TIME:');
}

function extractExtinfDuration(tags) {
  for (const tag of tags) {
    const m = /^#EXTINF:([0-9.]+)/.exec(tag.trim());
    if (m) return Number(m[1]) || 0;
  }
  return 0;
}

function urlSignature(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const slash = u.pathname.lastIndexOf('/');
    const dir = slash >= 0 ? u.pathname.slice(0, slash + 1) : '/';
    return u.hostname.toLowerCase() + dir;
  } catch {
    return '';
  }
}

function dominantSigOf(sigDurMap) {
  let best = '';
  let max = -1;
  for (const [sig, dur] of sigDurMap) {
    if (dur > max) { max = dur; best = sig; }
  }
  return best;
}

function normalizePatterns(patterns) {
  if (!Array.isArray(patterns)) return [];
  const out = [];
  for (const p of patterns) {
    if (!p) continue;
    const s = String(p).trim();
    if (!s) continue;
    if (s.startsWith('/') && s.lastIndexOf('/') > 0) {
      const last = s.lastIndexOf('/');
      try { out.push(new RegExp(s.slice(1, last), s.slice(last + 1))); continue; } catch { /* fallback */ }
    }
    out.push(s);
  }
  return out;
}

function matchesAdPattern(absUrl, uriLine, patterns) {
  for (const pat of patterns) {
    if (pat instanceof RegExp) {
      if (pat.test(absUrl) || pat.test(uriLine)) return true;
    } else if (absUrl.includes(pat) || uriLine.includes(pat)) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- m3u8 地址重写

export function rewriteM3u8(text, baseUrl, {
  proxyPrefix,
  allowedHosts = [],
  sourceId = '',
  log = null,
  adFilter = null,
  adFilterEnabled = true,
} = {}) {
  let working = String(text || '');
  let adStats = { removedCount: 0, removedDurationSec: 0 };

  if (adFilterEnabled && (!adFilter || adFilter.discontinuity !== false || (adFilter.patterns && adFilter.patterns.length))) {
    const filtered = filterM3u8Ads(working, baseUrl, adFilter || {});
    working = filtered.text;
    adStats = { removedCount: filtered.removedCount, removedDurationSec: filtered.removedDurationSec };
  }

  const lines = working.split(/\r?\n/);
  const out = [];

  const rewriteUri = (rawUri) => {
    const abs = resolveUrl(rawUri, baseUrl);
    assertUrlAllowed(abs, allowedHosts, sourceId, log);
    return `${proxyPrefix}&u=${encodeURIComponent(abs)}`;
  };

  for (const lineRaw of lines) {
    const trimmed = lineRaw.trim();
    if (!trimmed) {
      out.push(lineRaw);
      continue;
    }
    if (trimmed.startsWith('#')) {
      if (/^#EXT-X-(KEY|MAP|MEDIA|I-FRAME-STREAM-INF):/i.test(trimmed)) {
        const replaced = lineRaw.replace(/URI="([^"]+)"/gi, (_m, uri) => `URI="${rewriteUri(uri)}"`);
        out.push(replaced);
      } else {
        out.push(lineRaw);
      }
      continue;
    }
    out.push(rewriteUri(trimmed));
  }

  return {
    text: out.join('\n'),
    adStats,
  };
}

// ---------------------------------------------------------------- 会话代理服务

export function createVideoProxy({ log = null, lookup = null, transport = null, adFilterEnabled = true, proxyUrl = undefined, requestClients = null } = {}) {
  const sessions = new Map();

  function pruneSessions() {
    const now = Date.now();
    for (const [id, sess] of sessions) {
      if (now - sess.createdAt > SESSION_TTL_MS) sessions.delete(id);
    }
    while (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
    }
  }

  function createSession({
    sourceId = '',
    url,
    headers = {},
    allowedHosts = [],
    adFilter = null,
    contentType = '',
    isHls: explicitIsHls = null,
  }) {
    const normalizedHosts = normalizeAllowedHosts(allowedHosts);
    if (!normalizedHosts.length && url) {
      try { normalizedHosts.push(new URL(url).hostname.toLowerCase()); } catch { /* ignore */ }
    }
    assertUrlAllowed(url, normalizedHosts, sourceId, log);

    pruneSessions();
    const sessionId = crypto.randomBytes(12).toString('hex');
    const ct = String(contentType || '').toLowerCase();
    const isHls = typeof explicitIsHls === 'boolean'
      ? explicitIsHls
      : (isM3u8Url(url) || ct.includes('mpegurl'));
    sessions.set(sessionId, {
      id: sessionId,
      sourceId: String(sourceId || ''),
      url: String(url),
      headers: sanitizeHeaders(headers),
      allowedHosts: normalizedHosts,
      adFilter: adFilter || null,
      isHls,
      createdAt: Date.now(),
    });
    return {
      sessionId,
      proxyPath: `/v1/video/hls?sid=${encodeURIComponent(sessionId)}`,
      isHls,
    };
  }

  async function handle(req, res, reqUrl, token) {
    const sid = reqUrl.searchParams.get('sid') || '';
    const session = sessions.get(sid);
    if (!session) {
      return sendJsonError(res, 404, { ok: false, error: '播放代理会话不存在或已过期' });
    }

    const rawParamUrl = reqUrl.searchParams.get('u');
    const rawTarget = rawParamUrl || session.url;
    const isEntryRequest = !rawParamUrl;
    let targetUrl;
    try {
      targetUrl = assertUrlAllowed(rawTarget, session.allowedHosts, session.sourceId, log);
    } catch (err) {
      return sendBlockedOrError(res, err);
    }

    const isManifestCandidate = isM3u8Url(targetUrl);
    const reqHeaders = Object.assign(
      { 'user-agent': DEFAULT_UA, accept: '*/*', 'accept-encoding': 'identity' },
      session.headers
    );
    if (!isManifestCandidate && req.headers && req.headers.range) {
      reqHeaders.range = req.headers.range;
    }

    const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
    const proxyPrefix = `/v1/video/hls?token=${encodeURIComponent(token || '')}&sid=${encodeURIComponent(sid)}`;

    if (transport) {
      return handleWithTransport({
        req, res, targetUrl, method, reqHeaders, session, proxyPrefix,
      });
    }

    let upstream;
    try {
      upstream = await openStreamWithRedirects(targetUrl, {
        method,
        headers: reqHeaders,
        allowedHosts: session.allowedHosts,
        sourceId: session.sourceId,
        log,
        lookup,
        proxyUrl,
        requestClients,
      });
    } catch (err) {
      return sendBlockedOrError(res, err);
    }

    const contentType = String(upstream.headers['content-type'] || '').toLowerCase();
    const treatAsM3u8 = isManifestCandidate
      || contentType.includes('mpegurl')
      || (isEntryRequest && !!session.isHls && !isBinaryMediaContentType(contentType));

    if (treatAsM3u8 && method === 'GET') {
      let buf;
      try {
        buf = await readStreamBuffer(upstream.stream, MAX_MANIFEST_BYTES);
      } catch (err) {
        return sendJsonError(res, 502, { ok: false, error: String((err && err.message) || err) });
      }
      const text = buf.toString('utf8');
      if (text.trimStart().startsWith('#EXTM3U')) {
        return sendRewrittenM3u8(res, text, upstream.url, session, proxyPrefix);
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', upstream.headers['content-type'] || 'application/octet-stream');
      res.writeHead(upstream.status);
      res.end(buf);
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'content-range, content-length, accept-ranges');
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
      if (upstream.headers[h] !== undefined) res.setHeader(h, upstream.headers[h]);
    }
    res.writeHead(upstream.status);
    if (method === 'HEAD') {
      upstream.stream.destroy();
      res.end();
      return;
    }
    const abortUpstream = () => { try { upstream.stream.destroy(); } catch { /* ignore */ } };
    if (typeof res.on === 'function') {
      res.on('close', () => { if (!res.writableEnded) abortUpstream(); });
    } else if (typeof req.on === 'function') {
      req.on('close', abortUpstream);
    }
    const failDownstream = () => {
      try { if (!res.writableEnded && typeof res.destroy === 'function') res.destroy(); else if (!res.writableEnded) res.end(); } catch { /* ignore */ }
    };
    if (typeof upstream.stream.on === 'function') {
      upstream.stream.on('error', failDownstream);
      upstream.stream.on('aborted', failDownstream);
    }
    upstream.stream.pipe(res);
  }

  async function handleWithTransport({ req, res, targetUrl, method, reqHeaders, session, proxyPrefix }) {
    let current = targetUrl;
    let redirects = MAX_REDIRECTS;
    let resp;
    while (true) {
      try {
        resp = await transport(current.toString(), { method, headers: reqHeaders, lookup });
      } catch (err) {
        return sendJsonError(res, 502, { ok: false, error: String((err && err.message) || err) });
      }
      const status = Number(resp.statusCode) || 200;
      const hdrs = lowerCaseHeaders(resp.headers);
      if (status >= 300 && status < 400 && hdrs.location) {
        if (redirects <= 0) return sendJsonError(res, 502, { ok: false, error: '重定向次数过多' });
        redirects--;
        try {
          current = assertUrlAllowed(new URL(hdrs.location, current), session.allowedHosts, session.sourceId, log);
        } catch (err) {
          return sendBlockedOrError(res, err);
        }
        continue;
      }
      resp = { status, headers: hdrs, body: resp.body };
      break;
    }

    const buf = Buffer.isBuffer(resp.body)
      ? resp.body
      : Buffer.from(resp.body == null ? '' : String(resp.body), 'utf8');
    const isExtM3u = buf.toString('utf8').trimStart().startsWith('#EXTM3U');

    if (isExtM3u && method === 'GET') {
      return sendRewrittenM3u8(res, buf.toString('utf8'), current.toString(), session, proxyPrefix);
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'content-range, content-length, accept-ranges');
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      if (resp.headers[h] !== undefined) res.setHeader(h, resp.headers[h]);
    }
    res.writeHead(resp.status);
    res.end(method === 'HEAD' ? undefined : buf);
  }

  function sendRewrittenM3u8(res, text, manifestUrl, session, proxyPrefix) {
    try {
      const rewritten = rewriteM3u8(text, manifestUrl, {
        proxyPrefix,
        allowedHosts: session.allowedHosts,
        sourceId: session.sourceId,
        log,
        adFilter: session.adFilter,
        adFilterEnabled,
      });
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.writeHead(200);
      res.end(rewritten.text);
    } catch (err) {
      return sendBlockedOrError(res, err);
    }
  }

  function getSession(sessionId) {
    pruneSessions();
    const sess = sessions.get(String(sessionId || ''));
    if (!sess) return null;
    return {
      id: sess.id,
      sourceId: sess.sourceId,
      url: sess.url,
      headers: { ...sess.headers },
      allowedHosts: [...sess.allowedHosts],
    };
  }

  return {
    createSession,
    getSession,
    handle,
    sessionCount: () => sessions.size,
  };
}

function isM3u8Url(rawUrl) {
  if (rawUrl instanceof URL) {
    return /\.m3u8$/i.test(rawUrl.pathname);
  }
  const raw = String(rawUrl || '').trim();
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return /\.m3u8$/i.test(u.pathname);
  } catch {
    const clean = raw.split(/[?#]/, 1)[0];
    return /\.m3u8$/i.test(clean);
  }
}

function isBinaryMediaContentType(contentType) {
  const ct = String(contentType || '').trim().toLowerCase().split(';', 1)[0].trim();
  if (!ct) return false;
  return ct.startsWith('video/')
    || ct.startsWith('audio/')
    || ct.startsWith('image/')
    || ct.startsWith('font/')
    || ct === 'application/octet-stream';
}

function sanitizeHeaders(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    const key = String(k).trim().toLowerCase();
    if (!key) continue;
    out[key] = String(v);
  }
  return out;
}

function lowerCaseHeaders(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && v !== null) out[String(k).toLowerCase()] = Array.isArray(v) ? v.join('; ') : String(v);
  }
  return out;
}

function proxyAuthHeader(proxyUrl) {
  if (!proxyUrl || (!proxyUrl.username && !proxyUrl.password)) return '';
  const user = decodeURIComponent(proxyUrl.username || '');
  const pass = decodeURIComponent(proxyUrl.password || '');
  return 'Basic ' + Buffer.from(user + ':' + pass, 'utf8').toString('base64');
}

function openStreamWithRedirects(urlObj, { method, headers, allowedHosts, sourceId, log, lookup, redirects = MAX_REDIRECTS, proxyUrl = undefined, requestClients = null }) {
  const httpRequest = (requestClients && requestClients.httpRequest) || http.request;
  const httpsRequest = (requestClients && requestClients.httpsRequest) || https.request;
  const tlsConnect = (requestClients && requestClients.tlsConnect) || tls.connect;

  const effectiveEnv = proxyUrl !== undefined
    ? { PENGUIN_HTTP_PROXY: proxyUrl ? String(proxyUrl) : 'off', NO_PROXY: process.env.NO_PROXY || process.env.no_proxy || '' }
    : process.env;
  const proxy = resolveHttpProxy(urlObj, effectiveEnv);

  const followRedirect = (locationHeader) => {
    if (redirects <= 0) return Promise.reject(new Error('重定向次数过多'));
    let nextUrl;
    try {
      nextUrl = assertUrlAllowed(new URL(locationHeader, urlObj), allowedHosts, sourceId, log);
    } catch (err) {
      return Promise.reject(err);
    }
    return openStreamWithRedirects(nextUrl, {
      method, headers, allowedHosts, sourceId, log, lookup, redirects: redirects - 1, proxyUrl, requestClients,
    });
  };

  if (!proxy) {
    return new Promise((resolve, reject) => {
      const reqFn = urlObj.protocol === 'https:' ? httpsRequest : httpRequest;
      const opts = {
        method,
        headers,
        agent: urlObj.protocol === 'https:' ? VIDEO_HTTPS_AGENT : VIDEO_HTTP_AGENT,
      };
      if (lookup) opts.lookup = lookup;

      const req = reqFn(urlObj, opts, (stream) => {
        if (typeof req.setTimeout === 'function') req.setTimeout(0);
        if (stream.statusCode >= 300 && stream.statusCode < 400 && stream.headers.location) {
          stream.resume();
          followRedirect(stream.headers.location).then(resolve, reject);
          return;
        }
        resolve({
          url: urlObj.toString(),
          status: stream.statusCode || 200,
          headers: lowerCaseHeaders(stream.headers),
          stream,
        });
      });
      req.setTimeout(15000, () => req.destroy(new Error('代理连接超时')));
      req.on('error', reject);
      req.end();
    });
  }

  const auth = proxyAuthHeader(proxy);
  const proxyPort = Number(proxy.port) || 80;

  if (urlObj.protocol === 'http:') {
    return new Promise((resolve, reject) => {
      const fwdHeaders = Object.assign({}, headers, { host: urlObj.host });
      if (auth) fwdHeaders['proxy-authorization'] = auth;
      const req = httpRequest({
        hostname: proxy.hostname,
        port: proxyPort,
        method,
        path: urlObj.toString(),
        headers: fwdHeaders,
        agent: false,
      }, (stream) => {
        if (typeof req.setTimeout === 'function') req.setTimeout(0);
        if (stream.statusCode >= 300 && stream.statusCode < 400 && stream.headers.location) {
          stream.resume();
          followRedirect(stream.headers.location).then(resolve, reject);
          return;
        }
        resolve({
          url: urlObj.toString(),
          status: stream.statusCode || 200,
          headers: lowerCaseHeaders(stream.headers),
          stream,
        });
      });
      req.setTimeout(15000, () => req.destroy(new Error('代理连接超时')));
      req.on('error', reject);
      req.end();
    });
  }

  return new Promise((resolve, reject) => {
    const authority = `${urlObj.hostname}:${urlObj.port || 443}`;
    const connectHeaders = { host: authority };
    if (auth) connectHeaders['proxy-authorization'] = auth;

    let settled = false;
    let proxyReq = null;
    let innerReq = null;
    let rawSocket = null;
    let tlsSocket = null;
    let resStream = null;

    const cleanupSockets = () => {
      try { if (tlsSocket) tlsSocket.destroy(); } catch { /* ignore */ }
      try { if (rawSocket) rawSocket.destroy(); } catch { /* ignore */ }
      try { if (proxyReq) proxyReq.destroy(); } catch { /* ignore */ }
    };

    const onPostSettledError = (err) => {
      try { if (resStream) resStream.destroy(err); } catch { /* ignore */ }
      cleanupSockets();
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      try { if (innerReq) innerReq.destroy(); } catch { /* ignore */ }
      cleanupSockets();
      reject(err instanceof Error ? err : new Error(String(err || '代理连接失败')));
    };

    const connectTimer = setTimeout(() => fail(new Error('代理连接超时')), 15000);

    try {
      proxyReq = httpRequest({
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
      socket.on('error', (err) => { if (!settled) fail(err); else onPostSettledError(err); });
      if (proxyRes.statusCode !== 200) {
        fail(new Error('代理 CONNECT 失败：HTTP ' + proxyRes.statusCode));
        return;
      }
      if (head && head.length) socket.unshift(head);

      try {
        tlsSocket = tlsConnect({ socket, servername: urlObj.hostname });
      } catch (err) {
        fail(err);
        return;
      }
      tlsSocket.on('error', (err) => { if (!settled) fail(err); else onPostSettledError(err); });

      try {
        innerReq = httpsRequest(urlObj, {
          method,
          headers,
          agent: false,
          createConnection: () => tlsSocket,
        }, (stream) => {
          if (stream.statusCode >= 300 && stream.statusCode < 400 && stream.headers.location) {
            const loc = stream.headers.location;
            settled = true;
            clearTimeout(connectTimer);
            stream.resume();
            cleanupSockets();
            followRedirect(loc).then(resolve, reject);
            return;
          }
          resStream = stream;
          settled = true;
          clearTimeout(connectTimer);
          stream.once('close', cleanupSockets);
          resolve({
            url: urlObj.toString(),
            status: stream.statusCode || 200,
            headers: lowerCaseHeaders(stream.headers),
            stream,
          });
        });
        innerReq.on('error', (err) => { if (!settled) fail(err); else onPostSettledError(err); });
        innerReq.end();
      } catch (err) {
        fail(err);
      }
    });

    proxyReq.on('error', (err) => { if (!settled) fail(err); });
    proxyReq.end();
  });
}

function readStreamBuffer(stream, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        stream.destroy(new Error('播放列表过大'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function sendBlockedOrError(res, err) {
  if (err && err.code === 'HOST_BLOCKED') {
    return sendJsonError(res, 403, {
      ok: false,
      error: err.message,
      blockedHost: err.blockedHost || '',
      sourceId: err.sourceId || '',
    });
  }
  return sendJsonError(res, 502, { ok: false, error: String((err && err.message) || err) });
}

function sendJsonError(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'access-control-allow-origin': '*',
  });
  res.end(text);
}
