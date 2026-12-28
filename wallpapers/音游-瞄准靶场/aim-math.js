/* 音游 · 瞄准靶场：FPS 灵敏度、视野投影（含 CS 4:3 拉伸）与 3D 射线求交纯数学核心。
 * UMD 导出：浏览器挂载 window.AimMath，Node.js 可直接 require / import 测试。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.AimMath = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this), function () {
  "use strict";

  var DEG2RAD = Math.PI / 180;
  var RAD2DEG = 180 / Math.PI;

  var VAL_VFOV_DEG = 2 * Math.atan(Math.tan((103.0 * 0.5) * DEG2RAD) / (16 / 9)) * RAD2DEG;
  var CS2_VFOV_DEG = 2 * Math.atan(Math.tan((90.0 * 0.5) * DEG2RAD) / (4 / 3)) * RAD2DEG;
  var CS2_HFOV_16X9_DEG = 2 * Math.atan(Math.tan(CS2_VFOV_DEG * 0.5 * DEG2RAD) * (16 / 9)) * RAD2DEG;

  var GAME_PRESETS = {
    valorant: {
      id: "valorant",
      label: "Valorant (无畏契约)",
      mYaw: 0.07,
      mPitch: 0.07,
      hFov16x9: 103.0,
      vFovDeg: VAL_VFOV_DEG
    },
    cs2: {
      id: "cs2",
      label: "CS2 (反恐精英)",
      mYaw: 0.022,
      mPitch: 0.022,
      hFov16x9: CS2_HFOV_16X9_DEG,
      vFovDeg: CS2_VFOV_DEG
    }
  };

  function clamp(v, min, max) {
    if (v < min) return min;
    if (v > max) return max;
    return v;
  }

  function normalizeGameKey(raw) {
    var s = String(raw || "").trim().toLowerCase();
    if (s.indexOf("cs") >= 0 || s.indexOf("反恐") >= 0 || s.indexOf("counter") >= 0) {
      return "cs2";
    }
    return "valorant";
  }

  function getGamePreset(gameKey) {
    return GAME_PRESETS[normalizeGameKey(gameKey)];
  }

  function normalizeYaw(yawDeg) {
    var y = Number(yawDeg) || 0;
    y = y % 360;
    if (y > 180) y -= 360;
    if (y <= -180) y += 360;
    return y;
  }

  function applyRawDelta(yawDeg, pitchDeg, dx, dy, gameKey, sens) {
    var preset = getGamePreset(gameKey);
    var s = Math.max(0.001, Number(sens) || 0.35);
    var nextYaw = (Number(yawDeg) || 0) + (Number(dx) || 0) * s * preset.mYaw;
    var nextPitch = (Number(pitchDeg) || 0) - (Number(dy) || 0) * s * preset.mPitch;
    return {
      yawDeg: normalizeYaw(nextYaw),
      pitchDeg: clamp(nextPitch, -85, 85)
    };
  }

  function computeCmPer360(dpi, gameKey, sens) {
    var preset = getGamePreset(gameKey);
    var d = Math.max(1, Number(dpi) || 800);
    var s = Math.max(0.0001, Number(sens) || 0.35);
    return (2.54 * 360.0) / (d * s * preset.mYaw);
  }

  function convertSensitivity(sens, fromGame, toGame) {
    var from = getGamePreset(fromGame);
    var to = getGamePreset(toGame);
    var s = Number(sens);
    if (!isFinite(s) || s <= 0) return 0;
    return s * (from.mYaw / to.mYaw);
  }

  function computeProjectionParams(width, height, gameKey, csStretched4x3) {
    var preset = getGamePreset(gameKey);
    var w = Math.max(1, Number(width) || 1920);
    var h = Math.max(1, Number(height) || 1080);
    var realAspect = w / h;
    var useStretched = (preset.id === "cs2" && !!csStretched4x3);
    var projAspect = useStretched ? (4 / 3) : realAspect;
    var vFovRad = preset.vFovDeg * DEG2RAD;
    var fy = 1 / Math.tan(vFovRad * 0.5);
    var fx = fy / projAspect;
    var hFovDeg = 2 * Math.atan(1 / fx) * RAD2DEG;
    return {
      fx: fx,
      fy: fy,
      vFovDeg: preset.vFovDeg,
      hFovDeg: hFovDeg,
      realAspect: realAspect,
      projAspect: projAspect,
      stretchRatio: realAspect / projAspect,
      stretched: useStretched
    };
  }

  function buildPerspectiveMatrix(width, height, gameKey, csStretched4x3, near, far) {
    var n = Number(near) || 0.1;
    var f = Number(far) || 120.0;
    var proj = computeProjectionParams(width, height, gameKey, csStretched4x3);
    var out = new Float32Array(16);
    out[0] = proj.fx;
    out[5] = proj.fy;
    out[10] = (f + n) / (n - f);
    out[11] = -1;
    out[14] = (2 * f * n) / (n - f);
    return out;
  }

  function cameraBasis(yawDeg, pitchDeg) {
    var yaw = (Number(yawDeg) || 0) * DEG2RAD;
    var pitch = clamp(Number(pitchDeg) || 0, -85, 85) * DEG2RAD;
    var cp = Math.cos(pitch);
    var sp = Math.sin(pitch);
    var cy = Math.cos(yaw);
    var sy = Math.sin(yaw);

    // 右手系：yaw=0,pitch=0 朝向 -Z；yaw>0 向右转(+X)，pitch>0 抬头(+Y)。
    var forward = [sy * cp, sp, -cy * cp];
    var right = [cy, 0, sy];
    var up = [
      right[1] * forward[2] - right[2] * forward[1],
      right[2] * forward[0] - right[0] * forward[2],
      right[0] * forward[1] - right[1] * forward[0]
    ];
    return { forward: forward, right: right, up: up };
  }

  function cameraForward(yawDeg, pitchDeg) {
    return cameraBasis(yawDeg, pitchDeg).forward;
  }

  function buildViewMatrix(eye, yawDeg, pitchDeg) {
    var e = eye || [0, 0, 0];
    var ex = Number(e[0]) || 0;
    var ey = Number(e[1]) || 0;
    var ez = Number(e[2]) || 0;
    var b = cameraBasis(yawDeg, pitchDeg);
    var r = b.right;
    var u = b.up;
    var f = b.forward;

    // WebGL 列主序 view matrix (相机朝向 -Z_cam = forward)
    var out = new Float32Array(16);
    out[0] = r[0]; out[4] = r[1]; out[8] = r[2];
    out[12] = -(r[0] * ex + r[1] * ey + r[2] * ez);

    out[1] = u[0]; out[5] = u[1]; out[9] = u[2];
    out[13] = -(u[0] * ex + u[1] * ey + u[2] * ez);

    out[2] = -f[0]; out[6] = -f[1]; out[10] = -f[2];
    out[14] = (f[0] * ex + f[1] * ey + f[2] * ez);

    out[3] = 0; out[7] = 0; out[11] = 0; out[15] = 1;
    return out;
  }

  function raySphereIntersect(origin, dir, center, radius) {
    var r = Number(radius) || 0;
    if (r <= 0) return -1;
    var ox = origin[0] - center[0];
    var oy = origin[1] - center[1];
    var oz = origin[2] - center[2];
    var dx = dir[0], dy = dir[1], dz = dir[2];
    var a = dx * dx + dy * dy + dz * dz;
    if (a <= 1e-12) return -1;
    var b = 2 * (ox * dx + oy * dy + oz * dz);
    var c = ox * ox + oy * oy + oz * oz - r * r;
    var disc = b * b - 4 * a * c;
    if (disc < 0) return -1;
    var s = Math.sqrt(disc);
    var t0 = (-b - s) / (2 * a);
    if (t0 >= 0) return t0;
    var t1 = (-b + s) / (2 * a);
    return t1 >= 0 ? t1 : -1;
  }

  function adaptChartNotesForFps(rawNotes, options) {
    if (!Array.isArray(rawNotes) || !rawNotes.length) return [];
    var minGapMs = clamp(Number(options && options.minGapMs) || 420, 180, 1500);
    var cleaned = [];
    for (var i = 0; i < rawNotes.length; i++) {
      var n = rawNotes[i];
      if (!n || typeof n !== "object" || typeof n.tMs !== "number" || !isFinite(n.tMs) || n.tMs < 0) continue;
      cleaned.push({
        id: n.id,
        tMs: n.tMs,
        lane: clamp(Math.floor(Number(n.lane) || 0), 0, 3),
        weight: Number(n.weight) || 0,
        idx: i
      });
    }
    cleaned.sort(function (a, b) {
      return (a.tMs - b.tMs) || (b.weight - a.weight) || (a.idx - b.idx);
    });
    var out = [];
    var lastAcceptedMs = -1e9;
    for (var j = 0; j < cleaned.length; j++) {
      var cur = cleaned[j];
      if (cur.tMs - lastAcceptedMs < minGapMs) continue;
      out.push({
        id: cur.id || ("n_" + out.length),
        tMs: cur.tMs,
        lane: cur.lane,
        type: "tap",
        spawned: false
      });
      lastAcceptedMs = cur.tMs;
    }
    return out;
  }

  function collectDueRhythmNotes(pendingNotes, clkMs, options) {
    var toSpawn = [];
    var skippedPast = 0;
    var skippedCap = 0;
    var unspawnedRemaining = 0;
    if (!Array.isArray(pendingNotes) || typeof clkMs !== "number" || !isFinite(clkMs)) {
      return {
        toSpawn: toSpawn,
        skippedPast: skippedPast,
        skippedCap: skippedCap,
        unspawnedRemaining: unspawnedRemaining
      };
    }
    var approachMs = (options && typeof options.approachMs === "number") ? options.approachMs : 900;
    var lateSkipMs = (options && typeof options.lateSkipMs === "number") ? options.lateSkipMs : 120;
    var currentActive = Math.max(0, Math.floor(Number(options && options.activeCount) || 0));
    var maxConcurrent = Math.max(1, Math.floor(Number(options && options.maxConcurrent) || 3));

    for (var i = 0; i < pendingNotes.length; i++) {
      var n = pendingNotes[i];
      if (!n || n.spawned) continue;
      var dt = n.tMs - clkMs;
      if (dt < -lateSkipMs) {
        n.spawned = true;
        skippedPast++;
        continue;
      }
      if (dt > approachMs) {
        unspawnedRemaining++;
        continue;
      }
      n.spawned = true;
      if (currentActive < maxConcurrent) {
        toSpawn.push(n);
        currentActive++;
      } else {
        skippedCap++;
      }
    }
    return {
      toSpawn: toSpawn,
      skippedPast: skippedPast,
      skippedCap: skippedCap,
      unspawnedRemaining: unspawnedRemaining
    };
  }

  return {
    GAME_PRESETS: GAME_PRESETS,
    clamp: clamp,
    normalizeGameKey: normalizeGameKey,
    getGamePreset: getGamePreset,
    normalizeYaw: normalizeYaw,
    applyRawDelta: applyRawDelta,
    computeCmPer360: computeCmPer360,
    convertSensitivity: convertSensitivity,
    computeProjectionParams: computeProjectionParams,
    buildPerspectiveMatrix: buildPerspectiveMatrix,
    cameraBasis: cameraBasis,
    cameraForward: cameraForward,
    buildViewMatrix: buildViewMatrix,
    raySphereIntersect: raySphereIntersect,
    adaptChartNotesForFps: adaptChartNotesForFps,
    collectDueRhythmNotes: collectDueRhythmNotes
  };
});
