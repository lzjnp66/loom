/* Shared remote-audio fetcher for loom-audio.exe (avoids HTTP/TLS dependencies in Rust). */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';

export function isRemoteUrl(value) {
  return /^https?:\/\//i.test(String(value || ''));
}

export function extFromUrl(raw) {
  try {
    const pathname = new URL(raw).pathname || '';
    const ext = path.extname(pathname).toLowerCase();
    if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  } catch { /* ignore */ }
  return '.audio';
}

/**
 * Downloads a remote audio URL (preferring the sidecar's loopback /proxy so DoH / Referer / UA
 * work identically to ffmpeg) to a unique file under os.tmpdir(). Caller must remove the file.
 */
export function downloadAudioToTemp({
  url,
  referer = null,
  loopback = null,
  timeoutMs = 90000,
  maxBytes = 32 * 1024 * 1024,
  truncateOnCap = false,
  registerAbort = null,
  prefix = 'loom-audio-',
}) {
  return new Promise((resolve, reject) => {
    const base = typeof loopback === 'function' ? loopback() : null;
    const targetUrl = base
      ? base + 'u=' + encodeURIComponent(url) + (referer ? '&ref=' + encodeURIComponent(referer) : '')
      : url;

    const tmpName = prefix + process.pid + '-' + crypto.randomBytes(6).toString('hex') + extFromUrl(url);
    const tmpPath = path.join(os.tmpdir(), tmpName);

    let settled = false;
    let req = null;
    let res = null;
    let stream = null;
    let bytes = 0;

    const timer = setTimeout(() => {
      abortWith(new Error('audio download timed out after ' + Math.round(timeoutMs / 1000) + 's'));
    }, timeoutMs);

    function cleanupFile() {
      try { if (stream) stream.destroy(); } catch { /* ignore */ }
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    }

    function abortWith(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (res) res.destroy(); } catch { /* ignore */ }
      try { if (req) req.destroy(); } catch { /* ignore */ }
      cleanupFile();
      reject(err);
    }

    function finishOk() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (res) res.destroy(); } catch { /* ignore */ }
      try { if (req) req.destroy(); } catch { /* ignore */ }
      resolve(tmpPath);
    }

    if (typeof registerAbort === 'function') {
      registerAbort(() => abortWith(new Error('cancelled')));
    }

    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      clearTimeout(timer);
      reject(err);
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const headers = { 'User-Agent': DEFAULT_UA };
    if (!base && referer) headers.Referer = referer;

    req = client.request(parsed, { method: 'GET', headers }, (incoming) => {
      res = incoming;
      const code = incoming.statusCode || 0;
      if (code >= 400) {
        abortWith(new Error('upstream HTTP ' + code));
        return;
      }

      stream = fs.createWriteStream(tmpPath);
      stream.on('error', (err) => abortWith(err));

      incoming.on('data', (chunk) => {
        if (settled) return;
        bytes += chunk.length;
        if (maxBytes > 0 && bytes > maxBytes) {
          if (truncateOnCap) {
            const keep = chunk.length - (bytes - maxBytes);
            if (keep > 0) stream.write(chunk.subarray(0, keep));
            stream.end(() => finishOk());
          } else {
            abortWith(new Error('audio exceeds ' + Math.round(maxBytes / 1048576) + ' MB limit'));
          }
          return;
        }
        if (!stream.write(chunk)) {
          incoming.pause();
          stream.once('drain', () => {
            if (!settled) incoming.resume();
          });
        }
      });

      incoming.on('end', () => {
        if (settled) return;
        stream.end(() => finishOk());
      });

      incoming.on('error', (err) => abortWith(err));
    });

    req.on('error', (err) => abortWith(err));
    req.end();
  });
}
