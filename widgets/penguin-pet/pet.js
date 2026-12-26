(function () {
  "use strict";

  var root = document.getElementById("petRoot");
  var canvas = document.getElementById("petCanvas");
  var ctx = canvas.getContext("2d");
  var bubbleEl = document.getElementById("petBubble");
  var bubbleTextEl = document.getElementById("petBubbleText");
  var chatFormEl = document.getElementById("petChatForm");
  var chatInputEl = document.getElementById("petChatInput");
  var chatCloseEl = document.getElementById("petChatClose");

  var reducedMotionMq = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  var renderer = window.PetRendererFactory.create("spritesheet");

  var state = {
    skinId: "default-penguin",
    skin: null,
    pose: "idle",
    facing: 1,
    dragging: false,
    musicPlaying: false,
    rhythmActive: false,
    motion: true,
    visible: true,
    suspended: false,
    aiChatEnabled: true,
    gazeTracking: true,
    lipSync: true,
    chatOpen: false,
    chatBusy: false,
    accent: "#5CE1E6",
    particles: [],
    bubbleTimer: 0,
    poseHoldUntil: 0,
    rafId: 0,
    lastTs: 0,
    dirty: true,
    canvas2dDirty: true
  };

  var PAT_LINES = [
    "咕叽~ 摸摸头超舒服！",
    "今天也要元气满满哦~",
    "有小企鹅陪你一起看桌面！",
    "好暖和，最喜欢你啦♪"
  ];

  function isMotionAllowed() {
    if (!state.motion) return false;
    if (reducedMotionMq && reducedMotionMq.matches) return false;
    return true;
  }

  function resizeCanvas() {
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    var w = Math.max(180, window.innerWidth || 240);
    var h = Math.max(200, window.innerHeight || 280);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    state.dirty = true;
    state.canvas2dDirty = true;
    syncHitBoxToHost();
  }

  function computeHitBox() {
    var w = Math.max(180, window.innerWidth || 240);
    var h = Math.max(200, window.innerHeight || 280);
    var sx = w / 240;
    var sy = h / 280;
    var raw = (state.skin && state.skin.hitBox) ? state.skin.hitBox : { x: 46, y: 98, w: 148, h: 168 };
    return {
      x: Math.round((Number(raw.x) || 46) * sx),
      y: Math.round((Number(raw.y) || 98) * sy),
      w: Math.round((Number(raw.w) || 148) * sx),
      h: Math.round((Number(raw.h) || 168) * sy)
    };
  }

  function computeBubbleRect() {
    var hasBubble = !bubbleEl.hidden;
    var hasChat = !!(chatFormEl && !chatFormEl.hidden);
    if (!hasBubble && !hasChat) return { x: 0, y: 0, w: 0, h: 0 };
    var rects = [];
    if (hasBubble) rects.push(bubbleEl.getBoundingClientRect());
    if (hasChat) rects.push(chatFormEl.getBoundingClientRect());
    var left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (r.left < left) left = r.left;
      if (r.top < top) top = r.top;
      if (r.right > right) right = r.right;
      if (r.bottom > bottom) bottom = r.bottom;
    }
    return {
      x: Math.round(left),
      y: Math.round(top),
      w: Math.max(0, Math.round(right - left)),
      h: Math.max(0, Math.round(bottom - top))
    };
  }

  function syncHitBoxToHost() {
    if (window.penguinPet && typeof window.penguinPet.reportHitBox === "function") {
      var interactiveOpen = !bubbleEl.hidden || !!(chatFormEl && !chatFormEl.hidden);
      window.penguinPet.reportHitBox(computeHitBox(), computeBubbleRect(), interactiveOpen);
    }
  }

  function openChatForm() {
    if (!state.aiChatEnabled || !chatFormEl || !chatInputEl) return;
    hideBubble();
    chatFormEl.hidden = false;
    state.chatOpen = true;
    if (window.penguinPet && typeof window.penguinPet.setChatInputMode === "function") {
      window.penguinPet.setChatInputMode(true);
    }
    syncHitBoxToHost();
    setTimeout(function () {
      try { chatInputEl.focus(); } catch (err) { }
    }, 20);
  }

  function closeChatForm(notifyHost) {
    if (!chatFormEl || chatFormEl.hidden) return;
    chatFormEl.hidden = true;
    state.chatOpen = false;
    if (notifyHost && window.penguinPet && typeof window.penguinPet.setChatInputMode === "function") {
      window.penguinPet.setChatInputMode(false);
    }
    syncHitBoxToHost();
  }

  function showBubble(text, durationMs) {
    var clean = String(text || "").trim();
    if (!clean) {
      hideBubble();
      return;
    }
    bubbleTextEl.textContent = clean;
    bubbleEl.hidden = false;
    state.bubbleTimer = Math.max(1200, Number(durationMs) || 4200);
    syncHitBoxToHost();
    ensureLoop();
  }

  function hideBubble() {
    if (!bubbleEl.hidden) {
      bubbleEl.hidden = true;
      state.bubbleTimer = 0;
      syncHitBoxToHost();
    }
  }

  function spawnParticles(kind, count) {
    if (!isMotionAllowed()) return;
    var w = Math.max(180, window.innerWidth || 240);
    var h = Math.max(200, window.innerHeight || 280);
    var total = Math.min(10, count || 5);
    for (var i = 0; i < total; i++) {
      state.particles.push({
        kind: kind || "heart",
        x: w * 0.5 + (Math.random() - 0.5) * 64,
        y: h - 125 + (Math.random() - 0.5) * 28,
        vx: (Math.random() - 0.5) * 32,
        vy: -36 - Math.random() * 28,
        life: 1.0,
        size: 7 + Math.random() * 4
      });
    }
    ensureLoop();
  }

  function resolvePose() {
    if (state.dragging) return "drag";
    if (Date.now() < state.poseHoldUntil && state.pose) return state.pose;
    if (state.rhythmActive) return "cheer";
    if (state.musicPlaying) return "listen";
    return state.pose === "walk" ? "walk" : "idle";
  }

  function applyPose(nextPose, holdMs, facing) {
    if (facing === -1 || facing === 1) state.facing = facing;
    if (holdMs && holdMs > 0) {
      state.pose = nextPose;
      state.poseHoldUntil = Date.now() + holdMs;
    } else if (Date.now() >= state.poseHoldUntil) {
      state.pose = nextPose;
    }
    renderer.setState(resolvePose(), state.facing);
    state.dirty = true;
    ensureLoop();
  }

  function loadSkinManifest(skinObj, baseUrl) {
    if (!skinObj) return;
    state.skin = skinObj;
    state.skinId = skinObj.id || state.skinId;
    var rType = skinObj.renderer || "spritesheet";
    if (renderer) renderer.dispose();
    renderer = window.PetRendererFactory.create(rType);
    renderer.onReady = function () {
      state.canvas2dDirty = true;
      state.dirty = true;
      ensureLoop();
    };
    renderer.setOptions({ gazeTracking: state.gazeTracking, lipSync: state.lipSync });
    renderer.setVisibility(state.visible, state.suspended);
    renderer.loadSkin(skinObj, baseUrl);
    renderer.setState(resolvePose(), state.facing);
    syncHitBoxToHost();
    state.dirty = true;
    state.canvas2dDirty = true;
    ensureLoop();
  }

  function drawParticles(dtSec) {
    for (var i = state.particles.length - 1; i >= 0; i--) {
      var p = state.particles[i];
      p.x += p.vx * dtSec;
      p.y += p.vy * dtSec;
      p.life -= dtSec * 1.15;
      if (p.life <= 0) {
        state.particles.splice(i, 1);
        continue;
      }
      ctx.save();
      ctx.globalAlpha = Math.max(0, p.life);
      if (p.kind === "fish") {
        ctx.fillStyle = "#6FE7FF";
        ctx.beginPath();
        ctx.ellipse(p.x, p.y, p.size * 0.75, p.size * 0.42, -0.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(p.x + p.size * 0.55, p.y);
        ctx.lineTo(p.x + p.size * 1.05, p.y - p.size * 0.4);
        ctx.lineTo(p.x + p.size * 1.05, p.y + p.size * 0.4);
        ctx.closePath();
        ctx.fill();
      } else if (p.kind === "star") {
        ctx.fillStyle = i % 2 === 0 ? "#5CE1E6" : "#FF6AD5";
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * 0.35, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = "#FF7AB8";
        ctx.beginPath();
        ctx.arc(p.x - p.size * 0.25, p.y, p.size * 0.32, 0, Math.PI * 2);
        ctx.arc(p.x + p.size * 0.25, p.y, p.size * 0.32, 0, Math.PI * 2);
        ctx.moveTo(p.x - p.size * 0.55, p.y + p.size * 0.08);
        ctx.lineTo(p.x + p.size * 0.55, p.y + p.size * 0.08);
        ctx.lineTo(p.x, p.y + p.size * 0.65);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }
  }

  function renderOneFrame(dtSec) {
    var w = Math.max(180, window.innerWidth || 240);
    var h = Math.max(200, window.innerHeight || 280);
    var uses2d = typeof renderer.uses2DCanvas === "function" ? renderer.uses2DCanvas() : true;
    var hadParticles = state.particles.length > 0;
    if (uses2d || hadParticles || state.canvas2dDirty) {
      ctx.clearRect(0, 0, w, h);
    }

    if (Date.now() >= state.poseHoldUntil && state.poseHoldUntil > 0) {
      state.poseHoldUntil = 0;
      state.pose = state.rhythmActive ? "cheer" : (state.musicPlaying ? "listen" : "idle");
    }
    renderer.setState(resolvePose(), state.facing);
    renderer.update(dtSec, isMotionAllowed());
    renderer.render(ctx, w, h);
    if (hadParticles) drawParticles(dtSec);
    state.canvas2dDirty = uses2d || state.particles.length > 0;
  }

  function stopLoop() {
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
  }

  function tick(ts) {
    state.rafId = 0;
    if (!state.visible || state.suspended) return;

    var dtSec = state.lastTs > 0 ? Math.min(0.05, Math.max(0.001, (ts - state.lastTs) / 1000)) : 0.016;
    state.lastTs = ts;

    if (state.bubbleTimer > 0) {
      state.bubbleTimer -= dtSec * 1000;
      if (state.bubbleTimer <= 0) hideBubble();
    }

    renderOneFrame(dtSec);

    if (isMotionAllowed() || state.particles.length > 0 || state.bubbleTimer > 0) {
      state.rafId = requestAnimationFrame(tick);
    }
  }

  function ensureLoop() {
    if (!state.visible || state.suspended) {
      stopLoop();
      return;
    }
    if (!isMotionAllowed() && state.particles.length === 0 && state.bubbleTimer <= 0) {
      renderOneFrame(0);
      return;
    }
    if (!state.rafId) {
      state.lastTs = 0;
      state.rafId = requestAnimationFrame(tick);
    }
  }

  // Pointer drag / pat / context menu
  var pointer = null;

  canvas.addEventListener("pointerdown", function (e) {
    if (e.button !== 0) return;
    pointer = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false
    };
  });

  window.addEventListener("pointermove", function (e) {
    if (!pointer || e.pointerId !== pointer.id) return;
    pointer.lastX = e.clientX;
    pointer.lastY = e.clientY;
    if ((e.buttons & 1) === 0) {
      finishPointer(true);
      return;
    }
    var dx = e.clientX - pointer.startX;
    var dy = e.clientY - pointer.startY;
    if (!pointer.moved && (dx * dx + dy * dy >= 16)) {
      pointer.moved = true;
      state.dragging = true;
      root.classList.add("dragging");
      try { canvas.setPointerCapture(pointer.id); } catch (err) { }
      if (window.penguinPet) window.penguinPet.dragStart();
      applyPose("drag", 0, state.facing);
    }
    if (pointer.moved && window.penguinPet) {
      window.penguinPet.dragMove();
    }
  });

  function finishPointer(cancelled) {
    if (!pointer) return;
    var wasMoved = pointer.moved;
    var tapX = pointer.lastX;
    var tapY = pointer.lastY;
    pointer = null;
    if (wasMoved) {
      state.dragging = false;
      root.classList.remove("dragging");
      if (window.penguinPet) window.penguinPet.dragEnd();
      applyPose(resolvePose(), 0, state.facing);
    } else if (!cancelled) {
      if (renderer && typeof renderer.onTap === "function") {
        renderer.onTap(tapX, tapY, Math.max(180, window.innerWidth || 240), Math.max(200, window.innerHeight || 280));
      }
      if (window.penguinPet) window.penguinPet.action("pat");
      applyPose("happy", 1800, state.facing);
      spawnParticles("heart", 5);
      showBubble(PAT_LINES[Math.floor(Math.random() * PAT_LINES.length)], 3200);
    }
  }

  window.addEventListener("pointerup", function (e) {
    if (pointer && e.pointerId === pointer.id) finishPointer(false);
  });
  window.addEventListener("pointercancel", function (e) {
    if (pointer && e.pointerId === pointer.id) finishPointer(true);
  });

  bubbleEl.addEventListener("click", function () {
    if (state.aiChatEnabled && !state.chatBusy) {
      openChatForm();
    } else {
      hideBubble();
    }
  });

  canvas.addEventListener("dblclick", function (e) {
    if (e.button !== 0 || !state.aiChatEnabled) return;
    openChatForm();
  });

  if (chatCloseEl) {
    chatCloseEl.addEventListener("click", function () {
      closeChatForm(true);
    });
  }

  if (chatInputEl) {
    chatInputEl.addEventListener("keydown", function (e) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeChatForm(true);
      }
    });
  }

  if (chatFormEl && chatInputEl) {
    chatFormEl.addEventListener("submit", function (e) {
      e.preventDefault();
      var text = String(chatInputEl.value || "").trim();
      if (!text) return;
      if (state.chatBusy) return;
      chatInputEl.value = "";
      closeChatForm(true);
      state.chatBusy = true;
      showBubble("小企鹅正在思考…", 35000);
      if (window.penguinPet && typeof window.penguinPet.chat === "function") {
        window.penguinPet.chat(text);
      }
    });
  }

  window.addEventListener("contextmenu", function (e) {
    e.preventDefault();
    if (window.penguinPet) window.penguinPet.openContextMenu();
  });

  window.addEventListener("resize", resizeCanvas);
  if (reducedMotionMq && reducedMotionMq.addEventListener) {
    reducedMotionMq.addEventListener("change", function () {
      ensureLoop();
    });
  }

  if (window.penguinPet) {
    window.penguinPet.on("petInit", function (msg) {
      if (!msg) return;
      state.motion = msg.motion !== false;
      state.visible = msg.visible !== false;
      state.aiChatEnabled = msg.aiChatEnabled !== false;
      if (typeof msg.gazeTracking === "boolean") state.gazeTracking = msg.gazeTracking;
      if (typeof msg.lipSync === "boolean") state.lipSync = msg.lipSync;
      state.accent = msg.accent || state.accent;
      document.documentElement.style.setProperty("--pet-accent", state.accent);
      if (msg.skinManifest) loadSkinManifest(msg.skinManifest, msg.skinBaseUrl || "");
      else renderer.setOptions({ gazeTracking: state.gazeTracking, lipSync: state.lipSync });
      resizeCanvas();
      ensureLoop();
    });

    window.penguinPet.on("petTheme", function (msg) {
      if (!msg) return;
      if (typeof msg.motion === "boolean") state.motion = msg.motion;
      if (typeof msg.aiChatEnabled === "boolean") {
        state.aiChatEnabled = msg.aiChatEnabled;
        if (!state.aiChatEnabled) closeChatForm(false);
      }
      if (typeof msg.gazeTracking === "boolean") state.gazeTracking = msg.gazeTracking;
      if (typeof msg.lipSync === "boolean") state.lipSync = msg.lipSync;
      if (msg.accent) {
        state.accent = msg.accent;
        document.documentElement.style.setProperty("--pet-accent", state.accent);
      }
      if (msg.skinManifest) loadSkinManifest(msg.skinManifest, msg.skinBaseUrl || "");
      else renderer.setOptions({ gazeTracking: state.gazeTracking, lipSync: state.lipSync });
      ensureLoop();
    });

    window.penguinPet.on("petGaze", function (msg) {
      if (!msg || !renderer || typeof renderer.setGaze !== "function") return;
      renderer.setGaze(Number(msg.x) || 0, Number(msg.y) || 0);
      ensureLoop();
    });

    window.penguinPet.on("petLipSync", function (msg) {
      if (!msg || !renderer || typeof renderer.setLipSync !== "function") return;
      renderer.setLipSync(Number(msg.level) || 0, !!msg.speaking);
      ensureLoop();
    });

    window.penguinPet.on("petState", function (msg) {
      if (!msg) return;
      if (msg.particle) spawnParticles(msg.particle, 6);
      applyPose(msg.state || "idle", Number(msg.holdMs) || 0, msg.facing);
    });

    window.penguinPet.on("petMusic", function (msg) {
      if (!msg) return;
      state.musicPlaying = !!msg.playing;
      if (!state.dragging && !state.rhythmActive && Date.now() >= state.poseHoldUntil) {
        applyPose(state.musicPlaying ? "listen" : "idle", 0, state.facing);
      }
    });

    window.penguinPet.on("petTick", function (msg) {
      if (!msg) return;
      state.musicPlaying = !!msg.playing;
      renderer.setBeat(Number(msg.beat) || 0, Number(msg.energy) || 0, state.accent);
      if (!state.dragging && !state.rhythmActive && Date.now() >= state.poseHoldUntil) {
        var target = state.musicPlaying ? "listen" : "idle";
        if (state.pose !== target && state.pose !== "walk") {
          applyPose(target, 0, state.facing);
        }
      }
    });

    window.penguinPet.on("petRhythm", function (msg) {
      if (!msg) return;
      state.rhythmActive = !!msg.active;
      if (msg.particle) spawnParticles(msg.particle, 6);
      if (msg.bubble) showBubble(msg.bubble, Number(msg.durationMs) || 3500);
      applyPose(msg.state || (state.rhythmActive ? "cheer" : (state.musicPlaying ? "listen" : "idle")),
        Number(msg.holdMs) || 0, msg.facing);
    });

    window.penguinPet.on("petBubble", function (msg) {
      if (!msg) return;
      if (msg.particle) spawnParticles(msg.particle, 6);
      showBubble(msg.text || "", Number(msg.durationMs) || 4000);
    });

    window.penguinPet.on("petVisibility", function (msg) {
      if (!msg) return;
      state.visible = msg.visible !== false;
      state.suspended = !!msg.suspended;
      if (renderer && typeof renderer.setVisibility === "function") {
        renderer.setVisibility(state.visible, state.suspended);
      }
      if (!state.visible || state.suspended) {
        closeChatForm(false);
        stopLoop();
      } else {
        state.dirty = true;
        ensureLoop();
      }
    });

    window.penguinPet.on("petOpenChat", function () {
      openChatForm();
    });

    window.penguinPet.on("petChatBlur", function () {
      closeChatForm(false);
    });

    window.penguinPet.on("petChatReply", function (msg) {
      if (!msg) return;
      state.chatBusy = !!msg.busy;
      if (msg.busy) {
        showBubble(msg.reply || "小企鹅正在思考…", 35000);
        return;
      }
      closeChatForm(false);
      if (msg.ok) {
        applyPose("happy", 1800, state.facing);
        spawnParticles("heart", 5);
        if (state.lipSync && renderer && typeof renderer.triggerSpeechEnvelope === "function") {
          renderer.triggerSpeechEnvelope(Math.min(3200, Math.max(1200, String(msg.reply || "").length * 65)));
        }
        showBubble(msg.reply || "", 5500);
      } else {
        showBubble(msg.reply || "小企鹅暂时连不上 AI~", 4200);
      }
    });
  }

  // Standalone browser preview fallback
  if (!window.penguinPet) {
    fetch("skins/default-penguin/skin.json")
      .then(function (r) { return r.json(); })
      .then(function (skin) { loadSkinManifest(skin, "skins/default-penguin"); })
      .catch(function () { resizeCanvas(); ensureLoop(); });
  } else {
    resizeCanvas();
  }
})();
