/* M3 离线单元测试：lyric-service 4 阶段管线、qs-lyric 熔断与预算、全量 C# 5 及结构红线审计
 * Run with: node --test --test-timeout=15000 core/test/lyric-service.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLyricService, resolveQsPolicy } from '../lyric-service.mjs';
import { createQishuLyric, fetchQishuKrc } from '../qs-lyric.mjs';
import { parseLyric } from '../lyric.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const YRC = [
  '[21740,8280](21740,180,0)把(21920,410,0)青(22330,520,0)春(22850,950,0)献(23800,560,0)给(24360,430,0)身(24790,560,0)后(25350,530,0)那(25880,860,0)座(26740,620,0)辉(27360,750,0)煌(28110,140,0)的(28250,630,0)都(28880,1140,0)市',
  '[30260,3000](30260,500,0)别(30760,400,0)再(31160,600,0)哭(31760,900,0)泣',
].join('\n');

const KRC_WY_STYLE = '[19110,5810]<0,330,0>今<400,330,0>天<800,330,0>我 <3520,270,0>寒'
  + '<3790,200,0>夜<3990,260,0>里<4320,290,0>看<4610,280,0>雪<5040,330,0>飘<5480,330,0>过';

const LRC = [
  '[00:19.11]今天我 寒夜里看雪飘过',
  '[00:25.00]怀着冷却了的心窝飘远方',
].join('\n');

function makeStore() {
  const autoMap = new Map();
  const manualMap = new Map();
  return {
    getLyric: (key) => (autoMap.has(key) ? JSON.parse(autoMap.get(key)) : null),
    putLyric: (key, doc) => autoMap.set(key, JSON.stringify(doc)),
    getManualLyric: (key) => (manualMap.has(key) ? JSON.parse(manualMap.get(key)) : null),
    putManualLyric: (key, doc) => manualMap.set(key, JSON.stringify(doc)),
  };
}

function stripCsCommentsAndStrings(src) {
  return src.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|@"(?:""|[^"])*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
    (m) => (m.startsWith('"') || m.startsWith('@"') ? '""' : (m.startsWith("'") ? "''" : '')),
  );
}

test('lyric-service: lx.ask("lyric") filtering by supports/sources vs bare mock', async () => {
  // 1. supports() returns false -> skip lx.ask
  let askCount = 0;
  const svcSupportsFalse = createLyricService({
    store: makeStore(),
    lx: {
      supports: () => false,
      ask: () => { askCount++; return Promise.resolve({ lyric: LRC }); },
    },
    lyricApi: { fetchLyric: async () => ({ lyric: LRC }) },
  });
  await svcSupportsFalse.getLyric({ source: 'tx', id: '1', musicInfo: { id: '1', name: 'A' } });
  assert.equal(askCount, 0, 'must skip lx.ask when lx.supports(source, "lyric") === false');

  // 2. sources() explicitly omits 'lyric' (no supports function) -> skip lx.ask
  let askCount2 = 0;
  const svcSourcesNoLyric = createLyricService({
    store: makeStore(),
    lx: {
      sources: () => [{ name: 's1', sources: { tx: { actions: ['musicUrl'] } } }],
      ask: () => { askCount2++; return Promise.resolve({ lyric: LRC }); },
    },
    lyricApi: { fetchLyric: async () => ({ lyric: LRC }) },
  });
  await svcSourcesNoLyric.getLyric({ source: 'tx', id: '2', musicInfo: { id: '2', name: 'B' } });
  assert.equal(askCount2, 0, 'must skip lx.ask when lx.sources() omits lyric action');

  // 3. bare mock { ask() } -> MUST call lx.ask
  let askCount3 = 0;
  const svcBareMock = createLyricService({
    store: makeStore(),
    lx: {
      ask: async () => { askCount3++; return { lyric: LRC }; },
    },
  });
  const resBare = await svcBareMock.getLyric({ source: 'tx', id: '3', musicInfo: { id: '3', name: 'C' } });
  assert.equal(askCount3, 1, 'must still call lx.ask on bare mock { ask() }');
  assert.equal(resBare.status, 200);
  assert.equal(resBare.body.ok, true);
});

test('lyric-service: cross-source manual lyric and cached yrc/krc reuse (<= 5000ms, gated on !refresh && qsParam === null)', async () => {
  const store = makeStore();
  const yrcDoc = parseLyric(YRC, { providerId: 'lx:wy' });
  yrcDoc.source.wordSync = 'yrc';
  yrcDoc.source.durationMs = 240000;
  store.putLyric('lx:wy:111', yrcDoc);

  let fetchCalls = 0;
  const svc = createLyricService({
    store,
    lx: { supports: () => false, ask: async () => '' },
    lyricApi: {
      fetchLyric: async () => { fetchCalls++; return { lyric: LRC }; },
    },
  });

  // Within 5000ms delta -> reuses orig-cache
  const reused = await svc.getLyric({
    source: 'kw',
    id: '222',
    origSource: 'wy',
    origId: '111',
    musicInfo: { id: '222', name: '私奔', durationMs: 242500 },
  });
  assert.equal(reused.body.from, 'orig-cache');
  assert.equal(reused.body.doc.source.wordSync, 'yrc');
  assert.equal(fetchCalls, 0);

  // Duration delta > 5000ms -> does NOT reuse orig-cache
  const diffDur = await svc.getLyric({
    source: 'kw',
    id: '223',
    origSource: 'wy',
    origId: '111',
    musicInfo: { id: '223', name: '私奔', durationMs: 252000 },
  });
  assert.notEqual(diffDur.body.from, 'orig-cache');
  const callsAfterDiff = fetchCalls;
  assert.ok(callsAfterDiff >= 1, 'must fall through to platform fetch when duration diff > 5000ms');

  // refresh=true or qsParam != null -> bypasses orig-cache
  const refreshed = await svc.getLyric({
    source: 'kw',
    id: '224',
    origSource: 'wy',
    origId: '111',
    refresh: true,
    musicInfo: { id: '224', name: '私奔', durationMs: 240000 },
  });
  assert.notEqual(refreshed.body.from, 'orig-cache');
  assert.ok(fetchCalls > callsAfterDiff, 'refresh=true must bypass orig-cache');

  // Cross-source manual lyric lx:<origSource>:<origId> wins in Stage 1
  const manualDoc = parseLyric(YRC, { providerId: 'manual:wy' });
  manualDoc.source.wordSync = 'manual';
  manualDoc.source.wordByWord = true;
  store.putManualLyric('lx:wy:111', manualDoc);

  const manualRes = await svc.getLyric({
    source: 'kw',
    id: '225',
    origSource: 'wy',
    origId: '111',
    musicInfo: { id: '225', name: '私奔' },
  });
  assert.equal(manualRes.body.manual, true);
  assert.equal(manualRes.body.from, 'manual');
});

test('lyric-service: kw/tx line-LRC upgrades to wy/kg verbatim within 5000ms and respects lyricKgKrc', async () => {
  const mkSearch = (durMs) => ({
    search: async (plat) => {
      if (plat === 'wy') return { tracks: [{ source: 'wy', id: 'wy-1', name: '海阔天空', singer: 'Beyond', durationMs: durMs }] };
      if (plat === 'kg') return { tracks: [{ source: 'kg', id: 'kg-1', name: '海阔天空', singer: 'Beyond', durationMs: durMs }] };
      return { tracks: [] };
    },
  });

  // 1. kw LRC -> wy YRC upgrade (within 5000ms)
  const svcWy = createLyricService({
    store: makeStore(),
    lx: { supports: () => true, ask: async () => ({ lyric: LRC }) },
    lyricApi: {
      fetchLyric: async (plat) => (plat === 'wy' ? { yrc: YRC, lyric: LRC } : null),
    },
    search: mkSearch(326000),
  });
  const upgraded = await svcWy.getLyric({
    source: 'kw',
    id: 'kw-1',
    musicInfo: { id: 'kw-1', name: '海阔天空', singer: 'Beyond', durationMs: 325000 },
  });
  assert.equal(upgraded.body.from, 'platform-yrc');
  assert.equal(upgraded.body.doc.source.wordSync, 'yrc');

  // 2. Duration mismatch (> 5000ms) -> keeps original LRC
  const svcMismatch = createLyricService({
    store: makeStore(),
    lx: { supports: () => true, ask: async () => ({ lyric: LRC }) },
    lyricApi: {
      fetchLyric: async (plat) => (plat === 'wy' ? { yrc: YRC, lyric: LRC } : null),
    },
    search: mkSearch(300000),
  });
  const keptLrc = await svcMismatch.getLyric({
    source: 'kw',
    id: 'kw-2',
    musicInfo: { id: 'kw-2', name: '海阔天空', singer: 'Beyond', durationMs: 325000 },
  });
  assert.equal(keptLrc.body.from, 'script');
  assert.equal(keptLrc.body.doc.source.wordSync, 'lrc-only');

  // 3. lyricKgKrc=false disables kg KRC upgrade while keeping LRC
  let kgFetched = 0;
  const svcNoKg = createLyricService({
    store: makeStore(),
    lx: { supports: () => true, ask: async () => ({ lyric: LRC }) },
    lyricApi: {
      fetchLyric: async (plat) => {
        if (plat === 'kg') { kgFetched++; return { krc: KRC_WY_STYLE }; }
        return null;
      },
    },
    search: mkSearch(325000),
    lyricKgKrc: false,
  });
  const noKgRes = await svcNoKg.getLyric({
    source: 'tx',
    id: 'tx-1',
    musicInfo: { id: 'tx-1', name: '海阔天空', singer: 'Beyond', durationMs: 325000 },
  });
  assert.equal(kgFetched, 0);
  assert.equal(noKgRes.body.doc.source.wordSync, 'lrc-only');
});

test('lyric-service: resolveQsPolicy precedence rules', () => {
  const lrcDoc = { source: { wordSync: 'lrc-only' }, lines: [{ text: 'a' }] };
  const yrcDoc = { source: { wordSync: 'yrc' }, lines: [{ text: 'a' }] };
  const krcDoc = { source: { wordSync: 'krc' }, lines: [{ text: 'a' }] };

  const offDefault = resolveQsPolicy({ qsParam: null, qsAuto: false });
  assert.equal(offDefault.qsMode, 'off');
  assert.equal(offDefault.shouldTry(lrcDoc), false);

  const autoDefault = resolveQsPolicy({ qsParam: null, qsAuto: true });
  assert.equal(autoDefault.qsMode, 'auto');
  assert.equal(autoDefault.shouldTry(lrcDoc), true);
  assert.equal(autoDefault.shouldTry(yrcDoc), false);
  assert.equal(autoDefault.shouldTry(krcDoc), false);

  const explicitAuto = resolveQsPolicy({ qsParam: 'auto', qsAuto: false });
  assert.equal(explicitAuto.qsMode, 'auto');
  assert.equal(explicitAuto.shouldTry(yrcDoc), true);

  const explicitOff = resolveQsPolicy({ qsParam: 'off', qsAuto: true });
  assert.equal(explicitOff.qsMode, 'off');
  assert.equal(explicitOff.shouldTry(lrcDoc), false);

  const forcedId = resolveQsPolicy({ qsParam: '6705077352415627266', qsAuto: false });
  assert.equal(forcedId.qsMode, 'forced');
  assert.equal(forcedId.forcedId, '6705077352415627266');
  assert.equal(forcedId.shouldTry(yrcDoc), true);
});

test('qs-lyric: relay circuit breaker (2x failure -> 10m cooldown, no-match/byId exempt) and 8000ms budget cap', async () => {
  let fakeNow = 1000000;
  let mode = 'empty';
  const calls = [];
  const docTemplate = () => ({
    lines: [{
      text: '今天我 寒夜里看雪飘过',
      start: 0,
      end: 5,
      words: [...'今天我 寒夜里看雪飘过'].map((ch, i) => ({ text: ch, start: i * 0.4, end: (i + 1) * 0.4 })),
    }],
  });

  const qs = createQishuLyric({
    cooldownMs: 10 * 60 * 1000,
    now: () => fakeNow,
    json: async (url) => {
      calls.push(url);
      if (url.includes('api.qishui.com')) {
        if (mode === 'byid-fail') throw new Error('HTTP 502');
        return { lyric: { type: 'krc', content: KRC_WY_STYLE } };
      }
      if (mode === 'empty') return { list: [] };
      if (mode === 'relay-fail') throw new Error('HTTP 502');
      if (mode === 'ok') {
        return { list: [{ id: '6705077352415627266', name: '海阔天空', artist: 'Beyond', duration: 325000 }] };
      }
      return { list: [] };
    },
  });

  // 'no match' never trips the breaker
  for (let i = 0; i < 3; i++) {
    const r = await qs.enhance(docTemplate(), { name: '海阔天空', singer: 'Beyond', interval: 325 });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no match');
  }

  // 2 consecutive relay 5xx errors trip the breaker
  mode = 'relay-fail';
  const f1 = await qs.enhance(docTemplate(), { name: '海阔天空', singer: 'Beyond', interval: 325 });
  const f2 = await qs.enhance(docTemplate(), { name: '海阔天空', singer: 'Beyond', interval: 325 });
  assert.equal(f1.reason, 'error');
  assert.equal(f2.reason, 'error');

  // 3rd call must short-circuit immediately with circuit_open without calling json
  const callsBeforeOpen = calls.length;
  const f3 = await qs.enhance(docTemplate(), { name: '海阔天空', singer: 'Beyond', interval: 325 });
  assert.equal(f3.reason, 'circuit_open');
  assert.equal(calls.length, callsBeforeOpen);

  // Forced ID (fetchQishuById) bypasses circuit breaker and works directly
  const forcedOk = await qs.enhance(docTemplate(), { name: '海阔天空' }, '6705077352415627266');
  assert.equal(forcedOk.ok, true);
  assert.equal(forcedOk.id, '6705077352415627266');

  // Advance past 10-minute cooldown -> relay recovers
  fakeNow += 10 * 60 * 1000 + 1;
  mode = 'ok';
  const recovered = await qs.enhance(docTemplate(), { name: '海阔天空', singer: 'Beyond', interval: 325 });
  assert.equal(recovered.ok, true);

  // fetchQishuKrc budget check: does not sleep 400ms past `until`
  let relayAttempts = 0;
  const t0 = Date.now();
  await assert.rejects(
    () => fetchQishuKrc({
      title: '海阔天空',
      artist: 'Beyond',
      budgetMs: 1000,
      log: () => {},
      json: async () => {
        relayAttempts++;
        await new Promise((r) => setTimeout(r, 1050));
        throw new Error('slow relay fail');
      },
    }),
    /slow relay fail/,
  );
  const elapsed = Date.now() - t0;
  assert.equal(relayAttempts, 1, 'must not retry after budget expired');
  assert.ok(elapsed < 1350, `must not sleep 400ms after budget expired (elapsed=${elapsed}ms)`);
});

test('静态审计：全量 src/*.cs C# 5 语法合规、行数红线与 core/ 零 npm 依赖', () => {
  const srcDir = path.join(ROOT, 'src');
  const csFiles = fs.readdirSync(srcDir).filter((f) => f.endsWith('.cs'));
  assert.ok(csFiles.length >= 10, 'expected C# source files in src/');

  const lineLimitedMainCs = new Set([
    'MainWindow.cs',
    'MainWindow.Commands.cs',
    'MainWindow.Music.cs',
    'MainWindow.Playback.cs',
    'MainWindow.Lx.cs',
    'MainWindow.Ai.cs',
    'MainWindow.LyricLibrary.cs',
    'MainWindow.State.cs',
    'MainWindow.Usability.cs',
    'MainWindow.Download.cs',
    'MainWindow.LyricIO.cs',
    'MainWindow.Reader.cs',
    'MainWindow.MusicAccount.cs',
  ]);

  for (const file of csFiles) {
    const rel = path.join('src', file);
    const src = fs.readFileSync(path.join(srcDir, file), 'utf8');
    if (lineLimitedMainCs.has(file)) {
      const lineCount = src.split(/\r?\n/).length;
      assert.ok(lineCount <= 1400, `${rel} must be <= 1400 lines (got ${lineCount})`);
    }
    const stripped = stripCsCommentsAndStrings(src);
    assert.ok(!/\?\./.test(stripped), `${rel} must not use C# 6 null-conditional ?.`);
    assert.ok(!/\?\?=/.test(stripped), `${rel} must not use C# 8 ??=`);
    assert.ok(!/\bout\s+var\b/.test(stripped), `${rel} must not use C# 7 out var`);
    assert.ok(!/\$@?""/.test(stripped), `${rel} must not use C# 6 interpolated string`);
    assert.ok(!/\bnameof\s*\(/.test(stripped), `${rel} must not use C# 6 nameof`);
    assert.ok(!/System\.Text\.Json/.test(src), `${rel} must not use System.Text.Json`);
    assert.ok(!/=>/.test(stripped), `${rel} must not use C# 6+ =>`);
  }

  const uiJsDir = path.join(ROOT, 'ui', 'js');
  for (const file of fs.readdirSync(uiJsDir).filter((f) => f.endsWith('.js'))) {
    const lines = read(path.join('ui', 'js', file)).split(/\r?\n/).length;
    assert.ok(lines <= 850, `ui/js/${file} must be <= 850 lines (got ${lines})`);
  }
  const appLines = read('ui/app.js').split(/\r?\n/).length;
  assert.ok(appLines <= 850, `ui/app.js must be <= 850 lines (got ${appLines})`);
  const styleLines = read('ui/style.css').split(/\r?\n/).length;
  assert.ok(styleLines < 2700, `ui/style.css must be < 2700 lines (got ${styleLines})`);

  assert.equal(fs.existsSync(path.join(ROOT, 'core', 'node_modules')), false, 'core/ must not have node_modules');
  assert.equal(fs.existsSync(path.join(ROOT, 'node_modules')), false, 'repo root must not have node_modules');
  const pkgPath = path.join(ROOT, 'core', 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    assert.equal(Object.keys(pkg.dependencies || {}).length, 0, 'core/package.json must have 0 dependencies');
  }
});
