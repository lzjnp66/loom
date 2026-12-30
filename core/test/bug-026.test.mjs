/* BUG-026 离线回归测试：单曲播放源偏好（酷我/其他平台重播记忆、防死循环、防覆盖与 UI listKind）
 * Run with: node --test --test-timeout=15000 core/test/bug-026.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function stripCsCommentsAndStrings(src) {
  return src
    .replace(/\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

function makeTarget(attrs) {
  const dataset = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) {
      const camel = k.replace(/^data-/, '').replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
      dataset[camel] = String(v);
    }
  }
  return {
    dataset,
    closest(selector) {
      for (const part of selector.split(',')) {
        const m = part.trim().match(/^\[(data-[a-z0-9-]+)\]$/);
        if (!m) continue;
        const key = m[1].replace(/^data-/, '').replace(/-([a-z0-9])/g, (_, ch) => ch.toUpperCase());
        if (Object.prototype.hasOwnProperty.call(dataset, key)) return this;
      }
      return null;
    },
  };
}

function makeElStub() {
  return {
    scrollTop: 0,
    hidden: true,
    value: '',
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

function runAppClickSandbox() {
  const appJs = read('ui/app.js');
  const sent = [];
  const listeners = new Map();
  const opened = [];

  const lists = {
    results: [{ source: 'kw', id: '324244', name: '海阔天空', singer: 'Beyond' }],
    playlist: [{ source: 'wy', id: '347230', name: '海阔天空', singer: 'Beyond' }],
    queue: [{ source: 'tx', id: '001abc', name: '海阔天空', singer: 'Beyond' }],
    favs: [{ source: 'kg', id: 'HASH123', name: '海阔天空', singer: 'Beyond' }],
  };

  const sandbox = {
    Math, Number, String, Boolean, Array, Object, JSON, Date, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent,
    CSS: { escape: (s) => String(s) },
    setTimeout, clearTimeout,
    location: { search: '' },
    addEventListener() {},
    document: {
      hidden: false,
      activeElement: null,
      addEventListener(type, fn) { listeners.set(type, fn); },
      querySelector() { return makeElStub(); },
      querySelectorAll() { return []; },
      getElementById() { return makeElStub(); },
    },
    window: null,
  };
  sandbox.window = sandbox;
  sandbox.PW = {
    host: { addEventListener() {} },
    mock: false,
    S: { items: [], playlist: { ids: [] }, settings: {}, status: {}, music: { queue: [], track: null } },
    ui: { view: 'library', musicPlatforms: [] },
    motionMql: null,
    send(msg) { sent.push(msg); },
    log() {},
    uiMotionOn: () => true,
    applyMotion() {},
    applyMoodAccent() {},
    updateAmbientBackdrop() {},
    applyPanelTextShadow() {},
    applyWindowTransparency() {},
    reportMiniGeometry() {},
    $: () => makeElStub(),
    itemById: () => null,
    renderWindowState() {},
    toast() {},
    renderHeader() {},
    renderRail() {},
    renderSide() {},
    renderMiniPlayer() {},
    handleShelfClick: () => false,
    handleDeskTabKeydown: () => false,
    listOf(name) { return lists[name] || []; },
    listLabel(name) {
      if (name === 'results') return '搜索结果';
      if (name === 'playlist') return '我的歌单';
      if (name === 'queue') return '播放队列';
      if (name === 'favs') return '我的喜欢';
      return name;
    },
    openPlayer(list, index) { opened.push({ list, index }); },
  };

  vm.runInNewContext(appJs, sandbox, { filename: 'ui/app.js' });
  const clickHandler = listeners.get('click');
  assert.equal(typeof clickHandler, 'function', 'ui/app.js must register a click listener');
  return { clickHandler, sent, opened };
}

test('BUG-026 静态审计：C# 5 语法合规与行数红线', () => {
  const sourcePrefsCs = read('src/SourcePrefs.cs');
  const playbackCs = read('src/MainWindow.Playback.cs');
  const commandsCs = read('src/MainWindow.Commands.cs');
  const appJs = read('ui/app.js');

  assert.ok(playbackCs.split(/\r?\n/).length <= 1400, 'MainWindow.Playback.cs must be <= 1400 lines');
  assert.ok(appJs.split(/\r?\n/).length <= 850, 'ui/app.js must be <= 850 lines');

  for (const [rel, src] of [
    ['src/SourcePrefs.cs', sourcePrefsCs],
    ['src/MainWindow.Playback.cs', playbackCs],
    ['src/MainWindow.Commands.cs', commandsCs],
  ]) {
    const stripped = stripCsCommentsAndStrings(src);
    assert.ok(!/\?\./.test(stripped), rel + ' must not use C# 6 null-conditional ?.');
    assert.ok(!/\?\?=/.test(stripped), rel + ' must not use C# 8 null-coalescing assignment ??=');
    assert.ok(!/\bout\s+var\b/.test(stripped), rel + ' must not use C# 7 out var');
    assert.ok(!/\$""/.test(stripped), rel + ' must not use C# 6 string interpolation $""');
    assert.ok(!/\bnameof\s*\(/.test(stripped), rel + ' must not use C# 6 nameof');
    assert.ok(!/System\.Text\.Json/.test(src), rel + ' must not use System.Text.Json');
    assert.ok(!/=>/.test(stripped), rel + ' must not use C# 6+ expression-bodied members =>');
  }
});

test('BUG-026 SourcePrefsStore 契约：兼容新旧格式、track 精确键、排序歌手键与宽松歌手匹配', () => {
  const cs = read('src/SourcePrefs.cs');
  assert.ok(cs.includes('internal sealed class SourcePrefEntry'));
  assert.ok(cs.includes('internal sealed class SourcePrefsStore'));
  assert.ok(cs.includes('public string Source;'));
  assert.ok(cs.includes('public string Id;'));
  assert.ok(cs.includes('public string MediaMid;'));
  assert.ok(cs.includes('public double DurationMs;'));

  assert.ok(cs.includes('return "track:" + normSource + ":" + normId;'), 'must support track:<source>:<id> key');
  assert.ok(cs.includes('tokens.Sort(StringComparer.Ordinal);'), 'must sort deduplicated singer tokens');
  assert.ok(cs.includes('public static bool SingerMatches(string singerA, string singerB)'));
  assert.ok(cs.includes('public static string LegacyPrefKey(string name, string singer)'));
  assert.ok(cs.includes('if (source == "file") return null;'), 'must ignore local files in Lookup');
  assert.ok(cs.includes('string strVal = pair.Value as string;'), 'must load legacy string format');
  assert.ok(cs.includes('Dictionary<string, object> objVal = pair.Value as Dictionary<string, object>;'), 'must load rich object format');
  assert.ok(cs.includes('obj["source"] = entry.Source;'));
  assert.ok(cs.includes('obj["id"] = entry.Id;'));
  assert.ok(cs.includes('File.Copy(tmp, _path, true);'), 'must atomically save via temp file + copy');
});

test('BUG-026 播放链路契约：快速直播、防死循环、早退兜底、成功落盘与不覆盖偏好', () => {
  const playback = read('src/MainWindow.Playback.cs');
  const commands = read('src/MainWindow.Commands.cs');

  // PlayFromPanel & PlayAt
  assert.ok(playback.includes('string listKind = (Str(message, "listKind") ?? "").Trim();'));
  assert.ok(playback.includes('bool explicitSourcePick = string.Equals(listKind, "results", StringComparison.OrdinalIgnoreCase);'));
  assert.ok(playback.includes('Dictionary<string, object> copy = CloneTrack(_queue[index]);'));
  assert.ok(playback.includes('copy["explicitSourcePick"] = true;'));
  assert.ok(playback.includes('copy["rememberSource"] = true;'));

  // PlayTrack fast path & skip guards & legacy onMissing anti-loop
  const prefGuardIdx = playback.indexOf('if (source != "file" && !explicitPick && !skipPreferred && !isSwitched)');
  const sendStateIdx = playback.indexOf('SendMusicState();', prefGuardIdx);
  const fastPathIdx = playback.indexOf('preferredTrack["fromPreferred"] = true;', prefGuardIdx);
  assert.ok(prefGuardIdx > 0, 'PlayTrack must guard preference lookup against file/explicitPick/skipPreferred/switchFrom');
  assert.ok(fastPathIdx > prefGuardIdx && fastPathIdx < sendStateIdx, 'fast path with pref.Id must run before legacy SendMusicState');
  assert.ok(playback.includes('original["skipPreferred"] = true;'), 'legacy search fallback must set skipPreferred=true to prevent infinite recursion');
  assert.ok(playback.includes('ManualSwitchSource(pref.Source, delegate'), 'legacy search fallback must call ManualSwitchSource');
  assert.ok(playback.includes('}, true);'), 'legacy search fallback must pass isAutoPreferred=true');

  // FinishOpenTrack persistence & trial guard
  assert.ok(playback.includes('if (track != null && !isTrial && !string.IsNullOrEmpty(source) && source != "file" && !string.IsNullOrEmpty(id))'));
  assert.ok(playback.includes('bool shouldRemember = Bool(track, "rememberSource") || (isSwitched && !fromPref);'));
  assert.ok(playback.includes('SourcePrefs().Remember(track, source, id, Str(track, "mediaMid") ?? "", Num(track, "durationMs"));'));

  // TrySwitchSource origSource/switchFrom guard & fromPreferred propagation
  assert.ok(playback.includes('if (attempt > 0)'), 'TrySwitchSource must only exclude origSource/switchFrom when attempt > 0');
  assert.ok(playback.includes('if (track != null && Bool(track, "fromPreferred")) merged["fromPreferred"] = true;'));

  // ManualSwitchSource early-exit onMissing & numeric title check & no premature RememberSource
  const msStart = playback.indexOf('private void ManualSwitchSource(string want, Action onMissing, bool isAutoPreferred)');
  const msEnd = playback.indexOf('private SourcePrefsStore _sourcePrefsStore;', msStart);
  assert.ok(msStart > 0 && msEnd > msStart, 'ManualSwitchSource 3-arg overload must exist');
  const msBody = playback.slice(msStart, msEnd);
  assert.ok(msBody.includes('name == curId && System.Text.RegularExpressions.Regex.IsMatch(name, "^[0-9]+$")'));
  assert.ok(!msBody.includes('RememberSource('), 'ManualSwitchSource must not persist preference before ResolveLx succeeds');
  const onMissingCalls = (msBody.match(/if\s*\(onMissing\s*!=\s*null\)\s*onMissing\(\);/g) || []).length;
  assert.ok(onMissingCalls >= 5, 'ManualSwitchSource must invoke onMissing on all early exits and not-found path (got ' + onMissingCalls + ')');

  // MainWindow.Commands.cs playSource starts sidecar lazily
  const psIdx = commands.indexOf('case "playSource":');
  assert.ok(psIdx > 0);
  const psSnippet = commands.slice(psIdx, psIdx + 220);
  assert.ok(psSnippet.includes('_engine.EnsureCoreStarted("music");'), 'playSource must ensure sidecar is started');
});

test('BUG-026 UI 沙盒：data-music-play 透传 listKind 区分搜索结果与歌单/队列/收藏', () => {
  const { clickHandler, sent, opened } = runAppClickSandbox();

  for (const kind of ['results', 'playlist', 'queue', 'favs']) {
    const target = makeTarget({ 'data-music-play': '0', 'data-music-list': kind });
    clickHandler({ target });
  }

  const playMsgs = sent.filter((m) => m.cmd === 'music');
  assert.equal(playMsgs.length, 4);
  assert.equal(opened.length, 4);
  assert.equal(playMsgs[0].listKind, 'results');
  assert.equal(playMsgs[1].listKind, 'playlist');
  assert.equal(playMsgs[2].listKind, 'queue');
  assert.equal(playMsgs[3].listKind, 'favs');
  for (const msg of playMsgs) {
    assert.equal(msg.action, 'play');
  }
});
