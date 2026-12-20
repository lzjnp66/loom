/* Live2D (Cubism 3/4/5) + Animated GIF/WebP desktop pet skins & importer unit tests.
 * Run with: node --test --test-timeout=15000 core/test/pet-live2d.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('C# 5 syntax, zero Explorer DLL injection, non-destructive ops, and build.cmd refs', () => {
  const csFiles = [
    'src/DesktopPetSkinImporter.cs',
    'src/DesktopPetStore.cs',
    'src/DesktopPetWindow.cs',
    'src/DesktopPetHost.cs',
    'src/DesktopPetAudio.cs',
    'src/MainWindow.Pet.cs',
    'src/Engine.cs',
    'src/MainWindow.Commands.cs',
  ];

  for (const rel of csFiles) {
    const code = read(rel);
    assert.ok(!/\b(?:LoadLibrary[AW]?|CreateRemoteThread|PAGE_EXECUTE(?:_READ|_READWRITE|_WRITECOPY)?|WINEVENT_INCONTEXT)\b/.test(code),
      rel + ' must not contain Explorer DLL injection symbols');
    const stripped = code
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"/g, '""');
    assert.ok(!/(?:^|[\s(=,+?:])\$"[^"\r\n]*\{|\?\.[A-Za-z_]|\?\?=|\bout\s+var\b|\busing\s+var\b|\bnameof\s*\(/.test(stripped),
      rel + ' obeys strict C# 5 syntax');
  }

  for (const rel of [
    'src/DesktopPetSkinImporter.cs',
    'src/DesktopPetWindow.cs',
    'src/DesktopPetAudio.cs',
    'src/MainWindow.Pet.cs',
  ]) {
    const code = read(rel);
    assert.ok(!/\b(?:File|Directory)\.(?:Move|Delete)\b/.test(code),
      rel + ' must never move or delete user files');
  }
  const hostRuntime = read('src/DesktopPetHost.cs').split('internal static class DesktopPetSelfTest')[0];
  assert.ok(!/\b(?:File|Directory)\.(?:Move|Delete)\b/.test(hostRuntime),
    'DesktopPetHost runtime must never move or delete user files');

  const storeOps = read('src/DesktopPetStore.cs').match(/\b(?:File|Directory)\.(?:Move|Delete)\b/g) || [];
  assert.ok(storeOps.length <= 3, 'DesktopPetStore Move/Delete count <= 3 (got ' + storeOps.length + ')');

  const buildCmd = read('build.cmd');
  assert.ok(buildCmd.includes('System.IO.Compression.dll'), 'build.cmd references System.IO.Compression.dll');
  assert.ok(buildCmd.includes('System.IO.Compression.FileSystem.dll'), 'build.cmd references System.IO.Compression.FileSystem.dll');
});

test('line-count budgets and lazy-load Live2D vendor contract', () => {
  assert.ok(read('src/MainWindow.cs').split(/\r?\n/).length <= 1400, 'MainWindow.cs <= 1400 lines');
  assert.ok(read('ui/js/core.js').split(/\r?\n/).length <= 850, 'ui/js/core.js <= 850 lines');
  assert.ok(read('ui/js/views-desktop-ai.js').split(/\r?\n/).length <= 850, 'ui/js/views-desktop-ai.js <= 850 lines');
  assert.ok(read('ui/style.css').split(/\r?\n/).length < 2700, 'ui/style.css < 2700 lines');

  const vendorFiles = [
    'widgets/penguin-pet/vendor/live2dcubismcore.min.js',
    'widgets/penguin-pet/vendor/cubism-framework.min.js',
    'widgets/penguin-pet/vendor/LICENSE.live2d-core.txt',
    'widgets/penguin-pet/vendor/LICENSE.cubism-framework.txt',
  ];
  for (const rel of vendorFiles) {
    const stat = fs.statSync(path.join(ROOT, rel));
    assert.ok(stat.size > 100, rel + ' must exist and be non-empty');
  }

  const petHtml = read('widgets/penguin-pet/index.html');
  assert.ok(!petHtml.includes('vendor/live2dcubismcore.min.js'), 'index.html must NOT statically load live2dcubismcore.min.js');
  assert.ok(!petHtml.includes('vendor/cubism-framework.min.js'), 'index.html must NOT statically load cubism-framework.min.js');
  assert.ok(petHtml.includes('id="petGlCanvas"') && petHtml.includes('id="petMediaImg"'), 'index.html exposes GL and media layers');

  const deskJs = read('ui/js/views-desktop-ai.js');
  assert.ok(deskJs.includes('PET_SCALE_OPTIONS') && deskJs.includes('200'), 'panel supports up to 200% pet scale');
  assert.ok(deskJs.includes('setPetGaze') && deskJs.includes('setPetLipSync'), 'panel exposes gaze and lip-sync switches');
});

test('AnimatedImageRenderer & LoomLive2DRenderer VM contracts and math helpers', () => {
  const attrs = new Map();
  const imgEl = {
    hidden: true,
    src: '',
    style: { transform: '' },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) || null; },
    removeAttribute(k) {
      if (k === 'src') this.src = '';
      attrs.delete(k);
    },
  };
  const glCanvas = {
    hidden: true,
    width: 240,
    height: 280,
    getContext() { return null; },
    addEventListener() {},
    removeEventListener() {},
  };

  let drawImageCalls = 0;
  let fallbackDraws = 0;
  const ctx = {
    save() {},
    restore() {},
    translate() {},
    scale() {},
    beginPath() {},
    ellipse() {},
    fill() {},
    fillRect() {},
    arc() {},
    stroke() {},
    drawImage() { drawImageCalls++; },
    set fillStyle(_v) { fallbackDraws++; },
    set strokeStyle(_v) {},
    set lineWidth(_v) {},
  };

  function FakeImage() {
    this.complete = true;
    this.naturalWidth = 160;
    this.naturalHeight = 160;
    this._src = '';
    this.onload = null;
    this.onerror = null;
  }
  Object.defineProperty(FakeImage.prototype, 'src', {
    get() { return this._src; },
    set(v) {
      this._src = v;
      if (this.onload) this.onload();
    },
  });

  const sandbox = {
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    Date,
    RegExp,
    Error,
    Promise,
    devicePixelRatio: 1,
    Image: FakeImage,
    document: {
      head: { appendChild() {} },
      getElementById(id) {
        if (id === 'petMediaImg') return imgEl;
        if (id === 'petGlCanvas') return glCanvas;
        return null;
      },
      querySelector() { return null; },
      createElement() { return { setAttribute() {}, addEventListener() {} }; },
    },
  };
  sandbox.window = sandbox;

  const rendererJs = read('widgets/penguin-pet/pet-renderer.js');
  const live2dJs = read('widgets/penguin-pet/pet-live2d.js');
  vm.runInNewContext(rendererJs, sandbox, { filename: 'pet-renderer.js' });
  vm.runInNewContext(live2dJs, sandbox, { filename: 'pet-live2d.js' });

  // 1. AnimatedImageRenderer
  const anim = sandbox.PetRendererFactory.create('animated');
  assert.ok(anim instanceof sandbox.PetRenderer, 'AnimatedImageRenderer extends PetRenderer');
  assert.ok(anim instanceof sandbox.AnimatedImageRenderer);

  anim.loadSkin({
    id: 'cat-gif',
    renderer: 'animated',
    display: { scale: 1.0, offsetX: 0, offsetY: 0 },
    states: { idle: { sheet: 'sprites/idle.gif', frames: 1, fps: 1, loop: true } },
  }, 'https://penguin-pet.local/skins/cat-gif');

  // Missing state 'cheer' falls back to 'idle'
  anim.setState('cheer', -1);
  anim.update(0.016, true);
  anim.render(ctx, 240, 280);
  assert.equal(imgEl.hidden, false);
  assert.equal(imgEl.src, 'https://penguin-pet.local/skins/cat-gif/sprites/idle.gif');
  assert.ok(imgEl.style.transform.includes('scale(-1.000,1.000)'), 'transform flips facing cleanly');

  // Reduced motion freezes frame 0 onto canvas and hides <img>
  anim.update(0.016, false);
  anim.render(ctx, 240, 280);
  assert.equal(imgEl.hidden, true);
  assert.ok(drawImageCalls >= 1, 'reduced-motion draws static frame 0 to canvas');

  // Visibility hide & dispose
  anim.update(0.016, true);
  anim.render(ctx, 240, 280);
  assert.equal(imgEl.hidden, false);
  anim.setVisibility(false, true);
  assert.equal(imgEl.hidden, true);
  anim.dispose();
  assert.equal(imgEl.src, '');
  assert.equal(imgEl.hidden, true);

  // 2. LoomLive2DRenderer graceful no-WebGL fallback
  const l2d = sandbox.PetRendererFactory.create('live2d');
  assert.ok(l2d instanceof sandbox.PetRenderer, 'LoomLive2DRenderer extends PetRenderer');
  assert.ok(l2d instanceof sandbox.LoomLive2DRenderer);
  assert.doesNotThrow(() => {
    l2d.loadSkin({ id: 'test-l2d', renderer: 'live2d', live2d: { model: 'model/test.model3.json' } }, 'https://penguin-pet.local/skins/test-l2d');
    l2d.setGaze(0.5, -0.3);
    l2d.setLipSync(0.7, true);
    l2d.triggerSpeechEnvelope(1200);
    l2d.onTap(120, 140, 240, 280);
    l2d.update(0.016, true);
    l2d.render(ctx, 240, 280);
    l2d.dispose();
  });
  assert.ok(fallbackDraws > 0, 'headless no-WebGL falls back to silhouette drawing');
  assert.equal(glCanvas.hidden, true);

  // 3. LoomLive2DMath pure helpers
  const math = sandbox.LoomLive2DMath;
  const g1 = math.smoothGaze(0, 0, 2, -2, 0.05);
  assert.ok(g1.x > 0 && g1.x < 1, 'smoothGaze clamps and smoothly moves X toward +1');
  assert.ok(g1.y < 0 && g1.y > -1, 'smoothGaze clamps and smoothly moves Y toward -1');

  assert.equal(math.computeLipSyncValue({ enabled: false, ttsSpeaking: true, ttsLevel: 0.9 }), 0);
  assert.equal(math.computeLipSyncValue({ enabled: true, ttsSpeaking: true, ttsLevel: 0.85, speechRemaining: 1.0, musicPlaying: true, energy: 0.5 }), 0.85);
  assert.ok(math.computeLipSyncValue({ enabled: true, ttsSpeaking: false, speechRemaining: 1.0, timeSec: 0.2 }) > 0);
  assert.ok(Math.abs(math.computeLipSyncValue({ enabled: true, ttsSpeaking: false, speechRemaining: 0, musicPlaying: true, energy: 0.8 }) - 0.28) < 1e-6);

  assert.equal(math.matchMotionGroup(['Idle', 'TapBody', 'TapHead'], 'happy', null), 'TapHead');
  assert.equal(math.matchMotionGroup(['Idle', 'Wave', 'Jump'], 'cheer', { cheer: 'Jump' }), 'Jump');
  assert.equal(math.matchMotionGroup(['Standby'], 'idle', null), 'Standby');
});
