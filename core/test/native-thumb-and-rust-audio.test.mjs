import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { openStore } from '../store.mjs';
import { createAudio, ANALYSIS_VERSION, BAND_COUNT, FRAME_BYTES } from '../audio.mjs';
import { createFallback } from '../fallback.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AUDIO_TOOL = path.join(ROOT, 'lib', 'loom-audio.exe');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function buildWavBuffer(sampleRate, channels, totalFrames, sampleAt) {
  const dataBytes = totalFrames * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < totalFrames; i++) {
    const t = i / sampleRate;
    for (let ch = 0; ch < channels; ch++) {
      const v = Math.max(-1, Math.min(1, sampleAt(t, i, ch)));
      const s16 = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      buf.writeInt16LE(s16, 44 + (i * channels + ch) * 2);
    }
  }
  return buf;
}

async function waitReady(audio, key, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const a = audio.analysis(key);
    if (a.status !== 'analyzing') return a;
    assert.ok(Date.now() < deadline, 'analysis did not finish within ' + timeoutMs + 'ms');
    await new Promise((r) => setTimeout(r, 40));
  }
}

function createMockResponse() {
  const chunks = [];
  let finishedResolve;
  const finished = new Promise((resolve) => {
    finishedResolve = resolve;
  });
  const res = new Writable({
    write(chunk, _encoding, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
    final(cb) {
      cb();
      finishedResolve();
    },
  });
  res.statusCode = 200;
  res.headers = {};
  res.setHeader = (k, v) => {
    res.headers[String(k).toLowerCase()] = String(v);
  };
  res.writeHead = (code, headers) => {
    res.statusCode = code;
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        res.setHeader(k, v);
      }
    }
    return res;
  };
  res.end = (chunk, encoding, cb) => {
    if (typeof chunk === 'function') {
      cb = chunk;
      chunk = undefined;
    }
    if (chunk !== undefined) res.write(chunk, encoding);
    Writable.prototype.end.call(res, cb);
    return res;
  };
  return {
    res,
    done: () => finished.then(() => Buffer.concat(chunks)),
  };
}

test('Thumbs.cs: Windows 原生 Shell 缩略图、STA 线程保护与严格 C# 5 语法', () => {
  const thumbs = read('src/Thumbs.cs');
  assert.ok(thumbs.includes('IShellItemImageFactory'), 'must declare IShellItemImageFactory');
  assert.ok(thumbs.includes('SHCreateItemFromParsingName'), 'must declare SHCreateItemFromParsingName');
  assert.ok(thumbs.includes('SIIGBF_THUMBNAILONLY'), 'must use SIIGBF_THUMBNAILONLY');
  assert.ok(thumbs.includes('ApartmentState.STA'), 'must extract Shell thumbnail on STA thread');
  assert.ok(thumbs.includes('DeleteObject'), 'must release native HBITMAP');
  assert.ok(thumbs.includes('TryExtractShellThumb'), 'must attempt native shell extraction before ffmpeg');
  assert.ok(
    thumbs.indexOf('TryExtractShellThumb') < thumbs.indexOf('RunFfmpegFrame'),
    'native shell thumbnail must precede ffmpeg fallback'
  );

  assert.equal(/\bnameof\s*\(/.test(thumbs), false, 'Thumbs.cs must not use nameof()');
  assert.equal(/\$"/.test(thumbs), false, 'Thumbs.cs must not use interpolated strings');
  assert.equal(/\?\./.test(thumbs), false, 'Thumbs.cs must not use null-conditional ?.');
  assert.equal(/\bout\s+var\b/.test(thumbs), false, 'Thumbs.cs must not use inline out var');
});

test('loom-audio.exe: 已构建于 lib/ 且体积轻量、版本命令正常', () => {
  assert.ok(fs.existsSync(AUDIO_TOOL), 'lib/loom-audio.exe must exist');
  const size = fs.statSync(AUDIO_TOOL).size;
  assert.ok(size > 100 * 1024 && size < 5 * 1024 * 1024, 'unexpected binary size: ' + size);
  const out = execFileSync(AUDIO_TOOL, ['--version'], { encoding: 'utf8' }).trim();
  assert.match(out, /^loom-audio\s+\d+\.\d+\.\d+/);
});

test('audio.mjs + loom-audio.exe: 无 ffmpeg 时可完成 44.1kHz 立体声降采样与 0.5s 节拍命中', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-rust-audio-'));
  let store = null;
  let audio = null;
  try {
    const wavPath = path.join(dir, 'click-44k-stereo.wav');
    const seconds = 12;
    const sr = 44100;
    const wav = buildWavBuffer(sr, 2, sr * seconds, (t) => {
      let v = 0.15 * Math.sin(2 * Math.PI * 440 * t);
      const sinceClickMs = (t * 1000) % 500;
      if (t >= 0.5 && sinceClickMs < 3.2) {
        const j = Math.round(sinceClickMs / 1000 * 8000);
        v += 0.9 * Math.exp(-j / 8);
      }
      return v;
    });
    fs.writeFileSync(wavPath, wav);

    store = openStore(path.join(dir, 'core.db'));
    const logs = [];
    audio = createAudio({
      store,
      audioTool: AUDIO_TOOL,
      ffmpeg: null,
      log: (m) => logs.push(m),
    });

    const first = await audio.analyse({
      trackKey: 'file:click44k',
      url: wavPath,
      durationMs: seconds * 1000,
      fps: 25,
    });
    assert.deepEqual(first, { ok: true, status: 'analyzing' });

    const a = await waitReady(audio, 'file:click44k');
    assert.equal(a.status, 'ready');
    assert.equal(a.ready, true);
    assert.equal(a.bands, BAND_COUNT);
    assert.equal(a.version, ANALYSIS_VERSION);
    assert.ok(a.frames >= 295 && a.frames <= 305, 'expected ~300 frames, got ' + a.frames);

    const data = Buffer.from(a.data, 'base64');
    assert.equal(data.length, a.frames * FRAME_BYTES);

    const FRAME_MS = 40;
    for (let k = 1; k <= 20; k++) {
      const expect = k * 500;
      const centre = Math.round(expect / FRAME_MS);
      let best = -1;
      let bestValue = -1;
      for (let f = centre - 2; f <= centre + 2; f++) {
        const v = data[f * FRAME_BYTES];
        if (v > bestValue) {
          bestValue = v;
          best = f;
        }
      }
      assert.ok(
        Math.abs(best * FRAME_MS - expect) <= FRAME_MS,
        'click ' + k + ' off by ' + Math.abs(best * FRAME_MS - expect) + 'ms'
      );
    }

    assert.ok(a.bpm >= 110 && a.bpm <= 130, 'expected bpm near 120, got ' + a.bpm);
    assert.equal(logs.some((m) => m.includes('no ffmpeg')), false);
  } finally {
    if (audio) audio.close();
    if (store) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fallback.mjs + loom-audio.exe: 无 ffmpeg 时可重采样生成 44.1kHz 立体声 WAV 并支持 Range', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-rust-fallback-'));
  try {
    const srcWav = path.join(dir, 'mono-22k.wav');
    const sr = 22050;
    const wav = buildWavBuffer(sr, 1, sr, (t) => 0.35 * Math.sin(2 * Math.PI * 523.25 * t));
    fs.writeFileSync(srcWav, wav);

    const cacheDir = path.join(dir, 'cache');
    const logs = [];
    const handle = createFallback({
      cacheDir,
      audioTool: AUDIO_TOOL,
      ffmpeg: null,
      log: (m) => logs.push(m),
      loopback: null,
    });

    const mockFull = createMockResponse();
    await handle(
      { method: 'GET', headers: {} },
      mockFull.res,
      new URL('http://localhost/fallback?u=' + encodeURIComponent(srcWav))
    );
    const body = await mockFull.done();
    assert.equal(mockFull.res.statusCode, 200);
    assert.equal(mockFull.res.headers['content-type'], 'audio/wav');
    assert.equal(body.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(body.subarray(8, 12).toString('ascii'), 'WAVE');
    assert.equal(body.readUInt16LE(22), 2, 'must be stereo');
    assert.equal(body.readUInt32LE(24), 44100, 'must be 44100 Hz');
    assert.equal(body.readUInt16LE(34), 16, 'must be 16-bit');

    const mockRange = createMockResponse();
    await handle(
      { method: 'GET', headers: { range: 'bytes=0-43' } },
      mockRange.res,
      new URL('http://localhost/fallback?u=' + encodeURIComponent(srcWav))
    );
    const headerSlice = await mockRange.done();
    assert.equal(mockRange.res.statusCode, 206);
    assert.equal(headerSlice.length, 44);
    assert.equal(headerSlice.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.ok(logs.some((m) => m.includes('via loom-audio')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('工程接线：Core.cs、build.cmd、.gitignore 与 pack.py 强制打包 loom-audio.exe', () => {
  const coreCs = read('src/Core.cs');
  assert.ok(coreCs.includes('"loom-audio.exe"'), 'Core.cs must resolve loom-audio.exe');
  assert.ok(coreCs.includes('--audio-tool '), 'Core.cs must pass --audio-tool to sidecar');
  assert.equal(/\bnameof\s*\(/.test(coreCs), false, 'Core.cs must stay C# 5');
  assert.equal(/\$"/.test(coreCs), false, 'Core.cs must stay C# 5');
  assert.equal(/\?\./.test(coreCs), false, 'Core.cs must stay C# 5');
  assert.equal(/\bout\s+var\b/.test(coreCs), false, 'Core.cs must stay C# 5');

  const buildCmd = read('build.cmd');
  assert.ok(buildCmd.includes('loom-audio.exe'), 'build.cmd must copy/deploy loom-audio.exe');

  const gitignore = read('.gitignore');
  assert.ok(gitignore.includes('src/audio-tool/target/'), '.gitignore must ignore Rust target dir');

  const packPath = path.resolve(ROOT, '../pack.py');
  if (fs.existsSync(packPath)) {
    const packPy = fs.readFileSync(packPath, 'utf8');
    assert.ok(packPy.includes("'loom-audio.exe'"), 'pack.py must require loom-audio.exe');
  }
});
