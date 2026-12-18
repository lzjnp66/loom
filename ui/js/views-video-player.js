/* Loom（织境）控制面板模块：views-video-player（§3.5 V1 播放内核与会话控制） */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var S = PW.S, ui = PW.ui, send = PW.send, log = PW.log, $ = PW.$, esc = PW.esc, toast = PW.toast;

  var hlsInstance = null;
  var boundVideoEl = null;
  var boundProxyUrl = "", interactiveSniffSources = {};

  function vs() {
    return ui.video;
  }

  function coreReady() {
    return !!(S.core && S.core.ready && S.core.baseUrl && S.core.token);
  }

  function videoApi(path, opts) {
    if (!coreReady()) {
      send({ cmd: "video", action: "getCoreInfo" });
      return Promise.resolve({ ok: false, error: "边车服务尚未就绪" });
    }
    if (typeof fetch !== "function") {
      return Promise.resolve({ ok: false, error: "当前环境不支持 fetch" });
    }
    var base = String(S.core.baseUrl).replace(/\/$/, "");
    var reqOpts = opts || {};
    var headers = Object.assign({ "x-penguin-token": S.core.token }, reqOpts.headers || {});
    if (reqOpts.body && typeof reqOpts.body !== "string") {
      headers["content-type"] = "application/json; charset=utf-8";
    }
    return fetch(base + path, {
      method: reqOpts.method || "GET",
      headers: headers,
      body: reqOpts.body ? (typeof reqOpts.body === "string" ? reqOpts.body : JSON.stringify(reqOpts.body)) : undefined,
    }).then(function (res) {
      return res.text().then(function (txt) {
        try {
          var parsed = txt ? JSON.parse(txt) : {};
          parsed._httpStatus = res.status;
          return parsed;
        } catch (e) {
          return { ok: false, _httpStatus: res.status, error: txt || ("HTTP " + res.status) };
        }
      });
    }).catch(function (err) {
      return { ok: false, error: String((err && err.message) || err) };
    });
  }

  function formatSec(sec) {
    var total = Math.max(0, Math.floor(Number(sec) || 0));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return h > 0 ? (h + ":" + pad(m) + ":" + pad(s)) : (pad(m) + ":" + pad(s));
  }

  function buildOverlaysPayload() {
    var st = vs();
    return {
      subOn: st.subOn !== false,
      subFontSize: Number(st.subFontSize) || 20,
      subOffsetSec: Number(st.subOffsetSec) || 0,
      subCues: Array.isArray(st.subCues) ? st.subCues : [],
      dmOn: st.dmOn !== false,
      dmOpacity: st.dmOpacity != null ? Number(st.dmOpacity) : 0.85,
      dmFontSize: Number(st.dmFontSize) || 18,
      dmArea: st.dmArea != null ? Number(st.dmArea) : 0.5,
      dmItems: Array.isArray(st.dmItems) ? st.dmItems : [],
    };
  }

  function buildDetachedSpec(overridePaused) {
    var st = vs();
    var vid = $("vidVideo");
    var eps = (st.detail && st.detail.episodes && st.detail.episodes[Number(st.lineIndex) || 0]) || [];
    var ep = eps[Number(st.epIndex) || 0] || {};
    var cur = vid && isFinite(vid.currentTime) && boundVideoEl === vid ? Number(vid.currentTime) : (Number(st.currentTime) || 0);
    var dur = vid && isFinite(vid.duration) && boundVideoEl === vid ? Number(vid.duration) : (Number(st.duration) || 0);
    var ov = buildOverlaysPayload();
    return Object.assign(ov, {
      proxyUrl: st.proxyUrl || "",
      sessionId: st.sessionId || "",
      isHls: !!st.isHls,
      sourceId: (st.detail && st.detail.sourceId) || "",
      detailId: (st.detail && st.detail.detailId) || "",
      title: (st.detail && st.detail.name) || "",
      episodeName: ep.name || ("第" + ((Number(st.epIndex) || 0) + 1) + "集"),
      coverUrl: (st.detail && st.detail.cover) || "",
      lineIndex: Number(st.lineIndex) || 0,
      episodeIndex: Number(st.epIndex) || 0,
      episodeCount: eps.length,
      currentTime: cur,
      duration: dur,
      paused: overridePaused !== undefined ? !!overridePaused : !!(vid && boundVideoEl === vid ? vid.paused : st.paused),
      volume: st.volume != null ? Number(st.volume) : 80,
      muted: !!st.muted,
      rate: Number(st.rate) || 1,
      aspect: st.aspect || "contain",
      screenDevice: st.castScreen || "",
    });
  }

  function videoSyncDetachedOverlays() {
    var st = vs();
    if (!st.detachedMode || st.detachedMode === "none") return;
    send({ cmd: "video", action: "updateOverlays", overlays: buildOverlaysPayload() });
  }

  function videoDestroyPlayer() {
    videoSaveProgressNow(true);
    if (PW.videoDetachStallWatchdog) PW.videoDetachStallWatchdog();
    if (hlsInstance) { try { hlsInstance.destroy(); } catch (e) { } hlsInstance = null; }
    if (boundVideoEl) {
      try {
        boundVideoEl.pause(); boundVideoEl.removeAttribute("src");
        if (boundVideoEl.load) boundVideoEl.load();
      } catch (e) { }
      boundVideoEl = null;
    }
    boundProxyUrl = "";
    var st = vs();
    if (st.fullscreen) setVideoFullscreen(false);
    if (st.sniffing) send({ cmd: "video", action: "cancelSniff" });
    st.playing = false; st.paused = true; st.sniffing = false; st.sniffInteractive = false;
    st.sniffReqId = ""; st.sessionId = ""; st.proxyUrl = "";
    if (PW.videoOverlayReset) PW.videoOverlayReset();
  }

  function setVideoFullscreen(active, skipSend) {
    var st = vs(), on = !!active;
    st.fullscreen = on;
    if (PW.videoApplyFullscreenUi) PW.videoApplyFullscreenUi(on);
    else if (typeof document !== "undefined") {
      if (document.documentElement && document.documentElement.classList) document.documentElement.classList.toggle("vid-host-fullscreen", on);
      var btn = document.querySelector ? document.querySelector('[data-video-player="fullscreen"]') : null;
      if (btn) btn.textContent = on ? "退出全屏" : "全屏";
    }
    if (!on && typeof document !== "undefined" && document.fullscreenElement && document.exitFullscreen) {
      try { var ep = document.exitFullscreen(); if (ep && typeof ep.catch === "function") ep.catch(function () { }); } catch (e) { }
    }
    if (!skipSend) send({ cmd: "video", action: "setFullscreen", value: on });
  }

  function videoSaveProgressNow(force) {
    var st = vs();
    if (!st.detail || !st.detail.sourceId || !st.detail.detailId) return;
    if (S.settings && S.settings.videoEnabled === false) return;
    var now = Date.now();
    if (!force && now - (st.lastProgressSaveAt || 0) < 10000) return;
    st.lastProgressSaveAt = now;
    var lineIdx = Number(st.lineIndex) || 0;
    var epIdx = Number(st.epIndex) || 0;
    var eps = (st.detail.episodes && st.detail.episodes[lineIdx]) || [];
    var ep = eps[epIdx] || {};
    var pos = boundVideoEl ? Number(boundVideoEl.currentTime) || 0 : (Number(st.currentTime) || 0);
    var dur = boundVideoEl && isFinite(boundVideoEl.duration) ? Number(boundVideoEl.duration) || 0 : (Number(st.duration) || 0);

    videoApi("/v1/video/history", {
      method: "POST",
      body: { sourceId: st.detail.sourceId, detailId: st.detail.detailId, name: st.detail.name || "", cover: st.detail.cover || "", lineIndex: lineIdx, epIndex: epIdx, epName: ep.name || ("第" + (epIdx + 1) + "集"), positionSec: Math.round(pos * 10) / 10, durationSec: Math.round(dur * 10) / 10 },
    }).then(function (res) {
      if (res && res.ok && Array.isArray(res.history)) st.history = res.history;
    });
  }

  function videoPlayEpisode(epIndex, opts) {
    var st = vs();
    if (!st.detail) return;
    var options = opts || {};
    var lineIdx = options.lineIndex !== undefined ? Number(options.lineIndex) : (Number(st.lineIndex) || 0);
    var nextEp = Number(epIndex) || 0;
    var seekSec = Number(options.seekToSec) || 0;
    var groups = st.detail.episodes || [];
    var list = groups[lineIdx] || groups[0] || [];
    var ep = list[nextEp];
    if (!ep) { st.playerError = "该线路下没有这一集"; if (PW.renderVideo) PW.renderVideo(); return; }

    videoSaveProgressNow(true);
    videoDestroyPlayer();
    st.lineIndex = lineIdx; st.epIndex = nextEp; st.pendingSeekSec = seekSec;
    st.currentTime = seekSec; st.duration = 0; st.playerError = ""; st.blockedHost = "";
    st.pendingSniffHit = null; st.lastSniffHit = null; st.sniffChallenge = false; st.sniffInteractive = false;
    if (st.detachedMode && st.detachedMode !== "none") {
      send({ cmd: "video", action: "switchingEpisode", episodeName: ep.name || ("第" + (nextEp + 1) + "集"), episodeIndex: nextEp, currentTime: seekSec });
    }
    if (PW.renderVideo) PW.renderVideo();

    videoApi("/v1/video/play", {
      method: "POST",
      body: { sourceId: st.detail.sourceId, detailId: st.detail.detailId, lineIndex: lineIdx, epIndex: st.epIndex, episodeUrl: ep.url },
    }).then(function (res) {
      if (!res || !res.ok) {
        st.playerError = (res && res.error) || "播放地址解析失败";
        st.blockedHost = (res && res.blockedHost) || "";
        if (PW.renderVideo) PW.renderVideo();
        return;
      }
      if (res.mode === "sniff") {
        if (S.settings && S.settings.videoSniff === false) {
          st.playerError = "已关闭网页嗅探（video_sniff=0）";
          if (PW.renderVideo) PW.renderVideo();
          return;
        }
        var sniffSpec = { sourceId: res.sourceId || (st.detail ? st.detail.sourceId : ""), pageUrl: res.pageUrl, match: res.match || "", timeoutMs: res.timeoutMs || 15000, allowedHosts: res.allowedHosts || [], headers: res.headers || {} };
        st.sniffLastReq = sniffSpec;
        launchSniff(sniffSpec, !!(res.recommendInteractive || interactiveSniffSources[sniffSpec.sourceId]));
        return;
      }
      applyProxySession(res);
      log("video: play " + st.detail.sourceId + ":" + st.detail.detailId + " ep=" + (st.epIndex + 1));
    });
  }

  function applyProxySession(sess) {
    var st = vs();
    var base = String(S.core.baseUrl).replace(/\/$/, "");
    var sep = sess.proxyPath.indexOf("?") >= 0 ? "&" : "?";
    st.sessionId = sess.sessionId || "";
    st.isHls = !!sess.isHls;
    st.proxyUrl = base + sess.proxyPath + sep + "token=" + encodeURIComponent(S.core.token);
    st.playerError = "";
    st.blockedHost = "";
    st.pendingSniffHit = null;
    st.sniffChallenge = false;
    st.sniffInteractive = false;
    if (PW.videoLoadDanmaku) PW.videoLoadDanmaku();
    if (st.detachedMode && st.detachedMode !== "none") {
      st.paused = false;
      st.playing = true;
      var sp = buildDetachedSpec(false);
      sp.currentTime = Number(st.pendingSeekSec) || 0;
      sp.duration = 0;
      st.currentTime = sp.currentTime;
      st.duration = 0;
      st.pendingSeekSec = 0;
      send({ cmd: "video", action: "updateCastEpisode", spec: sp });
    }
    if (PW.renderVideo) PW.renderVideo();
  }

  function launchSniff(reqSpec, isInteractive) {
    var st = vs();
    if (!reqSpec || !reqSpec.pageUrl) return;
    if (st.sniffing) send({ cmd: "video", action: "cancelSniff" });
    var reqId = "sniff_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
    st.sniffing = true; st.sniffInteractive = !!isInteractive; st.sniffReqId = reqId;
    st.sniffPageUrl = reqSpec.pageUrl; st.sniffChallenge = false; st.playerError = ""; st.blockedHost = "";
    send({ cmd: "videoSniff", reqId: reqId, sourceId: reqSpec.sourceId || (st.detail ? st.detail.sourceId : ""), pageUrl: reqSpec.pageUrl, match: reqSpec.match || "", timeoutMs: isInteractive ? 120000 : (reqSpec.timeoutMs || 15000), allowedHosts: reqSpec.allowedHosts || [], headers: reqSpec.headers || {}, interactive: !!isInteractive });
    if (PW.renderVideo) PW.renderVideo();
  }

  function startInteractiveSniff(reqSpec) { launchSniff(reqSpec, true); }

  function startSniffSession(hit) {
    var st = vs();
    if (!hit || !hit.url) return;
    st.lastSniffHit = { url: hit.url, contentType: hit.contentType || "", headers: hit.headers || {} };
    videoApi("/v1/video/session", {
      method: "POST",
      body: { sourceId: st.detail ? st.detail.sourceId : "", url: hit.url, contentType: hit.contentType || "", headers: hit.headers || {} },
    }).then(function (sess) {
      if (!sess || !sess.ok || !sess.proxyPath) {
        st.blockedHost = (sess && sess.blockedHost) || "";
        st.playerError = (sess && sess.error) || "注册代理会话失败";
        if (PW.renderVideo) PW.renderVideo();
        return;
      }
      applyProxySession(sess);
      log("video: sniff play -> " + st.sessionId);
    });
  }

  function markInteractiveSource(st) {
    var sid = (st.sniffLastReq && st.sniffLastReq.sourceId) || (st.detail && st.detail.sourceId) || "";
    if (sid) interactiveSniffSources[sid] = true;
  }

  function handleVideoSniffResult(msg) {
    var st = vs();
    if (!msg || !st.sniffReqId || msg.reqId !== st.sniffReqId) return;
    var wasInteractive = !!st.sniffInteractive;
    st.sniffing = false; st.sniffInteractive = false; st.sniffReqId = "";
    if (!msg.ok || !msg.url) {
      st.blockedHost = msg.blockedHost || ""; st.sniffChallenge = !!msg.challengeRequired;
      st.playerError = msg.error || "网页嗅探未捕获到媒体流";
      st.pendingSniffHit = (msg.blockedHost && msg.url) ? { url: msg.url, contentType: msg.contentType || "", headers: msg.headers || {} } : null;
      if (PW.renderVideo) PW.renderVideo();
      return;
    }
    if (wasInteractive) markInteractiveSource(st);
    startSniffSession(msg);
  }

  function handleVideoSniffPromoted(msg) {
    var st = vs();
    if (!msg || !st.sniffReqId || msg.reqId !== st.sniffReqId) return;
    markInteractiveSource(st);
    st.sniffInteractive = true; st.sniffChallenge = true;
    if (PW.renderVideo) PW.renderVideo();
  }

  function syncPlayerDomControls() {
    var st = vs();
    var vid = $("vidVideo");
    var playBtn = $("vidPlayBtn");
    var detached = st.detachedMode && st.detachedMode !== "none";
    if (playBtn) playBtn.textContent = (detached ? st.paused : (!vid || vid.paused)) ? "播放" : "暂停";
    var seekEl = $("vidSeek");
    var timeEl = $("vidTime");
    var cur = (!detached && vid) ? (Number(vid.currentTime) || 0) : (Number(st.currentTime) || 0);
    var dur = (!detached && vid && isFinite(vid.duration)) ? Number(vid.duration) : (Number(st.duration) || 0);
    if (seekEl && dur > 0) {
      seekEl.max = String(Math.floor(dur));
      seekEl.value = String(Math.min(Math.floor(dur), Math.floor(cur)));
    }
    if (timeEl) timeEl.textContent = formatSec(cur) + " / " + formatSec(dur);
  }

  function applyPendingSeek(vid) {
    var st = vs();
    if (!vid || !(st.pendingSeekSec > 0)) return;
    var target = st.pendingSeekSec;
    st.pendingSeekSec = 0;
    try {
      if (isFinite(vid.duration) && vid.duration > 2) {
        vid.currentTime = Math.min(target, vid.duration - 1);
      } else {
        vid.currentTime = target;
      }
    } catch (e) { }
  }

  function attachVideoEvents(vid) {
    var st = vs();
    vid.volume = Math.max(0, Math.min(1, (Number(st.volume) || 80) / 100));
    vid.muted = !!st.muted;
    vid.playbackRate = Number(st.rate) || 1;

    vid.onloadedmetadata = function () {
      st.duration = isFinite(vid.duration) ? vid.duration : 0;
      applyPendingSeek(vid);
      syncPlayerDomControls();
    };
    vid.ontimeupdate = function () {
      st.currentTime = Number(vid.currentTime) || 0;
      st.duration = isFinite(vid.duration) ? vid.duration : st.duration;
      syncPlayerDomControls();
      if (PW.videoRenderSubtitle) PW.videoRenderSubtitle(st.currentTime);
      if (PW.videoCheckSkipOnTime) PW.videoCheckSkipOnTime(vid);
      videoSaveProgressNow(false);
    };
    vid.onplay = function () {
      st.playing = true;
      st.paused = false;
      syncPlayerDomControls();
      if (PW.videoDanmakuSyncState) PW.videoDanmakuSyncState(true);
      send({ cmd: "video", action: "playbackState", playing: true, spec: buildDetachedSpec(false) });
    };
    vid.onpause = function () {
      st.playing = false;
      st.paused = true;
      syncPlayerDomControls();
      if (PW.videoDanmakuSyncState) PW.videoDanmakuSyncState(false);
      videoSaveProgressNow(true);
      send({ cmd: "video", action: "playbackState", playing: false });
    };
    vid.onvolumechange = function () {
      st.muted = !!vid.muted;
      st.volume = Math.round((Number(vid.volume) || 0) * 100);
    };
    vid.onended = function () {
      videoSaveProgressNow(true);
      if (st.autoNext && st.detail && st.detail.episodes) {
        var eps = st.detail.episodes[Number(st.lineIndex) || 0] || [];
        if (st.epIndex + 1 < eps.length) {
          videoPlayEpisode(st.epIndex + 1, { lineIndex: st.lineIndex });
          return;
        }
      }
      st.playing = false;
      st.paused = true;
      syncPlayerDomControls();
    };
    vid.onerror = function () {
      if (!st.playerError && st.proxyUrl) {
        st.playerError = "视频流加载失败（可能是编码不受支持或网络中断）";
        if (PW.renderVideo) PW.renderVideo();
      }
    };
  }

  function videoMountPlayer() {
    var st = vs();
    var vid = $("vidVideo");
    if (!vid || !st.proxyUrl) return;
    if (st.detachedMode && st.detachedMode !== "none") {
      try { vid.pause(); vid.removeAttribute("src"); } catch (e) { }
      boundVideoEl = null;
      boundProxyUrl = "";
      syncPlayerDomControls();
      return;
    }
    if (boundVideoEl === vid && boundProxyUrl === st.proxyUrl) {
      syncPlayerDomControls();
      return;
    }

    if (PW.videoDetachStallWatchdog) PW.videoDetachStallWatchdog();
    if (hlsInstance) { try { hlsInstance.destroy(); } catch (e) { } hlsInstance = null; }
    boundVideoEl = vid; boundProxyUrl = st.proxyUrl;
    attachVideoEvents(vid);

    if (st.isHls && typeof window.Hls === "function" && window.Hls.isSupported()) {
      var hlsCfg = PW.videoHlsConfig ? PW.videoHlsConfig() : { enableWorker: false, lowLatencyMode: false, backBufferLength: 60, maxBufferLength: 30, maxMaxBufferLength: 60, maxBufferHole: 1.5, nudgeOffset: 0.25, nudgeMaxRetry: 8 };
      var hls = new window.Hls(hlsCfg);
      hlsInstance = hls;
      var mediaRetries = 0, lastMediaRecoverAt = 0, netRetries = 0, lastNetRecoverAt = 0;
      hls.on(window.Hls.Events.MANIFEST_PARSED, function () {
        applyPendingSeek(vid);
        try { var p = vid.play(); if (p && typeof p.catch === "function") p.catch(function () { }); } catch (e) { }
      });
      hls.on(window.Hls.Events.ERROR, function (_ev, data) {
        if (!data) return;
        if (!data.fatal) {
          if (data.details === "bufferStalledError" && PW.videoTryJumpBufferHole) PW.videoTryJumpBufferHole(vid);
          return;
        }
        if (data.response && data.response.code === 403 && data.response.text) {
          try {
            var parsed = JSON.parse(data.response.text);
            st.blockedHost = parsed.blockedHost || ""; st.playerError = parsed.error || "白名单拦截了播放请求";
            hls.destroy(); hlsInstance = null;
            if (PW.renderVideo) PW.renderVideo();
            return;
          } catch (e) { }
        }
        var now = Date.now(), errTypes = window.Hls.ErrorTypes || {};
        if (data.type === errTypes.MEDIA_ERROR && mediaRetries < 4 && now - lastMediaRecoverAt >= 4000) {
          mediaRetries++; lastMediaRecoverAt = now;
          if (mediaRetries >= 2 && typeof hls.swapAudioCodec === "function") { try { hls.swapAudioCodec(); } catch (e) { } }
          if (typeof hls.recoverMediaError === "function") hls.recoverMediaError();
          return;
        }
        var httpCode = data.response && data.response.code;
        var isBadManifest = data.details === "manifestParsingError" || data.details === "manifestIncompatibleCodecsError" || httpCode === 403 || httpCode === 404;
        if (data.type === errTypes.NETWORK_ERROR && !isBadManifest && netRetries < 4 && now - lastNetRecoverAt >= 2000) {
          netRetries++; lastNetRecoverAt = now;
          if (typeof hls.startLoad === "function") hls.startLoad();
          return;
        }
        st.playerError = data.details === "manifestParsingError"
          ? "HLS 播放失败：清单解析失败（上游返回的不是有效 m3u8，可能为解析页或线路失效，请切换线路）"
          : ("HLS 播放失败：" + (data.details || data.type || "未知错误"));
        if (PW.renderVideo) PW.renderVideo();
      });
      hls.loadSource(st.proxyUrl);
      hls.attachMedia(vid);
      if (PW.videoAttachStallWatchdog) PW.videoAttachStallWatchdog(vid, function () { return hlsInstance; });
      return;
    }

    vid.src = st.proxyUrl;
    if (PW.videoAttachStallWatchdog) PW.videoAttachStallWatchdog(vid, function () { return null; });
    try {
      var p2 = vid.play();
      if (p2 && typeof p2.catch === "function") p2.catch(function () { });
    } catch (e) { }
  }

  function videoPlayerStageHtml() {
    var st = vs();
    var aspectClass = st.aspect === "cover" ? "aspect-cover"
      : (st.aspect === "16:9" ? "aspect-16x9" : (st.aspect === "4:3" ? "aspect-4x3" : ""));
    var rates = [0.5, 0.75, 1, 1.25, 1.5, 2];
    var aspects = [["contain", "适应"], ["cover", "填充"], ["16:9", "16:9"], ["4:3", "4:3"]];

    var lines = (st.detail && Array.isArray(st.detail.lines)) ? st.detail.lines : [];
    var canAllow = st.blockedHost && st.detail && st.detail.sourceId;
    var canSniffShield = !st.blockedHost && st.playerError && (st.sniffChallenge || st.sniffPageUrl) && st.detail && st.detail.sourceId;
    var nextLineBtn = lines.length > 1 ? '<button class="btn tiny ghost" style="margin-left:6px;" data-video-player="nextLine">切下一线路</button>' : "";
    var blockedBanner = st.blockedHost
      ? '<div class="vid-blocked-banner"><span><b>白名单拦截：</b>域名 <code>' + esc(st.blockedHost) +
        "</code> 未写入当前影视源 allowedHosts</span>" +
        (canAllow ? '<button class="btn tiny primary" style="margin-left:8px;" data-video-player="allowBlockedHost">加入本源白名单并重试</button>' : "") + "</div>"
      : (st.playerError ? '<div class="vid-blocked-banner"><span>' + esc(st.playerError) + "</span>" +
        (canSniffShield ? '<button class="btn tiny primary" style="margin-left:8px;" data-video-player="sniffShield">可见窗口过盾/嗅探</button>' : "") + nextLineBtn + "</div>" : "");

    var sniffBanner = st.sniffing
      ? '<div class="vid-sniff-banner"><span>' + (st.sniffInteractive ? "已在弹出窗口打开播放页，请在窗口中完成验证或点击播放，捕获视频流后将自动开播…" : "正在通过隐藏浏览器窗口嗅探真实视频流…") + '</span>' +
        (!st.sniffInteractive ? '<button class="btn tiny primary" style="margin-left:8px;" data-video-player="sniffShield">可见窗口过盾/嗅探</button>' : "") +
        '<button class="btn tiny ghost" data-video-player="cancelSniff">取消</button></div>'
      : "";

    var extBtn = (S.settings && S.settings.videoExternalPlayer)
      ? '<button class="btn tiny ghost" data-video-player="external" title="用配置的 PotPlayer/MPV 打开">外部播放器</button>'
      : "";

    var detached = st.detachedMode === "mini" || st.detachedMode === "cast";
    var detachedBanner = detached
      ? '<div class="vid-detached-banner"><span>' +
          (st.detachedMode === "cast"
            ? "<b>桌面投放中：</b>已接管目标屏幕壁纸层（灵动岛 / 托盘 / 热键可遥控）"
            : "<b>独立置顶小窗播放中：</b>面板已暂停本地解码，藏入托盘也不中断") +
        '</span><div class="vid-ctrl-group">' +
          '<button class="btn tiny primary" data-video-player="returnPanel">' + (st.detachedMode === "cast" ? "退出投放恢复壁纸" : "回到面板") + "</button>" +
        "</div></div>"
      : "";

    var screenSelect = (Array.isArray(st.screens) && st.screens.length > 1)
      ? '<select class="vid-select" id="vidCastScreen" title="选择桌面投放显示器">' +
          st.screens.map(function (sc) {
            return '<option value="' + esc(sc.deviceName) + '"' + (st.castScreen === sc.deviceName ? " selected" : "") + ">" + esc(sc.label || sc.deviceName) + "</option>";
          }).join("") +
        "</select>"
      : "";

    var lineSelect = lines.length > 1
      ? '<select class="vid-select" id="vidLine" title="切换线路">' + lines.map(function (ln, idx) {
          return '<option value="' + idx + '"' + (idx === (Number(st.lineIndex) || 0) ? " selected" : "") + ">" + esc(ln) + "</option>";
        }).join("") + "</select>"
      : "";

    var castBtn = !(S.settings && S.settings.videoCastEnabled === false)
      ? '<button class="btn tiny ' + (st.detachedMode === "cast" ? "primary" : "ghost") + '" data-video-player="cast">' + (st.detachedMode === "cast" ? "退出投放" : "桌面投放") + "</button>"
      : "";

    return '<div class="vid-player-card" id="vidPlayerCard">' +
      '<div class="vid-stage ' + aspectClass + '" id="vidStage"><video id="vidVideo" playsinline></video><canvas id="vidDanmakuCanvas" class="vid-dm-canvas"></canvas><div id="vidSubOverlay" class="vid-sub-overlay"></div></div>' +
      detachedBanner + sniffBanner + blockedBanner +
      '<div class="vid-controls">' +
        '<div class="vid-seek-row"><input type="range" id="vidSeek" min="0" max="100" step="1" value="' + Math.floor(st.currentTime || 0) + '"><span class="vid-time" id="vidTime">' + formatSec(st.currentTime) + " / " + formatSec(st.duration) + "</span></div>" +
        '<div class="vid-ctrl-row">' +
          '<div class="vid-ctrl-group">' +
            '<button class="btn tiny primary" id="vidPlayBtn" data-video-player="toggle">' + (st.paused ? "播放" : "暂停") + "</button>" +
            '<button class="btn tiny ghost" data-video-player="prev">上一集</button><button class="btn tiny ghost" data-video-player="next">下一集</button>' +
            '<button class="btn tiny ghost" data-video-player="mute">' + (st.muted ? "取消静音" : "静音") + "</button>" +
            '<input type="range" class="vid-vol" id="vidVol" min="0" max="100" step="2" value="' + (st.volume != null ? st.volume : 80) + '" title="音量">' +
          "</div>" +
          '<div class="vid-ctrl-group">' +
            '<button class="btn tiny ' + (st.v2BarOpen ? "primary" : "ghost") + '" data-video-overlay="toggleBar">字幕/弹幕/跳过</button>' + extBtn +
            '<button class="btn tiny ' + (st.detachedMode === "mini" ? "primary" : "ghost") + '" data-video-player="mini">' + (st.detachedMode === "mini" ? "关闭小窗" : "置顶小窗") + "</button>" +
            screenSelect + castBtn + lineSelect +
            '<select class="vid-select" id="vidRate" title="倍速">' + rates.map(function (r) { return '<option value="' + r + '"' + (Number(st.rate) === r ? " selected" : "") + ">" + r + "x</option>"; }).join("") + "</select>" +
            '<select class="vid-select" id="vidAspect" title="画面比例">' + aspects.map(function (a) { return '<option value="' + a[0] + '"' + ((st.aspect || "contain") === a[0] ? " selected" : "") + ">" + a[1] + "</option>"; }).join("") + "</select>" +
            '<label class="vid-chip" style="display:inline-flex;align-items:center;gap:5px;"><input type="checkbox" id="vidAutoNext"' + (st.autoNext !== false ? " checked" : "") + ">连播</label>" +
            '<button class="btn tiny ghost" data-video-player="fullscreen">' + (st.fullscreen ? "退出全屏" : "全屏") + "</button>" +
          "</div></div></div>" + (PW.videoOverlayToolbarHtml ? PW.videoOverlayToolbarHtml() : "") + "</div>";
  }

  function handleVideoPlayerClick(target) {
    var act = target.dataset.videoPlayer;
    if (!act) return false;
    var st = vs();
    var vid = $("vidVideo");
    if (act === "toggle") {
      if (st.detachedMode && st.detachedMode !== "none") {
        send({ cmd: "video", action: "control", ctrlAction: "toggle" });
        return true;
      }
      if (!vid) return true;
      if (vid.paused) {
        try {
          var p = vid.play();
          if (p && typeof p.catch === "function") p.catch(function () { });
        } catch (e) { }
      } else {
        vid.pause();
      }
      return true;
    }
    if (act === "mute") {
      st.muted = !st.muted;
      if (st.detachedMode && st.detachedMode !== "none") {
        send({ cmd: "video", action: "control", ctrlAction: "setMuted", value: st.muted });
      } else if (vid) {
        vid.muted = st.muted;
      }
      target.textContent = st.muted ? "取消静音" : "静音";
      return true;
    }
    if (act === "mini") {
      if (st.detachedMode === "mini") { send({ cmd: "video", action: "closeMini" }); return true; }
      if (!st.proxyUrl) { toast("请先开始播放后再开启置顶小窗", "warn"); return true; }
      if (st.fullscreen) setVideoFullscreen(false);
      var miniSpec = buildDetachedSpec(false);
      if (vid && !vid.paused) { try { vid.pause(); } catch (e) { } }
      send({ cmd: "video", action: "openMini", spec: miniSpec });
      return true;
    }
    if (act === "cast") {
      if (st.detachedMode === "cast") { send({ cmd: "video", action: "stopCast" }); return true; }
      if (!st.proxyUrl) { toast("请先开始播放后再投放到桌面壁纸层", "warn"); return true; }
      if (st.fullscreen) setVideoFullscreen(false);
      var castSpec = buildDetachedSpec(false);
      if (vid && !vid.paused) { try { vid.pause(); } catch (e) { } }
      send({ cmd: "video", action: "startCast", spec: castSpec });
      return true;
    }
    if (act === "returnPanel") {
      send({ cmd: "video", action: st.detachedMode === "cast" ? "stopCast" : "closeMini" });
      return true;
    }
    if (act === "prev" || act === "next") {
      if (!st.detail || !st.detail.episodes) return true;
      var eps = st.detail.episodes[Number(st.lineIndex) || 0] || [];
      var nextIdx = act === "next" ? st.epIndex + 1 : st.epIndex - 1;
      if (nextIdx >= 0 && nextIdx < eps.length) videoPlayEpisode(nextIdx, { lineIndex: st.lineIndex });
      else toast(act === "next" ? "已经是最后一集" : "已经是第一集");
      return true;
    }
    if (act === "cancelSniff") {
      st.sniffing = false;
      st.sniffInteractive = false;
      st.sniffReqId = "";
      send({ cmd: "video", action: "cancelSniff" });
      if (PW.renderVideo) PW.renderVideo();
      return true;
    }
    if (act === "sniffShield") {
      if (!st.detail || !st.detail.sourceId) return true;
      var spec = (st.sniffLastReq && st.sniffLastReq.pageUrl) ? st.sniffLastReq : (st.sniffPageUrl ? { sourceId: st.detail.sourceId, pageUrl: st.sniffPageUrl, match: "", allowedHosts: [], headers: {} } : null);
      if (spec) startInteractiveSniff(spec);
      else videoPlayEpisode(st.epIndex, { lineIndex: st.lineIndex });
      return true;
    }
    if (act === "nextLine") {
      var linesList = (st.detail && Array.isArray(st.detail.lines)) ? st.detail.lines : [];
      if (linesList.length < 2) return true;
      var nextLn = ((Number(st.lineIndex) || 0) + 1) % linesList.length;
      var epsNext = (st.detail && st.detail.episodes && st.detail.episodes[nextLn]) || [];
      videoPlayEpisode(Math.min(Number(st.epIndex) || 0, Math.max(0, epsNext.length - 1)), { lineIndex: nextLn });
      return true;
    }
    if (act === "allowBlockedHost") {
      if (!st.blockedHost || !st.detail || !st.detail.sourceId) return true;
      var hostToAllow = st.blockedHost;
      var cachedHit = st.pendingSniffHit || st.lastSniffHit;
      videoApi("/v1/video/sources/allow-host", {
        method: "POST",
        body: { sourceId: st.detail.sourceId, host: hostToAllow },
      }).then(function (res) {
        if (!res || !res.ok) { toast((res && res.error) || "加入白名单失败", "warn"); return; }
        if (Array.isArray(res.sources)) st.sources = res.sources;
        st.blockedHost = "";
        st.playerError = "";
        toast("已放行域名 " + hostToAllow + "，正在重试播放");
        if (cachedHit && cachedHit.url) startSniffSession(cachedHit);
        else videoPlayEpisode(st.epIndex, { lineIndex: st.lineIndex, seekToSec: Number(st.currentTime) || 0 });
      });
      return true;
    }
    if (act === "external") {
      if (!st.sessionId) { toast("请先开始播放后再用外部播放器打开", "warn"); return true; }
      send({ cmd: "video", action: "openExternalPlayer", sessionId: st.sessionId });
      return true;
    }
    if (act === "fullscreen") { setVideoFullscreen(!st.fullscreen); return true; }
    return false;
  }

  function handleVideoPlayerInput(target) {
    var st = vs();
    var vid = $("vidVideo");
    if (target.id === "vidSeek") {
      var val = Number(target.value) || 0;
      st.currentTime = val;
      if (st.detachedMode && st.detachedMode !== "none") {
        send({ cmd: "video", action: "control", ctrlAction: "seek", time: val });
      } else if (vid && isFinite(vid.duration)) {
        vid.currentTime = val;
      }
      if (PW.videoDanmakuSeek) PW.videoDanmakuSeek(val);
      if (PW.videoRenderSubtitle) PW.videoRenderSubtitle(val);
      syncPlayerDomControls();
      return true;
    }
    if (target.id === "vidVol") {
      var vol = Math.max(0, Math.min(100, Number(target.value) || 0));
      st.volume = vol;
      st.muted = vol === 0;
      if (st.detachedMode && st.detachedMode !== "none") {
        send({ cmd: "video", action: "control", ctrlAction: "setVolume", value: vol });
      } else if (vid) {
        vid.volume = vol / 100;
        vid.muted = st.muted;
      }
      return true;
    }
    return false;
  }

  function handleVideoPlayerChange(target) {
    var st = vs();
    var vid = $("vidVideo");
    if (target.id === "vidLine") {
      var nextLine = parseInt(target.value, 10) || 0; st.lineIndex = nextLine;
      var eps = (st.detail && st.detail.episodes && st.detail.episodes[nextLine]) || [];
      var curPos = (vid && isFinite(vid.currentTime) && boundVideoEl === vid) ? Number(vid.currentTime) : (Number(st.currentTime) || 0);
      if (eps.length) videoPlayEpisode(Math.min(Number(st.epIndex) || 0, eps.length - 1), { lineIndex: nextLine, seekToSec: curPos });
      else if (PW.renderVideo) PW.renderVideo();
      return true;
    }
    if (target.id === "vidRate") { st.rate = Number(target.value) || 1; if (st.detachedMode && st.detachedMode !== "none") send({ cmd: "video", action: "control", ctrlAction: "setRate", value: st.rate }); else if (vid) vid.playbackRate = st.rate; return true; }
    if (target.id === "vidAspect") {
      st.aspect = target.value || "contain";
      if (st.detachedMode && st.detachedMode !== "none") send({ cmd: "video", action: "control", ctrlAction: "setAspect", value: st.aspect });
      var stage = $("vidStage");
      if (stage) stage.className = "vid-stage" + (st.aspect === "cover" ? " aspect-cover" : (st.aspect === "16:9" ? " aspect-16x9" : (st.aspect === "4:3" ? " aspect-4x3" : "")));
      return true;
    }
    if (target.id === "vidCastScreen") { st.castScreen = target.value || ""; if (st.detachedMode === "cast" && st.proxyUrl) send({ cmd: "video", action: "startCast", spec: buildDetachedSpec(st.paused) }); return true; }
    if (target.id === "vidAutoNext") { st.autoNext = !!target.checked; return true; }
    return false;
  }

  function handleVideoKeydown(event) {
    if (ui.view !== "video" || vs().subTab !== "detail" || !vs().detail) return false;
    if (event.key === "Escape") {
      if (vs().fullscreen || (typeof document !== "undefined" && document.fullscreenElement)) setVideoFullscreen(false);
      return true;
    }
    var active = typeof document !== "undefined" ? document.activeElement : null;
    if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return false;
    var vid = $("vidVideo");
    if (!vid || !vs().proxyUrl) return false;
    if (event.key === " ") {
      event.preventDefault();
      if (vid.paused) {
        try { var p = vid.play(); if (p && typeof p.catch === "function") p.catch(function () { }); } catch (e) { }
      } else {
        vid.pause();
      }
      return true;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      var delta = event.key === "ArrowRight" ? 10 : -10;
      vid.currentTime = Math.max(0, Math.min(isFinite(vid.duration) ? vid.duration : 99999, (vid.currentTime || 0) + delta));
      return true;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      var vdelta = event.key === "ArrowUp" ? 0.05 : -0.05;
      vid.volume = Math.max(0, Math.min(1, (vid.volume || 0) + vdelta));
      vs().volume = Math.round(vid.volume * 100);
      var volEl = $("vidVol");
      if (volEl) volEl.value = String(vs().volume);
      return true;
    }
    if (event.key === "f" || event.key === "F") { event.preventDefault(); setVideoFullscreen(!vs().fullscreen); return true; }
    return false;
  }

  function videoOnTrayHide(trayPause, detachedMode) {
    var mode = detachedMode || vs().detachedMode || "none";
    if (!trayPause || (mode && mode !== "none")) return;
    var vid = $("vidVideo");
    if (vid && !vid.paused) {
      try { vid.pause(); } catch (e) { }
      videoSaveProgressNow(true);
    }
  }

  function handleVideoLinkMessage(msg) {
    if (!msg || !msg.type) return false;
    var st = vs();
    if (msg.type === "videoFullscreenState") { setVideoFullscreen(!!msg.active, true); return true; }
    if (msg.type === "videoScreens") {
      st.screens = Array.isArray(msg.screens) ? msg.screens : [];
      if (!st.castScreen && st.screens.length) {
        var pri = st.screens.find(function (x) { return x.primary; }) || st.screens[0];
        st.castScreen = pri ? (pri.deviceName || "") : "";
      }
      if (ui.view === "video" && st.subTab === "detail" && PW.renderVideo && !(st.proxyUrl && (!st.detachedMode || st.detachedMode === "none") && $("vidVideo"))) PW.renderVideo();
      return true;
    }
    if (msg.type === "videoLinkState") {
      var lnk = msg.link || {};
      var prevMode = st.detachedMode || "none";
      st.detachedMode = lnk.mode || "none";
      if (lnk.screenDevice) st.castScreen = lnk.screenDevice;
      if (Array.isArray(lnk.screens)) st.screens = lnk.screens;
      if (typeof lnk.paused === "boolean") st.paused = lnk.paused;
      if (typeof lnk.dmOn === "boolean") st.dmOn = lnk.dmOn;
      if ((prevMode !== st.detachedMode || st.detachedMode !== "none") && ui.view === "video" && st.subTab === "detail" && PW.renderVideo) PW.renderVideo();
      return true;
    }
    if (msg.type !== "videoRemote") return false;

    var act = msg.action || "";
    var vid = $("vidVideo");
    if (act === "toggle" && vid && st.proxyUrl) {
      if (vid.paused) { try { var p = vid.play(); if (p && p.catch) p.catch(function () { }); } catch (e) { } }
      else vid.pause();
    } else if (act === "pause" && vid && !vid.paused) {
      try { vid.pause(); } catch (e) { }
    } else if (act === "nextEpisode" || act === "prevEpisode") {
      if (st.detail && st.detail.episodes) {
        var eps = st.detail.episodes[Number(st.lineIndex) || 0] || [];
        var idx = act === "nextEpisode" ? st.epIndex + 1 : st.epIndex - 1;
        if (idx >= 0 && idx < eps.length) videoPlayEpisode(idx, { lineIndex: st.lineIndex });
      }
    } else if (act === "setDanmaku") {
      st.dmOn = !!msg.value;
      if (PW.videoDanmakuSyncState) PW.videoDanmakuSyncState(vid && !vid.paused);
      if (ui.view === "video" && st.v2BarOpen && PW.renderVideo) PW.renderVideo();
    } else if (act === "requestStartCast") {
      if (st.proxyUrl) {
        var cs = buildDetachedSpec(false);
        if (vid && !vid.paused) { try { vid.pause(); } catch (e) { } }
        send({ cmd: "video", action: "startCast", spec: cs });
      }
    } else if (act === "detachedProgress" || act === "restoreFromDetached") {
      if (act === "restoreFromDetached") st.detachedMode = "none";
      if (msg.currentTime != null) { st.currentTime = Number(msg.currentTime) || 0; if (act === "restoreFromDetached") st.pendingSeekSec = st.currentTime; }
      if (msg.duration != null) st.duration = Number(msg.duration) || st.duration;
      if (typeof msg.paused === "boolean") { st.paused = msg.paused; st.playing = !msg.paused; }
      if (typeof msg.dmOn === "boolean") st.dmOn = msg.dmOn;
      if (typeof msg.subOn === "boolean") st.subOn = msg.subOn;
      if (msg.volume != null) st.volume = Number(msg.volume) || 0;
      if (typeof msg.muted === "boolean") st.muted = msg.muted;
      if (act === "detachedProgress") { syncPlayerDomControls(); videoSaveProgressNow(false); }
      else { videoSaveProgressNow(true); if (ui.view === "video" && st.subTab === "detail" && PW.renderVideo) PW.renderVideo(); }
    } else if (act === "detachedEnded") {
      videoSaveProgressNow(true);
      if (st.autoNext !== false && st.detail && st.detail.episodes) {
        var eps2 = st.detail.episodes[Number(st.lineIndex) || 0] || [];
        if (st.epIndex + 1 < eps2.length) videoPlayEpisode(st.epIndex + 1, { lineIndex: st.lineIndex });
      }
    }
    return true;
  }

  PW.formatVideoSec = formatSec; PW.handleVideoKeydown = handleVideoKeydown; PW.handleVideoLinkMessage = handleVideoLinkMessage;
  PW.handleVideoPlayerChange = handleVideoPlayerChange; PW.handleVideoPlayerClick = handleVideoPlayerClick; PW.handleVideoPlayerInput = handleVideoPlayerInput;
  PW.handleVideoSniffPromoted = handleVideoSniffPromoted; PW.handleVideoSniffResult = handleVideoSniffResult; PW.videoApi = videoApi; PW.videoDestroyPlayer = videoDestroyPlayer;
  PW.videoMountPlayer = videoMountPlayer; PW.videoOnTrayHide = videoOnTrayHide; PW.videoPlayEpisode = videoPlayEpisode;
  PW.videoPlayerStageHtml = videoPlayerStageHtml; PW.videoSaveProgressNow = videoSaveProgressNow; PW.videoSetFullscreen = setVideoFullscreen; PW.videoSyncDetachedOverlays = videoSyncDetachedOverlays;
})();
