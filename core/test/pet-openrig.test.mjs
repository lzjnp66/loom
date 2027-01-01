/* OpenRig (rig.json) desktop pet renderer, lazy-load vendor, importer & math unit tests.
 * Run with: node --test --test-timeout=15000 core/test/pet-openrig.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('C# 5 syntax, zero Explorer DLL injection, non-destructive ops, and line budgets', () => {
  const csFiles = [
    'src/DesktopPetSkinImporter.cs',
    'src/DesktopPetStore.cs',
    'src/DesktopPetWindow.cs',
    'src/DesktopPetHost.cs',
    'src/MainWindow.Pet.cs',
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
    'src/MainWindow.Pet.cs',
  ]) {
    assert.ok(!/\b(?:File|Directory)\.(?:Move|Delete)\b/.test(read(rel)),
      rel + ' must never move or delete user files');
  }
  const hostRuntime = read('src/DesktopPetHost.cs').split('internal static class DesktopPetSelfTest')[0];
  assert.ok(!/\b(?:File|Directory)\.(?:Move|Delete)\b/.test(hostRuntime),
    'DesktopPetHost runtime must never move or delete user files');
  const storeOps = read('src/DesktopPetStore.cs').match(/\b(?:File|Directory)\.(?:Move|Delete)\b/g) || [];
  assert.ok(storeOps.length <= 3, 'DesktopPetStore Move/Delete count <= 3 (got ' + storeOps.length + ')');

  assert.ok(read('src/MainWindow.cs').split(/\r?\n/).length <= 1400, 'MainWindow.cs <= 1400 lines');
  assert.ok(read('ui/js/core.js').split(/\r?\n/).length <= 850, 'ui/js/core.js <= 850 lines');
  assert.ok(read('ui/js/views-desktop-ai.js').split(/\r?\n/).length <= 850, 'ui/js/views-desktop-ai.js <= 850 lines');
  assert.ok(read('ui/style.css').split(/\r?\n/).length < 2700, 'ui/style.css < 2700 lines');

  const deskJs = read('ui/js/views-desktop-ai.js');
  assert.ok(deskJs.includes('[OpenRig]'), 'views-desktop-ai.js displays [OpenRig] badge');
  assert.ok(deskJs.includes('rig.json'), 'views-desktop-ai.js tooltip mentions rig.json');

  const petWin = read('src/DesktopPetWindow.cs');
  assert.ok(petWin.includes('"openrig"'), 'DesktopPetWindow enables gaze tracking for openrig');
  assert.ok(petWin.includes('_gazeTimer') && petWin.includes('TimeSpan.FromMilliseconds(16)'),
    'DesktopPetWindow runs dedicated 16ms gaze timer');
  assert.ok(petWin.includes('ScheduleHostPatchDebounced'),
    'DesktopPetWindow debounces host patching during movement');
  const mainPet = read('src/MainWindow.Pet.cs');
  assert.ok(mainPet.includes('rig.json'), 'MainWindow.Pet OpenFileDialog accepts rig.json');
});

test('lazy-load OpenRig vendor bundle is offline, CDN-free, and valid JS', () => {
  const runtimePath = path.join(ROOT, 'widgets/penguin-pet/vendor/openrig-runtime.min.js');
  const licensePath = path.join(ROOT, 'widgets/penguin-pet/vendor/LICENSE.openrig.txt');
  assert.ok(fs.statSync(runtimePath).size > 10000, 'openrig-runtime.min.js must be bundled and non-empty');
  assert.ok(fs.statSync(licensePath).size > 1000, 'LICENSE.openrig.txt must exist');

  const code = read('widgets/penguin-pet/vendor/openrig-runtime.min.js');
  assert.ok(!/cdn\.jsdelivr|storage\.googleapis|mediapipe|https?:\/\//i.test(code),
    'openrig-runtime.min.js must contain zero external CDN / MediaPipe URLs');
  assert.ok(code.includes('LINEAR_MIPMAP_LINEAR'),
    'openrig-runtime.min.js includes trilinear mipmap sampling');
  assert.ok(code.includes('bufferSubData'),
    'openrig-runtime.min.js includes VBO bufferSubData reuse');

  const petHtml = read('widgets/penguin-pet/index.html');
  assert.ok(!petHtml.includes('vendor/openrig-runtime.min.js'),
    'index.html must NOT statically load vendor/openrig-runtime.min.js');
  assert.ok(petHtml.includes('pet-openrig.js'), 'index.html loads pet-openrig.js');
});

test('LoomOpenRigMath pure helpers and factory routing', () => {
  const sandbox = {
    console, Math, Number, String, Boolean, Array, Object, JSON, Date, RegExp, Error, Promise,
    isFinite,
    devicePixelRatio: 1,
    document: {
      head: { appendChild() {} },
      getElementById() { return null; },
      querySelector() { return null; },
      createElement() { return { setAttribute() {}, addEventListener() {} }; },
    },
  };
  sandbox.window = sandbox;

  vm.runInNewContext(read('widgets/penguin-pet/pet-renderer.js'), sandbox, { filename: 'pet-renderer.js' });
  vm.runInNewContext(read('widgets/penguin-pet/pet-live2d.js'), sandbox, { filename: 'pet-live2d.js' });
  vm.runInNewContext(read('widgets/penguin-pet/pet-openrig.js'), sandbox, { filename: 'pet-openrig.js' });

  const math = sandbox.LoomOpenRigMath;
  assert.ok(math, 'LoomOpenRigMath exported');

  // normalizeOpenRigProject fills missing fields from v0.1-v0.3 payloads
  const norm = math.normalizeOpenRigProject({ meta: { name: 'Legacy' }, assets: { a: { path: 'a.png' } } });
  assert.equal(norm.meta.name, 'Legacy');
  assert.equal(norm.meta.canvas.width, 1024);
  assert.equal(norm.meta.canvas.height, 1024);
  assert.ok(Array.isArray(norm.glue) && Array.isArray(norm.physics) && Array.isArray(norm.modifiers));
  assert.ok(norm.presets && typeof norm.presets === 'object');

  // computeOpenRigGazeParams sign convention: +gx = RIGHT, +gy = UP
  const upRight = math.computeOpenRigGazeParams(1, 1, 0, 0, 0.5);
  assert.ok(upRight.ParamAngleX > 0, '+gx produces positive ParamAngleX');
  assert.ok(upRight.ParamAngleY < 0, '+gy (UP) produces negative ParamAngleY for OpenRig canvas Y-down');
  assert.ok(upRight.ParamEyeBallX > 0, '+gx produces positive ParamEyeBallX');
  assert.ok(upRight.ParamEyeBallY > 0, '+gy (UP) produces positive ParamEyeBallY');
  assert.ok(upRight.ParamWind > 0, 'beatPulse > 0.05 drives ParamWind');

  const downLeft = math.computeOpenRigGazeParams(-1, -1, 0, 0, 0);
  assert.ok(downLeft.ParamAngleX < 0);
  assert.ok(downLeft.ParamAngleY > 0);
  assert.ok(downLeft.ParamEyeBallX < 0);
  assert.ok(downLeft.ParamEyeBallY < 0);
  assert.equal(downLeft.ParamWind, undefined);

  // computeOpenRigFraming for 2048x2048 and 1024x1024 bounds keeps feet on taskbar & top bubble clearance
  const f2048 = math.computeOpenRigFraming(2048, 2048, { minX: 600, minY: 190, maxX: 1420, maxY: 1890 }, 240, 280, { scale: 1.0, offsetX: 0, offsetY: 0, dpr: 1 }, 0);
  const footViewY2048 = (1890 - 1024) * f2048.effZoom + 140 + f2048.panY;
  const headViewY2048 = (190 - 1024) * f2048.effZoom + 140 + f2048.panY;
  assert.ok(Math.abs(footViewY2048 - 280 * 0.97) < 1.0, '2048 framing anchors feet near taskbar bottom');
  assert.ok(headViewY2048 >= 280 * 0.14, '2048 framing preserves top bubble clearance');

  const f1024 = math.computeOpenRigFraming(1024, 1024, { minX: 256, minY: 100, maxX: 768, maxY: 950 }, 480, 560, { scale: 1.0, dpr: 2 }, 0);
  const footViewY1024 = (950 - 512) * f1024.effZoom + 280 + f1024.panY;
  assert.ok(Math.abs(footViewY1024 - 560 * 0.97) < 1.0, '1024 framing anchors feet near taskbar bottom');

  // matchOpenRigPreset
  const presets = {
    default: {},
    smile: { ParamEyeLOpen: 0, ParamMouthForm: 1 },
    wave: { ParamWave: 1, ParamAngleZ: 8 },
    shy: { ParamBlush: 1 },
    customCheer: { ParamAngleY: -5 },
  };
  assert.equal(math.matchOpenRigPreset(presets, 'happy', null), 'smile');
  assert.equal(math.matchOpenRigPreset(presets, 'cheer', null), 'wave');
  assert.equal(math.matchOpenRigPreset(presets, 'drag', null), 'shy');
  assert.equal(math.matchOpenRigPreset(presets, 'idle', null), null, 'empty default returns null so auto-breath/blink stay active');
  assert.equal(math.matchOpenRigPreset(presets, 'cheer', { cheer: 'customCheer' }), 'customCheer');

  // Factory routing for both 'openrig' and 'orig'
  const r1 = sandbox.PetRendererFactory.create('openrig');
  const r2 = sandbox.PetRendererFactory.create('orig');
  assert.ok(r1 instanceof sandbox.LoomOpenRigRenderer && r1 instanceof sandbox.PetRenderer);
  assert.ok(r2 instanceof sandbox.LoomOpenRigRenderer && r2 instanceof sandbox.PetRenderer);

  // computeOpenRigLocomotionParams for multi-view vs legacy single-view rigs
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const multiParams = { ParamViewMode: true, ParamWalkSpeed: true, ParamFacing: true };
  assert.deepEqual(plain(math.computeOpenRigLocomotionParams('walk', -1, multiParams)), {
    smooth: { ParamWalkSpeed: 1 },
    immediate: { ParamViewMode: 1, ParamFacing: -1 },
  });
  assert.deepEqual(plain(math.computeOpenRigLocomotionParams('walk', 1, multiParams)), {
    smooth: { ParamWalkSpeed: 1 },
    immediate: { ParamViewMode: 1, ParamFacing: 1 },
  });
  assert.deepEqual(plain(math.computeOpenRigLocomotionParams('idle', -1, multiParams)), {
    smooth: {},
    immediate: { ParamViewMode: 0, ParamWalkSpeed: 0 },
  });
  assert.deepEqual(plain(math.computeOpenRigLocomotionParams('walk', 1, {})), {
    smooth: {},
    immediate: {},
  });
});

test('LoomOpenRigRenderer lifecycle, no-WebGL2 fallback, and fresh canvas swap across Live2D <-> OpenRig', () => {
  function makeCanvas(id) {
    return {
      id,
      className: 'pet-canvas pet-gl-canvas',
      width: 240,
      height: 280,
      hidden: true,
      parentNode: null,
      attrs: new Map(),
      setAttribute(k, v) { this.attrs.set(k, String(v)); },
      getAttribute(k) { return this.attrs.get(k) || null; },
      getContext() { return null; },
      addEventListener() {},
      removeEventListener() {},
    };
  }

  let currentCanvas = makeCanvas('petGlCanvas');
  let replaceCount = 0;
  const parent = {
    replaceChild(newNode, oldNode) {
      assert.equal(oldNode, currentCanvas);
      newNode.parentNode = parent;
      currentCanvas = newNode;
      replaceCount++;
    },
  };
  currentCanvas.parentNode = parent;

  let fallbackDraws = 0;
  const ctx = {
    save() {}, restore() {}, translate() {}, scale() {},
    beginPath() {}, ellipse() {}, fill() {}, fillRect() {}, arc() {}, stroke() {},
    set fillStyle(_v) { fallbackDraws++; },
    set strokeStyle(_v) {},
    set lineWidth(_v) {},
  };

  const sandbox = {
    console, Math, Number, String, Boolean, Array, Object, JSON, Date, RegExp, Error, Promise,
    isFinite,
    devicePixelRatio: 1,
    document: {
      head: { appendChild() {} },
      getElementById(id) { return id === 'petGlCanvas' ? currentCanvas : null; },
      querySelector() { return null; },
      createElement(tag) {
        if (tag === 'canvas') return makeCanvas('');
        return { setAttribute() {}, addEventListener() {} };
      },
    },
  };
  sandbox.window = sandbox;

  vm.runInNewContext(read('widgets/penguin-pet/pet-renderer.js'), sandbox, { filename: 'pet-renderer.js' });
  vm.runInNewContext(read('widgets/penguin-pet/pet-live2d.js'), sandbox, { filename: 'pet-live2d.js' });
  vm.runInNewContext(read('widgets/penguin-pet/pet-openrig.js'), sandbox, { filename: 'pet-openrig.js' });

  // Live2D -> dispose replaces canvas cleanly
  const c0 = currentCanvas;
  const l2d = sandbox.PetRendererFactory.create('live2d');
  l2d.loadSkin({ id: 't-l2d', renderer: 'live2d', live2d: { model: 'model/a.model3.json' } }, 'https://penguin-pet.local/skins/t-l2d');
  l2d.dispose();
  assert.notEqual(currentCanvas, c0, 'Live2D dispose replaces #petGlCanvas with fresh clone');
  assert.equal(currentCanvas.id, 'petGlCanvas');
  assert.equal(currentCanvas.hidden, true);

  // OpenRig headless no-WebGL2 lifecycle & fallback
  const orig = sandbox.PetRendererFactory.create('openrig');
  assert.equal(orig.uses2DCanvas(), true, 'uses2DCanvas is true before OpenRig is ready');
  orig._ready = true;
  orig._renderer = {};
  orig._runtime = {};
  orig._glCanvas = currentCanvas;
  assert.equal(orig.uses2DCanvas(), false, 'uses2DCanvas is false once OpenRig is ready');
  orig._ready = false;
  orig._renderer = null;
  orig._runtime = null;
  assert.equal(orig.uses2DCanvas(), true, 'uses2DCanvas returns true when OpenRig is not ready');
  assert.doesNotThrow(() => {
    orig.loadSkin({ id: 't-orig', renderer: 'openrig', openrig: { rig: 'model/rig.json' } }, 'https://penguin-pet.local/skins/t-orig');
    orig.setOptions({ gazeTracking: true, lipSync: true });
    orig.setGaze(0.4, 0.2);
    orig.setLipSync(0.6, true);
    orig.triggerSpeechEnvelope(1000);
    orig.setBeat(0.5, 0.4, '#5CE1E6');
    orig.onTap(120, 80, 240, 280);
    orig.setVisibility(true, false);
    orig.update(0.016, true);
    orig.render(ctx, 240, 280);
    orig.dispose();
  });
  assert.ok(fallbackDraws > 0, 'headless no-WebGL2 falls back to silhouette drawing');
  assert.equal(currentCanvas.hidden, true);
  assert.ok(replaceCount >= 1, 'canvas replacement occurred cleanly');
});

test('vendored OpenRig runtime executes RigRuntime.step and DriverBlender.step in VM', () => {
  const runtimeCode = read('widgets/penguin-pet/vendor/openrig-runtime.min.js');
  const sb = {
    console, Math, Float32Array, Uint16Array, Map, Set, Array, Object, JSON,
    Number, String, Boolean, Error, Date, Promise, RegExp, isFinite,
    structuredClone: globalThis.structuredClone,
  };
  sb.globalThis = sb;
  vm.runInNewContext(runtimeCode, sb, { filename: 'openrig-runtime.min.js' });

  const api = sb.LoomOpenRig;
  assert.ok(api && api.RigRuntime && api.getBuiltinModifierPlugins && api.DriverBlender && api.PresetBlendDriver);
  assert.ok(api.MotionPlayer && api.MotionParameterDriver, 'MotionPlayer and MotionParameterDriver exported');

  const project = {
    schemaVersion: '0.4.0',
    meta: { name: 'Smoke', canvas: { width: 256, height: 256 } },
    assets: { head: { path: 'assets/head.png', width: 64, height: 64 } },
    parameters: [
      { id: 'ParamAngleX', name: 'X', min: -30, max: 30, default: 0, group: 'Head' },
      { id: 'ParamMouthOpenY', name: 'M', min: 0, max: 1, default: 0, group: 'Mouth' },
    ],
    nodes: [
      {
        id: 'head',
        type: 'mesh',
        name: 'head',
        assetId: 'head',
        position: [96, 96],
        pivot: [0.5, 0.5],
        rotation: 0,
        scale: [1, 1],
        opacity: 1,
        drawOrder: 0,
        visible: true,
        blendMode: 'normal',
        zDepth: 0,
        parentId: null,
        meshSpec: { kind: 'grid', cols: 2, rows: 2 },
      },
    ],
    keyforms: [],
    modifiers: [
      { id: 'b', type: 'breath', enabled: true, bodyIds: ['head'], headIds: [], amplitudeY: 4, scaleAmp: 0.01, periodSec: 3.0 },
    ],
    physics: [],
    glue: [],
    presets: { smile: { ParamAngleX: 12 } },
  };

  const runtime = new api.RigRuntime(project, api.getBuiltinModifierPlugins());
  const blender = new api.DriverBlender(project.parameters, { smoothingHz: 14 });
  const preset = new api.PresetBlendDriver({ id: 'preset', priority: 30 });
  preset.setPreset(project.presets.smile);
  blender.addDriver(preset);

  const overrides = blender.step(0.016);
  assert.ok(overrides.ParamAngleX > 0, 'DriverBlender blends preset target');
  const frame = runtime.step(0.016, overrides, true);
  assert.equal(frame.width, 256);
  assert.equal(frame.height, 256);
  assert.equal(frame.meshes.length, 1);
  assert.ok(frame.meshes[0].vertices.length > 0, 'RigRuntime evaluates mesh vertices');

  // Verify 2-view PartSlot subtree visibility propagation inside VM
  const slotProj = {
    schemaVersion: '0.6.0',
    meta: { name: 'SlotSmoke', canvas: { width: 256, height: 256 } },
    assets: { a: { path: 'assets/a.png', width: 32, height: 32 } },
    parameters: [{ id: 'ParamViewMode', name: 'View', min: 0, max: 1, default: 0, group: 'View' }],
    nodes: [
      { id: 'view_front', type: 'rotation_deformer', name: 'F', parentId: null, position: [0, 0], rotation: 0, scale: [1, 1] },
      { id: 'view_side', type: 'rotation_deformer', name: 'S', parentId: null, position: [0, 0], rotation: 0, scale: [1, 1] },
      { id: 'm_front', type: 'mesh', name: 'MF', parentId: 'view_front', assetId: 'a', position: [0, 0], pivot: [0.5, 0.5], rotation: 0, scale: [1, 1], opacity: 1, drawOrder: 0, visible: true, blendMode: 'normal', zDepth: 0, meshSpec: { kind: 'grid', cols: 2, rows: 2 } },
      { id: 'm_side', type: 'mesh', name: 'MS', parentId: 'view_side', assetId: 'a', position: [0, 0], pivot: [0.5, 0.5], rotation: 0, scale: [1, 1], opacity: 1, drawOrder: 1, visible: true, blendMode: 'normal', zDepth: 0, meshSpec: { kind: 'grid', cols: 2, rows: 2 } },
    ],
    keyforms: [],
    modifiers: [],
    physics: [],
    glue: [],
    motions: [],
    ikConstraints: [],
    slots: [
      {
        id: 'slot_view',
        name: 'View',
        paramId: 'ParamViewMode',
        defaultPartId: 'view_front',
        options: [
          { partId: 'view_front', min: -0.5, max: 0.4999 },
          { partId: 'view_side', min: 0.5, max: 1.5 },
        ],
      },
    ],
    presets: {},
  };
  const slotRt = new api.RigRuntime(slotProj, api.getBuiltinModifierPlugins());
  const fFront = slotRt.step(0, { ParamViewMode: 0 }, false);
  assert.equal(fFront.meshes.find((m) => m.nodeId === 'm_front').visible, true);
  assert.equal(fFront.meshes.find((m) => m.nodeId === 'm_side').visible, false);
  const fSide = slotRt.step(0, { ParamViewMode: 1 }, false);
  assert.equal(fSide.meshes.find((m) => m.nodeId === 'm_front').visible, false);
  assert.equal(fSide.meshes.find((m) => m.nodeId === 'm_side').visible, true);
});
