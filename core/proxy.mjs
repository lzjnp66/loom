/* Stream proxy: the one address MediaPlayer is allowed to know about.
 *
 * Why it exists at all: Media Foundation opens a URL with `Range: bytes=0-` and expects 206, and
 * most music CDNs refuse to serve without their own Referer/User-Agent. So every remote track is
 * fetched here instead - Range and redirects pass through, UA/Referer are supplied, and when the
 * upstream ignores Range we slice the stream ourselves and still answer 206, because that is what
 * keeps seeking working.
 */

import { DEFAULT_UA, openStreamTransport } from './net-transport.mjs';

const FORWARDED = ['content-type', 'content-length', 'content-range', 'accept-ranges',
                   'last-modified', 'etag', 'cache-control', 'expires', 'content-encoding'];
const maxRedirects = 4;
const upstreamTimeoutMs = 8000;
const idleTimeoutMs = 20000;

function inferDefaultReferer(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return null;
  if (host === 'music.126.net' || host.endsWith('.music.126.net')
    || host === 'music.163.com' || host.endsWith('.music.163.com')) {
    return 'https://music.163.com/';
  }
  if (host === 'qqmusic.qq.com' || host.endsWith('.qqmusic.qq.com')
    || host === 'y.qq.com' || host.endsWith('.y.qq.com')
    || host === 'qpic.cn' || host.endsWith('.qpic.cn')) {
    return 'https://y.qq.com/';
  }
  if (host === 'kuwo.cn' || host.endsWith('.kuwo.cn')) return 'https://www.kuwo.cn/';
  if (host === 'kugou.com' || host.endsWith('.kugou.com')) return 'https://www.kugou.com/';
  if (host === 'migu.cn' || host.endsWith('.migu.cn')) return 'https://music.migu.cn/';
  return null;
}

export function createProxy({ log = () => {}, lookup = null } = {}) {
  /**
   * GET/HEAD /proxy?u=<absolute url>[&ref=<referer>][&ua=<user agent>]
   * Returns whatever the upstream has, with Range semantics fixed up.
   */
  return async function handle(req, res, url) {
    const target = url.searchParams.get('u');
    if (!target) return fail(res, 400, 'missing u=');

    let upstreamUrl;
    try {
      upstreamUrl = new URL(target);
    } catch {
      return fail(res, 400, 'u= is not an absolute url');
    }
    if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
      return fail(res, 400, 'only http(s) may be proxied');
    }

    const range = req.headers.range || null;
    const referer = url.searchParams.get('ref') || inferDefaultReferer(upstreamUrl.hostname);
    const userAgent = url.searchParams.get('ua') || DEFAULT_UA;

    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.on('close', onClose);

    let upstream;
    try {
      const headers = {
        'user-agent': userAgent,
        accept: '*/*',
        'accept-encoding': 'identity',
      };
      if (range) headers.range = range;
      if (referer) headers.referer = referer;

      upstream = await openStreamTransport(upstreamUrl, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        timeoutMs: upstreamTimeoutMs,
        idleTimeoutMs,
        maxRedirects,
        lookup,
        signal: ac.signal,
        defaultAcceptEncoding: 'identity',
      });
    } catch (error) {
      res.removeListener('close', onClose);
      if (res.writableEnded || res.destroyed) return;
      const upstreamStatus = (error && Number(error.upstreamStatus)) || 0;
      log('proxy: ' + upstreamUrl.host + ' failed: ' + ((error && error.message) || error));
      return fail(res, 502, String((error && error.message) || error), upstreamStatus);
    }
    res.removeListener('close', onClose);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'content-range, content-length, accept-ranges');
    res.setHeader('Accept-Ranges', 'bytes');

    // The happy path: upstream honoured the Range and said so.
    if (upstream.statusCode === 206) {
      for (const name of FORWARDED) {
        const value = upstream.headers[name];
        if (value !== undefined) res.setHeader(name, value);
      }
      res.writeHead(206);
      if (req.method === 'HEAD') { upstream.stream.destroy(); res.end(); return; }
      relay(upstream, res);
      return;
    }

    if (upstream.statusCode !== 200) {
      upstream.stream.destroy();
      log('proxy: upstream ' + upstream.statusCode + ' for ' + upstreamUrl.host + upstreamUrl.pathname);
      return fail(res, 502, 'upstream ' + upstream.statusCode, upstream.statusCode);
    }

    for (const name of FORWARDED) {
      const value = upstream.headers[name];
      if (value !== undefined && name !== 'content-range') res.setHeader(name, value);
    }

    const total = Number(upstream.headers['content-length']);
    const wanted = parseRange(range, total);

    // Upstream ignored Range: answer it anyway, by skipping and truncating as we copy.
    if (wanted && Number.isFinite(total) && total > 0) {
      const end = wanted.end === null ? total - 1 : Math.min(wanted.end, total - 1);
      if (wanted.start >= total || end < wanted.start) {
        upstream.stream.destroy();
        res.setHeader('Content-Range', 'bytes */' + total);
        res.writeHead(416);
        res.end();
        return;
      }
      res.setHeader('Content-Range', 'bytes ' + wanted.start + '-' + end + '/' + total);
      res.setHeader('Content-Length', String(end - wanted.start + 1));
      res.writeHead(206);
      if (req.method === 'HEAD') { upstream.stream.destroy(); res.end(); return; }
      relay(upstream, res, wanted.start, end - wanted.start + 1);
      return;
    }

    if (req.method === 'HEAD') { upstream.stream.destroy(); res.writeHead(200); res.end(); return; }
    res.writeHead(200);
    relay(upstream, res);
  };
}

function isNonAudioContentType(contentType) {
  const ct = String(contentType || '').toLowerCase();
  return ct.includes('text/html')
    || ct.includes('application/json')
    || ct.includes('text/plain')
    || ct.includes('application/xml')
    || ct.includes('text/xml');
}

function isNonAudioSniff(chunk) {
  if (!Buffer.isBuffer(chunk) || chunk.length === 0) return false;
  const head = chunk.subarray(0, 256).toString('utf8').trimStart();
  if (!head) return false;
  return /^(?:<!doctype|<html|<xml|<\?xml|\{|\[)/i.test(head);
}

/**
 * Probes an audio URL via GET + Range: bytes=0-1023, reading status/headers and the first chunk,
 * then immediately destroying the stream. Always resolves a structured result object.
 */
export async function probeAudioUrl(targetUrl, {
  referer = null,
  userAgent = DEFAULT_UA,
  lookup = null,
  timeoutMs = 4000,
  signal = null,
} = {}) {
  if (signal && signal.aborted) {
    return { ok: false, statusCode: 0, reason: 'aborted', aborted: true, error: 'aborted' };
  }

  let parsed;
  try {
    parsed = new URL(String(targetUrl || ''));
  } catch {
    return { ok: false, statusCode: 0, reason: 'invalid_url', aborted: false, error: 'invalid url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, statusCode: 0, reason: 'invalid_protocol', aborted: false, error: 'only http(s) supported' };
  }

  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs) : 4000;
  const ac = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => ac.abort();
  if (signal) signal.addEventListener('abort', onCallerAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, effectiveTimeout);

  try {
    const headers = {
      'user-agent': userAgent || DEFAULT_UA,
      accept: '*/*',
      'accept-encoding': 'identity',
      range: 'bytes=0-1023',
    };
    if (referer) headers.referer = referer;

    const upstream = await openStreamTransport(parsed, {
      method: 'GET',
      headers,
      timeoutMs: effectiveTimeout,
      idleTimeoutMs: effectiveTimeout,
      maxRedirects,
      lookup,
      signal: ac.signal,
      defaultAcceptEncoding: 'identity',
    });

    const statusCode = upstream.statusCode || 0;
    const contentType = String(upstream.headers['content-type'] || '').trim();
    const rawLen = upstream.headers['content-length'];
    const contentLength = rawLen !== undefined && rawLen !== '' && Number.isFinite(Number(rawLen))
      ? Number(rawLen) : null;

    if (statusCode !== 200 && statusCode !== 206) {
      upstream.stream.destroy();
      return {
        ok: false,
        statusCode,
        reason: 'http_' + statusCode,
        contentType,
        aborted: false,
        error: 'HTTP ' + statusCode,
      };
    }

    if (isNonAudioContentType(contentType)) {
      upstream.stream.destroy();
      return {
        ok: false,
        statusCode,
        reason: 'invalid_content_type',
        contentType,
        aborted: false,
        error: '非音频响应类型: ' + contentType,
      };
    }

    if (contentLength === 0) {
      upstream.stream.destroy();
      return {
        ok: false,
        statusCode,
        reason: 'empty_body',
        contentType,
        aborted: false,
        error: '空音频响应',
      };
    }

    const firstChunk = await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        upstream.stream.removeListener('data', onData);
        upstream.stream.removeListener('end', onEnd);
        upstream.stream.removeListener('error', onError);
        upstream.stream.removeListener('close', onClose);
        fn(val);
      };
      const onData = (chunk) => {
        if (!chunk || chunk.length === 0) return;
        done(resolve, chunk);
        upstream.stream.destroy();
      };
      const onEnd = () => done(resolve, Buffer.alloc(0));
      const onError = (err) => done(reject, err);
      const onClose = () => done(resolve, Buffer.alloc(0));

      upstream.stream.on('data', onData);
      upstream.stream.on('end', onEnd);
      upstream.stream.on('error', onError);
      upstream.stream.on('close', onClose);
    });

    if (signal && signal.aborted) {
      return { ok: false, statusCode: 0, reason: 'aborted', aborted: true, error: 'aborted' };
    }
    if (timedOut) {
      return { ok: false, statusCode: 0, reason: 'timeout', aborted: false, error: 'probe timed out' };
    }
    if (!firstChunk || firstChunk.length === 0) {
      return {
        ok: false,
        statusCode,
        reason: 'empty_body',
        contentType,
        aborted: false,
        error: '空音频响应',
      };
    }
    if (isNonAudioSniff(firstChunk)) {
      return {
        ok: false,
        statusCode,
        reason: 'invalid_content_type',
        contentType,
        aborted: false,
        error: '响应内容为非音频数据',
      };
    }

    return {
      ok: true,
      statusCode,
      contentType,
      contentLength,
      finalUrl: upstream.url,
    };
  } catch (error) {
    const callerAborted = !!(signal && signal.aborted);
    if (callerAborted) {
      return { ok: false, statusCode: 0, reason: 'aborted', aborted: true, error: 'aborted' };
    }
    if (timedOut) {
      return { ok: false, statusCode: 0, reason: 'timeout', aborted: false, error: 'probe timed out' };
    }
    return {
      ok: false,
      statusCode: 0,
      reason: 'network_error',
      aborted: false,
      error: String((error && error.message) || error || 'network error'),
    };
  } finally {
    clearTimeout(timer);
    if (signal) {
      try { signal.removeEventListener('abort', onCallerAbort); } catch { /* ignore */ }
    }
  }
}

/** Copies the body, optionally skipping `skip` bytes and stopping after `take`. */
function relay(upstream, res, skip = 0, take = null) {
  let skipped = 0;
  let sent = 0;
  let stopped = false;

  const stop = () => {
    stopped = true;
    upstream.stream.destroy();
    try { res.end(); } catch { /* client already gone */ }
  };

  res.on('close', () => {
    if (!stopped) upstream.stream.destroy();
  });

  upstream.stream.on('data', (chunk) => {
    if (stopped) return;
    if (skipped < skip) {
      if (chunk.length <= skip - skipped) { skipped += chunk.length; return; }
      chunk = chunk.subarray(skip - skipped);
      skipped = skip;
    }
    if (take !== null) {
      const room = take - sent;
      if (room <= 0) { stop(); return; }
      if (chunk.length > room) chunk = chunk.subarray(0, room);
    }
    sent += chunk.length;
    const flushed = res.write(chunk);
    if (!flushed) {
      upstream.stream.pause();
      res.once('drain', () => { if (!stopped) upstream.stream.resume(); });
    }
    if (take !== null && sent >= take) stop();
  });
  upstream.stream.on('end', () => { if (!stopped) { stopped = true; res.end(); } });
  upstream.stream.on('error', () => { if (!stopped) { stopped = true; try { res.destroy(); } catch { /* fine */ } } });
}

/** `bytes=0-` / `bytes=1024-2047`; anything fancier (multi-range) is left to the upstream. */
export function parseRange(header, total) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const start = match[1] === '' ? null : Number(match[1]);
  const end = match[2] === '' ? null : Number(match[2]);
  if (start === null && end === null) return null;
  if (start === null) {
    // suffix range: last N bytes
    if (!Number.isFinite(total) || total <= 0) return null;
    return { start: Math.max(0, total - end), end: null };
  }
  return { start, end: end === null ? null : end };
}

function fail(res, status, message, upstreamStatus = 0) {
  const payload = upstreamStatus > 0
    ? { ok: false, error: message, upstreamStatus }
    : { ok: false, error: message };
  const body = JSON.stringify(payload);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
  };
  if (status === 502 && upstreamStatus > 0) {
    headers['X-Loom-Upstream-Status'] = String(upstreamStatus);
  }
  res.writeHead(status, headers);
  res.end(body);
}
