/* §3.6 Cloudflare 过盾与 WebView2 同内核代抓客户端（Node 边车侧）。
 *
 * 职责：
 *   1. 识别 HTTP 403/503/429 Cloudflare Challenge 特征；
 *   2. 对未过盾站点保持原有 Node 直连零开销，一旦撞盾或已记入进程内 shieldedHosts，
 *      自动通过 127.0.0.1 回环桥委托 C# WebView2 过盾并代抓原始字节；
 *   3. 严格执行同构 allowedHosts 白名单与敏感头（Cookie/Token）零日志。
 */

import http from 'node:http';
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  assertUrlAllowed,
  createHostBlockedError,
  decodeHttpBuffer,
  fetchAllowed,
  normalizeHostname,
  normalizeHttpTimeoutMs,
} from './rule-engine.mjs';

const CHALLENGE_BODY_MARKERS = [
  'challenges.cloudflare.com',
  'window._cf_chl_opt',
  'cdn-cgi/challenge-platform',
  'id="challenge-running"',
  'id="challenge-form"',
  '<title>just a moment...',
  '<title>attention required!',
];

const TITLE_TAG_RE = /<title[^>]*>([^<]{1,120})<\/title>/i;
const HUMAN_VERIFY_TITLE_RE = /^(?:人机(?:身份)?验证|正在进行人机验证|安全(?:验证|校验|检查)|访问(?:安全)?验证|防刷验证|滑动验证|行为验证|human verification|verify you are human|bot verification|security verification)(?:\s*[-–—|·_].*)?$/i;

const STRIP_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'set-cookie',
]);

function lowerHeaderMap(hdrs) {
  const out = {};
  if (!hdrs || typeof hdrs !== 'object') return out;
  for (const [k, v] of Object.entries(hdrs)) {
    const key = String(k || '').trim().toLowerCase();
    if (!key || v === undefined || v === null) continue;
    out[key] = Array.isArray(v) ? v.join('; ') : String(v);
  }
  return out;
}

function sanitizeBridgeHeaders(hdrs) {
  const clean = {};
  const low = lowerHeaderMap(hdrs);
  for (const [k, v] of Object.entries(low)) {
    if (STRIP_RESPONSE_HEADERS.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

function isHtmlResponseHeaders(headers) {
  const ct = String((headers && headers['content-type']) || '').trim().toLowerCase();
  if (!ct) return true;
  return ct.includes('text/html') || ct.includes('application/xhtml');
}

function hasHumanVerifyTitle(headRaw) {
  const m = TITLE_TAG_RE.exec(String(headRaw || ''));
  if (!m) return false;
  const title = m[1].replace(/\s+/g, ' ').trim();
  return !!(title && HUMAN_VERIFY_TITLE_RE.test(title));
}

export function isCloudflareChallenge(res) {
  if (!res || typeof res !== 'object') return false;
  const status = Number(res.statusCode) || 0;
  if (status !== 200 && status !== 403 && status !== 503 && status !== 429) return false;

  const headers = lowerHeaderMap(res.headers);
  const cfMitigated = headers['cf-mitigated'] || '';
  if (status !== 200 && cfMitigated.toLowerCase().includes('challenge')) return true;

  let headRaw = '';
  if (Buffer.isBuffer(res.buffer) && res.buffer.length > 0) {
    headRaw = res.buffer.subarray(0, 8192).toString('utf8');
  } else if (typeof res.body === 'string' && res.body.length > 0) {
    headRaw = res.body.slice(0, 8192);
  }
  if (!headRaw) return false;

  if (isHtmlResponseHeaders(headers) && hasHumanVerifyTitle(headRaw)) {
    return true;
  }
  if (status === 200) return false;

  const head = headRaw.toLowerCase();
  const server = (headers.server || '').toLowerCase();
  const hasCfSignal = server.includes('cloudflare') || head.includes('cloudflare');
  if (!hasCfSignal) return false;

  for (const marker of CHALLENGE_BODY_MARKERS) {
    if (head.includes(marker)) return true;
  }
  return false;
}

export function createCloudflareChallengeError({
  url = '',
  sourceId = '',
  host = '',
  shieldCancelled = false,
  message = '',
} = {}) {
  let resolvedHost = normalizeHostname(host);
  if (!resolvedHost && url) {
    try { resolvedHost = normalizeHostname(new URL(String(url)).hostname); } catch { /* ignore */ }
  }
  const msg = message || (shieldCancelled
    ? `已取消 ${resolvedHost || '目标站'} 的人机验证，可稍后点击「过盾」重试`
    : `目标站 ${resolvedHost || '未知域名'} 开启了人机验证，请点击「过盾」在弹窗中完成验证`);
  const err = new Error(msg);
  err.code = 'CF_CHALLENGE';
  err.cfChallenge = true;
  err.shieldCancelled = !!shieldCancelled;
  err.challengeUrl = String(url || '');
  err.sourceId = String(sourceId || '');
  err.host = resolvedHost;
  return err;
}

function postLoopbackJson(endpointUrl, token, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(endpointUrl);
    } catch {
      reject(new Error('无效的 WebView2 桥接地址'));
      return;
    }

    const bodyText = JSON.stringify(payload);
    const bodyBuf = Buffer.from(bodyText, 'utf8');
    const req = http.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(bodyBuf.length),
        'x-bridge-token': token,
        connection: 'close',
      },
      agent: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = raw ? JSON.parse(raw) : {};
        } catch {
          reject(new Error(`WebView2 桥接返回非 JSON（HTTP ${res.statusCode}）`));
          return;
        }
        if ((res.statusCode || 0) >= 400 && !json.error) {
          reject(new Error(`WebView2 桥接请求失败（HTTP ${res.statusCode}）`));
          return;
        }
        resolve(json);
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('WebView2 桥接调用超时'));
    });
    req.on('error', (err) => reject(err));
    req.write(bodyBuf);
    req.end();
  });
}

export function createWebViewBridge({
  url = '',
  token = '',
  log = null,
  requestImpl = null,
} = {}) {
  const bridgeUrl = String(url || '').trim();
  const bridgeToken = String(token || '').trim();
  const shieldedHosts = new Map();

  function isAvailable() {
    return typeof requestImpl === 'function' || (!!bridgeUrl && !!bridgeToken);
  }

  function extractHost(urlOrHost) {
    const raw = String(urlOrHost || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) {
      try { return normalizeHostname(new URL(raw).hostname); } catch { return ''; }
    }
    return normalizeHostname(raw);
  }

  function isHostShielded(urlOrHost) {
    const h = extractHost(urlOrHost);
    return !!(h && shieldedHosts.has(h));
  }

  function markHostShielded(urlOrHost, sourceId = '') {
    const h = extractHost(urlOrHost);
    if (!h) return;
    shieldedHosts.set(h, {
      host: h,
      sourceId: String(sourceId || ''),
      updatedAt: Date.now(),
    });
  }

  function clearHostShielded(urlOrHost) {
    const h = extractHost(urlOrHost);
    if (h) shieldedHosts.delete(h);
  }

  function listShieldedHosts() {
    return Array.from(shieldedHosts.values());
  }

  async function fetchViaBridge({
    url: targetUrl,
    method = 'GET',
    headers = {},
    body = null,
    allowedHosts = [],
    sourceId = '',
    sourceName = '',
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    interactive = true,
    forceInteractive = false,
    directShield = false,
  } = {}) {
    if (!isAvailable()) {
      throw new Error('桌面端 WebView2 过盾服务未就绪');
    }
    const parsed = assertUrlAllowed(targetUrl, allowedHosts, sourceId, log);
    const effectiveTimeout = normalizeHttpTimeoutMs(timeoutMs, DEFAULT_HTTP_TIMEOUT_MS);
    let bodyBase64 = '';
    if (body !== undefined && body !== null && body !== '') {
      bodyBase64 = Buffer.isBuffer(body)
        ? body.toString('base64')
        : Buffer.from(String(body), 'utf8').toString('base64');
    }

    const payload = {
      url: parsed.toString(),
      method: String(method || 'GET').toUpperCase(),
      headers: lowerHeaderMap(headers),
      bodyBase64,
      allowedHosts: Array.isArray(allowedHosts) ? allowedHosts : [],
      sourceId: String(sourceId || ''),
      sourceName: String(sourceName || ''),
      timeoutMs: effectiveTimeout,
      interactive: !!interactive,
      forceInteractive: !!forceInteractive,
      directShield: !!directShield,
    };

    const socketTimeoutMs = (interactive || forceInteractive)
      ? Math.max(effectiveTimeout + 15000, 130000)
      : Math.max(effectiveTimeout + 10000, 30000);

    const data = typeof requestImpl === 'function'
      ? await requestImpl(payload)
      : await postLoopbackJson(bridgeUrl, bridgeToken, payload, socketTimeoutMs);

    if (data && data.blockedHost) {
      throw createHostBlockedError(data.blockedHost, sourceId, data.error || `域名 ${data.blockedHost} 不在白名单 allowedHosts 内`);
    }

    const statusCode = Number(data && data.statusCode) || 0;
    const finalUrl = String((data && data.url) || parsed.toString());
    const cleanHeaders = sanitizeBridgeHeaders(data && data.headers);
    const buf = data && data.bodyBase64
      ? Buffer.from(String(data.bodyBase64), 'base64')
      : Buffer.alloc(0);
    const cfChallenge = !!(data && data.cfChallenge) || isCloudflareChallenge({
      statusCode,
      headers: cleanHeaders,
      buffer: buf,
    });

    if (cfChallenge) {
      clearHostShielded(finalUrl);
      clearHostShielded(parsed.hostname);
    } else if (statusCode >= 200 && statusCode < 400) {
      markHostShielded(finalUrl, sourceId);
      markHostShielded(parsed.hostname, sourceId);
    }

    const text = decodeHttpBuffer(buf, cleanHeaders['content-type']);
    return {
      url: finalUrl,
      statusCode,
      headers: cleanHeaders,
      buffer: buf,
      body: text,
      cfChallenge,
      shieldCancelled: !!(data && data.shieldCancelled),
      viaWebView: true,
      error: (data && data.error) || '',
    };
  }

  async function fetchWithShield({
    url: targetUrl,
    method = 'GET',
    headers = {},
    body = null,
    allowedHosts = [],
    sourceId = '',
    sourceName = '',
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    interactive = true,
    forceInteractive = false,
    lookup = null,
    transport = null,
    fetchAllowedFn = fetchAllowed,
  } = {}) {
    if (forceInteractive) {
      return fetchViaBridge({
        url: targetUrl,
        method,
        headers,
        body,
        allowedHosts,
        sourceId,
        sourceName,
        timeoutMs,
        interactive: true,
        forceInteractive: true,
        directShield: true,
      });
    }

    if (isAvailable() && isHostShielded(targetUrl)) {
      return fetchViaBridge({
        url: targetUrl,
        method,
        headers,
        body,
        allowedHosts,
        sourceId,
        sourceName,
        timeoutMs,
        interactive,
        forceInteractive: false,
        directShield: false,
      });
    }

    const res = await fetchAllowedFn({
      url: targetUrl,
      method,
      headers,
      body,
      allowedHosts,
      sourceId,
      log,
      lookup,
      transport,
      timeoutMs,
    });

    if (!isCloudflareChallenge(res)) {
      return { ...res, cfChallenge: false, viaWebView: false };
    }

    if (!isAvailable()) {
      return { ...res, cfChallenge: true, viaWebView: false };
    }

    if (typeof log === 'function') {
      log(`webview-fetch: hit human verification challenge on ${extractHost(targetUrl)}, switching to WebView2 bridge`);
    }

    const alreadyShielded = isHostShielded(targetUrl);
    return fetchViaBridge({
      url: targetUrl,
      method,
      headers,
      body,
      allowedHosts,
      sourceId,
      sourceName,
      timeoutMs,
      interactive,
      forceInteractive: false,
      directShield: !alreadyShielded,
    });
  }

  return {
    isAvailable,
    isHostShielded,
    markHostShielded,
    clearHostShielded,
    listShieldedHosts,
    fetchViaBridge,
    fetchWithShield,
  };
}
