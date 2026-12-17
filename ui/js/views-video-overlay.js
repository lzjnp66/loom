/* Loom（织境）控制面板模块：views-video-overlay（§3.5 V2 外挂字幕 / 双通道弹幕 / 片头片尾跳过） */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var S = PW.S, ui = PW.ui, $ = PW.$, esc = PW.esc, toast = PW.toast;

  var dmRafId = 0;
  var dmCanvas = null;
  var dmCtx = null;
  var dmActive = [];
  var dmCursor = 0;
  var dmLastTickMs = 0;
  var dmTrackReadyAt = [];
  var dmLastTimeSec = 0;
  var dmPlaying = false;

  function ensureV2State() {
    var st = ui.video;
    if (st._v2Init) return st;
    st._v2Init = true;
    st.sniffing = false;
    st.sniffReqId = "";
    st.v2BarOpen = false;
    st.subOn = true;
    st.subTracks = [];
    st.subIndex = -1;
    st.subCues = [];
    st.subFontSize = 20;
    st.subOffsetSec = 0;
    st.dmOn = true;
    st.dmOpacity = 0.85;
    st.dmFontSize = 18;
    st.dmArea = 0.5;
    st.dmItems = [];
    st.dmChannel = "off";
    st.skipIntroSec = 0;
    st.skipOutroSec = 0;
    st.introAppliedEp = "";
    st.outroAppliedEp = "";
    return st;
  }

  function parseSubTimestamp(raw) {
    var s = String(raw || "").trim().split(/\s+/)[0].replace(",", ".");
    var parts = s.split(":");
    if (parts.length === 3) {
      var h = Number(parts[0]), m = Number(parts[1]), sec = Number(parts[2]);
      if (isFinite(h) && isFinite(m) && isFinite(sec)) return h * 3600 + m * 60 + sec;
    } else if (parts.length === 2) {
      var m2 = Number(parts[0]), sec2 = Number(parts[1]);
      if (isFinite(m2) && isFinite(sec2)) return m2 * 60 + sec2;
    }
    return NaN;
  }

  function parseSubtitleText(rawText) {
    var text = String(rawText || "");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    text = text.replace(/\r\n?/g, "\n").trim();
    if (!text) return [];
    var blocks = text.split(/\n{2,}/);
    var cues = [];
    for (var i = 0; i < blocks.length; i++) {
      var lines = blocks[i].split("\n");
      if (!lines.length) continue;
      var head = lines[0].trim();
      if (!head || /^WEBVTT\b/i.test(head) || /^(NOTE|STYLE|REGION)\b/i.test(head)) continue;
      var arrowIdx = -1;
      for (var j = 0; j < lines.length; j++) {
        if (lines[j].indexOf("-->") >= 0) { arrowIdx = j; break; }
      }
      if (arrowIdx < 0) continue;
      var timeLine = lines[arrowIdx];
      var pos = timeLine.indexOf("-->");
      var start = parseSubTimestamp(timeLine.slice(0, pos));
      var end = parseSubTimestamp(timeLine.slice(pos + 3));
      if (!isFinite(start) || !isFinite(end) || end < start) continue;
      var body = [];
      for (var k = arrowIdx + 1; k < lines.length; k++) {
        var clean = lines[k].replace(/<[^>]+>/g, "").trim();
        if (clean) body.push(clean);
      }
      if (body.length) cues.push({ start: start, end: end, text: body.join("\n") });
    }
    return cues;
  }

  function videoLoadSourceSubtitles(tracks) {
    var st = ensureV2State();
    st.subTracks = Array.isArray(tracks) ? tracks.slice() : [];
    st.subIndex = st.subTracks.length ? 0 : -1;
    st.subCues = [];
    if (st.subIndex >= 0 && st.detail && st.detail.sourceId) {
      fetchRemoteSubtitle(st.subIndex);
    }
  }

  function fetchRemoteSubtitle(idx) {
    var st = ensureV2State();
    var track = st.subTracks[idx];
    if (!track || !st.detail) return;
    if (Array.isArray(track.cues)) {
      st.subIndex = idx;
      st.subCues = track.cues;
      videoRenderSubtitle(st.currentTime || 0);
      return;
    }
    if (!track.url) return;
    PW.videoApi("/v1/video/subtitle", {
      method: "POST",
      body: { sourceId: st.detail.sourceId, url: track.url },
    }).then(function (res) {
      if (res && res.ok && Array.isArray(res.cues)) {
        track.cues = res.cues;
        st.subIndex = idx;
        st.subCues = res.cues;
        st.subOn = true;
        videoRenderSubtitle(st.currentTime || 0);
        if (PW.videoSyncDetachedOverlays) PW.videoSyncDetachedOverlays();
        if (ui.view === "video" && PW.renderVideo) PW.renderVideo();
      } else if (res && res.error) {
        toast("加载字幕失败：" + res.error, "warn");
      }
    });
  }

  function videoImportLocalSubtitle(file) {
    if (!file) return;
    var st = ensureV2State();
    var reader = new FileReader();
    reader.onload = function () {
      var text = String(reader.result || "");
      if (text.indexOf("\ufffd") >= 0) {
        var gbkReader = new FileReader();
        gbkReader.onload = function () { applyLocalSubText(file.name, String(gbkReader.result || "")); };
        gbkReader.readAsText(file, "gbk");
        return;
      }
      applyLocalSubText(file.name, text);
    };
    reader.readAsText(file, "utf-8");

    function applyLocalSubText(name, content) {
      var cues = parseSubtitleText(content);
      if (!cues.length) {
        toast("未能从字幕文件解析出有效时间轴", "warn");
        return;
      }
      st.subTracks.push({ label: "本地：" + name, lang: "local", cues: cues });
      st.subIndex = st.subTracks.length - 1;
      st.subCues = cues;
      st.subOn = true;
      toast("已载入外挂字幕（" + cues.length + " 条）");
      videoRenderSubtitle(st.currentTime || 0);
      if (PW.videoSyncDetachedOverlays) PW.videoSyncDetachedOverlays();
      if (ui.view === "video" && PW.renderVideo) PW.renderVideo();
    }
  }

  function videoRenderSubtitle(curSec) {
    var st = ensureV2State();
    var el = $("vidSubOverlay");
    if (!el) return;
    if (!st.subOn || !st.subCues.length) {
      el.innerHTML = "";
      el.style.display = "none";
      return;
    }
    var t = (Number(curSec) || 0) - (Number(st.subOffsetSec) || 0);
    var active = [];
    for (var i = 0; i < st.subCues.length; i++) {
      var c = st.subCues[i];
      if (t >= c.start && t <= c.end) active.push(c.text);
      else if (c.start > t) break;
    }
    if (!active.length) {
      el.innerHTML = "";
      el.style.display = "none";
      return;
    }
    el.style.display = "flex";
    el.style.fontSize = Math.max(12, Math.min(40, Number(st.subFontSize) || 20)) + "px";
    el.innerHTML = '<span class="vid-sub-line">' + esc(active.join("\n")).replace(/\n/g, "<br>") + "</span>";
  }

  // ---------------------------------------------------------------- 弹幕 Canvas 引擎

  function stopDmLoop() {
    if (dmRafId) {
      cancelAnimationFrame(dmRafId);
      dmRafId = 0;
    }
  }

  function clearDmCanvas() {
    if (dmCanvas && dmCtx) {
      dmCtx.clearRect(0, 0, dmCanvas.width, dmCanvas.height);
    }
  }

  function syncDmCanvasSize() {
    var el = $("vidDanmakuCanvas");
    if (!el) return false;
    dmCanvas = el;
    dmCtx = el.getContext("2d");
    var rect = el.getBoundingClientRect();
    var w = Math.max(320, Math.round(rect.width || 640));
    var h = Math.max(180, Math.round(rect.height || 360));
    if (el.width !== w || el.height !== h) {
      el.width = w;
      el.height = h;
    }
    return !!dmCtx;
  }

  function videoDanmakuReset() {
    stopDmLoop();
    dmActive = [];
    dmCursor = 0;
    dmLastTickMs = 0;
    dmTrackReadyAt = [];
    dmPlaying = false;
    clearDmCanvas();
  }

  function videoDanmakuSeek(sec) {
    var st = ensureV2State();
    var t = Math.max(0, Number(sec) || 0);
    dmLastTimeSec = t;
    dmActive = [];
    dmTrackReadyAt = [];
    dmCursor = 0;
    for (var i = 0; i < st.dmItems.length; i++) {
      if (st.dmItems[i].time >= t - 0.2) { dmCursor = i; break; }
      dmCursor = i + 1;
    }
    clearDmCanvas();
  }

  function videoLoadDanmaku() {
    var st = ensureV2State();
    if (!st.detail || S.settings && S.settings.videoEnabled === false) return;
    var eps = (st.detail.episodes && st.detail.episodes[Number(st.lineIndex) || 0]) || [];
    var ep = eps[Number(st.epIndex) || 0] || {};
    st.dmItems = [];
    st.dmChannel = "off";
    videoDanmakuReset();

    PW.videoApi("/v1/video/danmaku", {
      method: "POST",
      body: {
        sourceId: st.detail.sourceId,
        detailId: st.detail.detailId,
        episodeUrl: ep.url || "",
        title: st.detail.name || "",
        episodeName: ep.name || "",
        epIndex: Number(st.epIndex) || 0,
      },
    }).then(function (res) {
      if (res && res.ok && Array.isArray(res.items)) {
        st.dmItems = res.items;
        st.dmChannel = res.channel || "off";
        videoDanmakuSeek(st.currentTime || 0);
        var vid = $("vidVideo");
        if (vid && !vid.paused) videoDanmakuSyncState(true);
        if (PW.videoSyncDetachedOverlays) PW.videoSyncDetachedOverlays();
        if (ui.view === "video" && st.v2BarOpen && PW.renderVideo) PW.renderVideo();
      }
    });
  }

  function motionOffNow() {
    if (document.documentElement.classList.contains("motion-off")) return true;
    try {
      if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return true;
    } catch (e) { }
    return false;
  }

  function spawnDmItem(item, nowMs, width, laneCount, lineH) {
    if (!dmCtx) return;
    var textW = dmCtx.measureText(item.text).width;
    var lane = 0;
    if (item.mode === "scroll") {
      var bestLane = -1;
      for (var i = 0; i < laneCount; i++) {
        if ((dmTrackReadyAt[i] || 0) <= nowMs) { bestLane = i; break; }
      }
      if (bestLane < 0) bestLane = Math.floor(Math.random() * laneCount);
      lane = bestLane;
      var durationMs = 6800;
      var speed = (width + textW) / (durationMs / 1000);
      dmTrackReadyAt[lane] = nowMs + ((textW + 32) / speed) * 1000;
      dmActive.push({
        text: item.text,
        color: item.color || "#ffffff",
        mode: "scroll",
        x: width + 8,
        y: (lane + 1) * lineH,
        speed: speed,
        width: textW,
        bornAt: nowMs,
        durationMs: durationMs,
      });
    } else {
      lane = Math.floor(Math.random() * laneCount);
      var y = item.mode === "bottom"
        ? Math.max(lineH, (dmCanvas ? dmCanvas.height : 360) - (lane + 1) * lineH)
        : (lane + 1) * lineH;
      dmActive.push({
        text: item.text,
        color: item.color || "#ffffff",
        mode: item.mode,
        x: Math.max(8, (width - textW) / 2),
        y: y,
        speed: 0,
        width: textW,
        bornAt: nowMs,
        durationMs: 4000,
      });
    }
  }

  function tickDmFrame(nowMs) {
    dmRafId = 0;
    var st = ensureV2State();
    if (!dmPlaying || !st.dmOn || motionOffNow()) {
      clearDmCanvas();
      return;
    }
    if (!syncDmCanvasSize()) return;
    var vid = $("vidVideo");
    var curSec = vid ? (Number(vid.currentTime) || 0) : dmLastTimeSec;
    if (Math.abs(curSec - dmLastTimeSec) > 1.8) {
      videoDanmakuSeek(curSec);
    }
    dmLastTimeSec = curSec;

    var dt = dmLastTickMs ? Math.min(0.1, (nowMs - dmLastTickMs) / 1000) : 0.016;
    dmLastTickMs = nowMs;

    var fontSize = Math.max(12, Math.min(32, Number(st.dmFontSize) || 18));
    var lineH = Math.round(fontSize * 1.4);
    var usableH = Math.max(lineH, Math.floor(dmCanvas.height * Math.max(0.25, Math.min(1, Number(st.dmArea) || 0.5))));
    var laneCount = Math.max(1, Math.floor(usableH / lineH));

    dmCtx.font = "600 " + fontSize + "px 'Microsoft YaHei UI', sans-serif";
    while (dmCursor < st.dmItems.length && st.dmItems[dmCursor].time <= curSec + 0.05) {
      if (st.dmItems[dmCursor].time >= curSec - 1.0 && dmActive.length < 120) {
        spawnDmItem(st.dmItems[dmCursor], nowMs, dmCanvas.width, laneCount, lineH);
      }
      dmCursor++;
    }

    dmCtx.clearRect(0, 0, dmCanvas.width, dmCanvas.height);
    dmCtx.globalAlpha = Math.max(0.15, Math.min(1, Number(st.dmOpacity) || 0.85));
    dmCtx.lineWidth = 2.5;
    dmCtx.strokeStyle = "rgba(0,0,0,0.72)";

    var nextActive = [];
    for (var i = 0; i < dmActive.length; i++) {
      var d = dmActive[i];
      if (d.mode === "scroll") {
        d.x -= d.speed * dt;
        if (d.x + d.width < -16) continue;
      } else if (nowMs - d.bornAt > d.durationMs) {
        continue;
      }
      dmCtx.strokeText(d.text, d.x, d.y);
      dmCtx.fillStyle = d.color;
      dmCtx.fillText(d.text, d.x, d.y);
      nextActive.push(d);
    }
    dmActive = nextActive;
    dmCtx.globalAlpha = 1;

    if (dmPlaying && st.dmOn) {
      dmRafId = requestAnimationFrame(tickDmFrame);
    }
  }

  function videoDanmakuSyncState(playing) {
    var st = ensureV2State();
    dmPlaying = !!playing;
    if (!dmPlaying || !st.dmOn || motionOffNow()) {
      stopDmLoop();
      if (!st.dmOn) clearDmCanvas();
      return;
    }
    if (!dmRafId) {
      dmLastTickMs = 0;
      dmRafId = requestAnimationFrame(tickDmFrame);
    }
  }

  // ---------------------------------------------------------------- 片头片尾跳过

  function currentEpisodeTag() {
    var st = ensureV2State();
    if (!st.detail) return "";
    return st.detail.sourceId + ":" + st.detail.detailId + ":" + (st.lineIndex || 0) + ":" + (st.epIndex || 0);
  }

  function videoApplySkipMeta(skip) {
    var st = ensureV2State();
    st.skipIntroSec = skip && skip.introSec ? Number(skip.introSec) : 0;
    st.skipOutroSec = skip && skip.outroSec ? Number(skip.outroSec) : 0;
    st.introAppliedEp = "";
    st.outroAppliedEp = "";
  }

  function videoSaveSkip() {
    var st = ensureV2State();
    if (!st.detail) return;
    var key = st.detail.sourceId + ":" + st.detail.detailId;
    PW.videoApi("/v1/video/skip", {
      method: "POST",
      body: { key: key, introSec: Number(st.skipIntroSec) || 0, outroSec: Number(st.skipOutroSec) || 0 },
    }).then(function (res) {
      if (res && res.ok) {
        st.skipIntroSec = res.introSec || 0;
        st.skipOutroSec = res.outroSec || 0;
        toast("已保存片头/片尾跳过设置");
      }
    });
  }

  function videoCheckSkipOnTime(vid) {
    var st = ensureV2State();
    if (!vid || !st.detail) return;
    var tag = currentEpisodeTag();
    var cur = Number(vid.currentTime) || 0;
    var dur = isFinite(vid.duration) ? Number(vid.duration) : 0;

    if (st.skipIntroSec > 1 && st.introAppliedEp !== tag && cur < st.skipIntroSec - 0.5 && (!dur || st.skipIntroSec < dur - 5)) {
      if (!(st.pendingSeekSec > 0)) {
        st.introAppliedEp = tag;
        try { vid.currentTime = st.skipIntroSec; } catch (e) { }
        toast("已自动跳过片头（" + Math.round(st.skipIntroSec) + "s）");
      }
      return;
    }

    if (st.skipOutroSec > 1 && dur > st.skipOutroSec + 10 && st.outroAppliedEp !== tag && cur >= dur - st.skipOutroSec) {
      st.outroAppliedEp = tag;
      if (st.autoNext !== false && st.detail.episodes) {
        var eps = st.detail.episodes[Number(st.lineIndex) || 0] || [];
        if (st.epIndex + 1 < eps.length) {
          toast("已跳过片尾，自动播放下一集");
          PW.videoPlayEpisode(st.epIndex + 1, { lineIndex: st.lineIndex });
        }
      }
    }
  }

  function videoOverlayReset() {
    var st = ensureV2State();
    st.introAppliedEp = "";
    st.outroAppliedEp = "";
    videoDanmakuReset();
    var subEl = $("vidSubOverlay");
    if (subEl) { subEl.innerHTML = ""; subEl.style.display = "none"; }
  }

  function videoOverlayToolbarHtml() {
    var st = ensureV2State();
    if (!st.v2BarOpen) return "";
    var dmChannelLabel = st.dmChannel === "source" ? "源弹幕" : (st.dmChannel === "third_party" ? "第三方弹幕" : "未载入");
    var subSelect = '<select class="vid-select" id="vidSubSelect">' +
      '<option value="-1">关闭/选择字幕</option>' +
      st.subTracks.map(function (t, i) {
        return '<option value="' + i + '"' + (st.subIndex === i ? " selected" : "") + ">" + esc(t.label || ("字幕 " + (i + 1))) + "</option>";
      }).join("") + "</select>";

    return '<div class="vid-v2-bar">' +
      '<div class="vid-v2-row">' +
        '<b>字幕</b>' + subSelect +
        '<button class="btn tiny ghost" data-video-overlay="subToggle">' + (st.subOn ? "显示中" : "已隐藏") + "</button>" +
        '<button class="btn tiny ghost" data-video-overlay="pickSub">导入 .srt/.vtt</button>' +
        '<input type="file" id="vidSubFileInput" accept=".srt,.vtt" hidden>' +
        '<span class="vid-card-sub">字号</span><input type="number" class="vid-mini-num" id="vidSubSize" min="12" max="40" value="' + (st.subFontSize || 20) + '">' +
        '<span class="vid-card-sub">偏移(s)</span><input type="number" class="vid-mini-num" id="vidSubOffset" step="0.5" min="-60" max="60" value="' + (st.subOffsetSec || 0) + '">' +
      "</div>" +
      '<div class="vid-v2-row">' +
        '<b>弹幕</b>' +
        '<button class="btn tiny ghost" data-video-overlay="dmToggle">' + (st.dmOn ? "弹幕开" : "弹幕关") + "</button>" +
        '<span class="vid-card-sub">' + esc(dmChannelLabel) + " · " + st.dmItems.length + " 条</span>" +
        '<span class="vid-card-sub">透明</span><input type="range" class="vid-vol" id="vidDmOpacity" min="20" max="100" step="5" value="' + Math.round((st.dmOpacity || 0.85) * 100) + '">' +
        '<button class="btn tiny ghost" data-video-overlay="dmReload">重载弹幕</button>' +
      "</div>" +
      '<div class="vid-v2-row">' +
        '<b>跳过</b>' +
        '<span class="vid-card-sub">片头(s)</span><input type="number" class="vid-mini-num" id="vidSkipIntro" min="0" max="3600" value="' + (st.skipIntroSec || 0) + '">' +
        '<button class="btn tiny ghost" data-video-overlay="markIntro">设当前</button>' +
        '<span class="vid-card-sub">片尾(s)</span><input type="number" class="vid-mini-num" id="vidSkipOutro" min="0" max="3600" value="' + (st.skipOutroSec || 0) + '">' +
        '<button class="btn tiny ghost" data-video-overlay="markOutro">设当前</button>' +
        '<button class="btn tiny primary" data-video-overlay="saveSkip">保存跳过</button>' +
      "</div>" +
    "</div>";
  }

  function handleVideoOverlayClick(target) {
    var act = target.dataset ? target.dataset.videoOverlay : "";
    if (!act) return false;
    var st = ensureV2State();
    var vid = $("vidVideo");
    if (act === "toggleBar") {
      st.v2BarOpen = !st.v2BarOpen;
      if (PW.renderVideo) PW.renderVideo();
      return true;
    }
    if (act === "subToggle") {
      st.subOn = !st.subOn;
      videoRenderSubtitle(vid ? vid.currentTime : st.currentTime);
      if (PW.videoSyncDetachedOverlays) PW.videoSyncDetachedOverlays();
      if (PW.renderVideo) PW.renderVideo();
      return true;
    }
    if (act === "pickSub") {
      var input = $("vidSubFileInput");
      if (input) input.click();
      return true;
    }
    if (act === "dmToggle") {
      st.dmOn = !st.dmOn;
      videoDanmakuSyncState(vid && !vid.paused);
      if (PW.videoSyncDetachedOverlays) PW.videoSyncDetachedOverlays();
      if (PW.renderVideo) PW.renderVideo();
      return true;
    }
    if (act === "dmReload") {
      videoLoadDanmaku();
      return true;
    }
    if (act === "markIntro") {
      st.skipIntroSec = Math.max(0, Math.round((vid ? vid.currentTime : st.currentTime) || 0));
      if (PW.renderVideo) PW.renderVideo();
      return true;
    }
    if (act === "markOutro") {
      if (vid && isFinite(vid.duration) && vid.duration > vid.currentTime) {
        st.skipOutroSec = Math.max(0, Math.round(vid.duration - vid.currentTime));
      } else {
        toast("需先加载视频总时长后才能按当前位置计算片尾秒数", "warn");
      }
      if (PW.renderVideo) PW.renderVideo();
      return true;
    }
    if (act === "saveSkip") {
      videoSaveSkip();
      return true;
    }
    return false;
  }

  function handleVideoOverlayChange(target) {
    var st = ensureV2State();
    if (target.id === "vidSubFileInput") {
      var f = target.files && target.files[0];
      if (f) videoImportLocalSubtitle(f);
      return true;
    }
    if (target.id === "vidSubSelect") {
      var idx = parseInt(target.value, 10);
      if (isNaN(idx) || idx < 0) {
        st.subIndex = -1;
        st.subOn = false;
        videoRenderSubtitle(0);
        if (PW.videoSyncDetachedOverlays) PW.videoSyncDetachedOverlays();
      } else {
        fetchRemoteSubtitle(idx);
      }
      return true;
    }
    return false;
  }

  function handleVideoOverlayInput(target) {
    var st = ensureV2State();
    var vid = $("vidVideo");
    if (target.id === "vidSubSize") {
      st.subFontSize = Math.max(12, Math.min(40, Number(target.value) || 20));
      videoRenderSubtitle(vid ? vid.currentTime : st.currentTime);
      if (PW.videoSyncDetachedOverlays) PW.videoSyncDetachedOverlays();
      return true;
    }
    if (target.id === "vidSubOffset") {
      st.subOffsetSec = Number(target.value) || 0;
      videoRenderSubtitle(vid ? vid.currentTime : st.currentTime);
      if (PW.videoSyncDetachedOverlays) PW.videoSyncDetachedOverlays();
      return true;
    }
    if (target.id === "vidDmOpacity") {
      st.dmOpacity = Math.max(0.2, Math.min(1, (Number(target.value) || 85) / 100));
      if (PW.videoSyncDetachedOverlays) PW.videoSyncDetachedOverlays();
      return true;
    }
    if (target.id === "vidSkipIntro") {
      st.skipIntroSec = Math.max(0, Number(target.value) || 0);
      return true;
    }
    if (target.id === "vidSkipOutro") {
      st.skipOutroSec = Math.max(0, Number(target.value) || 0);
      return true;
    }
    return false;
  }

  var stallWatchTimer = 0;
  var stallWatchTarget = null;
  var stallWatchHandlers = null;

  function videoHlsConfig() {
    return {
      enableWorker: false,
      lowLatencyMode: false,
      backBufferLength: 60,
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      maxBufferHole: 1.5,
      nudgeOffset: 0.25,
      nudgeMaxRetry: 8,
      fragLoadingTimeOut: 20000,
      fragLoadingMaxRetry: 6,
      fragLoadingRetryDelay: 1000,
      levelLoadingTimeOut: 15000,
      levelLoadingMaxRetry: 4,
    };
  }

  function videoTryJumpBufferHole(vid) {
    if (!vid || !vid.buffered || !vid.buffered.length) return false;
    var cur = Number(vid.currentTime) || 0;
    for (var i = 0; i < vid.buffered.length; i++) {
      var start = vid.buffered.start(i);
      if (start > cur + 0.05 && start - cur <= 6) {
        try {
          vid.currentTime = start + 0.05;
          var p = vid.play ? vid.play() : null;
          if (p && typeof p.catch === "function") p.catch(function () { });
          return true;
        } catch (e) { }
      }
    }
    return false;
  }

  function videoDetachStallWatchdog() {
    if (stallWatchTimer) {
      clearInterval(stallWatchTimer);
      stallWatchTimer = 0;
    }
    if (stallWatchTarget && stallWatchHandlers && typeof stallWatchTarget.removeEventListener === "function") {
      for (var k in stallWatchHandlers) {
        if (Object.prototype.hasOwnProperty.call(stallWatchHandlers, k)) {
          stallWatchTarget.removeEventListener(k, stallWatchHandlers[k]);
        }
      }
    }
    stallWatchTarget = null;
    stallWatchHandlers = null;
  }

  function videoAttachStallWatchdog(vid, getHls) {
    videoDetachStallWatchdog();
    if (!vid || typeof setInterval !== "function") return;
    var lastTime = Number(vid.currentTime) || 0;
    var lastAdvanceAt = Date.now();
    var lastRecoverAt = 0;
    var recoverCount = 0;
    var markAdvance = function () {
      var cur = Number(vid.currentTime) || 0;
      if (Math.abs(cur - lastTime) >= 0.05) {
        lastTime = cur;
        lastAdvanceAt = Date.now();
        if (recoverCount > 0 && Date.now() - lastRecoverAt >= 1500) recoverCount = 0;
      }
    };
    var markWaiting = function () {
      lastTime = Number(vid.currentTime) || 0;
    };
    if (typeof vid.addEventListener === "function") {
      stallWatchTarget = vid;
      stallWatchHandlers = { timeupdate: markAdvance, playing: markAdvance, seeked: markAdvance, waiting: markWaiting, stalled: markWaiting };
      for (var ev in stallWatchHandlers) {
        if (Object.prototype.hasOwnProperty.call(stallWatchHandlers, ev)) {
          vid.addEventListener(ev, stallWatchHandlers[ev]);
        }
      }
    }
    stallWatchTimer = setInterval(function () {
      if (vid.paused || vid.ended || (vid.readyState === 0 && !(vs().proxyUrl))) {
        lastAdvanceAt = Date.now();
        return;
      }
      var cur = Number(vid.currentTime) || 0;
      if (Math.abs(cur - lastTime) >= 0.05) {
        lastTime = cur;
        lastAdvanceAt = Date.now();
        if (recoverCount > 0 && Date.now() - lastRecoverAt >= 1500) recoverCount = 0;
        return;
      }
      var now = Date.now();
      if (now - lastAdvanceAt < 4500 || now - lastRecoverAt < 4000 || recoverCount >= 5) return;
      lastRecoverAt = now;
      if (videoTryJumpBufferHole(vid)) {
        lastTime = Number(vid.currentTime) || 0;
        return;
      }
      recoverCount++;
      var hls = typeof getHls === "function" ? getHls() : null;
      var dur = isFinite(vid.duration) ? vid.duration : 0;
      var nextT = (dur > 1 && cur + 0.35 < dur) ? (cur + 0.3) : cur;
      if (hls) {
        if (recoverCount % 2 === 1) {
          if (nextT > cur) { try { vid.currentTime = nextT; } catch (e) { } }
          if (typeof hls.startLoad === "function") { try { hls.startLoad(nextT); } catch (e) { } }
        } else {
          if (recoverCount >= 4 && typeof hls.swapAudioCodec === "function") { try { hls.swapAudioCodec(); } catch (e) { } }
          if (typeof hls.recoverMediaError === "function") { try { hls.recoverMediaError(); } catch (e) { } }
        }
      } else if (dur > 1 && cur + 0.25 < dur) {
        try { vid.currentTime = cur + 0.15; } catch (e) { }
      }
      lastTime = Number(vid.currentTime) || 0;
      try {
        var p = vid.play ? vid.play() : null;
        if (p && typeof p.catch === "function") p.catch(function () { });
      } catch (e) { }
    }, 1500);
  }

  function videoApplyFullscreenUi(active) {
    var on = !!active;
    if (typeof document !== "undefined" && document.documentElement && document.documentElement.classList) {
      document.documentElement.classList.toggle("vid-host-fullscreen", on);
    }
    var btn = typeof document !== "undefined" && document.querySelector ? document.querySelector('[data-video-player="fullscreen"]') : null;
    if (btn) btn.textContent = on ? "退出全屏" : "全屏";
  }

  PW.handleVideoOverlayChange = handleVideoOverlayChange;
  PW.handleVideoOverlayClick = handleVideoOverlayClick;
  PW.handleVideoOverlayInput = handleVideoOverlayInput;
  PW.parseSubtitleText = parseSubtitleText;
  PW.videoApplyFullscreenUi = videoApplyFullscreenUi;
  PW.videoApplySkipMeta = videoApplySkipMeta;
  PW.videoAttachStallWatchdog = videoAttachStallWatchdog;
  PW.videoCheckSkipOnTime = videoCheckSkipOnTime;
  PW.videoDanmakuReset = videoDanmakuReset;
  PW.videoDanmakuSeek = videoDanmakuSeek;
  PW.videoDanmakuSyncState = videoDanmakuSyncState;
  PW.videoDetachStallWatchdog = videoDetachStallWatchdog;
  PW.videoHlsConfig = videoHlsConfig;
  PW.videoLoadDanmaku = videoLoadDanmaku;
  PW.videoLoadSourceSubtitles = videoLoadSourceSubtitles;
  PW.videoOverlayReset = videoOverlayReset;
  PW.videoOverlayToolbarHtml = videoOverlayToolbarHtml;
  PW.videoRenderSubtitle = videoRenderSubtitle;
  PW.videoTryJumpBufferHole = videoTryJumpBufferHole;
})();
