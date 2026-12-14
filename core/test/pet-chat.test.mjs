/* §3.7 P3 · 企鹅桌宠 AI 气泡对话、语音槽位隔离、皮肤热扫描、.pwrhythm.json 往返与节拍 WASM 评估单测。
 * Run: node --test --test-timeout=15000 core/test/pet-chat.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openStore } from '../store.mjs';
import { createApi } from '../api.mjs';
import {
  createLlm,
  PET_CHAT_MAX_REPLY_CHARS,
  PET_CHAT_MAX_HISTORY_TURNS,
  sanitizePetHistory,
  sanitizePetReply,
  buildPetChatMessages,
} from '../llm.mjs';
import { createRhythm, RHYTHM_CHART_SCHEMA } from '../rhythm.mjs';
import {
  scoreAudioOnsetsJs,
  loadWasmOnsetModule,
  scoreAudioOnsets,
  getOnsetEngineInfo,
} from '../rhythm-onset.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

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

/** Build a tiny valid WebAssembly binary exporting memory + score_onsets(inPtr, frameCount, outPtr) -> frameCount. */
function buildTestOnsetWasmBytes() {
  const sec = (id, body) => [id, body.length, ...body];
  const str = (s) => {
    const b = Array.from(Buffer.from(s, 'utf8'));
    return [b.length, ...b];
  };
  const codeBody = [
    1, 1, 0x7f,             // 1 local of i32 (local 3 = i)
    0x02, 0x40,             // block
    0x03, 0x40,             // loop
    0x20, 0x03,             // local.get 3 (i)
    0x20, 0x01,             // local.get 1 (frameCount)
    0x4e,                   // i32.ge_s
    0x0d, 0x01,             // br_if 1 (exit block)
    0x20, 0x02,             // local.get 2 (outPtr)
    0x20, 0x03,             // local.get 3 (i)
    0x6a,                   // i32.add
    0x41, 0x2a,             // i32.const 42
    0x3a, 0x00, 0x00,       // i32.store8
    0x20, 0x03,             // local.get 3
    0x41, 0x01,             // i32.const 1
    0x6a,                   // i32.add
    0x21, 0x03,             // local.set 3
    0x0c, 0x00,             // br 0 (continue loop)
    0x0b,                   // end loop
    0x0b,                   // end block
    0x20, 0x01,             // local.get 1 (return frameCount)
    0x0b,                   // end func
  ];
  return Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...sec(1, [1, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f]),
    ...sec(3, [1, 0]),
    ...sec(5, [1, 0, 1]),
    ...sec(7, [2, ...str('memory'), 0x02, 0, ...str('score_onsets'), 0x00, 0]),
    ...sec(10, [1, codeBody.length, ...codeBody]),
  ]);
}

test('pet-chat pure helpers: <=60 char truncation, <think> strip, 6-turn history cap', () => {
  const longRaw = '<think>internal reasoning here</think>```text\n今天天气真不错呀，小企鹅陪你一起在桌面上听着喜欢的歌，打打音游、吹吹风，顺便提醒你记得喝水休息一下下哦，千万别太累啦，晚风也很温柔呢，继续加油吧！\n```';
  const cleaned = sanitizePetReply(longRaw, PET_CHAT_MAX_REPLY_CHARS);
  assert.equal(cleaned.truncated, true);
  assert.ok(!cleaned.text.includes('internal reasoning'));
  assert.ok(!cleaned.text.includes('```'));
  assert.ok(Array.from(cleaned.text).length <= PET_CHAT_MAX_REPLY_CHARS);

  // 10 turns (20 messages) -> capped to latest 6 turns (12 messages)
  const history = [];
  for (let i = 0; i < 10; i++) {
    history.push({ role: 'user', content: 'u-' + i });
    history.push({ role: 'assistant', content: 'a-' + i });
  }
  const trimmed = sanitizePetHistory(history, PET_CHAT_MAX_HISTORY_TURNS);
  assert.equal(trimmed.length, 12);
  assert.equal(trimmed[0].content, 'u-4');
  assert.equal(trimmed[11].content, 'a-9');

  const built = buildPetChatMessages({
    message: '现在开心吗？',
    history,
    context: { musicPlaying: true, musicTitle: '晴天', rhythmActive: false, affection: 12 },
  });
  assert.equal(built.historyCount, 12);
  assert.equal(built.messages.length, 14); // 1 system + 12 history + 1 user
  assert.equal(built.messages[0].role, 'system');
  assert.ok(built.messages[0].content.includes('晴天'));
  assert.equal(built.messages[13].content, '现在开心吗？');
});

test('mock LLM gateway /v1/llm/pet-chat: key isolation, gating, 429 model-switch retry, 401 no-retry', async () => {
  const secretKey = 'sk-test-secret-do-not-leak-987654';
  const seenRequests = [];
  const logs = [];
  let mode = 'ok';

  const mockTransport = async (endpoint, opts) => {
    const parsedBody = JSON.parse(opts.body);
    seenRequests.push({ endpoint, headers: opts.headers, body: parsedBody });

    if (mode === '429-then-ok') {
      if (parsedBody.model === 'model-a') {
        return {
          status: 429,
          ok: false,
          body: JSON.stringify({ error: { message: 'rate limit with ' + secretKey, code: 'rate_limit' } }),
        };
      }
      return {
        status: 200,
        ok: true,
        body: JSON.stringify({
          model: parsedBody.model,
          choices: [{ message: { content: '换个模型来陪你听歌啦♪ 密钥不能说：' + secretKey } }],
          usage: { prompt_tokens: 40, completion_tokens: 18 },
        }),
      };
    }

    if (mode === '401') {
      return {
        status: 401,
        ok: false,
        body: JSON.stringify({ error: { message: 'invalid key ' + secretKey } }),
      };
    }

    return {
      status: 200,
      ok: true,
      body: JSON.stringify({
        model: parsedBody.model,
        choices: [{ message: { content: '咕叽！这首歌节奏好舒服，小企鹅陪着你一起听哟~ 记得多喝水多休息不要熬夜呢，明天也要元气满满哦！' } }],
        usage: { prompt_tokens: 32, completion_tokens: 24 },
      }),
    };
  };

  const store = openStore(':memory:');
  try {
    const llm = createLlm({ log: (m) => logs.push(m), transport: mockTransport });
    const handle = createApi({ store, token: 'tok', startedAt: Date.now(), version: 'test', llm });
    const call = makeMockApiCall(handle, 'tok');

    // 1. Disabled gating -> 503 and zero upstream calls
    const gated = await call('POST', '/v1/llm/pet-chat', {
      aiChatEnabled: false,
      base: 'https://api.example.com/v1',
      key: secretKey,
      model: 'model-a',
      message: '你好',
    });
    assert.equal(gated.status, 503);
    assert.equal(gated.json.disabled, true);
    assert.equal(seenRequests.length, 0);

    // 2. Normal request -> <=60 chars & key never appears in response or logs
    const res1 = await call('POST', '/v1/llm/pet-chat', {
      base: 'https://api.example.com/v1',
      key: secretKey,
      model: 'model-a',
      message: '陪我聊聊',
      history: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '咕叽' }],
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.json.ok, true);
    assert.ok(Array.from(res1.json.reply).length <= 60);
    assert.equal(res1.json.historyCount, 2);
    assert.equal(seenRequests[0].headers.authorization, 'Bearer ' + secretKey);
    assert.ok(!JSON.stringify(res1.json).includes(secretKey), 'response must never contain API key');
    assert.ok(!logs.join('\n').includes(secretKey), 'logs must never contain API key');

    // 3. Keyless mode (Ollama/local) -> omits Authorization header
    await call('POST', '/v1/llm/pet-chat', {
      base: 'http://127.0.0.1:11434/v1',
      keyRequired: false,
      model: 'qwen2.5',
      message: '本地测试',
    });
    assert.equal(seenRequests[1].headers.authorization, undefined);

    // 4. 429 retry switches model & redacts secret if echoed
    mode = '429-then-ok';
    const resRetry = await call('POST', '/v1/llm/pet-chat', {
      base: 'https://api.example.com/v1',
      key: secretKey,
      model: 'model-a',
      models: ['model-a', 'model-b'],
      retry: true,
      message: '重试测试',
    });
    assert.equal(resRetry.status, 200);
    assert.equal(resRetry.json.retried, true);
    assert.equal(resRetry.json.usedModel, 'model-b');
    assert.ok(!resRetry.json.reply.includes(secretKey));

    // 5. 401 never retries & redacts secret in error
    mode = '401';
    const before401 = seenRequests.length;
    const res401 = await call('POST', '/v1/llm/pet-chat', {
      base: 'https://api.example.com/v1',
      key: secretKey,
      model: 'model-a',
      models: ['model-a', 'model-b'],
      retry: true,
      message: '鉴权失败',
    });
    assert.equal(res401.status, 502);
    assert.equal(seenRequests.length - before401, 1, '401 must not retry');
    assert.ok(!JSON.stringify(res401.json).includes(secretKey), 'error body must redact API key');
  } finally {
    store.close();
  }

  // Verify desktop pet webview assets contain zero secret/key API paths
  const petHtml = read('widgets/penguin-pet/index.html');
  const petJs = read('widgets/penguin-pet/pet.js');
  assert.ok(!/llm-keys\.dat|apiKey|Authorization/i.test(petHtml + petJs));
});

test('.pwrhythm.json import/export/list/delete round-trip & disabled zero-overhead guard', async () => {
  const store = openStore(':memory:');
  try {
    const rhythm = createRhythm({ store, enabled: false });
    const handle = createApi({ store, token: 'tok', startedAt: Date.now(), version: 'test', rhythm });
    const call = makeMockApiCall(handle, 'tok');

    const disabledExport = await call('POST', '/v1/rhythm/chart/export', { trackKey: 'wy:100' });
    assert.equal(disabledExport.status, 503);
    assert.equal(disabledExport.json.disabled, true);

    rhythm.setEnabled(true);
    const saved = await call('POST', '/v1/rhythm/chart/save', {
      schema: RHYTHM_CHART_SCHEMA,
      trackKey: 'wy:888',
      modeId: '4k-fall',
      name: '测试导出谱面',
      author: 'Tester',
      difficulty: 'hard',
      bpm: 148,
      notes: [
        { tMs: 400, lane: 0, type: 'tap' },
        { tMs: 800, lane: 3, type: 'hold', endMs: 1600 },
      ],
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.ok, true);

    const exported = await call('POST', '/v1/rhythm/chart/export', {
      trackKey: 'wy:888',
      modeId: '4k-fall',
    });
    assert.equal(exported.status, 200);
    assert.equal(exported.json.source, 'custom');
    assert.equal(exported.json.notesCount, 2);
    const roundTripObj = JSON.parse(exported.json.json);
    assert.equal(roundTripObj.schema, RHYTHM_CHART_SCHEMA);
    assert.equal(roundTripObj.bpm, 148);
    assert.equal(roundTripObj.notes.length, 2);

    const listed = await call('GET', '/v1/rhythm/charts?trackKey=wy:888');
    assert.equal(listed.status, 200);
    assert.equal(listed.json.charts.length, 1);

    const deleted = await call('POST', '/v1/rhythm/chart/delete', { chartId: saved.json.chartId });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.deleted, 1);
  } finally {
    store.close();
  }
});

test('rhythm-onset JS spectral flux & optional WASM ABI loader with transparent fallback', () => {
  // 4-minute 30fps audio (7200 frames)
  const frameCount = 7200;
  const buf = Buffer.alloc(frameCount * 10);
  for (let f = 0; f < frameCount; f++) {
    const base = f * 10;
    if (f % 15 === 0) {
      for (let b = 0; b < 8; b++) buf[base + b] = 220;
      buf[base + 8] = 210;
    } else {
      for (let b = 0; b < 8; b++) buf[base + b] = 20;
      buf[base + 8] = 30;
    }
  }

  const t0 = performance.now();
  const jsRes = scoreAudioOnsetsJs(buf, frameCount);
  const elapsedMs = performance.now() - t0;
  assert.equal(jsRes.engine, 'js');
  assert.equal(jsRes.scores.length, frameCount);
  assert.equal(jsRes.scores[15], 255);
  assert.ok(elapsedMs < 100, '7200 frames pure-JS onset took ' + elapsedMs.toFixed(2) + 'ms');

  // Optional WASM ABI verification (custom mini wasm module)
  const wasmBytes = buildTestOnsetWasmBytes();
  const scorer = loadWasmOnsetModule(wasmBytes);
  assert.ok(scorer, 'loadWasmOnsetModule should load valid ABI wasm');
  const wasmRes = scoreAudioOnsets(buf, 128, { wasmScorer: scorer });
  assert.equal(wasmRes.engine, 'wasm');
  assert.equal(wasmRes.scores.length, 128);
  assert.equal(wasmRes.scores[0], 42);

  // Invalid / missing WASM gracefully returns null and falls back to JS
  assert.equal(loadWasmOnsetModule(Uint8Array.from([1, 2, 3, 4])), null);
  const fallbackRes = scoreAudioOnsets(buf, 64, { wasmLoader: () => null });
  assert.equal(fallbackRes.engine, 'js');

  const info = getOnsetEngineInfo();
  assert.equal(info.activeEngine, 'js');
});

test('P3 C# 5 syntax, non-destructive file-op, and line-count invariants', () => {
  const csFiles = [
    'src/DesktopPetAudio.cs',
    'src/DesktopPetStore.cs',
    'src/DesktopPetWindow.cs',
    'src/DesktopPetHost.cs',
    'src/MainWindow.Pet.cs',
    'src/MainWindow.Rhythm.cs',
    'src/RhythmEngine.cs',
    'src/Core.cs',
  ];
  for (const rel of csFiles) {
    const code = read(rel);
    const stripped = code
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"/g, '""');
    assert.ok(!/\$"[^"\r\n]*\{|\?\.[A-Za-z_]|\?\?=|\bout\s+var\b|\busing\s+var\b|\bnameof\s*\(/.test(stripped),
      rel + ' obeys strict C# 5 syntax');
  }

  // Non-destructive file op check on P3 C# files
  for (const rel of ['src/DesktopPetAudio.cs', 'src/MainWindow.Pet.cs', 'src/DesktopPetWindow.cs']) {
    const code = read(rel);
    assert.ok(!/\b(?:File|Directory)\.(?:Move|Delete)\b/.test(code), rel + ' must never move or delete user files');
  }
  const hostRuntime = read('src/DesktopPetHost.cs').split('internal static class DesktopPetSelfTest')[0];
  assert.ok(!/\b(?:File|Directory)\.(?:Move|Delete)\b/.test(hostRuntime), 'DesktopPetHost runtime must not move/delete files');

  const mainCsLines = read('src/MainWindow.cs').split(/\r?\n/).length;
  assert.ok(mainCsLines <= 1400, 'MainWindow.cs <= 1400 lines (' + mainCsLines + ')');

  const viewsDesktopLines = read('ui/js/views-desktop-ai.js').split(/\r?\n/).length;
  assert.ok(viewsDesktopLines <= 850, 'ui/js/views-desktop-ai.js <= 850 lines (' + viewsDesktopLines + ')');
});
