(function (global) {
  "use strict";

  var RUNTIME_SCRIPT_URL = "vendor/openrig-runtime.min.js";
  var runtimeLoadPromise = null;

  function clamp(v, lo, hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
  }

  function fallbackSmoothGaze(curX, curY, targetX, targetY, dtSec) {
    var tx = clamp(Number(targetX) || 0, -1, 1);
    var ty = clamp(Number(targetY) || 0, -1, 1);
    var cx = Number(curX) || 0;
    var cy = Number(curY) || 0;
    var dt = Math.max(0, Math.min(0.1, Number(dtSec) || 0.016));
    var alpha = 1 - Math.exp(-9.5 * dt);
    return {
      x: cx + (tx - cx) * alpha,
      y: cy + (ty - cy) * alpha
    };
  }

  function fallbackComputeLipSyncValue(state) {
    if (!state || state.enabled === false) return 0;
    var raw = 0;
    if (state.ttsSpeaking) {
      var lvl = Number(state.ttsLevel);
      if (lvl > 0.01) {
        raw = lvl;
      } else {
        var ph = Number(state.timeSec) || 0;
        raw = 0.25 + 0.55 * Math.abs(Math.sin(ph * 11.5));
      }
    } else if ((Number(state.speechRemaining) || 0) > 0) {
      var t = Number(state.timeSec) || 0;
      var fade = Math.min(1, Number(state.speechRemaining) / 0.25);
      raw = (0.18 + 0.62 * Math.abs(Math.sin(t * 10.2)) * (0.65 + 0.35 * Math.sin(t * 3.7))) * fade;
    } else if (state.musicPlaying) {
      var e = Number(state.energy) || 0;
      raw = Math.max(0, e * 0.35);
    }
    return clamp(raw, 0, 1);
  }

  function smoothGaze(curX, curY, targetX, targetY, dtSec) {
    if (global.LoomLive2DMath && typeof global.LoomLive2DMath.smoothGaze === "function") {
      return global.LoomLive2DMath.smoothGaze(curX, curY, targetX, targetY, dtSec);
    }
    return fallbackSmoothGaze(curX, curY, targetX, targetY, dtSec);
  }

  function computeLipSyncValue(state) {
    if (global.LoomLive2DMath && typeof global.LoomLive2DMath.computeLipSyncValue === "function") {
      return global.LoomLive2DMath.computeLipSyncValue(state);
    }
    return fallbackComputeLipSyncValue(state);
  }

  function normalizeOpenRigProject(raw) {
    var src = (raw && typeof raw === "object") ? raw : {};
    var metaIn = (src.meta && typeof src.meta === "object") ? src.meta : {};
    var canvasIn = (metaIn.canvas && typeof metaIn.canvas === "object") ? metaIn.canvas : {};
    var cw = Number(canvasIn.width);
    var ch = Number(canvasIn.height);
    var out = {};
    for (var k in src) {
      if (Object.prototype.hasOwnProperty.call(src, k)) out[k] = src[k];
    }
    out.schemaVersion = src.schemaVersion || "0.4.0";
    out.meta = {
      name: typeof metaIn.name === "string" ? metaIn.name : "OpenRig Model",
      canvas: {
        width: (isFinite(cw) && cw > 0) ? cw : 1024,
        height: (isFinite(ch) && ch > 0) ? ch : 1024
      }
    };
    out.assets = (src.assets && typeof src.assets === "object" && !Array.isArray(src.assets)) ? src.assets : {};
    out.parameters = Array.isArray(src.parameters) ? src.parameters : [];
    out.nodes = Array.isArray(src.nodes) ? src.nodes : [];
    out.keyforms = Array.isArray(src.keyforms) ? src.keyforms : [];
    out.modifiers = Array.isArray(src.modifiers) ? src.modifiers : [];
    out.physics = Array.isArray(src.physics) ? src.physics : [];
    out.glue = Array.isArray(src.glue) ? src.glue : [];
    out.motions = Array.isArray(src.motions) ? src.motions : [];
    out.ikConstraints = Array.isArray(src.ikConstraints) ? src.ikConstraints : [];
    out.slots = Array.isArray(src.slots) ? src.slots : [];
    out.presets = (src.presets && typeof src.presets === "object" && !Array.isArray(src.presets)) ? src.presets : {};
    return out;
  }

  function computeOpenRigLocomotionParams(stateName, facing, paramSet) {
    var ps = (paramSet && typeof paramSet === "object") ? paramSet : {};
    var smooth = {};
    var immediate = {};
    var isWalk = stateName === "walk";
    var dir = (facing === -1) ? -1 : 1;

    if (isWalk) {
      if (ps.ParamWalkSpeed) smooth.ParamWalkSpeed = 1;
      if (ps.ParamViewMode) immediate.ParamViewMode = 1;
      if (ps.ParamFacing) immediate.ParamFacing = dir;
    } else {
      if (ps.ParamViewMode) {
        immediate.ParamViewMode = 0;
        if (ps.ParamWalkSpeed) immediate.ParamWalkSpeed = 0;
      } else if (ps.ParamWalkSpeed) {
        smooth.ParamWalkSpeed = 0;
      }
    }
    return { smooth: smooth, immediate: immediate };
  }

  function computeOpenRigGazeParams(gx, gy, walkBias, beatSway, beatPulse) {
    var x = clamp(Number(gx) || 0, -1, 1);
    var y = clamp(Number(gy) || 0, -1, 1);
    var wb = Number(walkBias) || 0;
    var bs = Number(beatSway) || 0;
    var bp = clamp(Number(beatPulse) || 0, 0, 1);
    // OpenRig canvas Y is downward while Loom DesktopPetWindow sends gy > 0 for UP:
    // ParamAngleY negative tilts head up; ParamEyeBallY positive looks up.
    var out = {
      ParamAngleX: clamp((x + wb) * 28, -30, 30),
      ParamAngleY: clamp(-y * 22, -30, 30),
      ParamAngleZ: clamp(x * y * -12 + bs, -30, 30),
      ParamEyeBallX: clamp(x * 0.95, -1, 1),
      ParamEyeBallY: clamp(y * 0.95, -1, 1)
    };
    if (bp > 0.05) {
      out.ParamWind = clamp(bp * 0.65, 0, 1);
    }
    return out;
  }

  function computeOpenRigFraming(frameW, frameH, contentBounds, canvasW, canvasH, cfg, beatPulse) {
    var fw = Math.max(1, Number(frameW) || 1024);
    var fh = Math.max(1, Number(frameH) || 1024);
    var cw = Math.max(1, Number(canvasW) || 240);
    var ch = Math.max(1, Number(canvasH) || 280);
    var c = (cfg && typeof cfg === "object") ? cfg : {};
    var dpr = clamp(Number(c.dpr) || 1, 1, 2);

    var b = contentBounds;
    var minX = (b && isFinite(b.minX)) ? b.minX : 0;
    var minY = (b && isFinite(b.minY)) ? b.minY : 0;
    var maxX = (b && isFinite(b.maxX)) ? b.maxX : fw;
    var maxY = (b && isFinite(b.maxY)) ? b.maxY : fh;
    if (maxX <= minX || maxY <= minY) {
      minX = 0; minY = 0; maxX = fw; maxY = fh;
    }

    var bw = Math.max(1, maxX - minX);
    var bh = Math.max(1, maxY - minY);
    var bcx = (minX + maxX) * 0.5;

    var fitScale = Math.min(cw / fw, ch / fh);
    var targetEffZoom = Math.min((cw * 0.92) / bw, (ch * 0.82) / bh);
    var autoZoom = targetEffZoom / Math.max(1e-6, fitScale);
    var userScale = clamp(Number(c.scale) || 1.0, 0.35, 2.5);
    var zoom = clamp(autoZoom * userScale, 0.25, 6.0);
    var effZoom = zoom * fitScale;

    var offX = (Number(c.offsetX) || 0) * dpr;
    var offY = (Number(c.offsetY) || 0) * dpr;
    var bp = clamp(Number(beatPulse) || 0, 0, 1);

    var panX = (fw * 0.5 - bcx) * effZoom + offX;
    var panY = (ch * 0.97 - (maxY - fh * 0.5) * effZoom - ch * 0.5) + offY - bp * ch * 0.025;

    return {
      zoom: zoom,
      effZoom: effZoom,
      panX: panX,
      panY: panY
    };
  }

  function matchOpenRigPreset(presets, stateName, presetMap) {
    if (!presets || typeof presets !== "object") return null;
    var keys = Object.keys(presets);
    if (keys.length === 0) return null;

    var lowerMap = {};
    for (var i = 0; i < keys.length; i++) {
      lowerMap[keys[i].toLowerCase()] = keys[i];
    }

    function acceptKey(key) {
      if (!key) return null;
      var actual = lowerMap[String(key).toLowerCase()];
      if (!actual) return null;
      var val = presets[actual];
      if (!val || typeof val !== "object" || Object.keys(val).length === 0) return null;
      return actual;
    }

    if (presetMap && stateName && presetMap[stateName]) {
      var explicitKey = lowerMap[String(presetMap[stateName]).toLowerCase()];
      if (explicitKey) {
        return acceptKey(explicitKey);
      }
    }

    var hintsByState = {
      idle: ["default", "idle"],
      listen: ["listen", "music", "default", "idle"],
      walk: ["walk", "move", "default", "idle"],
      happy: ["smile", "happy", "joy", "cheer", "wave"],
      cheer: ["wave", "cheer", "excited", "happy", "smile"],
      drag: ["shy", "surprised", "panic", "shock", "angry", "blink"],
      talk: ["talk", "speak", "smile", "happy"]
    };
    var hints = hintsByState[stateName] || [String(stateName || "default").toLowerCase()];

    for (var h = 0; h < hints.length; h++) {
      var exact = lowerMap[hints[h]];
      if (exact) {
        var val = presets[exact];
        if (!val || typeof val !== "object" || Object.keys(val).length === 0) return null;
        return exact;
      }
    }
    for (var h2 = 0; h2 < hints.length; h2++) {
      var sub = hints[h2].replace(/[_\-\s]/g, "");
      for (var k = 0; k < keys.length; k++) {
        var norm = keys[k].replace(/[_\-\s]/g, "").toLowerCase();
        if (norm.indexOf(sub) >= 0) {
          return acceptKey(keys[k]);
        }
      }
    }
    return null;
  }

  function measureContentBounds(frame) {
    var fw = (frame && frame.width) ? frame.width : 1024;
    var fh = (frame && frame.height) ? frame.height : 1024;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    var meshes = (frame && Array.isArray(frame.meshes)) ? frame.meshes : [];
    for (var i = 0; i < meshes.length; i++) {
      var m = meshes[i];
      if (!m || !m.visible || m.opacity <= 0.001 || !m.vertices) continue;
      var v = m.vertices;
      for (var j = 0; j < v.length; j += 2) {
        var x = v[j];
        var y = v[j + 1];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
    if (!isFinite(minX) || !isFinite(minY) || maxX <= minX || maxY <= minY) {
      return { minX: 0, minY: 0, maxX: fw, maxY: fh };
    }
    return { minX: minX, minY: minY, maxX: maxX, maxY: maxY };
  }

  function loadScriptOnce(src) {
    return new Promise(function (resolve, reject) {
      if (typeof document === "undefined" || !document.head) {
        reject(new Error("DOM unavailable"));
        return;
      }
      var existing = document.querySelector('script[data-loom-src="' + src + '"]');
      if (existing) {
        if (existing.getAttribute("data-loaded") === "1") {
          resolve();
          return;
        }
        existing.addEventListener("load", function () { resolve(); });
        existing.addEventListener("error", function () { reject(new Error("Failed to load " + src)); });
        return;
      }
      var s = document.createElement("script");
      s.src = src;
      s.async = false;
      s.setAttribute("data-loom-src", src);
      s.onload = function () {
        s.setAttribute("data-loaded", "1");
        resolve();
      };
      s.onerror = function () {
        reject(new Error("Failed to load " + src));
      };
      document.head.appendChild(s);
    });
  }

  function ensureOpenRigLoaded() {
    if (global.LoomOpenRig && global.LoomOpenRig.RigRuntime && global.LoomOpenRig.WebGL2RigRenderer) {
      return Promise.resolve();
    }
    if (runtimeLoadPromise) return runtimeLoadPromise;

    runtimeLoadPromise = loadScriptOnce(RUNTIME_SCRIPT_URL)
      .then(function () {
        var r = global.LoomOpenRig;
        if (!r || !r.RigRuntime || !r.WebGL2RigRenderer || !r.DriverBlender || !r.PresetBlendDriver) {
          throw new Error("LoomOpenRig runtime exports missing");
        }
      })
      .catch(function (err) {
        runtimeLoadPromise = null;
        throw err;
      });
    return runtimeLoadPromise;
  }

  function resolveUrl(baseUrl, relPath) {
    var rel = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
    var base = String(baseUrl || "").replace(/\/+$/, "");
    return base ? (base + "/" + rel) : rel;
  }

  function dirnameUrl(pathStr) {
    var p = String(pathStr || "").replace(/\\/g, "/");
    var idx = p.lastIndexOf("/");
    return idx > 0 ? p.slice(0, idx) : "";
  }

  function loadHtmlImage(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error("OpenRig asset load failed: " + url)); };
      img.src = url;
    });
  }

  function replaceGlCanvas(el) {
    if (!el || !el.parentNode || typeof document === "undefined" || typeof document.createElement !== "function") {
      if (el) el.hidden = true;
      return el;
    }
    var fresh = document.createElement("canvas");
    fresh.id = el.id || "petGlCanvas";
    fresh.className = el.className || "pet-canvas pet-gl-canvas";
    fresh.width = el.width || 240;
    fresh.height = el.height || 280;
    if (fresh.setAttribute) fresh.setAttribute("aria-hidden", "true");
    fresh.hidden = true;
    el.parentNode.replaceChild(fresh, el);
    return fresh;
  }

  function LoomOpenRigRenderer() {
    global.PetRenderer.call(this);
    this._glCanvas = null;
    this._renderer = null;
    this._runtime = null;
    this._project = null;
    this._blender = null;
    this._presetDriver = null;
    this._contentBounds = null;
    this._lastFrame = null;
    this._paramSet = {};

    this._ready = false;
    this._failed = false;
    this._disposed = false;
    this._contextLost = false;
    this._loadGen = 0;

    this._visible = true;
    this._suspended = false;
    this._motionEnabled = true;
    this._gazeEnabled = true;
    this._lipSyncEnabled = true;

    this._targetGazeX = 0;
    this._targetGazeY = 0;
    this._gazeX = 0;
    this._gazeY = 0;

    this._ttsSpeaking = false;
    this._ttsLevel = 0;
    this._speechRemaining = 0;
    this._mouthOpen = 0;
    this._musicPlaying = false;
    this._energy = 0;
    this._timeSec = 0;
    this._tapHoldRemaining = 0;

    this._onContextLostBound = null;
    this._onContextRestoredBound = null;
  }
  LoomOpenRigRenderer.prototype = Object.create(global.PetRenderer.prototype);
  LoomOpenRigRenderer.prototype.constructor = LoomOpenRigRenderer;

  LoomOpenRigRenderer.prototype._acquireGlCanvas = function () {
    if (typeof document === "undefined" || !document.getElementById) return null;
    var existing = document.getElementById("petGlCanvas");
    if (!existing) return null;
    this._glCanvas = replaceGlCanvas(existing);
    return this._glCanvas;
  };

  LoomOpenRigRenderer.prototype.needsContinuousLoop = function () {
    return this._ready && !this._failed && this._motionEnabled && this._visible && !this._suspended;
  };

  LoomOpenRigRenderer.prototype.uses2DCanvas = function () {
    return !this._ready || this._failed || !this._renderer || !this._runtime || this._contextLost || !this._glCanvas;
  };

  LoomOpenRigRenderer.prototype.setOptions = function (opts) {
    if (!opts) return;
    if (typeof opts.gazeTracking === "boolean") {
      this._gazeEnabled = opts.gazeTracking;
      if (!this._gazeEnabled) {
        this._targetGazeX = 0;
        this._targetGazeY = 0;
      }
    }
    if (typeof opts.lipSync === "boolean") {
      this._lipSyncEnabled = opts.lipSync;
      if (!this._lipSyncEnabled) {
        this._ttsSpeaking = false;
        this._ttsLevel = 0;
        this._speechRemaining = 0;
        this._mouthOpen = 0;
      }
    }
  };

  LoomOpenRigRenderer.prototype.setGaze = function (x, y) {
    if (!this._gazeEnabled) {
      this._targetGazeX = 0;
      this._targetGazeY = 0;
      return;
    }
    this._targetGazeX = clamp(Number(x) || 0, -1, 1);
    this._targetGazeY = clamp(Number(y) || 0, -1, 1);
  };

  LoomOpenRigRenderer.prototype.setLipSync = function (level, speaking) {
    this._ttsSpeaking = !!speaking;
    this._ttsLevel = speaking ? clamp(Number(level) || 0, 0, 1) : 0;
  };

  LoomOpenRigRenderer.prototype.triggerSpeechEnvelope = function (durationMs) {
    if (!this._lipSyncEnabled) return;
    var sec = Math.max(0.4, Math.min(4.0, (Number(durationMs) || 1800) / 1000));
    this._speechRemaining = Math.max(this._speechRemaining, sec);
  };

  LoomOpenRigRenderer.prototype.setBeat = function (beat, energy, accent) {
    global.PetRenderer.prototype.setBeat.call(this, beat, energy, accent);
    this._energy = clamp(Number(energy) || 0, 0, 1);
    this._musicPlaying = (Number(energy) || 0) > 0.01 || (Number(beat) || 0) > 0.01;
  };

  LoomOpenRigRenderer.prototype.setVisibility = function (visible, suspended) {
    this._visible = visible !== false;
    this._suspended = !!suspended;
    if (this._glCanvas) {
      this._glCanvas.hidden = !this._ready || !this._visible || this._suspended || this._failed;
    }
  };

  LoomOpenRigRenderer.prototype._applyPresetForState = function (stateName) {
    if (!this._presetDriver || !this._project) return;
    var pMap = (this.skin && this.skin.openrig && this.skin.openrig.presetMap) ? this.skin.openrig.presetMap : null;
    var key = matchOpenRigPreset(this._project.presets, stateName, pMap);
    if (key && this._project.presets[key]) {
      this._presetDriver.setPreset(this._project.presets[key]);
    } else {
      this._presetDriver.setPreset(null);
    }
  };

  LoomOpenRigRenderer.prototype.setState = function (stateName, facing) {
    var prev = this.stateName;
    global.PetRenderer.prototype.setState.call(this, stateName, facing);
    if (!this._ready || stateName === prev) return;
    if (this._tapHoldRemaining <= 0) {
      this._applyPresetForState(stateName);
    }
  };

  LoomOpenRigRenderer.prototype.onTap = function (localX, localY, width, height) {
    if (!this._ready || !this._project || !this._presetDriver) return;
    var h = Math.max(1, Number(height) || 280);
    var isHead = (Number(localY) / h) <= 0.42;
    var pMap = (this.skin && this.skin.openrig && this.skin.openrig.presetMap) ? this.skin.openrig.presetMap : null;
    var key = isHead
      ? matchOpenRigPreset(this._project.presets, "happy", pMap)
      : (matchOpenRigPreset(this._project.presets, "cheer", pMap) || matchOpenRigPreset(this._project.presets, "happy", pMap));
    if (key && this._project.presets[key]) {
      this._tapHoldRemaining = 1.8;
      this._presetDriver.setPreset(this._project.presets[key]);
    }
  };

  LoomOpenRigRenderer.prototype.loadSkin = function (skin, skinBaseUrl) {
    this._releaseModelResources();
    global.PetRenderer.prototype.loadSkin.call(this, skin, skinBaseUrl);
    this._ready = false;
    this._failed = false;
    this._disposed = false;
    this._contextLost = false;
    var gen = ++this._loadGen;

    var cfg = skin && skin.openrig ? skin.openrig : null;
    if (!cfg || !cfg.rig || typeof WebGL2RenderingContext === "undefined") {
      this._failed = true;
      return;
    }

    var canvas = this._acquireGlCanvas();
    if (!canvas) {
      this._failed = true;
      return;
    }

    var self = this;
    var rigUrl = resolveUrl(skinBaseUrl, cfg.rig);
    var rigBaseUrl = resolveUrl(skinBaseUrl, dirnameUrl(cfg.rig));

    ensureOpenRigLoaded()
      .then(function () {
        if (gen !== self._loadGen || self._disposed) return null;
        return fetch(rigUrl).then(function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status + " for " + rigUrl);
          return res.json();
        });
      })
      .then(function (rawRig) {
        if (!rawRig || gen !== self._loadGen || self._disposed) return null;
        return self._assembleRig(gen, rawRig, rigBaseUrl, cfg);
      })
      .catch(function (err) {
        if (gen !== self._loadGen || self._disposed) return;
        self._failed = true;
        self._ready = false;
        if (self._glCanvas) self._glCanvas.hidden = true;
        if (typeof console !== "undefined" && console.warn) {
          console.warn("openrig: load failed:", err && err.message ? err.message : err);
        }
      });
  };

  LoomOpenRigRenderer.prototype._assembleRig = function (gen, rawRig, rigBaseUrl, cfg) {
    var self = this;
    var api = global.LoomOpenRig;
    var project = normalizeOpenRigProject(rawRig);
    var assetIds = Object.keys(project.assets);
    if (assetIds.length === 0) throw new Error("OpenRig rig.json has no assets");

    var loadedImages = {};
    var promises = assetIds.map(function (assetId) {
      var def = project.assets[assetId];
      if (!def || !def.path) return Promise.resolve();
      return loadHtmlImage(resolveUrl(rigBaseUrl, def.path)).then(function (img) {
        loadedImages[assetId] = img;
      });
    });

    return Promise.all(promises).then(function () {
      if (gen !== self._loadGen || self._disposed) return;
      var canvas = self._glCanvas;
      if (!canvas) throw new Error("Missing OpenRig canvas");

      var useAtlas = cfg.useAtlas !== false;
      var renderer = new api.WebGL2RigRenderer(canvas, {
        useAtlas: useAtlas,
        preserveDrawingBuffer: false,
        mipmaps: true
      });
      var runtime = new api.RigRuntime(project, api.getBuiltinModifierPlugins());
      renderer.uploadTextures(loadedImages, { useAtlas: useAtlas, mipmaps: true });
      for (var imgKey in loadedImages) {
        if (Object.prototype.hasOwnProperty.call(loadedImages, imgKey)) {
          var im = loadedImages[imgKey];
          if (im) {
            im.onload = null;
            im.onerror = null;
          }
          delete loadedImages[imgKey];
        }
      }

      var restFrame = runtime.step(0, {}, false);
      var bounds = measureContentBounds(restFrame);

      var paramSet = {};
      if (Array.isArray(project.parameters)) {
        for (var pi = 0; pi < project.parameters.length; pi++) {
          if (project.parameters[pi] && project.parameters[pi].id) {
            paramSet[project.parameters[pi].id] = true;
          }
        }
      }
      if (typeof runtime.getAllParameters === "function") {
        var allParams = runtime.getAllParameters();
        if (Array.isArray(allParams)) {
          for (var ai = 0; ai < allParams.length; ai++) {
            if (allParams[ai] && allParams[ai].id) {
              paramSet[allParams[ai].id] = true;
            }
          }
        }
      }
      self._paramSet = paramSet;

      var blender = new api.DriverBlender(project.parameters, { smoothingHz: 14 });
      var gazeDriver = {
        id: "loom-gaze",
        kind: "mouse",
        priority: 10,
        getStatus: function () { return "active"; },
        getError: function () { return null; },
        connect: function () { return Promise.resolve(); },
        sample: function () {
          if (!self._motionEnabled) return {};
          var gx = self._gazeEnabled ? self._gazeX : 0;
          var gy = self._gazeEnabled ? self._gazeY : 0;
          if (!self._gazeEnabled && self.beatPulse <= 0.05) return {};
          var beatSway = self.beatPulse * Math.sin(self._timeSec * 8.0) * 6.0;
          if (self.stateName === "walk" && self._paramSet && self._paramSet.ParamViewMode) {
            var sideSign = self.facing === -1 ? -1 : 1;
            return computeOpenRigGazeParams(gx * sideSign * 0.35, gy * 0.35, 0, beatSway, self.beatPulse);
          }
          var walkBias = (self.stateName === "walk") ? (self.facing * 0.28) : 0;
          return computeOpenRigGazeParams(gx, gy, walkBias, beatSway, self.beatPulse);
        },
        dispose: function () {}
      };
      var presetDriver = new api.PresetBlendDriver({ id: "preset", priority: 30 });
      var walkDriver = {
        id: "loom-walk",
        kind: "locomotion",
        priority: 40,
        getStatus: function () { return "active"; },
        getError: function () { return null; },
        connect: function () { return Promise.resolve(); },
        sample: function () {
          if (!self._motionEnabled) return {};
          return computeOpenRigLocomotionParams(self.stateName, self.facing, self._paramSet).smooth;
        },
        dispose: function () {}
      };
      var lipSyncDriver = {
        id: "loom-lipsync",
        kind: "mic",
        priority: 60,
        getStatus: function () { return "active"; },
        getError: function () { return null; },
        connect: function () { return Promise.resolve(); },
        sample: function () {
          if (!self._lipSyncEnabled || self._mouthOpen <= 0.01) return {};
          return { ParamMouthOpenY: self._mouthOpen };
        },
        dispose: function () {}
      };

      blender.addDriver(gazeDriver);
      blender.addDriver(presetDriver);
      blender.addDriver(walkDriver);
      blender.addDriver(lipSyncDriver);

      self._onContextLostBound = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        self._contextLost = true;
        self._ready = false;
      };
      self._onContextRestoredBound = function () {
        self._contextLost = false;
        if (self.skin && !self._disposed) {
          self.loadSkin(self.skin, self.skinBaseUrl);
        }
      };
      canvas.addEventListener("webglcontextlost", self._onContextLostBound, false);
      canvas.addEventListener("webglcontextrestored", self._onContextRestoredBound, false);

      self._project = project;
      self._renderer = renderer;
      self._runtime = runtime;
      self._blender = blender;
      self._presetDriver = presetDriver;
      self._contentBounds = bounds;
      self._lastFrame = restFrame;
      self._ready = true;
      self._failed = false;
      self._applyPresetForState(self.stateName);

      if (self._glCanvas) {
        self._glCanvas.hidden = !self._visible || self._suspended;
      }
      if (typeof self.onReady === "function") {
        self.onReady();
      }
    });
  };

  LoomOpenRigRenderer.prototype.update = function (dtSec, motionEnabled) {
    this._motionEnabled = !!motionEnabled;
    global.PetRenderer.prototype.update.call(this, dtSec, motionEnabled);
    var dt = Math.max(0.001, Math.min(0.05, Number(dtSec) || 0.016));
    this._timeSec += dt;

    if (this._speechRemaining > 0) this._speechRemaining = Math.max(0, this._speechRemaining - dt);
    if (this._tapHoldRemaining > 0) {
      this._tapHoldRemaining = Math.max(0, this._tapHoldRemaining - dt);
      if (this._tapHoldRemaining === 0 && this._ready) {
        this._applyPresetForState(this.stateName);
      }
    }

    var smoothed = smoothGaze(this._gazeX, this._gazeY, this._targetGazeX, this._targetGazeY, dt);
    this._gazeX = smoothed.x;
    this._gazeY = smoothed.y;
    this._mouthOpen = computeLipSyncValue({
      enabled: this._lipSyncEnabled,
      ttsSpeaking: this._ttsSpeaking,
      ttsLevel: this._ttsLevel,
      speechRemaining: this._speechRemaining,
      musicPlaying: this._musicPlaying,
      energy: this._energy,
      timeSec: this._timeSec
    });

    if (!this._ready || !this._runtime || !this._blender || this._contextLost || !this._visible || this._suspended) {
      return;
    }

    if (!motionEnabled) {
      this._lastFrame = this._runtime.step(0, {}, false);
      return;
    }

    var loco = computeOpenRigLocomotionParams(this.stateName, this.facing, this._paramSet);
    var overrides = this._blender.step(dt, loco.immediate);
    this._lastFrame = this._runtime.step(dt, overrides, true);
  };

  LoomOpenRigRenderer.prototype.render = function (ctx, width, height) {
    if (!this._ready || this._failed || !this._renderer || !this._runtime || this._contextLost || !this._glCanvas) {
      if (this._glCanvas) this._glCanvas.hidden = true;
      if (typeof global.drawFallbackPenguin === "function") {
        global.drawFallbackPenguin(ctx, width, height, this.stateName, this.facing, this.beatPulse, this.accent);
      }
      return;
    }

    if (!this._visible || this._suspended) {
      this._glCanvas.hidden = true;
      return;
    }
    this._glCanvas.hidden = false;

    var dpr = Math.min(2, global.devicePixelRatio || 1);
    var pw = Math.max(1, Math.round(width * dpr));
    var ph = Math.max(1, Math.round(height * dpr));
    if (this._glCanvas.width !== pw || this._glCanvas.height !== ph) {
      this._glCanvas.width = pw;
      this._glCanvas.height = ph;
    }

    var frame = this._lastFrame || this._runtime.step(0, {}, false);
    var cfg = (this.skin && this.skin.openrig) ? this.skin.openrig : {};
    var framingCfg = {
      scale: cfg.scale,
      offsetX: cfg.offsetX,
      offsetY: cfg.offsetY,
      dpr: dpr
    };
    var framing = computeOpenRigFraming(frame.width, frame.height, this._contentBounds, pw, ph, framingCfg, this.beatPulse);

    this._renderer.render(frame, {
      pan: [framing.panX, framing.panY],
      zoom: framing.zoom,
      clearColor: [0, 0, 0, 0]
    });
  };

  LoomOpenRigRenderer.prototype._releaseModelResources = function () {
    if (this._glCanvas) {
      if (this._onContextLostBound) {
        this._glCanvas.removeEventListener("webglcontextlost", this._onContextLostBound, false);
        this._onContextLostBound = null;
      }
      if (this._onContextRestoredBound) {
        this._glCanvas.removeEventListener("webglcontextrestored", this._onContextRestoredBound, false);
        this._onContextRestoredBound = null;
      }
    }
    if (this._renderer) {
      try { this._renderer.dispose(); } catch (e) { }
      this._renderer = null;
    }
    this._runtime = null;
    this._project = null;
    this._blender = null;
    this._presetDriver = null;
    this._contentBounds = null;
    this._lastFrame = null;
    this._paramSet = {};
    this._ready = false;
  };

  LoomOpenRigRenderer.prototype.dispose = function () {
    this._disposed = true;
    this._loadGen++;
    var hadRenderer = !!this._renderer;
    this._releaseModelResources();

    if (this._glCanvas) {
      if (hadRenderer) {
        try {
          var gl = this._glCanvas.getContext ? this._glCanvas.getContext("webgl2") : null;
          if (gl) {
            var loseExt = gl.getExtension("WEBGL_lose_context");
            if (loseExt && loseExt.loseContext) loseExt.loseContext();
          }
        } catch (e) { }
      }
      this._glCanvas = replaceGlCanvas(this._glCanvas);
    }
    global.PetRenderer.prototype.dispose.call(this);
  };

  global.LoomOpenRigMath = {
    normalizeOpenRigProject: normalizeOpenRigProject,
    computeOpenRigGazeParams: computeOpenRigGazeParams,
    computeOpenRigLocomotionParams: computeOpenRigLocomotionParams,
    computeOpenRigFraming: computeOpenRigFraming,
    matchOpenRigPreset: matchOpenRigPreset
  };
  global.LoomOpenRigRenderer = LoomOpenRigRenderer;
})(window);
