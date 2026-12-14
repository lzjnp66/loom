/* §3.7 P2 · 企鹅伴侣桌宠宿主 & 标杆壁纸 2 静态与契约验收测试。
 * Run with: node --test --test-timeout=15000 core/test/p2-pet.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function readPngDims(rel) {
  const buf = fs.readFileSync(path.join(ROOT, rel));
  assert.ok(buf.length >= 24, rel + ' too small to be PNG');
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', rel + ' invalid PNG signature');
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', rel + ' missing IHDR');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const colorType = buf[25];
  return { width, height, colorType };
}

test('C# 5 syntax, line limits, & zero Explorer DLL injection invariants on §3.7 P2 files', () => {
  const csDir = path.join(ROOT, 'src');
  const allCs = fs.readdirSync(csDir)
    .filter((f) => f.endsWith('.cs'))
    .map((f) => read(path.join('src', f)))
    .join('\n');

  assert.ok(!/\b(?:LoadLibrary[AW]?|CreateRemoteThread|PAGE_EXECUTE(?:_READ|_READWRITE|_WRITECOPY)?|WINEVENT_INCONTEXT)\b/.test(allCs),
    'zero Explorer DLL injection symbols across src/*.cs');

  const petCsFiles = [
    'src/DesktopPetStore.cs',
    'src/DesktopPetWindow.cs',
    'src/DesktopPetHost.cs',
    'src/MainWindow.Pet.cs',
    'src/Engine.cs',
    'src/Hotkeys.cs',
    'src/Options.cs',
    'src/Program.cs',
    'src/MainWindow.cs',
    'src/MainWindow.Commands.cs',
    'src/MainWindow.State.cs',
    'src/MainWindow.Video.cs',
  ];
  for (const rel of petCsFiles) {
    const code = read(rel);
    const stripped = code
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"/g, '""');
    assert.ok(!/\bvar\s*\(|(?:^|[\s(=,+?:])\$"[^"\r\n]*\{|\?\.[A-Za-z_]|\bnameof\s*\(|\busing\s+var\b/.test(stripped),
      rel + ' obeys C# 5 syntax rules');
  }

  const mainLines = read('src/MainWindow.cs').split(/\r?\n/).length;
  assert.ok(mainLines <= 1400, 'MainWindow.cs stays within 1400 lines (' + mainLines + ')');
});

test('skin asset path safety & non-destructive policy on desktop pet host', () => {
  const store = read('src/DesktopPetStore.cs');
  assert.ok(store.includes('IsSafeSkinAssetPath(') && store.includes('IndexOf(".."'),
    'DesktopPetStore validates skin asset path traversal');
  const fileOps = store.match(/\b(?:File|Directory)\.(?:Move|Delete)\b/g) || [];
  assert.ok(fileOps.length <= 3, 'DesktopPetStore only uses File.Delete/Move inside atomic SaveState()');
  assert.ok(store.includes('File.WriteAllText(tmp, serialized'), 'DesktopPetStore uses .tmp atomic write');

  const win = read('src/DesktopPetWindow.cs');
  const hostRuntime = read('src/DesktopPetHost.cs').split('internal static class DesktopPetSelfTest')[0];
  const cmd = read('src/MainWindow.Pet.cs');
  for (const [name, src] of [['DesktopPetWindow.cs', win], ['DesktopPetHost.cs', hostRuntime], ['MainWindow.Pet.cs', cmd]]) {
    assert.ok(!/\bFile\.(?:Move|Delete)\b|\bDirectory\.(?:Move|Delete)\b/.test(src),
      name + ' must never move or delete user files on disk');
  }
});

test('zero-overhead default off, hotkeys, dynamic WS_EX_TRANSPARENT, and PluginEventBus wiring', () => {
  const engine = read('src/Engine.cs');
  const hotkeys = read('src/Hotkeys.cs');
  const options = read('src/Options.cs');
  const program = read('src/Program.cs');
  const commands = read('src/MainWindow.Commands.cs');
  const state = read('src/MainWindow.State.cs');
  const main = read('src/MainWindow.cs');
  const video = read('src/MainWindow.Video.cs');
  const win = read('src/DesktopPetWindow.cs');
  const host = read('src/DesktopPetHost.cs');
  const store = read('src/DesktopPetStore.cs');

  assert.ok(options.includes('--no-pet') && options.includes('--pet-selftest'),
    'Options.cs supports --no-pet and --pet-selftest');
  assert.ok(program.includes('DesktopPetSelfTest.Run()'),
    'Program.cs invokes DesktopPetSelfTest before single-instance mutex');
  assert.ok(hotkeys.includes('IdPetToggle = 22') && hotkeys.includes('SetPetToggleHotkey'),
    'Hotkeys.cs exposes IdPetToggle=22 and SetPetToggleHotkey');

  assert.ok(engine.includes('Config.GetBool("pet_enabled", false)'),
    'pet_enabled defaults to false (zero overhead when off)');
  assert.ok(engine.includes('Config.Get("pet_skin", "default-penguin")')
    && engine.includes('Config.GetBool("pet_click_through", false)')
    && engine.includes('Config.GetInt("pet_scale", 100)')
    && engine.includes('Config.GetBool("pet_ai_chat_enabled", true)')
    && engine.includes('Config.Get("pet_voice_mode", "off")')
    && engine.includes('Config.Get("pet_hotkey", "off")'),
    'Engine reads all pet_* ini switches');
  assert.ok(engine.includes('DesktopPet.OnFullscreenOrLock')
    && engine.includes('DesktopPet.OnMusicTick')
    && engine.includes('DesktopPet.SetMotion(')
    && engine.includes('DesktopPet.SetMoodColor(')
    && engine.includes('DesktopPet.Dispose()'),
    'Engine connects fullscreen/lock yield, music tick, motion, mood color, and Dispose');
  assert.ok(main.includes('HookDesktopPetEvents()') && main.includes('InitPetHotkeys(_hotkeys)'),
    'MainWindow wires HookDesktopPetEvents and InitPetHotkeys');
  assert.ok(commands.includes('case "pet":') && commands.includes('case "petEnabled":') && commands.includes('case "petClickThrough":'),
    'MainWindow.Commands routes pet command and settings');
  assert.ok(state.includes('settings["pet"] = _engine.DesktopPet'),
    'MainWindow.State exports pet payload');
  assert.ok(video.includes('case Hotkeys.IdPetToggle:'),
    'MainWindow.Video dispatches IdPetToggle');

  assert.ok(win.includes('AllowsTransparency = true')
    && win.includes('WS_EX_NOACTIVATE')
    && win.includes('WS_EX_TOOLWINDOW')
    && win.includes('WS_EX_TRANSPARENT')
    && win.includes('Chrome_WidgetWin_1')
    && win.includes('TrySuspendAsync()'),
    'DesktopPetWindow preserves transparent Topmost, Chrome_WidgetWin_1 patch, dynamic WS_EX_TRANSPARENT, and TrySuspendAsync');

  assert.ok(store.includes('MinCheerCooldownMs = 2500.0')
    && host.includes('PluginEventBus.TopicRhythmJudge')
    && host.includes('PluginEventBus.TopicRhythmCombo')
    && host.includes('PluginEventBus.TopicRhythmResult')
    && host.includes('PluginEventBus.TopicBossHide'),
    'DesktopPetHost subscribes to PluginEventBus with >= 2.5s cheer cooldown');
});

test('widgets/penguin-pet manifest, default-penguin RGBA PNG sheets, PetRenderer abstraction, and zero idle loop', () => {
  const manifest = JSON.parse(read('widgets/penguin-pet/widget.json'));
  assert.equal(manifest.id, 'penguin-pet');
  assert.equal(manifest.kind, 'pet');
  assert.equal(manifest.entry, 'index.html');
  assert.equal(manifest.defaultEnabled, false);
  assert.equal(manifest.width, 240);
  assert.equal(manifest.height, 280);
  const caps = manifest.capabilities.map((c) => c.toLowerCase());
  for (const cap of ['pet', 'music', 'audio', 'rhythm', 'mood', 'motion', 'aichat', 'voiceslot']) {
    assert.ok(caps.includes(cap), 'penguin-pet declares capability ' + cap);
  }

  const skin = JSON.parse(read('widgets/penguin-pet/skins/default-penguin/skin.json'));
  assert.equal(skin.id, 'default-penguin');
  assert.equal(skin.renderer, 'spritesheet');
  const expectedSheets = {
    idle: [640, 160],
    walk: [640, 160],
    listen: [640, 160],
    cheer: [640, 160],
    happy: [640, 160],
    drag: [320, 160],
  };
  for (const [st, dims] of Object.entries(expectedSheets)) {
    assert.ok(skin.states[st], 'skin.json defines state ' + st);
    const pngRel = path.posix.join('widgets/penguin-pet/skins/default-penguin', skin.states[st].sheet);
    const info = readPngDims(pngRel);
    assert.equal(info.width, dims[0], pngRel + ' width');
    assert.equal(info.height, dims[1], pngRel + ' height');
    assert.equal(info.colorType, 6, pngRel + ' must be RGBA (colorType=6)');
  }

  const rendererJs = read('widgets/penguin-pet/pet-renderer.js');
  const petJs = read('widgets/penguin-pet/pet.js');
  const sandbox = { window: {} };
  sandbox.window = sandbox;
  vm.runInNewContext(rendererJs, sandbox, { filename: 'pet-renderer.js' });
  assert.equal(typeof sandbox.PetRenderer, 'function');
  assert.equal(typeof sandbox.SpriteSheetRenderer, 'function');
  assert.equal(typeof sandbox.Live2DRenderer, 'function');
  const inst = sandbox.PetRendererFactory.create('spritesheet');
  assert.ok(inst instanceof sandbox.PetRenderer, 'SpriteSheetRenderer extends PetRenderer');

  assert.ok(petJs.includes('cancelAnimationFrame') && petJs.includes('petVisibility'),
    'pet.js cancels rAF on hidden/suspended visibility');
});

test('benchmark 2 wallpaper (音游-歌词律动) declares rhythm lyric-bubble contract', () => {
  const wp = JSON.parse(read('wallpapers/音游-歌词律动/wallpaper.json'));
  assert.equal(wp.version, 1);
  assert.ok(Array.isArray(wp.capabilities) && wp.capabilities.includes('rhythm'));
  assert.equal(wp.rhythm.modeId, 'lyric-bubble');
  assert.equal(wp.rhythm.preferredChart, 'lyric');
  assert.equal(wp.rhythm.lanes, 4);

  const html = read('wallpapers/音游-歌词律动/index.html');
  assert.ok(html.includes('window.penguinRhythm')
    && html.includes('reportJudge')
    && html.includes('reportResult')
    && html.includes('onInput')
    && html.includes('pointerdown')
    && html.includes('prefers-reduced-motion'),
    'lyric-bubble wallpaper implements penguinRhythm protocol, 4-key + pointer input, and reduced-motion');
});

test('panel UI integrates pet controls while preserving line limits and style.css invariants', () => {
  const coreJs = read('ui/js/core.js');
  const deskJs = read('ui/js/views-desktop-ai.js');
  const appJs = read('ui/app.js');
  const css = read('ui/style.css');

  assert.ok(coreJs.split(/\r?\n/).length <= 850, 'ui/js/core.js <= 850 lines');
  assert.ok(deskJs.split(/\r?\n/).length <= 850, 'ui/js/views-desktop-ai.js <= 850 lines');
  assert.ok(css.split(/\r?\n/).length < 2700, 'ui/style.css < 2700 lines');
  assert.ok(coreJs.includes('pet: {') && deskJs.includes('petHostControlsHtml('),
    'core.js and views-desktop-ai.js include pet settings and control panel');
  assert.ok(appJs.includes('[data-pet-action]'), 'app.js routes [data-pet-action]');
});
