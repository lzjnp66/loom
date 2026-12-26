(function (global) {
  "use strict";

  var CORE_SCRIPT_URL = "vendor/live2dcubismcore.min.js";
  var FW_SCRIPT_URL = "vendor/cubism-framework.min.js";

  var cubismLoadPromise = null;
  var cubismStarted = false;

  function clamp(v, lo, hi) {
    if (v < lo) return lo;
    if (v > hi) return hi;
    return v;
  }

  function smoothGaze(curX, curY, targetX, targetY, dtSec) {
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

  function computeLipSyncValue(state) {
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

  function matchMotionGroup(groups, wanted, motionMap) {
    if (!Array.isArray(groups) || groups.length === 0) return "";
    var lowerMap = {};
    for (var i = 0; i < groups.length; i++) {
      lowerMap[String(groups[i]).toLowerCase()] = groups[i];
    }
    if (motionMap && wanted && motionMap[wanted]) {
      var mapped = String(motionMap[wanted]);
      if (lowerMap[mapped.toLowerCase()]) return lowerMap[mapped.toLowerCase()];
    }
    var hintsByState = {
      idle: ["idle"],
      listen: ["listen", "music", "idle"],
      walk: ["walk", "move", "idle"],
      happy: ["taphead", "head", "flickhead", "happy", "smile", "tap"],
      cheer: ["tapbody", "cheer", "flick", "tap", "body"],
      drag: ["shake", "drag", "flickdown", "tapbody"]
    };
    var hints = hintsByState[wanted] || [String(wanted || "idle").toLowerCase()];
    for (var h = 0; h < hints.length; h++) {
      var key = hints[h];
      for (var j = 0; j < groups.length; j++) {
        var norm = String(groups[j]).replace(/[_\-\s]/g, "").toLowerCase();
        if (norm === key) return groups[j];
      }
    }
    for (var h2 = 0; h2 < hints.length; h2++) {
      var sub = hints[h2];
      for (var k = 0; k < groups.length; k++) {
        var norm2 = String(groups[k]).replace(/[_\-\s]/g, "").toLowerCase();
        if (norm2.indexOf(sub) >= 0) return groups[k];
      }
    }
    return wanted === "idle" ? groups[0] : "";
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

  function ensureCubismLoaded() {
    if (cubismStarted && global.Live2DCubismCore && global.LoomCubism) {
      return Promise.resolve();
    }
    if (cubismLoadPromise) return cubismLoadPromise;

    cubismLoadPromise = loadScriptOnce(CORE_SCRIPT_URL)
      .then(function () {
        return loadScriptOnce(FW_SCRIPT_URL);
      })
      .then(function () {
        var core = global.Live2DCubismCore;
        var fw = global.LoomCubism;
        if (!core || !core.Version) throw new Error("Live2DCubismCore missing");
        if (!fw || !fw.CubismFramework) throw new Error("LoomCubism framework missing");
        if (!cubismStarted) {
          var opt = new fw.Option();
          opt.logFunction = function () {};
          opt.loggingLevel = fw.LogLevel ? fw.LogLevel.LogLevel_Warning : 3;
          fw.CubismFramework.startUp(opt);
          fw.CubismFramework.initialize();
          cubismStarted = true;
        }
      })
      .catch(function (err) {
        cubismLoadPromise = null;
        throw err;
      });
    return cubismLoadPromise;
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

  function fetchArrayBuffer(url) {
    return fetch(url).then(function (res) {
      if (!res.ok) throw new Error("HTTP " + res.status + " for " + url);
      return res.arrayBuffer();
    });
  }

  function loadHtmlImage(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error("Texture load failed: " + url)); };
      img.src = url;
    });
  }

  function LoomLive2DRenderer() {
    global.PetRenderer.call(this);
    this._glCanvas = (typeof document !== "undefined" && document.getElementById)
      ? document.getElementById("petGlCanvas")
      : null;
    this._gl = null;
    this._textures = [];
    this._userModel = null;
    this._setting = null;
    this._eyeBlink = null;
    this._breath = null;
    this._motions = {};
    this._motionGroups = [];
    this._expressions = {};
    this._eyeBlinkIds = [];
    this._lipSyncIds = [];
    this._paramIds = null;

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
    this._lastViewAspect = 240 / 280;
    this._lastProj = null;

    this._onContextLostBound = null;
    this._onContextRestoredBound = null;
  }
  LoomLive2DRenderer.prototype = Object.create(global.PetRenderer.prototype);
  LoomLive2DRenderer.prototype.constructor = LoomLive2DRenderer;

  LoomLive2DRenderer.prototype.needsContinuousLoop = function () {
    return this._ready && !this._failed && this._motionEnabled && this._visible && !this._suspended;
  };

  LoomLive2DRenderer.prototype.uses2DCanvas = function () {
    return !this._ready || this._failed || !this._userModel || !this._gl || this._contextLost;
  };

  LoomLive2DRenderer.prototype.setOptions = function (opts) {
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

  LoomLive2DRenderer.prototype.setGaze = function (x, y) {
    if (!this._gazeEnabled) {
      this._targetGazeX = 0;
      this._targetGazeY = 0;
      return;
    }
    this._targetGazeX = clamp(Number(x) || 0, -1, 1);
    this._targetGazeY = clamp(Number(y) || 0, -1, 1);
  };

  LoomLive2DRenderer.prototype.setLipSync = function (level, speaking) {
    this._ttsSpeaking = !!speaking;
    this._ttsLevel = speaking ? clamp(Number(level) || 0, 0, 1) : 0;
  };

  LoomLive2DRenderer.prototype.triggerSpeechEnvelope = function (durationMs) {
    if (!this._lipSyncEnabled) return;
    var sec = Math.max(0.4, Math.min(4.0, (Number(durationMs) || 1800) / 1000));
    this._speechRemaining = Math.max(this._speechRemaining, sec);
  };

  LoomLive2DRenderer.prototype.setBeat = function (beat, energy, accent) {
    global.PetRenderer.prototype.setBeat.call(this, beat, energy, accent);
    this._energy = clamp(Number(energy) || 0, 0, 1);
    this._musicPlaying = (Number(energy) || 0) > 0.01 || (Number(beat) || 0) > 0.01;
  };

  LoomLive2DRenderer.prototype.setVisibility = function (visible, suspended) {
    this._visible = visible !== false;
    this._suspended = !!suspended;
    if (this._glCanvas) {
      this._glCanvas.hidden = !this._ready || !this._visible || this._suspended || this._failed;
    }
  };

  LoomLive2DRenderer.prototype.loadSkin = function (skin, skinBaseUrl) {
    this._releaseModelResources();
    global.PetRenderer.prototype.loadSkin.call(this, skin, skinBaseUrl);
    this._ready = false;
    this._failed = false;
    this._disposed = false;
    var gen = ++this._loadGen;

    var l2dCfg = skin && skin.live2d ? skin.live2d : null;
    if (!l2dCfg || !l2dCfg.model || !this._glCanvas || typeof WebGLRenderingContext === "undefined") {
      this._failed = true;
      return;
    }

    var self = this;
    var modelJsonUrl = resolveUrl(skinBaseUrl, l2dCfg.model);
    var modelBaseUrl = resolveUrl(skinBaseUrl, dirnameUrl(l2dCfg.model));

    this._initGlContext();
    if (!this._gl) {
      this._failed = true;
      return;
    }

    ensureCubismLoaded()
      .then(function () {
        if (gen !== self._loadGen || self._disposed) return null;
        return fetchArrayBuffer(modelJsonUrl);
      })
      .then(function (settingBuf) {
        if (!settingBuf || gen !== self._loadGen || self._disposed) return null;
        return self._assembleModel(gen, settingBuf, modelBaseUrl, l2dCfg);
      })
      .catch(function (err) {
        if (gen !== self._loadGen || self._disposed) return;
        self._failed = true;
        self._ready = false;
        if (self._glCanvas) self._glCanvas.hidden = true;
        if (typeof console !== "undefined" && console.warn) {
          console.warn("live2d: load failed:", err && err.message ? err.message : err);
        }
      });
  };

  LoomLive2DRenderer.prototype._initGlContext = function () {
    if (!this._glCanvas) return;
    if (this._gl && !this._gl.isContextLost()) return;
    var opts = {
      alpha: true,
      premultipliedAlpha: true,
      antialias: true,
      preserveDrawingBuffer: false
    };
    var gl = null;
    try {
      gl = this._glCanvas.getContext("webgl2", opts) || this._glCanvas.getContext("webgl", opts);
    } catch (e) {
      gl = null;
    }
    this._gl = gl;
    if (!gl) return;

    var self = this;
    if (!this._onContextLostBound) {
      this._onContextLostBound = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        self._contextLost = true;
        self._ready = false;
      };
      this._onContextRestoredBound = function () {
        self._contextLost = false;
        if (self.skin && !self._disposed) {
          self.loadSkin(self.skin, self.skinBaseUrl);
        }
      };
      this._glCanvas.addEventListener("webglcontextlost", this._onContextLostBound, false);
      this._glCanvas.addEventListener("webglcontextrestored", this._onContextRestoredBound, false);
    }
  };

  LoomLive2DRenderer.prototype._assembleModel = function (gen, settingBuf, modelBaseUrl, l2dCfg) {
    var fw = global.LoomCubism;
    var self = this;
    var gl = this._gl;
    if (!gl || gl.isContextLost()) throw new Error("WebGL context unavailable");

    var setting = new fw.CubismModelSettingJson(settingBuf, settingBuf.byteLength);
    var mocName = setting.getModelFileName();
    if (!mocName) throw new Error("model3.json missing Moc file");

    var texCount = setting.getTextureCount();
    if (texCount <= 0) throw new Error("model3.json missing Textures");

    var mocPromise = fetchArrayBuffer(resolveUrl(modelBaseUrl, mocName));
    var texPromises = [];
    for (var ti = 0; ti < texCount; ti++) {
      texPromises.push(loadHtmlImage(resolveUrl(modelBaseUrl, setting.getTextureFileName(ti))));
    }

    var physFile = setting.getPhysicsFileName();
    var poseFile = setting.getPoseFileName();
    var physPromise = physFile ? fetchArrayBuffer(resolveUrl(modelBaseUrl, physFile)).catch(function () { return null; }) : Promise.resolve(null);
    var posePromise = poseFile ? fetchArrayBuffer(resolveUrl(modelBaseUrl, poseFile)).catch(function () { return null; }) : Promise.resolve(null);

    return Promise.all([mocPromise, Promise.all(texPromises), physPromise, posePromise])
      .then(function (results) {
        if (gen !== self._loadGen || self._disposed) {
          setting.release();
          return;
        }
        var mocBuf = results[0];
        var imgs = results[1];
        var physBuf = results[2];
        var poseBuf = results[3];

        var userModel = new fw.CubismUserModel();
        userModel.loadModel(mocBuf, false);
        var model = userModel.getModel();
        if (!model) {
          userModel.release();
          setting.release();
          throw new Error("Failed to instantiate Cubism model from moc3");
        }

        if (physBuf && physBuf.byteLength > 0) {
          try { userModel.loadPhysics(physBuf, physBuf.byteLength); } catch (e) { }
        }
        if (poseBuf && poseBuf.byteLength > 0) {
          try { userModel.loadPose(poseBuf, poseBuf.byteLength); } catch (e) { }
        }

        var idMgr = fw.CubismFramework.getIdManager();
        var defIds = fw.CubismDefaultParameterId;
        var paramIds = {
          angleX: idMgr.getId(defIds.ParamAngleX),
          angleY: idMgr.getId(defIds.ParamAngleY),
          angleZ: idMgr.getId(defIds.ParamAngleZ),
          bodyAngleX: idMgr.getId(defIds.ParamBodyAngleX),
          eyeBallX: idMgr.getId(defIds.ParamEyeBallX),
          eyeBallY: idMgr.getId(defIds.ParamEyeBallY),
          mouthOpenY: idMgr.getId(defIds.ParamMouthOpenY)
        };

        var eyeBlink = null;
        var eyeBlinkIds = [];
        try {
          eyeBlink = fw.CubismEyeBlink.create(setting);
          var ebCount = setting.getEyeBlinkParameterCount();
          for (var ei = 0; ei < ebCount; ei++) {
            eyeBlinkIds.push(setting.getEyeBlinkParameterId(ei));
          }
        } catch (e) { }

        var lipSyncIds = [];
        var lsCount = setting.getLipSyncParameterCount();
        for (var li = 0; li < lsCount; li++) {
          lipSyncIds.push(setting.getLipSyncParameterId(li));
        }
        if (lipSyncIds.length === 0) lipSyncIds.push(paramIds.mouthOpenY);

        var breath = fw.CubismBreath.create();
        var breathParams = new fw.csmVector();
        breathParams.pushBack(new fw.BreathParameterData(paramIds.angleX, 0.0, 15.0, 6.5345, 0.5));
        breathParams.pushBack(new fw.BreathParameterData(paramIds.angleY, 0.0, 8.0, 3.5345, 0.5));
        breathParams.pushBack(new fw.BreathParameterData(paramIds.angleZ, 0.0, 10.0, 5.5345, 0.5));
        breathParams.pushBack(new fw.BreathParameterData(paramIds.bodyAngleX, 0.0, 4.0, 15.5345, 0.5));
        breathParams.pushBack(new fw.BreathParameterData(idMgr.getId(defIds.ParamBreath), 0.5, 0.5, 3.2345, 0.5));
        breath.setParameters(breathParams);

        // CubismWebFramework 5-r.4 createRenderer(maskBufferCount)
        userModel.createRenderer(1);
        var renderer = userModel.getRenderer();
        renderer.startUp(gl);
        renderer.setIsPremultipliedAlpha(true);
        renderer.setClippingMaskBufferSize(512);

        var textures = [];
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
        for (var t = 0; t < imgs.length; t++) {
          var tex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, imgs[t]);
          gl.generateMipmap(gl.TEXTURE_2D);
          gl.bindTexture(gl.TEXTURE_2D, null);
          renderer.bindTexture(t, tex);
          textures.push(tex);
        }

        self._setting = setting;
        self._userModel = userModel;
        self._textures = textures;
        self._eyeBlink = eyeBlink;
        self._breath = breath;
        self._eyeBlinkIds = eyeBlinkIds;
        self._lipSyncIds = lipSyncIds;
        self._paramIds = paramIds;
        self._motions = {};
        self._motionGroups = [];
        self._expressions = {};
        self._ready = true;
        self._failed = false;

        if (self._glCanvas) {
          self._glCanvas.hidden = !self._visible || self._suspended;
        }
        if (typeof self.onReady === "function") {
          self.onReady();
        }

        self._loadOptionalAssets(gen, setting, modelBaseUrl, l2dCfg);
      });
  };

  LoomLive2DRenderer.prototype._loadOptionalAssets = function (gen, setting, modelBaseUrl) {
    var fw = global.LoomCubism;
    var self = this;

    var exprCount = setting.getExpressionCount();
    for (var ei = 0; ei < exprCount; ei++) {
      (function (name, file) {
        if (!file) return;
        fetchArrayBuffer(resolveUrl(modelBaseUrl, file))
          .then(function (buf) {
            if (gen !== self._loadGen || self._disposed || !self._userModel) return;
            var exp = self._userModel.loadExpression(buf, buf.byteLength, name);
            if (exp && name) self._expressions[name] = exp;
          })
          .catch(function () { });
      })(setting.getExpressionName(ei), setting.getExpressionFileName(ei));
    }

    var groupCount = setting.getMotionGroupCount();
    for (var gi = 0; gi < groupCount; gi++) {
      var groupName = setting.getMotionGroupName(gi);
      if (!groupName) continue;
      this._motionGroups.push(groupName);
      this._motions[groupName] = [];
      var mCount = setting.getMotionCount(groupName);
      for (var mi = 0; mi < mCount; mi++) {
        (function (gName, idx, file) {
          if (!file) return;
          fetchArrayBuffer(resolveUrl(modelBaseUrl, file))
            .then(function (buf) {
              if (gen !== self._loadGen || self._disposed || !self._userModel) return;
              var motion = self._userModel.loadMotion(buf, buf.byteLength, gName + "_" + idx, null, null, setting, gName, idx);
              if (!motion) return;
              var ebVec = new fw.csmVector();
              for (var a = 0; a < self._eyeBlinkIds.length; a++) ebVec.pushBack(self._eyeBlinkIds[a]);
              var lsVec = new fw.csmVector();
              for (var b = 0; b < self._lipSyncIds.length; b++) lsVec.pushBack(self._lipSyncIds[b]);
              if (motion.setEffectIds) motion.setEffectIds(ebVec, lsVec);
              if (!self._motions[gName]) self._motions[gName] = [];
              self._motions[gName].push(motion);
              if (gName.toLowerCase() === "idle" && self._userModel._motionManager && self._userModel._motionManager.isFinished()) {
                self._playMotionGroup(gName, 1);
              }
            })
            .catch(function () { });
        })(groupName, mi, setting.getMotionFileName(groupName, mi));
      }
    }
  };

  LoomLive2DRenderer.prototype._playMotionGroup = function (groupName, priority) {
    if (!this._ready || !this._userModel || !groupName) return false;
    var list = this._motions[groupName];
    if (!list || list.length === 0) return false;
    var mm = this._userModel._motionManager;
    if (!mm) return false;
    var idx = Math.floor(Math.random() * list.length);
    var motion = list[idx];
    if (!motion) return false;
    if (priority === 1 && motion.setLoop) motion.setLoop(true);
    else if (motion.setLoop) motion.setLoop(false);
    mm.startMotionPriority(motion, false, priority);
    return true;
  };

  LoomLive2DRenderer.prototype._playExpressionForState = function (stateName) {
    if (!this._ready || !this._userModel || !this._userModel._expressionManager) return;
    var expMap = (this.skin && this.skin.live2d && this.skin.live2d.expressionMap) ? this.skin.live2d.expressionMap : null;
    var wanted = expMap && expMap[stateName] ? expMap[stateName] : "";
    if (!wanted) return;
    var exp = this._expressions[wanted];
    if (exp) {
      this._userModel._expressionManager.startMotionPriority(exp, false, 2);
    }
  };

  LoomLive2DRenderer.prototype.setState = function (stateName, facing) {
    var prev = this.stateName;
    global.PetRenderer.prototype.setState.call(this, stateName, facing);
    if (!this._ready || stateName === prev) return;
    var mMap = (this.skin && this.skin.live2d && this.skin.live2d.motionMap) ? this.skin.live2d.motionMap : null;
    var group = matchMotionGroup(this._motionGroups, stateName, mMap);
    if (group) {
      var prio = (stateName === "idle" || stateName === "listen" || stateName === "walk") ? 1 : 2;
      this._playMotionGroup(group, prio);
    }
    this._playExpressionForState(stateName);
  };

  LoomLive2DRenderer.prototype.onTap = function (localX, localY, width, height) {
    if (!this._ready || !this._userModel || !this._setting) return;
    var w = Math.max(1, Number(width) || 240);
    var h = Math.max(1, Number(height) || 280);
    var ndcX = (Number(localX) / w) * 2 - 1;
    var ndcY = 1 - (Number(localY) / h) * 2;
    var worldX = ndcX * this._lastViewAspect;
    var worldY = ndcY;

    var hitName = "";
    var hitCount = this._setting.getHitAreasCount();
    for (var i = 0; i < hitCount; i++) {
      try {
        if (this._userModel.isHit(this._setting.getHitAreaId(i), worldX, worldY)) {
          hitName = String(this._setting.getHitAreaName(i) || "").toLowerCase();
          break;
        }
      } catch (e) { }
    }

    var mMap = (this.skin && this.skin.live2d && this.skin.live2d.motionMap) ? this.skin.live2d.motionMap : null;
    if (hitName.indexOf("head") >= 0) {
      var hg = matchMotionGroup(this._motionGroups, "happy", mMap);
      if (hg) this._playMotionGroup(hg, 3);
      this._playExpressionForState("happy");
    } else if (hitName.indexOf("body") >= 0) {
      var bg = matchMotionGroup(this._motionGroups, "cheer", mMap);
      if (bg) this._playMotionGroup(bg, 3);
      this._playExpressionForState("cheer");
    } else {
      var dg = matchMotionGroup(this._motionGroups, "happy", mMap);
      if (dg) this._playMotionGroup(dg, 2);
    }
  };

  LoomLive2DRenderer.prototype.update = function (dtSec, motionEnabled) {
    this._motionEnabled = !!motionEnabled;
    global.PetRenderer.prototype.update.call(this, dtSec, motionEnabled);
    var dt = Math.max(0.001, Math.min(0.05, Number(dtSec) || 0.016));
    this._timeSec += dt;
    if (this._speechRemaining > 0) this._speechRemaining = Math.max(0, this._speechRemaining - dt);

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

    if (!this._ready || !this._userModel || this._contextLost || !this._visible || this._suspended) return;

    var userModel = this._userModel;
    var model = userModel.getModel();
    var ids = this._paramIds;
    if (!model || !ids) return;

    model.loadParameters();
    var motionUpdated = false;
    var mm = userModel._motionManager;
    if (motionEnabled && mm) {
      if (mm.isFinished()) {
        var mMap = (this.skin && this.skin.live2d && this.skin.live2d.motionMap) ? this.skin.live2d.motionMap : null;
        var idleGroup = matchMotionGroup(this._motionGroups, "idle", mMap);
        if (idleGroup) this._playMotionGroup(idleGroup, 1);
      } else {
        motionUpdated = mm.updateMotion(model, dt);
      }
    }
    model.saveParameters();

    if (motionEnabled && !motionUpdated && this._eyeBlink) {
      this._eyeBlink.updateParameters(model, dt);
    }
    if (motionEnabled && userModel._expressionManager) {
      userModel._expressionManager.updateMotion(model, dt);
    }

    var gx = this._gazeEnabled ? this._gazeX : 0;
    var gy = this._gazeEnabled ? this._gazeY : 0;
    var walkBias = (this.stateName === "walk") ? (this.facing * 0.28) : 0;
    var beatSway = this.beatPulse * Math.sin(this._timeSec * 8.0) * 6.0;
    model.addParameterValueById(ids.angleX, (gx + walkBias) * 30.0, 1.0);
    model.addParameterValueById(ids.angleY, gy * 30.0, 1.0);
    model.addParameterValueById(ids.angleZ, gx * gy * -30.0 + beatSway, 1.0);
    model.addParameterValueById(ids.bodyAngleX, (gx + walkBias) * 10.0, 1.0);
    model.addParameterValueById(ids.eyeBallX, gx, 1.0);
    model.addParameterValueById(ids.eyeBallY, gy, 1.0);

    if (motionEnabled && this._breath) {
      this._breath.updateParameters(model, dt);
    }
    if (motionEnabled && userModel._physics) {
      userModel._physics.evaluate(model, dt);
    }
    if (this._lipSyncEnabled && this._mouthOpen > 0.001) {
      for (var i = 0; i < this._lipSyncIds.length; i++) {
        model.addParameterValueById(this._lipSyncIds[i], this._mouthOpen, 0.8);
      }
    }
    if (userModel._pose) {
      userModel._pose.updateParameters(model, dt);
    }
    model.update();
  };

  LoomLive2DRenderer.prototype.render = function (ctx, width, height) {
    if (!this._ready || this._failed || !this._userModel || !this._gl || this._contextLost) {
      if (this._glCanvas) this._glCanvas.hidden = true;
      if (typeof global.drawFallbackPenguin === "function") {
        global.drawFallbackPenguin(ctx, width, height, this.stateName, this.facing, this.beatPulse, this.accent);
      }
      return;
    }

    var gl = this._gl;
    var canvas = this._glCanvas;
    if (!this._visible || this._suspended) {
      canvas.hidden = true;
      return;
    }
    canvas.hidden = false;

    var dpr = Math.min(2, global.devicePixelRatio || 1);
    var pw = Math.max(1, Math.round(width * dpr));
    var ph = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, pw, ph);
    gl.clearColor(0.0, 0.0, 0.0, 0.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    var fw = global.LoomCubism;
    var model = this._userModel.getModel();
    var modelMatrix = this._userModel.getModelMatrix();
    var mw = Math.max(0.001, model.getCanvasWidth());
    var mh = Math.max(0.001, model.getCanvasHeight());
    var modelAspect = mw / mh;
    var viewAspect = width / Math.max(1, height);
    this._lastViewAspect = viewAspect;

    var cfg = (this.skin && this.skin.live2d) ? this.skin.live2d : {};
    var userScale = clamp(Number(cfg.scale) || 1.0, 0.35, 2.5);
    var offX = (Number(cfg.offsetX) || 0) / Math.max(1, height) * 2.0;
    var offY = -(Number(cfg.offsetY) || 0) / Math.max(1, height) * 2.0;

    // Reserve ~18% top clearance for chat bubble; keep positive scale to prevent culling flip
    var fitHalfH = Math.min(0.82, (viewAspect * 0.94) / Math.max(0.2, modelAspect));
    var totalScale = fitHalfH * userScale;
    var bounce = this.beatPulse * 0.04;

    modelMatrix.loadIdentity();
    modelMatrix.setHeight(totalScale * 2.0);
    modelMatrix.centerX(offX);
    modelMatrix.translateY(-0.96 + totalScale + offY + bounce);

    var proj = new fw.CubismMatrix44();
    proj.loadIdentity();
    proj.scale(1.0 / viewAspect, 1.0);
    proj.multiplyByMatrix(modelMatrix);
    this._lastProj = proj;

    var renderer = this._userModel.getRenderer();
    renderer.setRenderState(null, [0, 0, pw, ph]);
    renderer.setMvpMatrix(proj);
    renderer.drawModel();
  };

  LoomLive2DRenderer.prototype._releaseModelResources = function () {
    var gl = this._gl;
    if (gl && this._textures && this._textures.length > 0) {
      for (var i = 0; i < this._textures.length; i++) {
        try { gl.deleteTexture(this._textures[i]); } catch (e) { }
      }
    }
    this._textures = [];
    if (this._userModel) {
      try { this._userModel.release(); } catch (e) { }
      this._userModel = null;
    }
    if (this._setting) {
      try { this._setting.release(); } catch (e) { }
      this._setting = null;
    }
    this._eyeBlink = null;
    this._breath = null;
    this._motions = {};
    this._motionGroups = [];
    this._expressions = {};
    this._ready = false;
  };

  LoomLive2DRenderer.prototype.dispose = function () {
    this._disposed = true;
    this._loadGen++;
    this._releaseModelResources();

    var fw = global.LoomCubism;
    if (fw && fw.CubismRenderer_WebGL && typeof fw.CubismRenderer_WebGL.doStaticRelease === "function") {
      try { fw.CubismRenderer_WebGL.doStaticRelease(); } catch (e) { }
    }
    if (this._glCanvas) {
      if (this._onContextLostBound) {
        this._glCanvas.removeEventListener("webglcontextlost", this._onContextLostBound, false);
        this._onContextLostBound = null;
      }
      if (this._onContextRestoredBound) {
        this._glCanvas.removeEventListener("webglcontextrestored", this._onContextRestoredBound, false);
        this._onContextRestoredBound = null;
      }
      this._glCanvas.hidden = true;
    }
    if (this._gl) {
      try {
        var loseExt = this._gl.getExtension("WEBGL_lose_context");
        if (loseExt && loseExt.loseContext) loseExt.loseContext();
      } catch (e) { }
      this._gl = null;
    }
    if (this._glCanvas && this._glCanvas.parentNode && typeof document !== "undefined" && typeof document.createElement === "function") {
      var fresh = document.createElement("canvas");
      fresh.id = this._glCanvas.id || "petGlCanvas";
      fresh.className = this._glCanvas.className || "pet-canvas pet-gl-canvas";
      fresh.width = this._glCanvas.width || 240;
      fresh.height = this._glCanvas.height || 280;
      if (fresh.setAttribute) fresh.setAttribute("aria-hidden", "true");
      fresh.hidden = true;
      this._glCanvas.parentNode.replaceChild(fresh, this._glCanvas);
      this._glCanvas = fresh;
    }
    global.PetRenderer.prototype.dispose.call(this);
  };

  global.LoomLive2DMath = {
    smoothGaze: smoothGaze,
    computeLipSyncValue: computeLipSyncValue,
    matchMotionGroup: matchMotionGroup
  };
  global.LoomLive2DRenderer = LoomLive2DRenderer;
})(window);
