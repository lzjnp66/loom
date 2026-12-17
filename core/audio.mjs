/* M22 C1 · offline audio analysis for the audio-reactive clock.
 *
 * The page stays muted; this module decodes the *same bytes the player uses* (remote URLs go
 * through our own loopback /proxy, local files are read directly) with ffmpeg into 8 kHz mono
 * PCM, then computes per-clock-frame [8 band energies, energy envelope, beat flag] - 10 bytes
 * per frame - plus a track-level BPM estimate. Results are cached in core.db (audio_analysis),
 * keyed by track (source:id) with the file's sha256+mtime fingerprint for local files.
 *
 * Contract (docs/M25-plan.md §4.4, shape fixed - do not change):
 *   analyse({trackKey, url, durationMs, fps})   fps = the kernel's ClockHz at request time
 *   POST /v1/audio/analyse {trackKey,url,durationMs,fps,force?} -> {ok, status:'analyzing'|'ready'}
 *   GET  /v1/audio/analysis?track=source:id -> {ready,status,frames,fps,bands,version,data(base64)}
 * A cached row whose fps differs from the requested clock_hz is invalidated and re-analysed
 * (M25 raised the default 25 -> 30; old caches expire naturally, no migration).
 *
 * Degradation chain (v1 §5.7, every step logs): analysis ready -> beat only -> M21 word-timing
 * beat layer -> static. No ffmpeg is *not* an error: we only log 'audio: no ffmpeg, beat layer
 * only'. The kill switch is ini audio_reactive=0 or the sidecar flag --no-audio; when off this
 * module never analyses and never even creates its table.
 *
 * Band layout: v1 §5.3 said 60 Hz-16 kHz at 22050 Hz; upgrade-plan §2.4 (M22) settled on
 * 8 kHz mono, so the 8 log-spaced bands span 60 Hz-4 kHz (Nyquist). Bumping ANALYSIS_VERSION
 * invalidates every cached row if these parameters ever change.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { autoStyleForRow } from './autostyle.mjs';
import { downloadAudioToTemp, isRemoteUrl } from './audio-fetch.mjs';

export const ANALYSIS_VERSION = 1;
export const BAND_COUNT = 8;
export const SAMPLE_RATE = 8000;
export const FRAME_BYTES = BAND_COUNT + 2;      // [8 bands, energy, beat]
export const CLOCK_WHITELIST = [25, 30, 50, 60]; // same as Engine.NormalizeClockHz (M25)
const DEFAULT_FPS = 30;                          // M25 default clock_hz
const JOB_TIMEOUT_MS = 90000;                    // v1 §5.4: one job, 90 s cap, kill on track change
const BEAT_WINDOW_MS = 500;                      // v1 §5.4: low band > 1.35x the previous 0.5 s mean
const BEAT_RATIO = 1.35;
const BEAT_GAP_MS = 120;                         // ...and at least 120 ms since the last beat
const BEAT_FLOOR = 1e-5;                         // mean-square floor (~-50 dB rms): silence is not a beat
const DB_FLOOR = -60;                            // dB range mapped to 0..255

// v1 §5.3 schema + fps (already in v1) + the file fingerprint the M22 plan asks for
// (sha256+mtime) + bpm (§2.4 'BPM/beat'). Additive columns only; created lazily so that
// audio_reactive=0 / --no-audio never touch the user's database schema at all.
const DDL = `
create table if not exists audio_analysis (
  track_key   text primary key,      -- source:id
  duration_ms integer not null default 0,
  fps         integer not null,      -- clock_hz (25/30/50/60)
  bands       integer not null,      -- 8
  version     integer not null,      -- bump to invalidate every row
  frames      text not null,         -- base64: per frame [8 bands, energy, beat]
  created_at  integer not null,
  file_sha256 text not null default '',
  file_mtime  integer not null default 0,
  bpm         integer not null default 0
);`;

/** clock_hz whitelist, same rules as the kernel: anything else warns and falls back to 30. */
export function normalizeFps(fps) {
  const value = Math.round(Number(fps));
  return CLOCK_WHITELIST.includes(value) ? value : DEFAULT_FPS;
}

/** 8 log-spaced band edges from 60 Hz to Nyquist (4 kHz at the 8 kHz analysis rate). */
export function bandEdges() {
  const lo = 60;
  const hi = SAMPLE_RATE / 2;
  const ratio = Math.pow(hi / lo, 1 / BAND_COUNT);
  const edges = [];
  for (let i = 0; i <= BAND_COUNT; i++) edges.push(lo * Math.pow(ratio, i));
  return edges;
}

/** RBJ band-pass biquad (constant skirt gain), Q = centre / bandwidth. */
function bandpass(f0, bandwidth) {
  const w0 = 2 * Math.PI * f0 / SAMPLE_RATE;
  const alpha = Math.sin(w0) / 2 * (bandwidth / f0); // sin(w0)/(2Q), Q = f0/bandwidth
  const a0 = 1 + alpha;
  return {
    b0: alpha / a0, b1: 0, b2: -alpha / a0,
    a1: (-2 * Math.cos(w0)) / a0, a2: (1 - alpha) / a0,
    x1: 0, x2: 0, y1: 0, y2: 0,
  };
}

function dbToByte(rms) {
  const db = 20 * Math.log10(Math.max(rms, 1e-9));
  return Math.max(0, Math.min(255, Math.round((db - DB_FLOOR) * 255 / -DB_FLOOR)));
}

/**
 * Pure analysis: Int16 mono samples at SAMPLE_RATE -> {data: Buffer(frameCount*10), frameCount, bpm}.
 * Frame f covers samples [round(f*sr/fps), round((f+1)*sr/fps)); bands are biquad RMS -> dB -> 0..255,
 * energy is full-band RMS, beat follows the v1 §5.4 rule on band 0.
 */
export function analysePcm(samples, fps) {
  const rate = normalizeFps(fps);
  const samplesPerFrame = SAMPLE_RATE / rate;
  // multiply first: 240000 / (8000/30) lands on 899.9999... in floating point, *30/8000 is exact.
  const frameCount = Math.floor(samples.length * rate / SAMPLE_RATE);
  const edges = bandEdges();
  const filters = [];
  for (let b = 0; b < BAND_COUNT; b++) {
    const lo = edges[b];
    const hi = edges[b + 1];
    filters.push(bandpass(Math.sqrt(lo * hi), hi - lo));
  }

  const ends = new Array(frameCount);
  for (let f = 0; f < frameCount; f++) ends[f] = Math.round((f + 1) * samplesPerFrame);

  const data = Buffer.alloc(frameCount * FRAME_BYTES);
  const lowEnergy = new Float64Array(frameCount);
  const sums = new Float64Array(BAND_COUNT);
  let energySum = 0;
  let frame = 0;
  let frameStart = 0;

  for (let i = 0; i < samples.length && frame < frameCount; i++) {
    const x = samples[i] / 32768;
    energySum += x * x;
    for (let b = 0; b < BAND_COUNT; b++) {
      const q = filters[b];
      const y = q.b0 * x + q.b1 * q.x1 + q.b2 * q.x2 - q.a1 * q.y1 - q.a2 * q.y2;
      q.x2 = q.x1; q.x1 = x; q.y2 = q.y1; q.y1 = y;
      sums[b] += y * y;
    }
    if (i + 1 >= ends[frame]) {
      const count = ends[frame] - frameStart;
      const base = frame * FRAME_BYTES;
      for (let b = 0; b < BAND_COUNT; b++) data[base + b] = dbToByte(Math.sqrt(sums[b] / count));
      data[base + BAND_COUNT] = dbToByte(Math.sqrt(energySum / count));
      lowEnergy[frame] = sums[0] / count;
      sums.fill(0);
      energySum = 0;
      frameStart = ends[frame];
      frame++;
    }
  }

  // beat pass: band-0 mean square > 1.35x the previous 0.5 s mean, >=120 ms apart, above floor.
  const windowFrames = Math.max(1, Math.round(BEAT_WINDOW_MS / 1000 * rate));
  const beatTimes = [];
  let lastBeat = -Infinity;
  for (let f = 1; f < frameCount; f++) {
    const from = Math.max(0, f - windowFrames);
    let mean = 0;
    for (let j = from; j < f; j++) mean += lowEnergy[j];
    mean /= (f - from);
    const timeMs = f * 1000 / rate;
    if (lowEnergy[f] > BEAT_RATIO * mean && lowEnergy[f] > BEAT_FLOOR
        && timeMs - lastBeat >= BEAT_GAP_MS) {
      data[f * FRAME_BYTES + BAND_COUNT + 1] = 1;
      beatTimes.push(timeMs);
      lastBeat = timeMs;
    }
  }

  // BPM: median inter-beat interval inside 240..2000 ms (30..250 BPM), 0 when too few beats.
  let bpm = 0;
  const gaps = [];
  for (let i = 1; i < beatTimes.length; i++) {
    const gap = beatTimes[i] - beatTimes[i - 1];
    if (gap >= 240 && gap <= 2000) gaps.push(gap);
  }
  if (gaps.length >= 2) {
    gaps.sort((a, b) => a - b);
    bpm = Math.round(60000 / gaps[Math.floor(gaps.length / 2)]);
  }

  return { data, frameCount, bpm };
}

/** sha256 + mtime of a local file (the M22 cache identity). Null when the file is gone. */
function fingerprint(file) {
  try {
    const stat = fs.statSync(file);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    return { sha, mtime: Math.round(stat.mtimeMs) };
  } catch { return null; }
}

/**
 * Read the kill switch + analysis limit. The kernel does not pass these (C1 does not touch C#),
 * so the sidecar reads penguin-wall.ini itself: --ini wins, else next to the db or one level up
 * (the kernel's db is <exe>\data\core.db, the ini lives in <exe>). Defaults follow v1 §5.1/§5.3:
 * audio_reactive on (analysis needs ffmpeg, absence degrades quietly), audio_analyse_limit=480 s.
 */
export function audioSettings({ args = {}, dbFile = '' } = {}) {
  const candidates = [];
  if (args.ini && typeof args.ini === 'string') candidates.push(args.ini);
  if (dbFile) {
    candidates.push(path.join(path.dirname(dbFile), 'loom.ini'));
    candidates.push(path.join(path.dirname(path.dirname(dbFile)), 'loom.ini'));
    candidates.push(path.join(path.dirname(dbFile), 'penguin-wall.ini'));
    candidates.push(path.join(path.dirname(path.dirname(dbFile)), 'penguin-wall.ini'));
  }
  const values = {};
  for (const file of candidates) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      if (key === 'audio_reactive' || key === 'audio_analyse_limit' || key === 'auto_style') values[key] = line.slice(eq + 1).trim();
    }
    break; // first readable ini wins
  }
  const off = args['no-audio'] ? '--no-audio'
    : (values.audio_reactive === '0' ? 'audio_reactive=0' : '');
  let limitSec = Number(values.audio_analyse_limit);
  if (!Number.isFinite(limitSec) || limitSec < 0) limitSec = 480;
  // M23: auto_style defaults ON (v1 §5.10 fixes no switch; the project discipline is a
  // whole-block ini rollback, same as audio_reactive). =0 omits autoStyle from the
  // analysis answer -> the kernel keeps the plain default logic, exactly pre-M23.
  return { enabled: !off, reason: off, limitSec: Math.round(limitSec), autoStyle: values.auto_style !== '0' };
}

export function createAudio({ store, audioTool = null, ffmpeg = null, log = () => {}, loopback = null,
  enabled = true, disableReason = '', analyseLimitSec = 480, autoStyle = true }) {
  if (audioTool && !fs.existsSync(audioTool)) audioTool = null;
  if (ffmpeg && !fs.existsSync(ffmpeg)) ffmpeg = null;
  const hasDecoder = Boolean(audioTool || ffmpeg);

  if (!enabled) {
    // v1 §5.8: --no-audio turns the beat layer off too; audio_reactive=0 degrades to it.
    log('audio: off (' + (disableReason || 'disabled') + ')'
      + (disableReason === '--no-audio' ? ', analysis and beat layer disabled' : ', beat layer only'));
  } else {
    store.db.exec(DDL); // CREATE TABLE IF NOT EXISTS only - never drops, never migrates
    if (!hasDecoder) log('audio: no ffmpeg, beat layer only');
  }

  const jobs = new Map(); // trackKey -> {status, fps, error, child, timer, abort, cancelled}
  let current = null;

  function row(trackKey) {
    return store.db.prepare('select * from audio_analysis where track_key = ?').get(trackKey) || null;
  }

  function cancel(trackKey, why) {
    const job = jobs.get(trackKey);
    if (!job || job.status !== 'analyzing') return;
    job.cancelled = true;
    job.status = 'cancelled';
    clearTimeout(job.timer);
    try { if (job.abort) job.abort(); } catch { /* already gone */ }
    try { if (job.child) job.child.kill(); } catch { /* already gone */ }
    log('audio: cancelled ' + trackKey + (why ? ' (' + why + ')' : ''));
    if (current === trackKey) current = null;
  }

  function spawnPcm(exe, args, label, job) {
    return new Promise((resolve, reject) => {
      const child = spawn(exe, args, { windowsHide: true });
      job.child = child;
      const chunks = [];
      let stderr = '';
      job.timer = setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        reject(new Error(label + ' timed out after ' + JOB_TIMEOUT_MS / 1000 + 's'));
      }, JOB_TIMEOUT_MS);
      child.stdout.on('data', (chunk) => chunks.push(chunk));
      child.stderr.on('data', (chunk) => { if (stderr.length < 4000) stderr += chunk; });
      child.on('error', (error) => { clearTimeout(job.timer); reject(error); });
      child.on('exit', (code) => {
        clearTimeout(job.timer);
        job.child = null;
        if (job.cancelled) { reject(new Error('cancelled')); return; }
        if (code !== 0) {
          reject(new Error(label + ' exit ' + code
            + (stderr ? ': ' + stderr.trim().split(/\r?\n/).pop() : '')));
          return;
        }
        resolve(Buffer.concat(chunks));
      });
    });
  }

  /** loom-audio.exe -> raw s16le mono 8 kHz on stdout. Remote URLs download via loopback proxy. */
  async function decodeWithAudioTool(url, job) {
    let inputPath = url;
    let tempFile = null;
    if (isRemoteUrl(url)) {
      tempFile = await downloadAudioToTemp({
        url,
        loopback,
        timeoutMs: JOB_TIMEOUT_MS,
        maxBytes: 32 * 1024 * 1024,
        truncateOnCap: true,
        registerAbort: (fn) => { job.abort = fn; },
        prefix: 'loom-audio-ana-',
      });
      job.abort = null;
      if (job.cancelled) {
        try { fs.rmSync(tempFile, { force: true }); } catch { /* ignore */ }
        throw new Error('cancelled');
      }
      inputPath = tempFile;
    }

    const args = ['pcm', '--input', inputPath, '--rate', String(SAMPLE_RATE), '--channels', '1'];
    if (analyseLimitSec > 0) args.push('--limit-sec', String(analyseLimitSec));
    try {
      return await spawnPcm(audioTool, args, 'loom-audio', job);
    } finally {
      job.abort = null;
      if (tempFile) {
        try { fs.rmSync(tempFile, { force: true }); } catch { /* ignore */ }
      }
    }
  }

  /** ffmpeg -> raw s16le mono 8 kHz on stdout. Remote URLs ride our own loopback proxy. */
  function decodeWithFfmpeg(url, job) {
    const args = ['-hide_banner', '-v', 'error'];
    const base = loopback ? loopback() : null;
    if (base && isRemoteUrl(url)) args.push('-i', base + 'u=' + encodeURIComponent(url));
    else args.push('-i', url);
    args.push('-vn');
    if (analyseLimitSec > 0) args.push('-t', String(analyseLimitSec));
    args.push('-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1');
    return spawnPcm(ffmpeg, args, 'ffmpeg', job);
  }

  async function decode(url, job) {
    if (audioTool) {
      try {
        return await decodeWithAudioTool(url, job);
      } catch (err) {
        if (job.cancelled || !ffmpeg) throw err;
        log('audio: loom-audio failed (' + ((err && err.message) || err) + '), falling back to ffmpeg');
      }
    }
    return decodeWithFfmpeg(url, job);
  }

  async function run(job, { trackKey, url, durationMs, fps }) {
    const started = Date.now();
    try {
      const pcm = await decode(url, job);
      if (job.cancelled) return;
      const even = pcm.length & ~1;
      const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + even));
      const result = analysePcm(samples, fps);
      if (job.cancelled) return;
      const fp = /^https?:\/\//i.test(url) ? null : fingerprint(url);
      store.db.prepare('insert into audio_analysis'
        + '(track_key, duration_ms, fps, bands, version, frames, created_at, file_sha256, file_mtime, bpm) '
        + 'values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
        + 'on conflict(track_key) do update set duration_ms = excluded.duration_ms, fps = excluded.fps, '
        + 'bands = excluded.bands, version = excluded.version, frames = excluded.frames, '
        + 'created_at = excluded.created_at, file_sha256 = excluded.file_sha256, '
        + 'file_mtime = excluded.file_mtime, bpm = excluded.bpm')
        .run(trackKey, Math.round(durationMs), fps, BAND_COUNT, ANALYSIS_VERSION,
          result.data.toString('base64'), Date.now(), fp ? fp.sha : '', fp ? fp.mtime : 0, result.bpm);
      jobs.delete(trackKey);
      const kb = Math.round(result.data.length / 1024);
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      log('audio: analysis ready ' + trackKey + ' ' + result.frameCount + ' frames ('
        + BAND_COUNT + ' bands, ' + kb + ' KB, ' + secs + ' s, bpm ' + result.bpm + ')');
    } catch (error) {
      if (job.cancelled) return;
      job.status = 'failed';
      job.error = String((error && error.message) || error);
      log('audio: failed ' + trackKey + ': ' + job.error + ', beat layer only');
    } finally {
      clearTimeout(job.timer);
      if (current === trackKey) current = null;
    }
  }

  return {
    enabled,

    /** POST /v1/audio/analyse. Answers immediately: 'ready' (cache hit) or 'analyzing'. */
    async analyse({ trackKey, url, durationMs, fps, force = false }) {
      if (!enabled) {
        return { ok: false, status: 'off', error: '音频反应已关闭（' + (disableReason || 'disabled') + '）' };
      }
      if (!trackKey || !url) return { ok: false, error: 'trackKey 和 url 都要给' };
      const wanted = normalizeFps(fps);
      if (!CLOCK_WHITELIST.includes(Math.round(Number(fps)))) {
        log('audio: fps ' + fps + ' not in 25/30/50/60, using ' + DEFAULT_FPS);
      }
      if (!(Number(durationMs) > 0)) {
        // v1 §5.1: live streams / unknown duration fall back to the beat layer.
        log('audio: unknown duration ' + trackKey + ', beat layer only');
        return { ok: false, error: '未知时长，退到节拍层' };
      }
      if (!hasDecoder) {
        log('audio: no ffmpeg, beat layer only');
        return { ok: false, error: 'ffmpeg 不在' };
      }

      const cached = row(trackKey);
      if (cached && !force) {
        if (cached.version !== ANALYSIS_VERSION) {
          log('audio: cache version ' + cached.version + ' != ' + ANALYSIS_VERSION + ', re-analysing ' + trackKey);
        } else if (cached.fps !== wanted) {
          // §4.4: cached fps != current clock_hz -> invalidate, re-analyse. No migration.
          log('audio: cache fps ' + cached.fps + ' != clock ' + wanted + ', re-analysing ' + trackKey);
        } else {
          const remote = /^https?:\/\//i.test(url);
          const fp = remote ? null : fingerprint(url);
          // Remote: same track reuses across URL changes (v1 §5.1). Local: sha256+mtime must match.
          if (remote || (fp && cached.file_sha256 === fp.sha && cached.file_mtime === fp.mtime)) {
            const frames = Math.floor(Buffer.byteLength(cached.frames, 'base64') / FRAME_BYTES);
            log('audio: cache hit ' + trackKey + ' (' + cached.fps + ' fps, ' + frames + ' frames)');
            return { ok: true, status: 'ready' };
          }
          log('audio: file changed (sha256/mtime), re-analysing ' + trackKey);
        }
      }

      const existing = jobs.get(trackKey);
      if (existing && existing.status === 'analyzing' && existing.fps === wanted && !force) {
        return { ok: true, status: 'analyzing' };
      }
      // One job at a time (v1 §5.4): a new track kills the running ffmpeg; force restarts ours.
      if (current && current !== trackKey) cancel(current, 'track changed');
      if (existing && existing.status === 'analyzing') cancel(trackKey, force ? 'force' : 'fps changed');

      const job = { status: 'analyzing', fps: wanted, error: null, child: null, timer: null, abort: null, cancelled: false };
      jobs.set(trackKey, job);
      current = trackKey;
      const totalSec = Math.round(Number(durationMs) / 1000);
      log('audio: analysing ' + trackKey + ' (' + Math.floor(totalSec / 60) + ':'
        + String(totalSec % 60).padStart(2, '0') + ', ' + wanted + ' fps)');
      run(job, { trackKey, url, durationMs: Number(durationMs), fps: wanted }); // background; GET polls
      return { ok: true, status: 'analyzing' };
    },

    /** GET /v1/audio/analysis. `frames` is the frame count; `data` is the base64 payload. */
    analysis(trackKey) {
      const base = { ok: true, ready: false, status: 'idle', frames: 0, fps: 0,
        bands: BAND_COUNT, version: ANALYSIS_VERSION, data: null, bpm: 0 };
      if (!enabled) return { ...base, status: 'off', error: '音频反应已关闭（' + (disableReason || 'disabled') + '）' };
      const job = jobs.get(trackKey);
      if (job && job.status === 'analyzing') return { ...base, status: 'analyzing', fps: job.fps };
      if (job && job.status === 'failed') return { ...base, status: 'failed', fps: job.fps, error: job.error };
      const cached = row(trackKey);
      if (cached && cached.version === ANALYSIS_VERSION) {
        const bytes = Buffer.byteLength(cached.frames, 'base64');
        const ready = { ok: true, ready: true, status: 'ready', frames: Math.floor(bytes / FRAME_BYTES),
          fps: cached.fps, bands: cached.bands, version: cached.version, data: cached.frames, bpm: cached.bpm };
        // M23 (additive, old kernels ignore it): the per-track style decision computed
        // from the SAME cached frames. auto_style=0 -> no field at all (pre-M23 shape).
        if (autoStyle) {
          const style = autoStyleForRow(cached);
          if (style) ready.autoStyle = style;
        }
        return ready;
      }
      if (cached) return { ...base, status: 'stale', fps: cached.fps, version: cached.version };
      if (job && job.status === 'cancelled') return { ...base, status: 'cancelled' };
      if (!hasDecoder) return { ...base, status: 'unavailable', error: 'ffmpeg 不在' };
      return base;
    },

    /** Shutdown: kill the running ffmpeg so no orphan outlives the sidecar. */
    close() {
      if (current) cancel(current, 'shutdown');
    },
  };
}