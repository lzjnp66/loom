/* 阅读边车代理（§3.6 R2）：漫画图片防盗链白名单代理、本地 PDF Range 流服务、自定义 HTTP TTS 代理。
 *
 * 严格约束：
 *   - 漫画图床入口 URL 与每一跳 302 重定向均过所属书源 allowedHosts；响应强制 Cache-Control: no-store（严禁缓存漫画大图）；
 *   - 本地 PDF 仅接受已导入书架的 bookId，严禁任意文件路径访问，校验 .pdf 扩展名与 %PDF- 魔数，完整支持 200 / 206 Range；
 *   - HTTP TTS 仅在配置了有效 reader_tts_http 时发起请求，入口与重定向严格锁定模板自身主机，零隐式外连。
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { assertUrlAllowed, normalizeHttpTimeoutMs, requestWithProxy } from './rule-engine.mjs';
import { isCloudflareChallenge } from './webview-fetch.mjs';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 4;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_TTS_BYTES = 16 * 1024 * 1024;
const MAX_TTS_TEXT_LEN = 4000;
const REQUEST_TIMEOUT_MS = 15000;

export function extractHttpTtsAllowedHosts(template) {
  const raw = String(template || '').trim();
  if (!raw) return [];
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return [];
    const host = String(u.hostname || '').trim().toLowerCase();
    return host ? [host] : [];
  } catch {
    return [];
  }
}

export function renderTtsHttpUrl(template, { text = '', rate = 0, voice = '' } = {}) {
  const raw = String(template || '').trim();
  const safeText = String(text || '');
  const safeRate = Number.isFinite(Number(rate)) ? String(Math.round(Number(rate))) : '0';
  const safeVoice = String(voice || '');

  const hasTextPlaceholder = /\{\{\s*text\s*\}\}/i.test(raw);
  let rendered = raw
    .replace(/\{\{\s*text\s*\}\}/gi, encodeURIComponent(safeText))
    .replace(/\{\{\s*rate\s*\}\}/gi, encodeURIComponent(safeRate))
    .replace(/\{\{\s*voice\s*\}\}/gi, encodeURIComponent(safeVoice));

  if (!hasTextPlaceholder) {
    const sep = rendered.includes('?') ? (rendered.endsWith('?') || rendered.endsWith('&') ? '' : '&') : '?';
    rendered += sep + 'text=' + encodeURIComponent(safeText);
  }
  return rendered;
}

export function createReaderProxy({
  getSource,
  getBookShelf,
  getTtsHttpTemplate,
  log = null,
  lookup = null,
  transport = null,
  webviewBridge = null,
} = {}) {
  async function handleImageProxy(req, res, url) {
    const sourceId = url.searchParams.get('sourceId') || '';
    const targetRaw = url.searchParams.get('url') || '';
    if (!sourceId || !targetRaw) {
      return sendJson(res, 400, { ok: false, error: '缺少 sourceId 或 url 参数' });
    }

    let sourceEntry;
    try {
      sourceEntry = typeof getSource === 'function' ? getSource(sourceId) : null;
    } catch (err) {
      if (err && err.code === 'SOURCE_NOT_FOUND') {
        return sendJson(res, 404, { ok: false, error: err.message });
      }
      return sendJson(res, 400, { ok: false, error: String((err && err.message) || err) });
    }
    const source = sourceEntry && sourceEntry.source ? sourceEntry.source : sourceEntry;
    if (!source) {
      return sendJson(res, 404, { ok: false, error: '找不到书源：' + sourceId });
    }

    let targetUrl;
    try {
      targetUrl = assertUrlAllowed(targetRaw, source.allowedHosts, source.id, log);
    } catch (err) {
      return sendBlockedOrError(res, err);
    }

    const reqHeaders = Object.assign(
      {
        'user-agent': DEFAULT_UA,
        accept: 'image/*,*/*;q=0.8',
        'accept-encoding': 'identity',
      },
      sanitizeHeaders(source.headers)
    );
    const method = req && req.method === 'HEAD' ? 'HEAD' : 'GET';

    try {
      let upstream;
      const canBridge = !!(webviewBridge && typeof webviewBridge.isAvailable === 'function' && webviewBridge.isAvailable());
      if (!transport && canBridge && webviewBridge.isHostShielded(targetUrl.toString())) {
        const bv = await webviewBridge.fetchViaBridge({
          url: targetUrl.toString(),
          method,
          headers: reqHeaders,
          allowedHosts: source.allowedHosts,
          sourceId: source.id,
          sourceName: source.name,
          timeoutMs: source.timeoutMs || REQUEST_TIMEOUT_MS,
          interactive: false,
          directShield: false,
        });
        upstream = { url: bv.url, status: bv.statusCode, headers: bv.headers, body: bv.buffer };
      } else {
        upstream = await fetchBinaryWithRedirects(targetUrl, {
          method,
          headers: reqHeaders,
          allowedHosts: source.allowedHosts,
          sourceId: source.id,
          maxBytes: MAX_IMAGE_BYTES,
          timeoutMs: source.timeoutMs || REQUEST_TIMEOUT_MS,
          log,
          lookup,
          transport,
        });
        if (canBridge && isCloudflareChallenge({ statusCode: upstream.status, headers: upstream.headers, buffer: upstream.body })) {
          const bv = await webviewBridge.fetchViaBridge({
            url: targetUrl.toString(),
            method,
            headers: reqHeaders,
            allowedHosts: source.allowedHosts,
            sourceId: source.id,
            sourceName: source.name,
            timeoutMs: source.timeoutMs || REQUEST_TIMEOUT_MS,
            interactive: true,
            directShield: true,
          });
          upstream = { url: bv.url, status: bv.statusCode, headers: bv.headers, body: bv.buffer };
        }
      }

      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', upstream.headers['content-type'] || 'application/octet-stream');
      if (method !== 'HEAD') {
        res.setHeader('Content-Length', String(upstream.body.length));
      } else if (upstream.headers['content-length']) {
        res.setHeader('Content-Length', upstream.headers['content-length']);
      }
      res.writeHead(upstream.status);
      res.end(method === 'HEAD' ? undefined : upstream.body);
    } catch (err) {
      return sendBlockedOrError(res, err);
    }
  }

  async function handleLocalPdf(req, res, url) {
    const bookId = url.searchParams.get('bookId') || '';
    if (!bookId) {
      return sendJson(res, 400, { ok: false, error: '缺少 bookId 参数' });
    }
    const book = typeof getBookShelf === 'function' ? getBookShelf(bookId) : null;
    if (!book || book.kind !== 'local' || book.format !== 'pdf' || !book.localPath) {
      return sendJson(res, 404, { ok: false, error: '找不到对应的本地 PDF 书籍' });
    }

    const fullPath = path.resolve(String(book.localPath));
    if (path.extname(fullPath).toLowerCase() !== '.pdf' || !fs.existsSync(fullPath)) {
      return sendJson(res, 404, { ok: false, error: '本地 PDF 文件不存在或扩展名无效' });
    }

    let stat;
    try {
      stat = fs.statSync(fullPath);
      if (!stat.isFile()) return sendJson(res, 404, { ok: false, error: '目标路径不是文件' });
      const head = readMagicBytes(fullPath, 1024);
      if (!head.toString('latin1').includes('%PDF-')) {
        return sendJson(res, 400, { ok: false, error: '不是有效的 PDF 文件（缺少 %PDF- 文件头）' });
      }
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
    }

    const size = stat.size;
    const method = req && req.method === 'HEAD' ? 'HEAD' : 'GET';
    const rangeHeader = req && req.headers ? String(req.headers.range || '') : '';

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'content-range, content-length, accept-ranges');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'no-store');

    if (rangeHeader) {
      const parsedRange = parseByteRange(rangeHeader, size);
      if (!parsedRange) {
        res.setHeader('Content-Range', `bytes */${size}`);
        res.writeHead(416);
        res.end();
        return;
      }
      const { start, end } = parsedRange;
      const chunkSize = end - start + 1;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      res.setHeader('Content-Length', String(chunkSize));
      res.writeHead(206);
      if (method === 'HEAD') {
        res.end();
        return;
      }
      await pipeFileRange(res, fullPath, { start, end });
      return;
    }

    res.setHeader('Content-Length', String(size));
    res.writeHead(200);
    if (method === 'HEAD') {
      res.end();
      return;
    }
    if (size === 0) {
      res.end();
      return;
    }
    await pipeFileRange(res, fullPath, null);
  }

  async function handleTtsSpeak(req, res, body) {
    const template = typeof getTtsHttpTemplate === 'function' ? String(getTtsHttpTemplate() || '').trim() : '';
    if (!template) {
      return sendJson(res, 400, {
        ok: false,
        ttsDisabled: true,
        error: '未配置自定义 HTTP TTS 接口（reader_tts_http 为空，零隐式外连）',
      });
    }

    const allowedHosts = extractHttpTtsAllowedHosts(template);
    if (!allowedHosts.length) {
      return sendJson(res, 400, { ok: false, error: '自定义 HTTP TTS 接口地址无效（仅支持 http/https）' });
    }

    const rawText = String((body && body.text) || '').trim();
    if (!rawText) {
      return sendJson(res, 400, { ok: false, error: '缺少朗读文本 text' });
    }
    const text = rawText.slice(0, MAX_TTS_TEXT_LEN);
    const renderedUrl = renderTtsHttpUrl(template, {
      text,
      rate: body && body.rate !== undefined ? body.rate : 0,
      voice: body && body.voice ? body.voice : '',
    });

    let targetUrl;
    try {
      targetUrl = assertUrlAllowed(renderedUrl, allowedHosts, 'reader-tts-http', log);
    } catch (err) {
      return sendBlockedOrError(res, err);
    }

    try {
      const upstream = await fetchBinaryWithRedirects(targetUrl, {
        method: 'GET',
        headers: {
          'user-agent': DEFAULT_UA,
          accept: 'audio/*,*/*;q=0.8',
          'accept-encoding': 'identity',
        },
        allowedHosts,
        sourceId: 'reader-tts-http',
        maxBytes: MAX_TTS_BYTES,
        log,
        lookup,
        transport,
      });

      if (upstream.status >= 400) {
        return sendJson(res, 502, {
          ok: false,
          error: `HTTP TTS 上游返回 HTTP ${upstream.status}`,
        });
      }

      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', upstream.headers['content-type'] || 'audio/mpeg');
      res.setHeader('Content-Length', String(upstream.body.length));
      res.writeHead(200);
      res.end(upstream.body);
    } catch (err) {
      return sendBlockedOrError(res, err);
    }
  }

  return {
    handleImageProxy,
    handleLocalPdf,
    handleTtsSpeak,
  };
}

async function fetchBinaryWithRedirects(initialUrl, {
  method = 'GET',
  headers = {},
  allowedHosts = [],
  sourceId = '',
  maxBytes = MAX_IMAGE_BYTES,
  timeoutMs = REQUEST_TIMEOUT_MS,
  log = null,
  lookup = null,
  transport = null,
}) {
  let current = initialUrl;
  let redirects = MAX_REDIRECTS;
  const effectiveTimeout = normalizeHttpTimeoutMs(timeoutMs, REQUEST_TIMEOUT_MS);

  if (transport) {
    while (true) {
      const resp = await transport(current.toString(), { method, headers, timeoutMs: effectiveTimeout, lookup });
      const status = Number(resp && resp.statusCode) || 200;
      const hdrs = lowerCaseHeaders(resp && resp.headers);
      if (status >= 300 && status < 400 && hdrs.location) {
        if (redirects <= 0) throw new Error('重定向次数过多');
        redirects--;
        current = assertUrlAllowed(new URL(hdrs.location, current), allowedHosts, sourceId, log);
        continue;
      }
      const rawBody = resp ? resp.body : undefined;
      const body = method === 'HEAD'
        ? Buffer.alloc(0)
        : (Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody == null ? '' : String(rawBody), 'utf8'));
      if (body.length > maxBytes) {
        throw new Error(`响应体超出限制（>${maxBytes} 字节）`);
      }
      return { url: current.toString(), status, headers: hdrs, body };
    }
  }

  return openBinaryNodeHttp(current, { method, headers, allowedHosts, sourceId, maxBytes, timeoutMs: effectiveTimeout, log, lookup, redirects });
}

async function openBinaryNodeHttp(urlObj, { method, headers, allowedHosts, sourceId, maxBytes, timeoutMs = REQUEST_TIMEOUT_MS, log, lookup, redirects }) {
  const res = await requestWithProxy(urlObj, {
    method,
    headers,
    timeoutMs,
    lookup,
    maxBytes,
  });
  const status = res.statusCode || 200;
  const resHeaders = lowerCaseHeaders(res.headers || {});
  if (status >= 300 && status < 400 && resHeaders.location) {
    if (redirects <= 0) {
      throw new Error('重定向次数过多');
    }
    const nextUrl = assertUrlAllowed(new URL(resHeaders.location, urlObj), allowedHosts, sourceId, log);
    return openBinaryNodeHttp(nextUrl, {
      method, headers, allowedHosts, sourceId, maxBytes, timeoutMs, log, lookup, redirects: redirects - 1,
    });
  }
  return {
    url: urlObj.toString(),
    status,
    headers: resHeaders,
    body: Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body || ''),
  };
}

function readMagicBytes(filePath, count) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(count);
    const n = fs.readSync(fd, buf, 0, count, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function parseByteRange(header, totalSize) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim());
  if (!m || totalSize <= 0) return null;
  const rawStart = m[1];
  const rawEnd = m[2];
  if (!rawStart && !rawEnd) return null;
  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) {
    return null;
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

function pipeFileRange(res, filePath, range) {
  return new Promise((resolve, reject) => {
    const opts = range ? { start: range.start, end: range.end } : {};
    const stream = fs.createReadStream(filePath, opts);
    stream.on('error', (err) => {
      try { if (!res.writableEnded) res.destroy(err); } catch { /* ignore */ }
      reject(err);
    });
    res.on('close', () => { try { stream.destroy(); } catch { /* ignore */ } resolve(); });
    res.on('finish', resolve);
    stream.pipe(res);
  });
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

function sendBlockedOrError(res, err) {
  if (err && err.code === 'HOST_BLOCKED') {
    return sendJson(res, 403, {
      ok: false,
      error: err.message,
      blockedHost: err.blockedHost || '',
      sourceId: err.sourceId || '',
    });
  }
  return sendJson(res, 502, { ok: false, error: String((err && err.message) || err) });
}

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
  });
  res.end(text);
}
