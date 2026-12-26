(function (global) {
  "use strict";

  /**
   * 抽象企鹅渲染器基类（V1 SpriteSheetRenderer 实现，预留 Live2DRenderer 扩展位）。
   */
  function PetRenderer() {
    this.skin = null;
    this.skinBaseUrl = "";
    this.stateName = "idle";
    this.facing = 1;
    this.frameIndex = 0;
    this.frameElapsed = 0;
    this.beatPulse = 0;
    this.accent = "#5CE1E6";
  }

  PetRenderer.prototype.loadSkin = function (skin, skinBaseUrl) {
    this.skin = skin || null;
    this.skinBaseUrl = skinBaseUrl || "";
    this.frameIndex = 0;
    this.frameElapsed = 0;
  };

  PetRenderer.prototype.setState = function (stateName, facing) {
    if (stateName && stateName !== this.stateName) {
      this.stateName = stateName;
      this.frameIndex = 0;
      this.frameElapsed = 0;
    }
    if (facing === -1 || facing === 1) {
      this.facing = facing;
    }
  };

  PetRenderer.prototype.setBeat = function (beat, energy, accent) {
    if (typeof beat === "number" && beat > 0.15) {
      this.beatPulse = Math.max(this.beatPulse, Math.min(1, beat));
    }
    if (typeof energy === "number" && energy > 0.25) {
      this.beatPulse = Math.max(this.beatPulse, Math.min(0.65, energy * 0.55));
    }
    if (accent) this.accent = accent;
  };

  PetRenderer.prototype.update = function (dtSec, motionEnabled) {
    if (motionEnabled) {
      this.beatPulse = Math.max(0, this.beatPulse - dtSec * 3.8);
    } else {
      this.beatPulse = 0;
    }
  };

  PetRenderer.prototype.render = function (ctx, width, height) {
    // Base fallback silhouette
    drawFallbackPenguin(ctx, width, height, this.stateName, this.facing, this.beatPulse, this.accent);
  };

  PetRenderer.prototype.dispose = function () {
    this.skin = null;
  };

  PetRenderer.prototype.setGaze = function () {};
  PetRenderer.prototype.setLipSync = function () {};
  PetRenderer.prototype.setOptions = function () {};
  PetRenderer.prototype.onTap = function () {};
  PetRenderer.prototype.setVisibility = function () {};
  PetRenderer.prototype.triggerSpeechEnvelope = function () {};
  PetRenderer.prototype.needsContinuousLoop = function () { return false; };
  PetRenderer.prototype.uses2DCanvas = function () { return true; };

  function drawFallbackPenguin(ctx, width, height, stateName, facing, beatPulse, accent) {
    var scale = Math.min(width / 240, height / 280);
    var cx = width * 0.5;
    var cy = height - 88 * scale - beatPulse * 6 * scale;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(facing * scale, scale);

    ctx.fillStyle = "rgba(10, 18, 36, 0.28)";
    ctx.beginPath();
    ctx.ellipse(0, 62, 34, 7, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#1d2f58";
    ctx.beginPath();
    ctx.ellipse(0, 6, 40, 48, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#f4f8ff";
    ctx.beginPath();
    ctx.ellipse(0, 14, 28, 36, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = accent || "#5CE1E6";
    ctx.fillRect(-20, 4, 40, 7);

    ctx.fillStyle = "#162038";
    ctx.beginPath();
    ctx.arc(-11, -18, 4.5, 0, Math.PI * 2);
    ctx.arc(11, -18, 4.5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#f9b233";
    ctx.beginPath();
    ctx.ellipse(0, -10, 7, 4, 0, 0, Math.PI * 2);
    ctx.fill();

    if (stateName === "listen") {
      ctx.strokeStyle = accent || "#5CE1E6";
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(0, -20, 35, Math.PI * 1.08, Math.PI * 1.92);
      ctx.stroke();
    }
    ctx.restore();
  }

  /**
   * PNG 序列帧渲染器（V1 默认实现）。
   */
  function SpriteSheetRenderer() {
    PetRenderer.call(this);
    this._images = {};
    this._broken = {};
  }
  SpriteSheetRenderer.prototype = Object.create(PetRenderer.prototype);
  SpriteSheetRenderer.prototype.constructor = SpriteSheetRenderer;

  SpriteSheetRenderer.prototype.loadSkin = function (skin, skinBaseUrl) {
    PetRenderer.prototype.loadSkin.call(this, skin, skinBaseUrl);
    this._images = {};
    this._broken = {};
    if (!skin || !skin.states) return;
    var base = String(skinBaseUrl || "").replace(/\/+$/, "");
    var states = skin.states;
    var self = this;
    Object.keys(states).forEach(function (key) {
      var st = states[key];
      if (!st || !st.sheet) return;
      var img = new Image();
      img.onload = function () {
        self._images[key] = img;
      };
      img.onerror = function () {
        self._broken[key] = true;
      };
      img.src = base ? (base + "/" + st.sheet.replace(/^\/+/, "")) : st.sheet;
    });
  };

  SpriteSheetRenderer.prototype.update = function (dtSec, motionEnabled) {
    PetRenderer.prototype.update.call(this, dtSec, motionEnabled);
    if (!this.skin || !this.skin.states) return;
    var st = this.skin.states[this.stateName] || this.skin.states.idle;
    if (!st) return;
    var frames = Math.max(1, Number(st.frames) || 1);
    if (!motionEnabled || frames <= 1) {
      this.frameIndex = 0;
      this.frameElapsed = 0;
      return;
    }
    var fps = Math.max(1, Number(st.fps) || 6);
    var frameDur = 1 / fps;
    this.frameElapsed += dtSec;
    while (this.frameElapsed >= frameDur) {
      this.frameElapsed -= frameDur;
      if (st.loop !== false) {
        this.frameIndex = (this.frameIndex + 1) % frames;
      } else if (this.frameIndex < frames - 1) {
        this.frameIndex++;
      }
    }
  };

  SpriteSheetRenderer.prototype.render = function (ctx, width, height) {
    var stKey = (this.skin && this.skin.states && this.skin.states[this.stateName]) ? this.stateName : "idle";
    var st = this.skin && this.skin.states ? this.skin.states[stKey] : null;
    var img = this._images[stKey];
    if (!img || !img.complete || img.naturalWidth <= 0 || this._broken[stKey] || !st) {
      drawFallbackPenguin(ctx, width, height, this.stateName, this.facing, this.beatPulse, this.accent);
      return;
    }

    var fw = Math.max(1, Number(this.skin.frameWidth) || 160);
    var fh = Math.max(1, Number(this.skin.frameHeight) || 160);
    var frames = Math.max(1, Number(st.frames) || Math.floor(img.naturalWidth / fw) || 1);
    var idx = Math.max(0, Math.min(frames - 1, this.frameIndex));
    var sx = idx * fw;
    var sy = 0;

    var scale = Math.min(width / 240, height / 280);
    var drawW = 172 * scale;
    var drawH = 172 * scale;
    var bounceY = this.beatPulse * 6.5 * scale;
    var squish = 1 + this.beatPulse * 0.04;
    var dx = width * 0.5;
    var dy = height - 10 * scale - drawH * 0.5 - bounceY;

    ctx.save();
    ctx.translate(dx, dy);
    ctx.scale(this.facing * squish, 2 - squish);
    ctx.drawImage(img, sx, sy, fw, fh, -drawW * 0.5, -drawH * 0.5, drawW, drawH);
    ctx.restore();
  };

  SpriteSheetRenderer.prototype.dispose = function () {
    this._images = {};
    this._broken = {};
    PetRenderer.prototype.dispose.call(this);
  };

  /**
   * 原生动态图渲染器（支持动态 GIF / WebP / APNG，减弱动效时定格首帧到 Canvas）。
   */
  function AnimatedImageRenderer() {
    PetRenderer.call(this);
    this._urls = {};
    this._images = {};
    this._broken = {};
    this._activeKey = "";
    this._visible = true;
    this._suspended = false;
    this._motionEnabled = true;
    this._imgEl = (typeof document !== "undefined" && document.getElementById)
      ? document.getElementById("petMediaImg")
      : null;
  }
  AnimatedImageRenderer.prototype = Object.create(PetRenderer.prototype);
  AnimatedImageRenderer.prototype.constructor = AnimatedImageRenderer;

  AnimatedImageRenderer.prototype._pickStateKey = function (stateName) {
    if (!this.skin || !this.skin.states) return "";
    var states = this.skin.states;
    if (stateName && states[stateName] && !this._broken[stateName]) return stateName;
    if (states.idle && !this._broken.idle) return "idle";
    var keys = Object.keys(states);
    for (var i = 0; i < keys.length; i++) {
      if (!this._broken[keys[i]]) return keys[i];
    }
    return "";
  };

  AnimatedImageRenderer.prototype._syncImgElement = function () {
    if (!this._imgEl) return;
    if (!this._visible || this._suspended || !this._motionEnabled) {
      this._imgEl.hidden = true;
      return;
    }
    var stKey = this._pickStateKey(this.stateName);
    var url = stKey ? this._urls[stKey] : "";
    if (!url) {
      this._imgEl.hidden = true;
      return;
    }
    if (this._activeKey !== stKey || this._imgEl.getAttribute("data-pet-src") !== url) {
      this._activeKey = stKey;
      this._imgEl.setAttribute("data-pet-src", url);
      this._imgEl.src = url;
    }
    this._imgEl.hidden = false;
  };

  AnimatedImageRenderer.prototype.loadSkin = function (skin, skinBaseUrl) {
    PetRenderer.prototype.loadSkin.call(this, skin, skinBaseUrl);
    this._urls = {};
    this._images = {};
    this._broken = {};
    this._activeKey = "";
    if (!skin || !skin.states) return;
    var base = String(skinBaseUrl || "").replace(/\/+$/, "");
    var self = this;
    Object.keys(skin.states).forEach(function (key) {
      var st = skin.states[key];
      if (!st || !st.sheet) return;
      var url = base ? (base + "/" + String(st.sheet).replace(/^\/+/, "")) : String(st.sheet);
      self._urls[key] = url;
      if (typeof Image === "function") {
        var img = new Image();
        img.onload = function () {
          self._images[key] = img;
          self._syncImgElement();
        };
        img.onerror = function () {
          self._broken[key] = true;
          self._syncImgElement();
        };
        img.src = url;
      }
    });
    this._syncImgElement();
  };

  AnimatedImageRenderer.prototype.setState = function (stateName, facing) {
    PetRenderer.prototype.setState.call(this, stateName, facing);
    this._syncImgElement();
  };

  AnimatedImageRenderer.prototype.setVisibility = function (visible, suspended) {
    this._visible = visible !== false;
    this._suspended = !!suspended;
    if (this._imgEl && (!this._visible || this._suspended)) {
      this._imgEl.hidden = true;
    } else {
      this._syncImgElement();
    }
  };

  AnimatedImageRenderer.prototype.update = function (dtSec, motionEnabled) {
    this._motionEnabled = !!motionEnabled;
    PetRenderer.prototype.update.call(this, dtSec, motionEnabled);
  };

  AnimatedImageRenderer.prototype.uses2DCanvas = function () {
    if (!this._motionEnabled || !this._imgEl) return true;
    var stKey = this._pickStateKey(this.stateName);
    var img = stKey ? this._images[stKey] : null;
    return !stKey || (img && img.naturalWidth === 0 && this._broken[stKey]);
  };

  AnimatedImageRenderer.prototype.render = function (ctx, width, height) {
    var stKey = this._pickStateKey(this.stateName);
    var img = stKey ? this._images[stKey] : null;
    if (!stKey || (img && img.naturalWidth === 0 && this._broken[stKey])) {
      if (this._imgEl) this._imgEl.hidden = true;
      drawFallbackPenguin(ctx, width, height, this.stateName, this.facing, this.beatPulse, this.accent);
      return;
    }

    var disp = (this.skin && this.skin.display) ? this.skin.display : {};
    var dispScale = Math.max(0.35, Math.min(2.2, Number(disp.scale) || 1.0));
    var offX = Number(disp.offsetX) || 0;
    var offY = Number(disp.offsetY) || 0;
    var scale = Math.min(width / 240, height / 280);
    var bounceY = this.beatPulse * 6.0 * scale;
    var squish = 1 + this.beatPulse * 0.04;

    if (!this._motionEnabled) {
      if (this._imgEl) this._imgEl.hidden = true;
      if (img && img.complete && img.naturalWidth > 0) {
        var boxW = 172 * scale * dispScale;
        var boxH = 180 * scale * dispScale;
        var ratio = Math.min(boxW / img.naturalWidth, boxH / img.naturalHeight);
        var dw = img.naturalWidth * ratio;
        var dh = img.naturalHeight * ratio;
        ctx.save();
        ctx.translate(width * 0.5 + offX * scale, height - 10 * scale - dh * 0.5 + offY * scale);
        ctx.scale(this.facing, 1);
        ctx.drawImage(img, -dw * 0.5, -dh * 0.5, dw, dh);
        ctx.restore();
      } else {
        drawFallbackPenguin(ctx, width, height, this.stateName, this.facing, 0, this.accent);
      }
      return;
    }

    if (this._imgEl) {
      this._syncImgElement();
      this._imgEl.style.transform =
        "translateX(-50%) translate(" + (offX * scale).toFixed(1) + "px," + (offY * scale - bounceY).toFixed(1) + "px) " +
        "scale(" + (this.facing * dispScale * squish).toFixed(3) + "," + (dispScale * (2 - squish)).toFixed(3) + ")";
    } else if (img && img.complete && img.naturalWidth > 0) {
      drawFallbackPenguin(ctx, width, height, this.stateName, this.facing, this.beatPulse, this.accent);
    }
  };

  AnimatedImageRenderer.prototype.dispose = function () {
    this._urls = {};
    this._images = {};
    this._broken = {};
    this._activeKey = "";
    if (this._imgEl) {
      this._imgEl.hidden = true;
      this._imgEl.removeAttribute("src");
      this._imgEl.removeAttribute("data-pet-src");
      this._imgEl.style.transform = "";
    }
    PetRenderer.prototype.dispose.call(this);
  };

  /**
   * 预留 Live2D 渲染器扩展位：未接入运行时自动回退至序列帧/矢量兜底。
   */
  function Live2DRenderer() {
    SpriteSheetRenderer.call(this);
  }
  Live2DRenderer.prototype = Object.create(SpriteSheetRenderer.prototype);
  Live2DRenderer.prototype.constructor = Live2DRenderer;

  var PetRendererFactory = {
    create: function (type) {
      var norm = String(type || "spritesheet").trim().toLowerCase();
      if (norm === "animated" || norm === "gif" || norm === "image") {
        return new AnimatedImageRenderer();
      }
      if (norm === "live2d") {
        if (typeof global.LoomLive2DRenderer === "function") {
          return new global.LoomLive2DRenderer();
        }
        return new Live2DRenderer();
      }
      if (norm === "openrig" || norm === "orig") {
        if (typeof global.LoomOpenRigRenderer === "function") {
          return new global.LoomOpenRigRenderer();
        }
        return new SpriteSheetRenderer();
      }
      return new SpriteSheetRenderer();
    }
  };

  global.PetRenderer = PetRenderer;
  global.SpriteSheetRenderer = SpriteSheetRenderer;
  global.AnimatedImageRenderer = AnimatedImageRenderer;
  global.Live2DRenderer = Live2DRenderer;
  global.PetRendererFactory = PetRendererFactory;
  global.drawFallbackPenguin = drawFallbackPenguin;
})(window);
