/* §3.7 P1 音游引擎本地环回集成验收夹具（需放行 127.0.0.1 回环监听，供出货阶段运行）。
 * Run: node e:\workspace\penguin-wall2\tests\p1-rhythm\run.mjs
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function reqJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
}

async function stopSidecar(child, timeoutMs = 3000) {
  if (!child || (child.exitCode !== null || child.signalCode !== null)) return;
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    child.once('close', done);
    try { child.stdin.end(); } catch { /* closed */ }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* exited */ }
      setTimeout(done, 300);
    }, timeoutMs);
  });
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-p1-rhythm-'));
  const dbPath = path.join(workDir, 'core.db');
  const connFile = path.join(workDir, 'core.json');
  const token = 'p1_rhythm_token';

  const sidecar = spawn(process.execPath, [
    path.join(ROOT, 'core/index.mjs'),
    '--port', '0',
    '--token', token,
    '--file', connFile,
    '--db', dbPath,
    '--no-video',
    '--no-reader',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });

  try {
    let conn = null;
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(connFile)) {
        try { conn = JSON.parse(fs.readFileSync(connFile, 'utf8')); break; } catch { /* wait */ }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(conn && conn.port, 'sidecar did not write connection file');
    const base = `http://127.0.0.1:${conn.port}`;
    const headers = { 'x-penguin-token': token, 'content-type': 'application/json' };

    // 1. Default disabled: zero tables, 503 on business endpoints
    const status0 = await reqJson(`${base}/v1/rhythm/status`, { headers });
    assert.equal(status0.status, 200);
    assert.equal(status0.json.enabled, false);

    const chartDisabled = await reqJson(`${base}/v1/rhythm/chart`, {
      method: 'POST', headers, body: JSON.stringify({ trackKey: 'wy:347230' }),
    });
    assert.equal(chartDisabled.status, 503);

    {
      const db = new DatabaseSync(dbPath);
      const tables = db.prepare("select name from sqlite_master where type = 'table'").all().map((r) => r.name);
      db.close();
      assert.ok(!tables.includes('rhythm_score'));
      assert.ok(!tables.includes('rhythm_chart'));
    }

    // 2. Enable at runtime -> Tier 3 FFT fallback
    const enableRes = await reqJson(`${base}/v1/rhythm/enable`, {
      method: 'POST', headers, body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.json.enabled, true);

    const tier3 = await reqJson(`${base}/v1/rhythm/chart`, {
      method: 'POST', headers, body: JSON.stringify({ trackKey: 'wy:347230', modeId: '4k-fall', difficulty: 'normal', lanes: 4 }),
    });
    assert.equal(tier3.status, 200);
    assert.equal(tier3.json.chart.source, 'fft');

    // 3. Seed audio_analysis -> Tier 2 audio chart
    {
      const db = new DatabaseSync(dbPath);
      db.exec('create table if not exists audio_analysis (track_key text primary key, duration_ms integer not null default 0, fps integer not null, bands integer not null, version integer not null, frames text not null, created_at integer not null, file_sha256 text not null default "", file_mtime integer not null default 0, bpm integer not null default 0)');
      const buf = Buffer.alloc(150 * 10);
      for (let f = 0; f < 150; f++) {
        buf[f * 10 + (f % 8)] = 200;
        buf[f * 10 + 8] = 190;
        if (f % 10 === 0) buf[f * 10 + 9] = 255;
      }
      db.prepare('insert or replace into audio_analysis(track_key, duration_ms, fps, bands, version, frames, created_at, bpm) values(?, ?, ?, 8, 1, ?, ?, 128)')
        .run('wy:347230', 5000, 30, buf.toString('base64'), Date.now());
      db.close();
    }
    const tier2 = await reqJson(`${base}/v1/rhythm/chart`, {
      method: 'POST', headers, body: JSON.stringify({ trackKey: 'wy:347230', modeId: '4k-fall', difficulty: 'normal', lanes: 4 }),
    });
    assert.equal(tier2.status, 200);
    assert.equal(tier2.json.chart.source, 'audio');
    assert.ok(tier2.json.chart.notes.length >= 4);

    // 4. Seed word-level lyric -> Tier 1 lyric chart
    {
      const db = new DatabaseSync(dbPath);
      const words = [];
      for (let i = 0; i < 10; i++) {
        words.push({ text: '词' + i, start: 1 + i * 0.4, end: 1 + i * 0.4 + 0.25 });
      }
      const doc = {
        schema: 'lyra.lyric.v1',
        offsetMs: 0,
        source: { providerId: 'test', format: 'yrc', wordByWord: true },
        lines: [{ text: '测试歌词行', start: 1, end: 5, words }],
      };
      db.prepare('insert or replace into lyric(track_id, doc, fetched_at) values(?, ?, ?)')
        .run('wy:347230', JSON.stringify(doc), Date.now());
      db.close();
    }
    const tier1 = await reqJson(`${base}/v1/rhythm/chart`, {
      method: 'POST', headers, body: JSON.stringify({ trackKey: 'wy:347230', modeId: '4k-fall', difficulty: 'normal', lanes: 4 }),
    });
    assert.equal(tier1.status, 200);
    assert.equal(tier1.json.chart.source, 'lyric');
    assert.ok(tier1.json.chart.notes.length >= 8);

    // 5. Save custom chart -> Tier 0 custom chart
    const saveChart = await reqJson(`${base}/v1/rhythm/chart/save`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        schema: 'penguin.rhythm.chart/1',
        trackKey: 'wy:347230',
        modeId: '4k-fall',
        name: '集成测试谱面',
        bpm: 135,
        notes: [
          { tMs: 400, lane: 0, type: 'tap' },
          { tMs: 800, lane: 1, type: 'tap' },
          { tMs: 1200, lane: 2, type: 'hold', endMs: 1900 },
          { tMs: 2200, lane: 3, type: 'tap' },
        ],
      }),
    });
    assert.equal(saveChart.status, 200);
    assert.equal(saveChart.json.ok, true);

    const tier0 = await reqJson(`${base}/v1/rhythm/chart`, {
      method: 'POST', headers, body: JSON.stringify({ trackKey: 'wy:347230', modeId: '4k-fall', difficulty: 'normal', lanes: 4 }),
    });
    assert.equal(tier0.status, 200);
    assert.equal(tier0.json.chart.source, 'custom');
    assert.equal(tier0.json.chart.notes.length, 4);

    // 6. Score round-trip
    const scoreRes = await reqJson(`${base}/v1/rhythm/score`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        trackKey: 'wy:347230',
        modeId: '4k-fall',
        chartHash: tier0.json.chart.chartHash,
        score: 25600,
        maxCombo: 4,
        acc: 98.5,
        grade: 'S',
      }),
    });
    assert.equal(scoreRes.status, 200);
    assert.equal(scoreRes.json.isNewBest, true);

    const scoresList = await reqJson(`${base}/v1/rhythm/scores?trackKey=${encodeURIComponent('wy:347230')}`, { headers });
    assert.equal(scoresList.status, 200);
    assert.equal(scoresList.json.scores.length, 1);
    assert.equal(scoresList.json.scores[0].bestGrade, 'S');

    console.log('P1_RHYTHM_INTEGRATION_ALL_PASS');
  } finally {
    await stopSidecar(sidecar);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
