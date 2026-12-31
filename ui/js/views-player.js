/* Loom（织境）控制面板模块：player */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var host = PW.host, mock = PW.mock, S = PW.S, ui = PW.ui, motionMql = PW.motionMql, send = PW.send, motionAllowed = PW.motionAllowed, $ = PW.$, esc = PW.esc, placeholder = PW.placeholder, toast = PW.toast, musicSubTabsHtml = PW.musicSubTabsHtml;

  // ------------------------------------------------------------------ 正在播放页

  function lyricsOf() {
    return (ui.lyricDoc && ui.lyricDoc.lines) || [];
  }

  /** 当前行：最后一个 start 不晚于播放位置的行（和桌面那层同一个算法，秒为单位）。 */
  function activeLyricIndex(lines, positionMs) {
    var offset = (ui.lyricDoc && Number(ui.lyricDoc.offsetMs)) || 0;
    var t = (positionMs || 0) / 1000 + offset / 1000;
    for (var i = lines.length - 1; i >= 0; i--) if (t >= (Number(lines[i].start) || 0)) return i;
    return -1;
  }

  function lyricListHtml(lines, index) {
    return lines.map(function (line, i) {
      var text = line.text || "";
      var translation = line.translation || "";
      return '<div class="lline' + (i === index ? " on" : "") + '" data-line="' + i +
          '" title="点一下跳到这一句">' +
        '<div class="lt">' + esc(text || "♪") + "</div>" +
        (translation ? '<div class="lx">' + esc(translation) + "</div>" : "") +
        "</div>";
    }).join("");
  }

  function heroTags(track) {
    var music = S.music;
    var position = (music.queue && music.queue.length)
      ? (music.index + 1) + " / " + music.queue.length : "";
    var tags = "";
    if (music.resolving) tags += '<span class="tagf on">' + esc(music.resolveStatus || "正在解析播放地址…") + "</span>";
    var srcLabel = (track && track.source) ? PW.platformLabel(track.source) : "";
    if (srcLabel) tags += '<span class="tagf">' + esc(srcLabel) + "</span>";
    var rb = (track && track.resolvedBy) ? String(track.resolvedBy) : "";
    if (rb === "wy_account" || rb === "wy_account_trial") tags += '<span class="tagf">网易云直链</span>';
    else if (rb === "tx_account" || rb === "tx_account_trial") tags += '<span class="tagf">QQ 音乐直链</span>';
    else if (rb.indexOf("lx:") === 0 && rb.length > 3) tags += '<span class="tagf">' + esc("音源 · " + rb.slice(3)) + "</span>";
    if (track && track.switchFrom) tags += '<span class="tagf">已从 ' + esc(PW.platformLabel(track.switchFrom)) + " 换源</span>";
    if (track && track.trial) tags += '<span class="tagf warn">30s 试听</span>';
    if (music.queueLabel) {
      tags += '<span class="tagf">按「' + esc(music.queueLabel) + "」播放" +
        (position ? " · " + position : "") + "</span>";
    }
    if (track && PW.isFavorite(track)) tags += '<span class="tagf on">已在「我的喜欢」</span>';
    return tags;
  }

  /** 歌词源：现在生效的是哪一路，以及手动换（只平台 / 要求走汽水 / 指定汽水某一首）。 */

  function lyricSourceBar() {
    var src = (ui.lyricDoc && ui.lyricDoc.source) || {};
    var kind = src.wordSync || "";
    var localFmt = src.localFormat ? " · " + String(src.localFormat).toUpperCase() : "";
    var label = kind === "manual" ? ("手工逐字" + (src.manualFormat ? " · " + String(src.manualFormat).toUpperCase() : ""))
      : (kind === "local" || src.providerId === "local-file")
        ? ((src.wordByWord !== false ? "本地逐字" : "本地行级") + localFmt)
      : kind === "yrc" ? "网易云逐字"
      : kind === "krc" ? "酷狗逐字"
      : kind === "qs" ? ("汽水逐字" + (src.qsMatched ? " · " + src.qsMatched + " 行" : "") + (src.qsForced ? " · 指定" : ""))
      : ((ui.lyricDoc && ui.lyricDoc.lines && ui.lyricDoc.lines.length) ? "平台行级" : "—");
    // 点了先自己高亮：内核换了之后还会推一次状态，但等那一下会有"点了没反应"的错觉。
    var qs = ui.lyricSrcPick !== null ? ui.lyricSrcPick : ((S.settings && S.settings.lyricQs) || "");
    var mode = qs === "" ? "auto" : (qs === "off" ? "off" : (qs === "auto" ? "qs" : "forced"));
    var on = function (want) { return mode === want ? " active" : ""; };
    return '<div class="lsrc">' +
      '<span class="ls-label">歌词源</span>' +
      '<span class="ls-cur" title="' + (src.qsTrackId ? "汽水 track " + esc(src.qsTrackId) : "") + '">' +
        esc(label) + "</span>" +
      '<button class="chipf' + on("auto") + '" data-lsrc="" title="有平台原版逐字（网易云/酷狗）就用；没有才试汽水，再不行就平台行级">自动</button>' +
      '<button class="chipf' + on("off") + '" data-lsrc="off" title="不用汽水，只画平台给的那份">只平台</button>' +
      '<button class="chipf' + (mode === "qs" || mode === "forced" ? " active" : "") + '" data-lsrc="auto" title="按歌名去汽水找一份逐字">汽水</button>' +
      // 占位语里直接给一个真实例子（自动匹配上的那首），比空着「ID」两个字好懂。
      '<input class="ls-input" id="lsQs" spellcheck="false" autocomplete="off"' +
        ' placeholder="' + (src.qsTrackId ? "例如 " + esc(src.qsTrackId) : "汽水分享链接 / 歌曲 ID") + '"' +
        ' title="' + (src.qsTrackId ? "现在这份逐字来自汽水 track " + esc(src.qsTrackId) : "不知道是哪个就先把自动/汽水点一遍，成功后会在这里显示例子") + '"' +
        ' value="' + esc(mode === "forced" ? qs : "") + '">' +
      '<button class="btn tiny" data-lsrc-apply="1">换</button>' +
      "</div>";
  }

  /** 播放平台：这首歌现在从哪个平台取地址，以及手动换到别的平台放（同名同歌手才切）。 */
  function playSourceBar() {
    var track = S.music && S.music.track;
    var cur = (track && track.source) || "";
    var chips = (ui.musicPlatforms || []).map(function (p) {
      return '<button class="chipf' + (p.source === cur ? " active" : "") + '" data-psrc="' +
        esc(p.source) + '"' + (p.source === cur ? ' title="正在用这个平台"' : "") + ">" + esc(p.label) + "</button>";
    }).join("");
    return '<div class="lsrc">' +
      '<span class="ls-label">播放平台</span>' +
      '<span class="ls-cur">' + esc(cur ? PW.platformLabel(cur) : "—") + "</span>" + chips +
      "</div>";
  }

  /** 歌词导出与手工导入（P1，受 ini lyric_manual_io 控制）。 */
  function lyricIoBar() {
    if (S.settings && S.settings.lyricManualIo === false) return "";
    var track = S.music && S.music.track;
    var hasLines = !!(ui.lyricDoc && ui.lyricDoc.lines && ui.lyricDoc.lines.length);
    var src = (ui.lyricDoc && ui.lyricDoc.source) || {};
    var isManual = src.wordSync === "manual";
    var expDis = hasLines ? "" : " disabled";
    var impDis = track ? "" : " disabled";
    var tapperEnabled = !(S.settings && S.settings.lyricTapper && S.settings.lyricTapper.enabled === false);
    var needWordSync = !hasLines || src.wordByWord === false || (!src.wordSync && src.providerId !== "manual");
    var tapperBtn = tapperEnabled
      ? (needWordSync
          ? '<button class="btn tiny primary" data-lyric-tapper="1"' + impDis + ' title="该歌曲暂无逐字歌词，打开打歌台手工跟唱校对">打歌校对</button>'
          : '<button class="btn tiny ghost" data-lyric-tapper="1"' + impDis + ' title="在打歌台中微调逐字时间戳或歌词文本">打歌精修</button>')
      : "";
    return '<div class="lsrc">' +
      '<span class="ls-label">歌词文件</span>' +
      '<button class="btn tiny ghost" data-lyric-export="lrc"' + expDis + ' title="导出标准行级 .lrc（含标题/歌手与翻译）">导出 LRC</button>' +
      '<button class="btn tiny ghost" data-lyric-export="elrc"' + expDis + ' title="导出带逐字时间标签的增强 .lrc">增强 LRC</button>' +
      '<button class="btn tiny ghost" data-lyric-export="yrc"' + expDis + ' title="导出网易云逐字 .yrc">导出 YRC</button>' +
      '<button class="btn tiny ghost" data-lyric-export="json"' + expDis + ' title="导出完整结构 .json（供无损再导入）">导出 JSON</button>' +
      '<button class="btn tiny" data-lyric-import="1"' + impDis + ' title="从本地导入外部做好的 .yrc / .lrc / .krc / .vtt / .json 歌词并独立保存">导入歌词…</button>' +
      (isManual ? '<button class="btn tiny ghost" data-lyric-reset="1" title="移除当前这首歌的手工歌词，恢复平台自动获取">恢复自动</button>' : "") +
      tapperBtn +
      "</div>";
  }

  /** 单曲音频下载与本地播放入口（P2，受 ini download_enabled 控制下载部分）。 */
  function audioDownloadBar() {
    var dlEnabled = !(S.settings && S.settings.downloadEnabled === false);
    var track = S.music && S.music.track;
    var isRemote = !!(track && track.source && track.source !== "file");
    var html = '<div class="lsrc"><span class="ls-label">音频文件</span>';
    if (dlEnabled) {
      var qualities = [
        { key: "128k", label: "128k" },
        { key: "320k", label: "320k" },
        { key: "flac", label: "FLAC" },
        { key: "flac24bit", label: "Hi-Res" }
      ];
      html += qualities.map(function (q) {
        return '<button class="chipf' + (ui.dlQuality === q.key ? " active" : "") + '" data-dl-quality="' +
          q.key + '" title="单曲下载音质">' + q.label + "</button>";
      }).join("");
      if (ui.downloadState.active) {
        html += '<span class="ls-cur" id="dlStatus">' + esc(ui.downloadState.status || "下载中…") + "</span>" +
          '<button class="btn tiny ghost" data-audio-download-cancel="1" title="取消当前单曲下载">取消</button>';
      } else {
        html += '<button class="btn tiny" data-audio-download="1"' + (isRemote ? "" : " disabled") +
          ' title="' + (isRemote ? "只下载当前这一首在线歌曲（自动探测真实格式）" : "先播一首在线歌曲再下载") +
          '">下载音频…</button>';
      }
      if (!ui.downloadState.active && ui.downloadState.lastPath) {
        html += '<button class="btn tiny ghost" data-local-audio-path="' + esc(ui.downloadState.lastPath) +
          '" title="播放刚下载的音频：' + esc(ui.downloadState.lastName || ui.downloadState.lastPath) + '">播放刚下载</button>';
      }
    }
    html += '<button class="btn tiny ghost" data-local-audio-open="1" title="选择本机音频文件播放（自动加载同目录同名 .yrc / .lrc）">打开本地音频…</button>';
    html += "</div>";
    return html;
  }

  function renderPlayer() {
    var music = S.music;
    var track = music.track;
    var duration = PW.musicDuration();
    var lines = lyricsOf();
    var key = PW.trackKey(track);
    if (key !== ui.lyricTrackKey) { ui.lyricTrackKey = key; ui.lyricFollow = true; }   // 换歌：重新开始跟着唱
    var index = activeLyricIndex(lines, music.positionMs);
    ui.lyricShown = index;
    var ai = PW.llmAi();

    var html = musicSubTabsHtml("player") + '<div class="player"><div class="player-grid">' +
      '<div class="player-left">' +
        '<div class="hero">' +
          '<div class="art xl' + (track ? "" : " empty") + '">' + (track ? "♪" : "") + "</div>" +
          '<div class="hero-main">' +
            '<div class="hero-title">' + esc(track ? (track.name || track.id) : "还没在放") + "</div>" +
            '<div class="hero-sub">' + esc(track
              ? (track.singer || "未知歌手") + (track.album ? " · " + track.album : "")
              : "回歌单点一首，或者搜一首") + "</div>" +
            '<div class="hero-tags">' + heroTags(track) + "</div>" +
            '<div class="bar" id="mBar"><div class="bar-fill" id="mFill"></div><div class="bar-knob" id="mKnob"></div></div>' +
            '<div class="times"><span id="mNow">0:00</span><span id="mDur">' + PW.timeText(duration) + "</span></div>" +
            '<div class="transport">' +
              '<button class="btn ghost icon" data-music="prev" title="上一首"><svg viewBox="0 0 24 24"><path d="M19 5l-9 7 9 7z"/><path d="M5 5v14"/></svg></button>' +
              '<button class="btn primary round" data-music="toggle" id="mToggle" title="播放 / 暂停">' + PW.toggleIcon() + "</button>" +
              '<button class="btn ghost icon" data-music="next" title="下一首"><svg viewBox="0 0 24 24"><path d="M5 5l9 7-9 7z"/><path d="M19 5v14"/></svg></button>' +
              '<label class="vol" title="音量"><svg viewBox="0 0 24 24"><path d="M4 10v4h3l5 4V6l-5 4H4z"/><path d="M16 9.5a4 4 0 010 5"/></svg>' +
              '<input type="range" id="mVol" min="0" max="100" value="' + (music.volume || 0) + '"></label>' +
              '<button class="fav big' + (track && PW.isFavorite(track) ? " on" : "") + '" data-fav-now="1" title="' +
                (track && PW.isFavorite(track) ? "从「我的喜欢」里去掉" : "加进「我的喜欢」") + '">' + PW.heartIcon() + "</button>" +
              '<button class="btn ghost tiny" data-view="ai" title="前往 AI 工作台使用 0 Token 情绪模板或 AI 定制动画">AI 动画 ›</button>' +
              '<button class="btn ghost tiny" data-view="music">‹ 歌单与队列</button>' +
            "</div>" +
          "</div>" +
        "</div>" +
        '<div class="player-tools">' +
          playSourceBar() +
          lyricSourceBar() +
          lyricIoBar() +
          audioDownloadBar() +
          PW.lyricOwnBar() +
        "</div>" +
      "</div>" +
      '<div class="player-right">' +
        '<div class="lyrics" id="mLyrics">' +
          (lines.length ? lyricListHtml(lines, index)
            : '<div class="lyrics-empty">' + (track
                ? "这首歌还没有歌词（或者还在路上）" : "还没在放歌") + "</div>") +
          (lines.length && !ui.lyricFollow
            ? '<button class="lyrics-back" data-lyric-follow="1">回到正在唱的那句</button>' : "") +
        "</div>" +
      "</div>" +
      "</div></div>";
    $("content").innerHTML = html;
    var box = $("mLyrics");
    if (box) {
      // 自己用滚轮/拖滚动条看了一眼别处的词：先别把它拽回来（点击歌词或换歌会恢复）。
      box.onwheel = function () {
        if (ui.lyricFollow) { ui.lyricFollow = false; showFollowBack(); }
      };
    }
    bindBar();
    bindVolume();
    updateProgress();
    updateLyrics(true);
  }

  /** 用户手动滚过歌词之后，右下角给一个「回到正在唱的那句」。 */
  function showFollowBack() {
    var box = $("mLyrics");
    if (!box) return;
    if (box.querySelector(".lyrics-back")) return;
    if (!box.querySelector(".lline")) return;
    var button = document.createElement("button");
    button.className = "lyrics-back";
    button.dataset.lyricFollow = "1";
    button.textContent = "回到正在唱的那句";
    box.appendChild(button);
  }

  /** 播放位置变了就换高亮行，并把那一行滚到中间（用户自己滚过就不动他的位置）。 */
  function updateLyrics(force) {
    if (ui.view !== "player") return;
    var box = $("mLyrics");
    if (!box) return;
    var lines = lyricsOf();
    if (!lines.length) return;
    var index = activeLyricIndex(lines, interpPos());   // 和播放条吃同一条插值位置（§5.1）
    if (!force && index === ui.lyricShown) return;
    ui.lyricShown = index;
    var nodes = box.querySelectorAll(".lline");
    for (var i = 0; i < nodes.length; i++) nodes[i].classList.toggle("on", i === index);
    if (!ui.lyricFollow) return;
    var node = nodes[index];
    if (node) {
      var top = node.offsetTop - box.clientHeight / 2 + node.offsetHeight / 2;
      box.scrollTop = Math.max(0, top);
    }
  }

  /** 点了歌就去看它：先把页面上的「正在放」改成点的那一首，再等内核的 musicState 校正。 */
  function openPlayer(list, index) {
    if (list && list.length && index >= 0 && index < list.length) {
      S.music.track = list[index];
      S.music.queue = list;
      S.music.index = index;
      S.music.positionMs = 0;
      S.music.durationMs = list[index].durationMs || 0;
      ui.seekHold = null;
      setTickBase(0, false);
    }
    ui.view = "player";
    PW.renderAll();
  }

  function seekMs(ms) {
    if (!isFinite(ms) || ms < 0) return;
    S.music.positionMs = ms;
    snapTo(ms);   // 发 seek 的同时基准吸附到目标（§5.4：等内核期间不回跳）
    send({ cmd: "music", action: "seek", positionMs: Math.round(ms) });
    updateProgress();
    updateLyrics();
  }

  function bindVolume() {
    var volume = $("mVol");
    if (!volume) return;
    volume.oninput = function () {
      S.music.volume = parseInt(volume.value, 10);
      clearTimeout(ui.volumeTimer);
      ui.volumeTimer = setTimeout(function () {
        send({ cmd: "music", action: "volume", value: S.music.volume });
      }, 120);
    };
  }

  function bindBar() {
    var bar = $("mBar");
    if (!bar) return;
    ui.barWidth = bar.getBoundingClientRect().width;   // 缓存条宽：rAF 每帧不量布局（§5.2）
    ui.lastTimeBucket = -1;                            // 整页重画后时间文字重新对齐一次
    function ratioAt(event) {
      var rect = bar.getBoundingClientRect();
      var ratio = (event.clientX - rect.left) / Math.max(1, rect.width);
      return Math.min(1, Math.max(0, ratio));
    }
    bar.onpointerdown = function (event) {
      if (!S.music.track) return;
      ui.musicDragging = true;
      try { if (bar.setPointerCapture) bar.setPointerCapture(event.pointerId); } catch (e) { }
      paintBar(ratioAt(event));
    };
    bar.onpointermove = function (event) {
      if (ui.musicDragging) paintBar(ratioAt(event));
    };
    bar.onpointerup = function (event) {
      if (!ui.musicDragging) return;
      ui.musicDragging = false;
      var ms = Math.round(ratioAt(event) * PW.musicDuration());
      S.music.positionMs = ms;
      snapTo(ms);   // 松手瞬间基准吸附到目标，等内核 tick 期间不回跳（§5.4）
      send({ cmd: "music", action: "seek", positionMs: ms });
      updateProgress();
    };
  }

  function nowMs() {
    return (window.performance && performance.now) ? performance.now() : Date.now();
  }

  /** 插值位置：playing 时基准 + 本地流逝，暂停冻结在权威位置（§5.1，和桌面层同一套）。 */
  function interpPos() {
    if (!ui.tickBase.seen) return 0;
    var spd = (S.music && typeof S.music.speed === "number" && isFinite(S.music.speed) && S.music.speed > 0) ? S.music.speed : 1;
    var pos = ui.tickBase.playing ? ui.tickBase.pos + (nowMs() - ui.tickBase.at) * spd : ui.tickBase.pos;
    var duration = PW.musicDuration();
    if (pos < 0) pos = 0;
    if (duration > 0 && pos > duration) pos = duration;
    return pos;
  }

  function setTickBase(positionMs, playing) {
    ui.tickBase.pos = positionMs || 0;
    ui.tickBase.at = nowMs();
    ui.tickBase.playing = !!playing;
    ui.tickBase.seen = true;
  }

  /** seek / 松手：立即吸附到目标；内核确认（state 或靠近目标的 tick）前旧位置 tick 不算数。 */
  function snapTo(ms) {
    setTickBase(ms, S.music.playing);
    ui.seekHold = { target: ms, until: nowMs() + 3000 };
  }

  /** 唯一画条函数（rAF 与拖动共用）：只写 transform，零重排；时间文字 ≤10 Hz。 */
  function paintPosition(posMs) {
    var fill = $("mFill");
    if (!fill) return;
    var duration = PW.musicDuration();
    var ratio = duration > 0 ? Math.min(1, Math.max(0, posMs / duration)) : 0;
    ratio = Math.round(ratio * 1e6) / 1e6;   // 定点小数，别写出科学计数法
    fill.style.transform = "scaleX(" + ratio + ")";
    var knob = $("mKnob");
    if (knob) knob.style.transform = "translateX(" + Math.round(ratio * ui.barWidth) + "px)";
    var bucket = Math.floor(posMs / 100);
    if (bucket !== ui.lastTimeBucket) {
      ui.lastTimeBucket = bucket;
      var now = $("mNow");
      if (now) now.textContent = PW.timeText(posMs);
    }
  }

  /** 播放条 rAF 循环：离开 music/player 或页面隐藏就自停（rafId=0），tick 到达再唤起。
      M34：动效暂停/系统减弱时不开连续插值（60fps 平滑位移属于持续动画），位置由
      applyMusicTick 按 tick 画——必要信息照常更新，装饰性平滑停掉。 */
  function progressLoop() {
    ui.rafId = 0;
    if (!motionAllowed()) return;
    if (document.hidden || !$("mFill")) return;
    if (!ui.musicDragging) paintPosition(interpPos());   // 拖动期间 rAF 不画（§5.4）
    updateLyrics();
    // 每帧经全局 requestAnimationFrame 重新请求：验收驱动包一层量回调内 JS 耗时（§8.6）。
    ui.rafId = requestAnimationFrame(progressLoop);
  }

  function ensureProgressLoop() {
    if (ui.rafId) return;
    if (!motionAllowed()) return;
    if (document.hidden || !$("mFill")) return;
    ui.rafId = requestAnimationFrame(progressLoop);
  }

  /** 拖动中也走同一支画笔：ratio 换算成位置交给 paintPosition。 */
  function paintBar(ratio) {
    paintPosition(ratio * PW.musicDuration());
  }

  /** 非位置职责（总时长、播放钮图标）+ 立即对齐一次；位置归 rAF 插值循环（M25）。 */
  function updateProgress() {
    var fill = $("mFill");
    if (!fill) return;   // nothing mounted
    if (!ui.musicDragging) paintPosition(interpPos());
    var dur = $("mDur");
    if (dur) dur.textContent = PW.timeText(PW.musicDuration());
    var toggle = $("mToggle");
    if (toggle) toggle.innerHTML = PW.toggleIcon();
    ensureProgressLoop();
  }

  /** 歌词文档（和桌面那层同一份 LyraDoc）：播放页拿着它按位置高亮。 */
  // 歌词换源：chip 直接发；输入框 + 「换」发指定值。换源会让内核重取歌词再推回来。
  document.addEventListener("click", function (event) {
    var chip = event.target.closest("[data-lsrc]");
    if (chip) {
      ui.lyricSrcPick = chip.getAttribute("data-lsrc") || "";
      send({ cmd: "lyricSource", value: ui.lyricSrcPick });
      if (ui.view === "player") renderPlayer();
      return;
    }
    var pchip = event.target.closest("[data-psrc]");
    if (pchip) { send({ cmd: "playSource", value: pchip.getAttribute("data-psrc") || "" }); return; }
    var apply = event.target.closest("[data-lsrc-apply]");
    if (apply) {
      var input = $("lsQs");
      var value = ((input && input.value) || "").trim();
      if (!value) { toast("先粘汽水链接或 ID", "warn"); return; }
      send({ cmd: "lyricSource", value: value });
      return;
    }
    var expBtn = event.target.closest("[data-lyric-export]");
    if (expBtn && !expBtn.disabled) {
      send({ cmd: "lyricExport", format: expBtn.getAttribute("data-lyric-export") || "lrc" });
      return;
    }
    var impBtn = event.target.closest("[data-lyric-import]");
    if (impBtn && !impBtn.disabled) {
      send({ cmd: "lyricManualImport" });
      return;
    }
    var resetBtn = event.target.closest("[data-lyric-reset]");
    if (resetBtn && !resetBtn.disabled) {
      send({ cmd: "lyricManualReset" });
      return;
    }
    var tapperBtn = event.target.closest("[data-lyric-tapper]");
    if (tapperBtn && !tapperBtn.disabled) {
      var tapAct = tapperBtn.getAttribute("data-lyric-tapper") === "close" ? "close" : "open";
      send({ cmd: "lyricTapper", action: tapAct });
      return;
    }
    var dlQ = event.target.closest("[data-dl-quality]");
    if (dlQ) {
      ui.dlQuality = dlQ.getAttribute("data-dl-quality") || "320k";
      if (ui.view === "player") renderPlayer();
      else if (ui.view === "music") PW.renderMusic();
      return;
    }
    var dlBtn = event.target.closest("[data-audio-download]");
    if (dlBtn && !dlBtn.disabled) {
      send({ cmd: "musicDownload", quality: ui.dlQuality });
      return;
    }
    var dlCancel = event.target.closest("[data-audio-download-cancel]");
    if (dlCancel) {
      send({ cmd: "musicDownloadCancel" });
      return;
    }
    var openLocalBtn = event.target.closest("[data-local-audio-open]");
    if (openLocalBtn) {
      send({ cmd: "music", action: "openLocal" });
      return;
    }
    var playDlBtn = event.target.closest("[data-local-audio-path]");
    if (playDlBtn) {
      send({ cmd: "music", action: "openLocal", path: playDlBtn.getAttribute("data-local-audio-path") || "" });
    }
  });

  PW.activeLyricIndex = activeLyricIndex;
  PW.audioDownloadBar = audioDownloadBar;
  PW.bindBar = bindBar;
  PW.bindVolume = bindVolume;
  PW.ensureProgressLoop = ensureProgressLoop;
  PW.heroTags = heroTags;
  PW.interpPos = interpPos;
  PW.lyricIoBar = lyricIoBar;
  PW.lyricListHtml = lyricListHtml;
  PW.lyricSourceBar = lyricSourceBar;
  PW.lyricsOf = lyricsOf;
  PW.nowMs = nowMs;
  PW.openPlayer = openPlayer;
  PW.paintBar = paintBar;
  PW.paintPosition = paintPosition;
  PW.playSourceBar = playSourceBar;
  PW.progressLoop = progressLoop;
  PW.renderPlayer = renderPlayer;
  PW.seekMs = seekMs;
  PW.setTickBase = setTickBase;
  PW.showFollowBack = showFollowBack;
  PW.snapTo = snapTo;
  PW.updateLyrics = updateLyrics;
  PW.updateProgress = updateProgress;
})();
