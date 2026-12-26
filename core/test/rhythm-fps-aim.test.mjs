/* 《音游 · 瞄准靶场》核心算法、原版准星编解码、静态资产契约与 C# 5 红线单元测试。
 * 零网络、零回环监听、兼容沙箱。
 * Run: node --test --test-timeout=15000 core/test/rhythm-fps-aim.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WP_DIR = path.join(ROOT, 'wallpapers', '音游-瞄准靶场');

const AimMath = require(path.join(WP_DIR, 'aim-math.js'));
const XhCodec = require(path.join(WP_DIR, 'crosshair-codec.js'));

test('AimMath: Valorant & CS2 cm/360 equivalence and roundtrip conversion', () => {
  const valSens = 0.35;
  const dpi = 800;
  const csEquiv = AimMath.convertSensitivity(valSens, 'valorant', 'cs2');
  assert.ok(Math.abs(csEquiv - (valSens * 0.07 / 0.022)) < 1e-9);

  const cmVal = AimMath.computeCmPer360(dpi, 'Valorant (无畏契约)', valSens);
  const cmCs = AimMath.computeCmPer360(dpi, 'CS2 (反恐精英)', csEquiv);
  assert.ok(Math.abs(cmVal - cmCs) < 0.001, `expected equal cm/360, got ${cmVal} vs ${cmCs}`);
  assert.ok(Math.abs(cmVal - 46.653) < 0.05);

  const backToVal = AimMath.convertSensitivity(csEquiv, 'cs2', 'valorant');
  assert.ok(Math.abs(backToVal - valSens) < 1e-9);
});

test('AimMath: raw delta signs, pitch clamping, FOV & CS 4:3 stretched ratio', () => {
  const r1 = AimMath.applyRawDelta(0, 0, 100, -50, 'valorant', 0.5);
  assert.ok(Math.abs(r1.yawDeg - 3.5) < 1e-9);
  assert.ok(Math.abs(r1.pitchDeg - 1.75) < 1e-9);

  const clamped = AimMath.applyRawDelta(0, 80, 0, -5000, 'cs2', 2.0);
  assert.equal(clamped.pitchDeg, 85);

  const valProj = AimMath.computeProjectionParams(1920, 1080, 'valorant', true);
  assert.ok(Math.abs(valProj.hFovDeg - 103.0) < 0.01);
  assert.equal(valProj.stretched, false);
  assert.ok(Math.abs(valProj.stretchRatio - 1.0) < 1e-6);

  const csStd = AimMath.computeProjectionParams(1920, 1080, 'cs2', false);
  assert.ok(Math.abs(csStd.hFovDeg - 106.26) < 0.05);
  assert.equal(csStd.stretched, false);

  const csStretch = AimMath.computeProjectionParams(1920, 1080, 'cs2', true);
  assert.equal(csStretch.stretched, true);
  assert.ok(Math.abs(csStretch.hFovDeg - 90.0) < 0.01);
  assert.ok(Math.abs(csStretch.stretchRatio - (4 / 3)) < 1e-6);

  const mat = AimMath.buildPerspectiveMatrix(1920, 1080, 'cs2', true, 0.1, 120);
  assert.equal(mat.length, 16);
  assert.ok(Number.isFinite(mat[0]) && Number.isFinite(mat[5]));
});

test('AimMath: 3D ray-sphere intersection (center, grazing, miss, behind)', () => {
  const origin = [0, 0, 0];
  const center = [0, 0, -14];
  const hitCenter = AimMath.raySphereIntersect(origin, [0, 0, -1], center, 0.5);
  assert.ok(Math.abs(hitCenter - 13.5) < 1e-6);

  const grazingDir = [0.5, 0, -14];
  const gLen = Math.hypot(...grazingDir);
  const hitEdge = AimMath.raySphereIntersect(origin, grazingDir.map((x) => x / gLen), center, 0.5);
  assert.ok(hitEdge > 0);

  const hitMiss = AimMath.raySphereIntersect(origin, [0.4, 0, -1], center, 0.5);
  assert.equal(hitMiss, -1);

  const behind = AimMath.raySphereIntersect(origin, [0, 0, 1], center, 0.5);
  assert.equal(behind, -1);
});

test('CrosshairCodec: Valorant parse & encode roundtrip (preset + custom hex + defaults)', () => {
  const cyan = XhCodec.parseValorantCode('0;P;c;5;h;0;0l;4;0o;2;0a;1;0f;0;1b;0');
  assert.equal(cyan.ok, true);
  assert.equal(cyan.format, 'valorant');
  assert.equal(cyan.spec.colorHex, '#00FFFF');
  assert.equal(cyan.spec.outline, false);
  assert.equal(cyan.spec.innerLength, 4);
  assert.equal(cyan.spec.innerOffset, 2);
  assert.equal(cyan.spec.outerShow, false);

  const custom = XhCodec.parseValorantCode('0;s;1;P;c;8;u;FF33AAFF;d;1;z;3;0b;0;1b;0;S;c;5');
  assert.equal(custom.ok, true);
  assert.equal(custom.spec.colorHex, '#FF33AA');
  assert.equal(custom.spec.outline, true); // Valorant default outline=on
  assert.equal(custom.spec.dot, true);
  assert.equal(custom.spec.dotSize, 3);
  assert.equal(custom.spec.innerShow, false);

  const reEncoded = XhCodec.encodeValorantCode(custom.spec);
  const reparsed = XhCodec.parseValorantCode(reEncoded);
  assert.equal(reparsed.ok, true);
  assert.equal(reparsed.spec.colorHex, '#FF33AA');
  assert.equal(reparsed.spec.dot, true);
  assert.equal(reparsed.spec.dotSize, 3);
  assert.equal(reparsed.spec.innerShow, false);
});

test('CrosshairCodec: CS2 Base57 sharecode roundtrip, checksum rejection & convars', () => {
  assert.equal(XhCodec.CS_DICTIONARY.length, 57);

  const code = XhCodec.encodeCsShareCode({
    gap: -2.0,
    outline: 1.0,
    drawOutline: true,
    colorIdx: 5,
    r: 60,
    g: 255,
    b: 180,
    alpha: 240,
    hasAlpha: true,
    thickness: 0.8,
    style: 4,
    dot: true,
    tStyle: true,
    size: 3.0,
  });
  assert.match(code, /^CSGO(-[A-Za-z0-9]{5}){5}$/);

  const decoded = XhCodec.parseCrosshairCode(code);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.format, 'cs2-code');
  assert.equal(decoded.spec.colorHex, '#3CFF' + 'B4');
  assert.equal(decoded.spec.dot, true);
  assert.equal(decoded.spec.tStyle, true);
  assert.equal(decoded.spec.outline, true);
  assert.equal(decoded.rawCs.gap, -2.0);
  assert.equal(decoded.rawCs.size, 3.0);

  // Tamper one character -> checksum or format must reject
  const last = code.slice(-1);
  const alt = last === 'A' ? 'B' : 'A';
  const tampered = code.slice(0, -1) + alt;
  const bad = XhCodec.parseCsShareCode(tampered);
  assert.equal(bad.ok, false);

  const convar = XhCodec.parseCrosshairCode(
    'cl_crosshaircolor 5; cl_crosshaircolor_r 255; cl_crosshaircolor_g 120; cl_crosshaircolor_b 0; cl_crosshairsize 2.5; cl_crosshairgap -1; cl_crosshair_t 1; cl_crosshairdot 0'
  );
  assert.equal(convar.ok, true);
  assert.equal(convar.format, 'cs2-convar');
  assert.equal(convar.spec.colorHex, '#FF7800');
  assert.equal(convar.spec.tStyle, true);
  assert.equal(convar.spec.innerOffset, 3);
});

test('FPS Aim wallpaper manifest, assets & C# 5 compiler redlines', () => {
  const proj = JSON.parse(fs.readFileSync(path.join(WP_DIR, 'project.json'), 'utf8'));
  assert.equal(proj.type, 'web');
  assert.equal(proj.file, 'index.html');

  const wp = JSON.parse(fs.readFileSync(path.join(WP_DIR, 'wallpaper.json'), 'utf8'));
  assert.ok(wp.capabilities.includes('rhythm'));
  assert.equal(wp.rhythm.modeId, 'fps-aim');
  assert.equal(wp.rhythm.input, 'fps-mouse');
  assert.equal(wp.properties.length, 12);

  const propMap = new Map(wp.properties.map((p) => [p.key, p]));
  assert.equal(propMap.get('sensitivity').type, 'number');
  assert.equal(propMap.get('mouseDpi').type, 'number');
  assert.equal(propMap.get('csStretched4x3').type, 'toggle');
  assert.equal(propMap.get('targetCount').min, 1);
  assert.equal(propMap.get('targetCount').max, 6);
  assert.equal(propMap.get('crosshairCode').type, 'text');

  const html = fs.readFileSync(path.join(WP_DIR, 'index.html'), 'utf8');
  for (const script of ['aim-math.js', 'crosshair-codec.js', 'aim-sfx.js', 'aim-stage-3d.js']) {
    assert.ok(fs.existsSync(path.join(WP_DIR, script)), `missing ${script}`);
    assert.ok(html.includes(`src="${script}"`), `index.html must reference ${script}`);
  }
  assert.ok(html.includes('penguinRhythm'));
  assert.ok(!/https?:\/\//i.test(html), 'wallpaper must stay zero-CDN offline');

  const csFiles = [
    'src/RhythmMouseCapture.cs',
    'src/RhythmInputHook.cs',
    'src/RhythmEngine.cs',
    'src/Properties.cs',
    'src/Sources.cs',
    'src/Engine.cs',
    'src/MainWindow.Rhythm.cs',
    'src/MainWindow.Playback.cs',
  ];
  for (const rel of csFiles) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/(?:^|[\s(=+,;:\[])\$"(?![\s,);:])/.test(code), `${rel} contains interpolated string ($") forbidden in C# 5`);
    assert.ok(!/\?\.[A-Za-z_]/.test(code), `${rel} contains null-conditional (?.) forbidden in C# 5`);
    assert.ok(!/\?\?=/.test(code), `${rel} contains ??= forbidden in C# 5`);
    assert.ok(!/\bout\s+var\b/.test(code), `${rel} contains inline out var forbidden in C# 5`);
    assert.ok(!/\busing\s+var\b/.test(code), `${rel} contains using var forbidden in C# 5`);
  }
});
