/* 逐字歌词打歌台（lyric-tapper）核心纯逻辑、契约往返与草稿 API/懒建表单元测试
 * Run with: node --test --test-timeout=15000 "core/test/lyric-tapper.test.mjs"
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';

import {
  SCHEMA,
  tokenizeLyricText,
  normalizeManualDoc,
  exportLyric,
  parseLyric,
} from '../lyric.mjs';
import { openStore } from '../store.mjs';
import { createApi } from '../api.mjs';

const require = createRequire(import.meta.url);
const TapperCore = require('../../widgets/lyric-tapper/tapper-core.js');

function invokeApi(handle, { method = 'GET', url = '/', token = 'tok-test', body = undefined }) {
  return new Promise((resolve, reject) => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
    const req = Readable.from(chunks);
    req.method = method;
    req.url = url;
    req.headers = {
      'x-penguin-token': token,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    };

    const headers = {};
    let statusCode = 200;
    const out = [];
    const res = {
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      writeHead(code, hdrs) {
        statusCode = code;
        if (hdrs) for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = v;
      },
      end(chunk) {
        if (chunk !== undefined) out.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
        const text = Buffer.concat(out).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ status: statusCode, headers, text, json });
      },
    };
    Promise.resolve(handle(req, res)).catch(reject);
  });
}

test('分词器: core.tokenizeLyricText 与 TapperCore.tokenizeLine 一致且文本守恒', () => {
  const samples = [
    '',
    '你好世界',
    "don't stop rock-n-roll 2026!",
    '今晚的 Wind 轻轻吹过「东京」の夜',
    '  Hello,   world!  ',
    '（前奏）사랑해요~',
    'A-B  C... 你好，世界！',
    '「」',
  ];

  for (const s of samples) {
    const a = tokenizeLyricText(s);
    const b = TapperCore.tokenizeLine(s);
    assert.deepEqual(b, a, `两端分词不一致: ${JSON.stringify(s)}`);
    assert.equal(a.join(''), s, `拼接未守恒: ${JSON.stringify(s)}`);
  }

  // 英文单词不得被拆成单字母，空格与标点归属合理
  assert.deepEqual(tokenizeLyricText("don't stop!"), ["don't ", 'stop!']);
  assert.deepEqual(tokenizeLyricText('「你」好'), ['「你」', '好']);
  assert.deepEqual(tokenizeLyricText('rock-n-roll 2026'), ['rock-n-roll ', '2026']);
});

test('TapperEngine: Hold-to-End 拖尾锁定、轻点衔接、反应延迟补偿与 0ms 钳制', () => {
  const model = TapperCore.fromPlainText('你好世界', 10);
  const eng = new TapperCore.TapperEngine(model);

  // 第 0 字：10ms 处按下，-60ms 补偿 -> 钳制为 0s；按住 150ms (>=80ms) 松手锁尾音
  let r = eng.tapDown(10, -60, 'hold');
  assert.equal(r.ok, true);
  assert.equal(eng.state.lines[0].words[0].start, 0);
  r = eng.tapUp(160, -60, 'hold');
  assert.equal(r.ok, true);
  assert.equal(r.locked, true);
  assert.equal(eng.state.lines[0].words[0].end, 0.1);
  assert.equal(eng.state.cursor.word, 1);

  // 第 1 字：轻点（按住 40ms < 80ms），不锁定尾音，等下一字按下自动衔接
  eng.tapDown(1060, -60, 'hold'); // 1.00s
  r = eng.tapUp(1100, -60, 'hold');
  assert.equal(r.locked, false);
  assert.equal(eng.state.lines[0].words[1].endLocked, false);

  // 第 2 字按下在 1560ms (-60 -> 1.50s)，自动收口第 1 字 end=1.50s
  eng.tapDown(1560, -60, 'hold');
  assert.equal(eng.state.lines[0].words[1].end, 1.5);
  assert.equal(eng.state.lines[0].words[2].start, 1.5);

  // markEnd 封尾键直接收口当前按住字并推进光标
  const m = eng.markEnd(2060, -60);
  assert.equal(m.ok, true);
  assert.equal(m.end, 2.0);
  assert.equal(eng.state.lines[0].words[2].endLocked, true);
  assert.equal(eng.state.cursor.word, 3);
});

test('TapperEngine: Tap-Split 模式、undoLastTap、resetLine 与 60 步 Undo/Redo', () => {
  const model = TapperCore.fromPlainText('甲乙丙\n丁戊', 12);
  const eng = new TapperCore.TapperEngine(model);

  // split 模式每次按下立即推光标
  const r1 = eng.tapDown(1060, -60, 'split');
  assert.equal(r1.holding, false);
  assert.equal(eng.state.cursor.word, 1);
  eng.tapDown(1560, -60, 'split');
  assert.equal(eng.state.cursor.word, 2);

  // 撤回上一字
  assert.equal(eng.undoLastTap(), true);
  assert.equal(eng.state.cursor.word, 1);
  assert.equal(eng.state.lines[0].words[1].tapped, false);

  // resetLine 重置整行
  assert.equal(eng.resetLine(0), true);
  assert.equal(eng.state.cursor.line, 0);
  assert.equal(eng.state.cursor.word, 0);
  assert.equal(eng.state.lines[0].words[0].tapped, false);

  // 60 步 Undo/Redo 上限验证
  const big = new TapperCore.TapperEngine(TapperCore.fromPlainText('一二三四五六七八九十', 20));
  for (let i = 0; i < 75; i++) {
    big.shiftAll(0.05);
  }
  let undoCount = 0;
  while (big.undo()) undoCount++;
  assert.equal(undoCount, TapperCore.MAX_UNDO);
  assert.equal(big.canRedo(), true);
  assert.equal(big.redo(), true);
});

test('TapperEngine: 精修边界防交叉(>=20ms)、拆词、合词、整句与全曲平移', () => {
  const doc = {
    schema: SCHEMA,
    offsetMs: 0,
    lines: [
      {
        text: 'hello world',
        start: 1,
        end: 3,
        words: [
          { text: 'hello ', start: 1.0, end: 2.0 },
          { text: 'world', start: 2.0, end: 3.0 },
        ],
      },
      {
        text: '你好',
        start: 4,
        end: 5,
        words: [
          { text: '你', start: 4.0, end: 4.5 },
          { text: '好', start: 4.5, end: 5.0 },
        ],
      },
    ],
    source: { wordByWord: true, wordSync: 'manual' },
  };
  const eng = new TapperCore.TapperEngine(TapperCore.fromLyricDoc(doc, 10));

  // 把第 0 词 end 往右拖过第 1 词 end -> 应钳制在 next.end - 0.02
  eng.shiftWordEdge(0, 0, 'end', 5.0);
  assert.equal(eng.state.lines[0].words[0].end, 2.98);
  assert.equal(eng.state.lines[0].words[1].start, 2.98);
  assert.ok(eng.state.lines[0].words[1].end - eng.state.lines[0].words[1].start >= 0.02 - 1e-6);

  // 把第 1 词 start 往左拉到最小跨度保护
  eng.shiftWordEdge(0, 1, 'start', -10.0);
  assert.ok(eng.state.lines[0].words[1].start >= eng.state.lines[0].words[0].start + 0.02 - 1e-6);

  // 拆词 + 合词文本守恒
  const orig = eng.state.lines[0].text;
  assert.equal(eng.splitWord(0, 0, 3), true);
  assert.equal(eng.state.lines[0].words.map((w) => w.text).join(''), orig);
  assert.equal(eng.mergeWordWithNext(0, 0), true);
  assert.equal(eng.state.lines[0].words.map((w) => w.text).join(''), orig);

  // 整句平移与全曲平移不低于 0
  eng.shiftLine(1, -10);
  assert.equal(eng.state.lines[1].words[0].start, 0);
  eng.shiftAll(0.5);
  assert.equal(eng.state.lines[1].words[0].start, 0.5);
});

test('端到端契约: 半成品与纯文本从零打轴 -> toCanonicalLyricDoc -> normalizeManualDoc -> 四格式导出往返', () => {
  const plain = '你好世界 || Hello world\n今晚的风很轻\n未打第一句\n未打第二句';
  const eng = new TapperCore.TapperEngine(TapperCore.fromPlainText(plain, 24));

  // 只打前 2 句，保留后 2 句未打
  const tList = [1000, 1400, 1800, 2200];
  for (let i = 0; i < tList.length; i++) {
    eng.tapDown(tList[i], -60, 'split');
  }
  const line2 = eng.state.lines[1];
  for (let k = 0; k < line2.words.length; k++) {
    eng.tapDown(4000 + k * 350, -60, 'split');
  }

  const canonical = eng.toCanonicalLyricDoc({ providerId: 'manual' });
  const normalized = normalizeManualDoc(canonical);
  assert.equal(normalized.source.wordSync, 'manual');
  assert.equal(normalized.source.wordByWord, true);
  assert.equal(normalized.lines.length, 4);
  assert.equal(normalized.lines[0].translation, 'Hello world');

  for (const fmt of ['yrc', 'elrc', 'lrc', 'json']) {
    const exp = exportLyric(normalized, fmt, { name: '测试曲', singer: '企鹅', album: '实验' });
    assert.ok(exp.content && exp.content.length > 0, `导出 ${fmt} 不应为空`);
    if (fmt === 'json') {
      const round = normalizeManualDoc(exp.content);
      assert.equal(round.lines.length, 4);
      assert.equal(round.lines[0].text, '你好世界');
    } else if (fmt === 'yrc') {
      const parsed = parseLyric(exp.content);
      assert.equal(parsed.source.wordByWord, true);
      assert.equal(parsed.lines[0].text, '你好世界');
    } else if (fmt === 'elrc') {
      const parsed = parseLyric(exp.content);
      assert.equal(parsed.source.wordByWord, true);
    } else {
      const parsed = parseLyric(exp.content);
      assert.ok(parsed.lines.length >= 4);
    }
  }
});

test('lyric_draft 懒建表 + API 路由读写删 + clearDraft: true 闭环', async () => {
  const store = openStore(':memory:');
  try {
    const hasDraftTable = () => !!store.db.prepare(
      "select 1 from sqlite_master where type = 'table' and name = 'lyric_draft'"
    ).get();

    // 初始未写草稿前绝不建表
    assert.equal(hasDraftTable(), false);

    const handle = createApi({
      store,
      token: 'tok-test',
      startedAt: Date.now(),
      version: 'test',
      lyricManualIo: true,
    });

    // GET 空草稿也不应触发建表
    const g0 = await invokeApi(handle, {
      method: 'GET',
      url: '/v1/lyric/draft?source=wy&id=1001',
    });
    assert.equal(g0.status, 200);
    assert.equal(g0.json.draft, null);
    assert.equal(hasDraftTable(), false);

    // POST 保存草稿 -> 触发懒建表
    const draftObj = {
      offsetMs: 0,
      cursor: { line: 0, word: 2 },
      lines: [
        {
          text: '你好',
          translation: '',
          refStart: 1,
          refEnd: 2,
          words: [
            { text: '你', start: 1, end: 1.4, tapped: true },
            { text: '好', start: 1.4, end: 1.9, tapped: false },
          ],
        },
      ],
    };
    const p1 = await invokeApi(handle, {
      method: 'POST',
      url: '/v1/lyric/draft',
      body: { source: 'wy', id: '1001', title: '测试歌', draft: draftObj },
    });
    assert.equal(p1.status, 200);
    assert.equal(p1.json.ok, true);
    assert.equal(hasDraftTable(), true);
    assert.ok(p1.json.updatedAt > 0);

    // GET 往返一致
    const g1 = await invokeApi(handle, {
      method: 'GET',
      url: '/v1/lyric/draft?source=wy&id=1001',
    });
    assert.equal(g1.status, 200);
    assert.deepEqual(g1.json.draft, draftObj);

    // DELETE 清除草稿
    const d1 = await invokeApi(handle, {
      method: 'POST',
      url: '/v1/lyric/draft/delete',
      body: { source: 'wy', id: '1001' },
    });
    assert.equal(d1.status, 200);
    assert.equal(d1.json.removed, true);

    const g2 = await invokeApi(handle, {
      method: 'GET',
      url: '/v1/lyric/draft?source=wy&id=1001',
    });
    assert.equal(g2.json.draft, null);

    // 再写草稿 -> POST /v1/lyric/manual 带 clearDraft: true 正式保存并自动清理草稿
    await invokeApi(handle, {
      method: 'POST',
      url: '/v1/lyric/draft',
      body: { source: 'wy', id: '1001', title: '测试歌', draft: draftObj },
    });
    const eng = new TapperCore.TapperEngine(TapperCore.fromPlainText('你好', 6));
    eng.tapDown(1000, -60, 'split');
    eng.tapDown(1400, -60, 'split');
    const canonical = eng.toCanonicalLyricDoc({ providerId: 'manual' });

    const m1 = await invokeApi(handle, {
      method: 'POST',
      url: '/v1/lyric/manual',
      body: { source: 'wy', id: '1001', title: '测试歌', doc: canonical, clearDraft: true },
    });
    assert.equal(m1.status, 200);
    assert.equal(m1.json.manual, true);
    assert.equal(m1.json.doc.source.wordSync, 'manual');
    assert.equal(m1.json.doc.source.wordByWord, true);

    const g3 = await invokeApi(handle, {
      method: 'GET',
      url: '/v1/lyric/draft?source=wy&id=1001',
    });
    assert.equal(g3.json.draft, null);
  } finally {
    store.close();
  }
});
