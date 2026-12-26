/* §3.7 P1 音游引擎单元测试（零网络、不依赖回环监听、兼容沙箱）。
 * Run: node --test --test-timeout=15000 core/test/rhythm.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openStore } from '../store.mjs';
import { createApi } from '../api.mjs';
import {
  createRhythm,
  generateChartFromLyric,
  generateChartFromAudio,
  RHYTHM_CHART_SCHEMA,
} from '../rhythm.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeMockApiCall(handle, token) {
  return async function call(method, reqPath, bodyObj = null) {
    const req = new EventEmitter();
    req.method = method;
    req.url = reqPath;
    req.headers = { 'x-penguin-token': token };
    req.destroy = () => {};

    let statusCode = 0;
    let rawBody = '';
    const res = {
      setHeader() {},
      writeHead(code) { statusCode = code; },
      end(chunk) { rawBody += chunk ? String(chunk) : ''; },
    };

    const done = handle(req, res);
    if (bodyObj !== null) {
      queueMicrotask(() => {
        req.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'));
        req.emit('end');
      });
    } else if (method === 'POST') {
      queueMicrotask(() => req.emit('end'));
    }
    await done;
    return { status: statusCode, json: rawBody ? JSON.parse(rawBody) : null };
  };
}

function listTables(db) {
  return db.prepare("select name from sqlite_master where type = 'table'").all().map((r) => r.name);
}

test('rhythm disabled mode: throws RHYTHM_DISABLED, HTTP 503, zero tables created', async () => {
  const store = openStore(':memory:');
  try {
    const rhythm = createRhythm({ store, enabled: false });
    assert.equal(rhythm.isEnabled(), false);
    assert.throws(() => rhythm.getOrGenerateChart({ trackKey: 'wy:1' }), (e) => e.code === 'RHYTHM_DISABLED');

    const handle = createApi({ store, token: 'tok', startedAt: Date.now(), version: 'test', rhythm });
    const call = makeMockApiCall(handle, 'tok');

    const statusRes = await call('GET', '/v1/rhythm/status');
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.enabled, false);

    const chartRes = await call('POST', '/v1/rhythm/chart', { trackKey: 'wy:1' });
    assert.equal(chartRes.status, 503);
    assert.equal(chartRes.json.disabled, true);

    const tables = listTables(store.db);
    assert.ok(!tables.includes('rhythm_score'));
    assert.ok(!tables.includes('rhythm_chart'));
  } finally {
    store.close();
  }
});

test('Tier 1 word-level lyric chart: merges <110ms, >=650ms -> hold, rejects line-only', () => {
  assert.equal(generateChartFromLyric({
    schema: 'lyra.lyric.v1',
    source: { wordByWord: false },
    lines: [{ text: 'abc', start: 1, end: 3, words: [{ text: 'a', start: 1, end: 1.5 }] }],
  }), null);

  const words = [];
  let t = 1.0;
  for (let i = 0; i < 12; i++) {
    const dur = i === 3 ? 0.8 : 0.25;
    words.push({ text: '字' + i, start: t, end: t + dur });
    t += (i === 1 ? 0.05 : 0.35); // i=1 -> i=2 is 50ms apart, should merge
  }
  const chart = generateChartFromLyric({
    schema: 'lyra.lyric.v1',
    offsetMs: 0,
    source: { wordByWord: true },
    lines: [{ text: 'line', start: 1, end: t, words }],
  }, { trackKey: 'wy:123', lanes: 4, difficulty: 'normal' });

  assert.ok(chart);
  assert.equal(chart.source, 'lyric');
  assert.ok(chart.notes.length >= 8 && chart.notes.length < 12);
  assert.ok(chart.notes.some((n) => n.type === 'hold' && typeof n.endMs === 'number' && n.endMs > n.tMs));
  for (const n of chart.notes) {
    assert.ok(n.lane >= 0 && n.lane < 4);
  }
});

test('Tier 2 audio_analysis chart: enforces difficulty min-gap and max 2-lane chord', () => {
  const fps = 30;
  const frameCount = 180; // 6s
  const buf = Buffer.alloc(frameCount * 10);
  for (let f = 0; f < frameCount; f++) {
    const base = f * 10;
    const band = (f % 8);
    buf[base + band] = 220;
    buf[base + 8] = 200; // high energy
    if (f % 3 === 0) buf[base + 9] = 255; // beat every 100ms
  }

  const easy = generateChartFromAudio({ frames: buf, fps, bpm: 128 }, { difficulty: 'easy', lanes: 4 });
  const hard = generateChartFromAudio({ frames: buf, fps, bpm: 128 }, { difficulty: 'hard', lanes: 4 });
  assert.ok(easy && hard);
  assert.equal(easy.source, 'audio');
  assert.ok(hard.notes.length > easy.notes.length);

  // Verify easy min gap >= 320ms
  for (let i = 1; i < easy.notes.length; i++) {
    assert.ok(easy.notes[i].tMs - easy.notes[i - 1].tMs >= 320);
  }
  // Verify at most 2 simultaneous notes at any timestamp
  const byTime = new Map();
  for (const n of hard.notes) {
    byTime.set(n.tMs, (byTime.get(n.tMs) || 0) + 1);
  }
  for (const count of byTime.values()) {
    assert.ok(count <= 2, 'at most 2-lane chord allowed');
  }
});

test('Tier 0~3 cascade & score lazy table persistence', () => {
  const store = openStore(':memory:');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-rhythm-unit-'));
  try {
    const rhythm = createRhythm({ store, enabled: true });

    // Tier 3 FFT fallback
    const tier3 = rhythm.getOrGenerateChart({ trackKey: 'wy:999', modeId: '4k-fall', difficulty: 'normal', lanes: 4 });
    assert.equal(tier3.source, 'fft');
    assert.deepEqual(tier3.notes, []);

    // Tier 0 sibling .pwrhythm.json
    const audioPath = path.join(tempDir, 'song.mp3');
    fs.writeFileSync(audioPath, 'stub');
    fs.writeFileSync(path.join(tempDir, 'song.pwrhythm.json'), JSON.stringify({
      schema: RHYTHM_CHART_SCHEMA,
      modeId: '4k-fall',
      bpm: 140,
      notes: [
        { tMs: 500, lane: 0, type: 'tap' },
        { tMs: 900, lane: 2, type: 'hold', endMs: 1500 },
      ],
    }));
    const tier0Sibling = rhythm.getOrGenerateChart({ trackKey: 'file:' + audioPath, audioPath, modeId: '4k-fall' });
    assert.equal(tier0Sibling.source, 'custom');
    assert.equal(tier0Sibling.notes.length, 2);

    // Tier 0 DB saveCustomChart overrides Tier 1/2/3
    const saved = rhythm.saveCustomChart({
      schema: RHYTHM_CHART_SCHEMA,
      trackKey: 'wy:999',
      modeId: '4k-fall',
      name: 'DB谱面',
      bpm: 132,
      notes: [
        { tMs: 300, lane: 1, type: 'tap' },
        { tMs: 600, lane: 3, type: 'tap' },
      ],
    });
    assert.equal(saved.ok, true);
    const tier0Db = rhythm.getOrGenerateChart({ trackKey: 'wy:999', modeId: '4k-fall' });
    assert.equal(tier0Db.source, 'custom');
    assert.equal(tier0Db.notes.length, 2);

    // Score upsert & query
    const r1 = rhythm.saveScore({ trackKey: 'wy:999', modeId: '4k-fall', chartHash: tier0Db.chartHash, score: 12000, maxCombo: 20, acc: 92.5, grade: 'A' });
    assert.equal(r1.isNewBest, true);
    assert.equal(r1.record.playCount, 1);

    const r2 = rhythm.saveScore({ trackKey: 'wy:999', modeId: '4k-fall', chartHash: tier0Db.chartHash, score: 9000, maxCombo: 15, acc: 96.0, grade: 'S' });
    assert.equal(r2.isNewBest, false);
    assert.equal(r2.record.bestScore, 12000);
    assert.equal(r2.record.bestAcc, 96);
    assert.equal(r2.record.bestGrade, 'S');
    assert.equal(r2.record.playCount, 2);

    const scores = rhythm.listScores({ trackKey: 'wy:999' });
    assert.equal(scores.length, 1);
    assert.equal(scores[0].bestScore, 12000);
  } finally {
    store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('static assets, UI click selector, and C# 5 compiler redline check', () => {
  const widgetManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'widgets/rhythm-engine/widget.json'), 'utf8'));
  assert.equal(widgetManifest.id, 'rhythm-engine');
  assert.equal(widgetManifest.kind, 'engine');
  assert.equal(widgetManifest.entry, '');
  assert.equal(widgetManifest.defaultEnabled, false);
  assert.ok(widgetManifest.capabilities.includes('rhythm'));

  const proj = JSON.parse(fs.readFileSync(path.join(ROOT, 'wallpapers/音游-霓虹轨道/project.json'), 'utf8'));
  assert.equal(proj.type, 'web');
  const wpJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'wallpapers/音游-霓虹轨道/wallpaper.json'), 'utf8'));
  assert.ok(wpJson.capabilities.includes('rhythm'));
  assert.equal(wpJson.rhythm.lanes, 4);
  const wpHtml = fs.readFileSync(path.join(ROOT, 'wallpapers/音游-霓虹轨道/index.html'), 'utf8');
  assert.ok(wpHtml.includes('penguinRhythm'));

  const appJs = fs.readFileSync(path.join(ROOT, 'ui/app.js'), 'utf8');
  assert.ok(appJs.includes('[data-rhythm-action]'), 'ui/app.js click delegation must whitelist [data-rhythm-action]');

  const csFiles = [
    'src/PluginEventBus.cs',
    'src/RhythmInputHook.cs',
    'src/RhythmMouseCapture.cs',
    'src/RhythmEngine.cs',
    'src/MainWindow.Rhythm.cs',
  ];
  for (const rel of csFiles) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/\$"/.test(code), `${rel} contains interpolated string ($") forbidden in C# 5`);
    assert.ok(!/\?\.[A-Za-z_]/.test(code), `${rel} contains null-conditional (?.) forbidden in C# 5`);
    assert.ok(!/\?\?=/.test(code), `${rel} contains ??= forbidden in C# 5`);
    assert.ok(!/\bout\s+var\b/.test(code), `${rel} contains inline out var forbidden in C# 5`);
    assert.ok(!/\busing\s+var\b/.test(code), `${rel} contains using var forbidden in C# 5`);
  }
});
