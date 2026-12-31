/* Audio fallback: when Media Foundation refuses a file, ffmpeg turns it into something it can play.
 *
 * The one format that actually bit us is Ogg Vorbis (`MediaPlayer` fails on it, Chromium is muted,
 * so the desktop would simply be silent). Converting to plain 16-bit WAV also gives us a file we
 * can serve with real Range support, which is what seeking in the player needs.
 *
 * The conversion is cached: one WAV per source under <exe>\data\cache\audio (the kernel passes --cache;
 * a standalone run falls back to %LOCALAPPDATA%\penguin-wall\cache\audio).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { parseRange } from './proxy.mjs';
import { downloadAudioToTemp, isRemoteUrl } from './audio-fetch.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
         + '(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';
const TranscodeTimeoutMs = 240000;

export function createFallback({ cacheDir, audioTool = null, ffmpeg = null, log = () => {}, loopback = null }) {
  if (audioTool && !fs.existsSync(audioTool)) audioTool = null;
  if (ffmpeg && !fs.existsSync(ffmpeg)) ffmpeg = null;
  const inflight = new Map();

  /**
   * GET/HEAD /fallback?u=<url or local path>[&ref=<referer>]
   * Answers with the converted WAV, Range included, as soon as it exists.
   */
  return async function handle(req, res, url) {
    const source = url.searchParams.get('u');
    if (!source) return fail(res, 400, 'missing u=');
    if (!audioTool && !ffmpeg) return fail(res, 501, 'audio decoder not found (loom-audio.exe / ffmpeg missing)');

    const referer = url.searchParams.get('ref') || null;
    const output = path.join(cacheDir, key(source, referer) + '.wav');

    try { fs.mkdirSync(cacheDir, { recursive: true }); }
    catch (error) { return fail(res, 500, 'cannot create ' + cacheDir); }

    if (!fs.existsSync(output)) {
      let work = inflight.get(output);
      if (!work) {
        const rawWork = transcode({ source, referer, output, audioTool, ffmpeg, log, loopback });
        work = rawWork.finally(() => inflight.delete(output));
        work.catch(() => {});
        inflight.set(output, work);
      }
      try { await work; }
      catch (error) {
        log('fallback: ' + source + ' failed: ' + ((error && error.message) || error));
        const upstreamStatus = (error && Number(error.upstreamStatus)) || 0;
        return fail(res, 502, 'transcode failed: ' + ((error && error.message) || error), upstreamStatus);
      }
    }

    serve(req, res, output);
  };
}

function runSpawnTool(exe, args, label, temporary, output) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      reject(new Error(label + ' timed out after ' + TranscodeTimeoutMs / 1000 + 's'));
    }, TranscodeTimeoutMs);

    child.stderr.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      try { fs.rmSync(temporary, { force: true }); } catch { /* fine */ }
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        try { fs.rmSync(temporary, { force: true }); } catch { /* fine */ }
        reject(new Error(label + ' exit ' + code + (stderr ? ': ' + stderr.trim().split(/\r?\n/).pop() : '')));
        return;
      }
      try {
        fs.renameSync(temporary, output);   // only a complete WAV is ever visible
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function transcodeWithAudioTool({ source, referer, output, audioTool, log, loopback }) {
  const temporary = output + '.' + process.pid + '.part';
  let inputPath = source;
  let tempIn = null;
  if (isRemoteUrl(source)) {
    log('fallback: transcode ' + source + ' via loom-audio (loopback fetch)');
    try {
      tempIn = await downloadAudioToTemp({
        url: source,
        referer,
        loopback,
        timeoutMs: TranscodeTimeoutMs,
        maxBytes: 128 * 1024 * 1024,
        truncateOnCap: false,
        prefix: 'loom-audio-fb-',
      });
    } catch (err) {
      throw markUpstreamIfApplicable(err);
    }
    inputPath = tempIn;
  } else {
    log('fallback: transcode ' + source + ' via loom-audio');
  }

  try {
    await runSpawnTool(
      audioTool,
      ['wav', '--input', inputPath, '--output', temporary, '--rate', '44100', '--channels', '2'],
      'loom-audio',
      temporary,
      output
    );
  } finally {
    if (tempIn) {
      try { fs.rmSync(tempIn, { force: true }); } catch { /* fine */ }
    }
  }
}

function transcodeWithFfmpeg({ source, referer, output, ffmpeg, log, loopback }) {
  const temporary = output + '.' + process.pid + '.part';
  const args = ['-y', '-hide_banner', '-v', 'error'];
  if (referer) args.push('-headers', 'Referer: ' + referer + '\r\n');
  args.push('-user_agent', UA);

  // ffmpeg brings its own resolver, so a host our DNS layer had to fix would fail right here.
  // Hand it the loopback proxy instead: ffmpeg only talks to 127.0.0.1, and we fetch upstream
  // exactly the way the player does (Range, UA, DoH when the local resolver black-holes).
  const base = loopback ? loopback() : null;
  const remote = isRemoteUrl(source);
  if (base && remote) {
    args.push('-i', base + 'u=' + encodeURIComponent(source)
                 + (referer ? '&ref=' + encodeURIComponent(referer) : ''));
  } else {
    args.push('-i', source);
  }
  // 44.1 kHz stereo is what every sound card plays; the WAV is temporary by nature.
  args.push('-vn', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', '-f', 'wav', temporary);

  log('fallback: transcode ' + source + (base && remote ? ' (via loopback proxy)' : ''));
  return runSpawnTool(ffmpeg, args, 'ffmpeg', temporary, output);
}

async function transcode({ source, referer, output, audioTool, ffmpeg, log, loopback }) {
  if (audioTool) {
    try {
      await transcodeWithAudioTool({ source, referer, output, audioTool, log, loopback });
      return;
    } catch (err) {
      if (err && err.upstreamError) throw err;
      if (!ffmpeg) throw err;
      log('fallback: loom-audio failed (' + ((err && err.message) || err) + '), falling back to ffmpeg');
    }
  }
  await transcodeWithFfmpeg({ source, referer, output, ffmpeg, log, loopback });
}

function markUpstreamIfApplicable(err) {
  if (!err || typeof err !== 'object') return err;
  const msg = String(err.message || '');
  const httpMatch = /upstream HTTP (\d{3})/i.exec(msg);
  if (httpMatch) {
    err.upstreamError = true;
    err.upstreamStatus = Number(httpMatch[1]);
    return err;
  }
  const netCodes = new Set(['ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN']);
  if ((err.code && netCodes.has(String(err.code))) || /timed out|timeout|socket hang up|network/i.test(msg)) {
    err.upstreamError = true;
    err.upstreamStatus = Number(err.upstreamStatus) || 0;
  }
  return err;
}

function serve(req, res, file) {
  let stat;
  try { stat = fs.statSync(file); }
  catch { return fail(res, 404, 'not converted'); }

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'content-range, content-length, accept-ranges');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'audio/wav');

  const range = parseRange(req.headers.range, stat.size);
  if (!range) {
    res.setHeader('Content-Length', String(stat.size));
    res.writeHead(200);
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file).pipe(res);
  }

  const start = range.start;
  const end = range.end === null ? stat.size - 1 : Math.min(range.end, stat.size - 1);
  if (start >= stat.size || end < start) {
    res.setHeader('Content-Range', 'bytes */' + stat.size);
    res.writeHead(416);
    return res.end();
  }
  res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + stat.size);
  res.setHeader('Content-Length', String(end - start + 1));
  res.writeHead(206);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file, { start, end }).pipe(res);
}

function key(source, referer) {
  return crypto.createHash('sha1').update(source + '|' + (referer || '')).digest('hex').slice(0, 20);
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
