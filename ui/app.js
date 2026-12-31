/* Loom（织境）控制面板模块：app */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var host = PW.host, mock = PW.mock, S = PW.S, ui = PW.ui, motionMql = PW.motionMql, send = PW.send, log = PW.log, uiMotionOn = PW.uiMotionOn, applyMotion = PW.applyMotion, applyMoodAccent = PW.applyMoodAccent, updateAmbientBackdrop = PW.updateAmbientBackdrop, applyPanelTextShadow = PW.applyPanelTextShadow, applyWindowTransparency = PW.applyWindowTransparency, reportMiniGeometry = PW.reportMiniGeometry, $ = PW.$, itemById = PW.itemById, renderWindowState = PW.renderWindowState, toast = PW.toast, renderHeader = PW.renderHeader, renderRail = PW.renderRail;

  // ------------------------------------------------------------------ render

  function renderContent() {
    // 设置/桌面/AI 工作台沿用全宽对称容器 class，其余视图不受影响。
    var box = $("content");
    if (box) {
      if (ui.view === "settings" || ui.view === "desktop" || ui.view === "ai") box.classList.add("settings");
      else box.classList.remove("settings");
    }
    if (ui.view === "library") PW.renderLibrary();
    else if (ui.view === "playlist") PW.renderPlaylist();
    else if (ui.view === "music") PW.renderMusic();
    else if (ui.view === "video") PW.renderVideo();
    else if (ui.view === "reader") PW.renderReader();
    else if (ui.view === "player") PW.renderPlayer();
    else if (ui.view === "lyrics") PW.renderLyrics();
    else if (ui.view === "desktop") PW.renderDesktop();
    else if (ui.view === "ai") PW.renderAiWorkbench();
    else PW.renderSettings();
  }

  function isActiveVideoMounted() {
    return ui.view === "video" && !!(ui.video && ui.video.subTab === "detail" && ui.video.proxyUrl && !(S.settings && S.settings.videoEnabled === false) && $("vidVideo"));
  }

  function renderAll(preserveVideo) {
    applyMoodAccent();
    applyWindowTransparency();
    updateAmbientBackdrop();
    PW.updateFrameBackdrop();
    renderHeader();
    renderRail();
    renderWindowState(!!S.status.maximized);
    if (!(preserveVideo && isActiveVideoMounted())) renderContent();
    PW.renderSide();
    PW.renderMiniPlayer();
  }

  function applyState(state) {
    var scrollTop = $("content").scrollTop;
    var hadItems = S.items.length;

    S.items = state.items || [];
    S.current = state.current;
    S.paused = !!state.paused;
    S.playlist = state.playlist || S.playlist;
    S.settings = state.settings || S.settings;
    S.status = state.status || S.status;
    S.folders = state.folders || [];
    if (state.music) {
      S.music = state.music;
      // 整页快照也是权威消息（H9 重载后第一份）：基准吸附，别从 0 插值。
      ui.seekHold = null;
      PW.setTickBase(S.music.positionMs, S.music.playing);
    }
    if (state.properties) S.properties = state.properties;
    if (state.lx) S.lx = state.lx;
    if (state.core) S.core = state.core;

    if (!ui.selectedId && S.current) ui.selectedId = S.current;
    if (ui.selectedId && !itemById(ui.selectedId)) ui.selectedId = S.current;

    renderAll(true);
    applyMotion();   // M34：uiMotion 随 state 到达（按钮点击/重启恢复都走这里）
    $("content").scrollTop = scrollTop;
    if (!hadItems && S.items.length) log("ui: library loaded " + S.items.length + " item(s)");
    if (host && !ui.miniGeomLogged) setTimeout(reportMiniGeometry, 250);
  }

  function applyStatePatch(patch) {
    if (!patch) return;
    var content = $("content");
    var scrollTop = content ? content.scrollTop : 0;

    if (Object.prototype.hasOwnProperty.call(patch, "current")) S.current = patch.current;
    if (Object.prototype.hasOwnProperty.call(patch, "paused")) S.paused = !!patch.paused;
    if (patch.items) S.items = patch.items;
    if (patch.folders) S.folders = patch.folders;
    if (patch.playlist) S.playlist = patch.playlist;
    if (patch.settings) S.settings = patch.settings;
    if (patch.status) S.status = patch.status;
    if (patch.properties) S.properties = patch.properties;
    if (patch.lx) S.lx = patch.lx;
    if (patch.core) S.core = patch.core;
    if (patch.music) {
      S.music = patch.music;
      ui.seekHold = null;
      PW.setTickBase(S.music.positionMs, S.music.playing);
    }

    if (!ui.selectedId && S.current) ui.selectedId = S.current;
    if (ui.selectedId && !itemById(ui.selectedId)) ui.selectedId = S.current;

    renderAll(true);
    if (patch.settings) applyMotion();
    if (content) content.scrollTop = scrollTop;
  }

  function applyStatus(status) {
    S.status = status || S.status;
    S.paused = !!S.status.paused;
    if (typeof status.current !== "undefined") S.current = status.current;
    if (S.settings && typeof status.wallpaperAudioMuteReason === "string") {
      S.settings.wallpaperAudioMuteReason = status.wallpaperAudioMuteReason;
    }
    renderRail();
    renderHeader();
    renderWindowState(!!S.status.maximized);
    updateAmbientBackdrop();
    PW.updateFrameBackdrop();
    applyMoodAccent();
    applyPanelTextShadow();
    if (ui.view === "desktop") renderContent();
    if (ui.view === "library") {
      document.querySelectorAll(".card").forEach(function (card) {
        var isCurrent = card.dataset.card === S.current;
        var thumb = card.querySelector(".thumb");
        var badge = thumb.querySelector(".using");
        if (isCurrent && !badge) {
          var span = document.createElement("span");
          span.className = "using";
          span.textContent = "正在使用";
          thumb.appendChild(span);
        } else if (!isCurrent && badge) {
          badge.remove();
        }
      });
    }
    if (S.status.current !== undefined && S.status.current !== ui.selectedId && !ui.selectedId) ui.selectedId = S.status.current;
    PW.renderSide();
  }

  // 内核探测回来：这个视频是什么编码、多长、坏没坏（M28）。
  function applyProbe(probe) {
    if (!probe || !probe.id) return;
    ui.probes[probe.id] = probe;
    log("ui: probe " + probe.id.split(/[\\/]/).pop() + " -> " + (probe.codecLabel || "?")
      + (probe.durationMs ? " · " + PW.durationLabel(probe.durationMs) : ""));
    if (probe.id === ui.selectedId) PW.renderSide();
  }

  function applyThumb(message) {
    var item = itemById(message.id);
    if (!item || !message.thumb) return;
    item.thumb = message.thumb;
    var card = document.querySelector('[data-card="' + CSS.escape(item.id) + '"] .thumb');
    if (card) {
      var placeholderEl = card.querySelector(".placeholder");
      if (placeholderEl) {
        var img = document.createElement("img");
        img.src = message.thumb;
        img.alt = "";
        placeholderEl.replaceWith(img);
      }
      var first = card.firstElementChild;
      if (first && first.tagName === "IMG" && first.src !== message.thumb) first.src = message.thumb;
    }
    if (item.id === S.current) {
      updateAmbientBackdrop();
      PW.updateFrameBackdrop();
      applyMoodAccent();
      applyPanelTextShadow();
    }
  }

  // ------------------------------------------------------------------ events

  var SIMPLE_CMDS = {
    addFolder: 1,
    rescan: 1,
    openLog: 1,
    openWallpapers: 1,
    retryAttach: 1,
    quit: 1,
    lyricPick: 1,
    lyricTemplate: 1,
    desktopIconsToggle: 1,
    autostartRepair: 1,
    panelBgPick: 1,
    panelBgClear: 1
  };

  document.addEventListener("click", function (event) {
    var target = event.target.closest("[data-view],[data-card],[data-filter],[data-cmd],[data-music],[data-music-source],[data-music-discover],[data-music-tab],[data-music-play],[data-pl-add],[data-pl-remove],[data-pl-up],[data-pl-down],[data-pl-apply],[data-lx],[data-lx-remove],[data-open],[data-dl-index],[data-fav-index],[data-fav-now],[data-sp-open],[data-sp-del],[data-sp-edit],[data-sp-rename-ok],[data-sp-rename-cancel],[data-pl-close],[data-chart],[data-line],[data-lyric-follow],[data-regenerate],[data-lyb],[data-desk-mode],[data-desk-tab],[data-shelf-action],[data-shelf-preview],[data-shelf-pin],[data-shelf-add-files],[data-shelf-delete],[data-shelf-rename],[data-shelf-rename-ok],[data-shelf-rename-cancel],[data-island-action],[data-island-open],[data-island-reveal],[data-island-remove],[data-island-quick-up],[data-island-quick-down],[data-island-quick-remove],[data-widget-action],[data-widget-toggle],[data-widget-pin],[data-widget-reload],[data-widget-reset],[data-rhythm-action],[data-pet-action],[data-ai-preset],[data-ai-open-lyric],[data-ai-tab],[data-ai-jump],[data-ma-action],[data-ma-pl],[data-video-player],[data-video-tab],[data-video-cat],[data-video-page],[data-video-open],[data-video-line-idx],[data-video-ep-idx],[data-video-switch-pick],[data-video-group],[data-video-edit],[data-video-ping],[data-video-src-del],[data-video-sub-refresh],[data-video-sub-del],[data-video-fav-del],[data-video-action],[data-video-overlay],[data-video-set],[data-studio-action],[data-studio-allow-host],[data-studio-aimode],[data-rd-tab],[data-rd-act],[data-rd-open],[data-rd-ch],[data-rd-grp],[data-rd-para],[data-reader-set],[data-rdstudio-action],[data-rdstudio-allow-host],[data-rdstudio-aimode],[data-nav-move],[data-nav-reset]");
    if (!target) return;

    if ((PW.handleMusicAccountClick && PW.handleMusicAccountClick(target)) ||
        (PW.handleVideoClick && PW.handleVideoClick(target)) ||
        (PW.handleReaderClick && PW.handleReaderClick(target)) ||
        (PW.handleSettingsNavClick && PW.handleSettingsNavClick(target)) ||
        PW.handleShelfClick(target)) return;

    if (target.dataset.aiTab) {
      ui.aiSubTab = target.dataset.aiTab;
      if (ui.view !== "ai") { ui.view = "ai"; renderAll(); } else if (PW.renderAiWorkbench) PW.renderAiWorkbench();
      if (ui.aiSubTab === "reader-source" && PW.ensureReaderInit) PW.ensureReaderInit();
      if (ui.aiSubTab === "video-source" && PW.ensureVideoInit) PW.ensureVideoInit();
      return;
    }
    if (target.dataset.aiJump) {
      var j = target.dataset.aiJump;
      if (j === "reader-source" || j === "video-source") {
        ui.aiSubTab = j; ui.view = "ai"; renderAll();
        if (j === "reader-source" && PW.ensureReaderInit) PW.ensureReaderInit();
        if (j === "video-source" && PW.ensureVideoInit) PW.ensureVideoInit();
      } else if (j === "reader-sources") { ui.reader.subTab = "sources"; ui.view = "reader"; renderAll(); if (PW.ensureReaderInit) PW.ensureReaderInit(); }
      else if (j === "video-sources") { ui.video.subTab = "sources"; ui.view = "video"; renderAll(); if (PW.ensureVideoInit) PW.ensureVideoInit(); }
      return;
    }
    if (target.dataset.aiPreset) {
      var preset = target.dataset.aiPreset;
      PW.llmAi();
      if (ui.llmDraft) ui.llmDraft.hint = preset;
      send({ cmd: "llmHint", hint: preset });
      toast("已填入风格要求");
      if (ui.view === "ai") PW.renderAiWorkbench();
      return;
    }

    if (target.dataset.aiOpenLyric) {
      ui.lyricSelected = target.dataset.aiOpenLyric;
      ui.lyricRename = null;
      ui.lyricMoodEdit = null;
      ui.view = "lyrics";
      renderAll();
      return;
    }

    if (target.dataset.lyb) {
      var lby = target.dataset.lyb;
      if (lby === "select") {
        ui.lyricSelected = target.dataset.lyricId || "";
        ui.lyricRename = null;
        ui.lyricMoodEdit = null;
        PW.renderLyrics();
        return;
      }
      if (lby === "import") { send({ cmd: "libraryImport" }); log("ui: libraryImport"); return; }
      if (lby === "rebuild") { send({ cmd: "libraryRebuild" }); log("ui: libraryRebuild"); return; }
      var one = PW.lyricSelectedEntry();
      if (!one) return;
      if (lby === "bind") {
        send({ cmd: "libraryBind", id: one.id });
        log("ui: libraryBind " + one.file);
      } else if (lby === "unbind") {
        send({ cmd: "libraryUnbind", id: one.id, trackKey: target.dataset.track || "" });
        log("ui: libraryUnbind " + one.file + " " + (target.dataset.track || ""));
      } else if (lby === "default") {
        send({ cmd: "libraryDefault", id: one.id });
        log("ui: libraryDefault " + one.file);
      } else if (lby === "undefault") {
        send({ cmd: "libraryDefault", id: "" });
        log("ui: libraryDefault (none)");
      } else if (lby === "rename") {
        var input = $("lybRename");
        var text = input ? input.value.trim() : "";
        if (!text) { toast("名字不能是空的"); return; }
        send({ cmd: "libraryRename", id: one.id, name: text });
        log("ui: libraryRename " + one.file + " -> " + text);
        ui.lyricRename = null;
      } else if (lby === "remove") {
        send({ cmd: "libraryRemove", id: one.id });
        log("ui: libraryRemove " + one.file);
        ui.lyricSelected = "";
        ui.lyricRename = null;
        ui.lyricMoodEdit = null;
      } else if (lby === "mood-edit") {
        // M29：展开/收起手改表单（只改画像元数据，不重写动画）。
        ui.lyricMoodEdit = ui.lyricMoodEdit === one.id ? null : one.id;
        PW.renderLyrics();
      } else if (lby === "mood-reanalyse") {
        send({ cmd: "libraryMoodReanalyse", id: one.id });
        log("ui: libraryMoodReanalyse " + one.file);
      } else if (lby === "mood-save") {
        var built = PW.buildMoodEdit(one);
        if (!built) { toast("画像没保存：情绪词不能为空，三个色值都要是 #rrggbb"); return; }
        send({ cmd: "libraryMoodSet", id: one.id, mood: built });
        log("ui: libraryMoodSet " + one.file);
        ui.lyricMoodEdit = null;
      } else if (lby === "regen") {
        var regen = ui.llmDraft || {};
        send({
          cmd: "libraryRegenerate", id: one.id,
          provider: regen.provider || "", base: regen.base || "",
          model: regen.model || "", key: regen.key || "", hint: regen.hint || ""
        });
        log("ui: libraryRegenerate " + one.file);
      }
      return;
    }

    if (target.dataset.chart) {
      PW.resolveChart(target.dataset.chartSource, target.dataset.chart, target.textContent);
      return;
    }

    if (target.dataset.view) {
      if (ui.view === "reader" && ui.reader.subTab === "read" && ui.reader.book && target.dataset.view !== "reader" && PW.flushReaderProgress) {
        PW.flushReaderProgress();
      }
      ui.view = target.dataset.view;
      if (ui.view === "reader" && ui.reader.subTab === "studio") ui.reader.subTab = "sources";
      if (ui.view === "video" && ui.video.subTab === "studio") ui.video.subTab = "sources";
      renderAll();
      if (ui.view === "music" && !ui.musicPlatforms.length) PW.askPlatforms();
      if (ui.view === "music") { PW.askLists(); if (PW.ensureWyLazyInit) PW.ensureWyLazyInit(); }
      if ((ui.view === "video" || (ui.view === "ai" && ui.aiSubTab === "video-source")) && PW.ensureVideoInit) PW.ensureVideoInit();
      if ((ui.view === "reader" || (ui.view === "ai" && ui.aiSubTab === "reader-source")) && PW.ensureReaderInit) PW.ensureReaderInit();
      if (ui.view === "settings") send({ cmd: "lx", action: "list" });
      return;
    }

    // 手动滚过歌词之后点「回到正在唱的那句」：重新跟着唱。
    if (target.dataset.lyricFollow) {
      ui.lyricFollow = true;
      if (target.classList.contains("lyrics-back")) target.remove();
      PW.updateLyrics(true);
      log("ui: lyric follow resumed");
      return;
    }

    // 点歌词里的一句：直接跳到那句的时间点。
    if (target.dataset.line !== undefined) {
      var lines = PW.lyricsOf();
      var line = lines[parseInt(target.dataset.line, 10)];
      if (!line) return;
      PW.seekMs((Number(line.start) || 0) * 1000);
      ui.lyricFollow = true;                       // 手点了就说明又想跟着唱了
      var backTo = document.querySelector(".lyrics-back");
      if (backTo) backTo.remove();
      log("ui: seek to line " + target.dataset.line + " @" + Math.round((Number(line.start) || 0) * 1000) + "ms");
      return;
    }

    // 正在播放页那颗心：收藏的是「现在放的这一首」。
    if (target.dataset.favNow) {
      var nowTrack = S.music.track;
      if (!nowTrack) return;
      var dropNow = PW.isFavorite(nowTrack);
      send({
        cmd: "music", action: "favoriteToggle",
        source: nowTrack.source || "", id: nowTrack.id || "",
        name: nowTrack.name || "", singer: nowTrack.singer || "",
        album: nowTrack.album || "", durationMs: nowTrack.durationMs || 0,
        remove: dropNow
      });
      log("ui: favorite " + (dropNow ? "remove " : "add ") + PW.trackKey(nowTrack));
      return;
    }

    // 歌单改名：✎ 变输入框，✓ / × 收工。
    if (target.dataset.spEdit) {
      ui.renamingId = target.dataset.spEdit;
      ui.renamingText = "";
      for (var p = 0; p < ui.savedPlaylists.length; p++)
        if (ui.savedPlaylists[p].id === ui.renamingId) ui.renamingText = ui.savedPlaylists[p].name || "";
      PW.renderMusic();
      return;
    }
    if (target.dataset.spRenameOk) { PW.confirmRename(); return; }
    if (target.dataset.spRenameCancel) {
      ui.renamingId = null;
      ui.renamingText = "";
      PW.renderMusic();
      return;
    }

    if (target.dataset.musicSource) {
      ui.musicSource = target.dataset.musicSource;
      ui.musicResults = [];          // the old list belongs to the old platform
      ui.musicNote = "";
      if ((ui.musicQuery || "").trim() && !ui.musicSearching && PW.doSearch) PW.doSearch();
      else PW.renderMusic();
      return;
    }

    if (target.dataset.musicDiscover) {
      ui.musicDiscoverTab = target.dataset.musicDiscover;
      PW.renderMusic();
      return;
    }

    if (target.dataset.musicTab) {
      ui.musicListTab = target.dataset.musicTab;
      PW.renderMusic();
      return;
    }

    if (target.dataset.filter) {
      ui.filter = target.dataset.filter;
      renderContent();
      return;
    }

    if (target.dataset.card) {
      ui.selectedId = target.dataset.card;
      if (ui.view !== "library") {
        ui.view = "library";
        renderAll();
      } else {
        document.querySelectorAll(".card").forEach(function (el) {
          el.classList.toggle("selected", el.dataset.card === ui.selectedId);
        });
        PW.renderSide();
      }
      return;
    }

    if (target.dataset.cmd) {
      var cmd = target.dataset.cmd;
      if (cmd === "lyricAi") {
        // 一起把这几格的值发过去：按下去这一刻页面上的值就是用户想要的值。
        var llm = PW.readLlmPayload();
        var track = S.music.track || {};
        send({
          cmd: "lyricAi",
          provider: llm.provider,
          base: llm.base,
          model: llm.model,
          moodModel: llm.moodModel,
          key: llm.key,
          hint: llm.hint,
          songName: track.name || "",
          songSinger: track.singer || ""
        });
        log("ui: lyricAi model=" + (llm.model || "?") + " song=" + (track.name || "-"));
        return;
      }
      if (cmd === "lyricMoodTemplate") {
        var mtTrack = S.music.track || {};
        send({
          cmd: "lyricMoodTemplate",
          songName: mtTrack.name || "",
          songSinger: mtTrack.singer || ""
        });
        log("ui: lyricMoodTemplate song=" + (mtTrack.name || "-"));
        return;
      }
      if (cmd === "llmModels" || cmd === "llmTest") {
        var cfg = PW.readLlmPayload();
        if (ui.llmDraft) ui.llmDraft.key = "";
        send({
          cmd: cmd,
          provider: cfg.provider,
          base: cfg.base,
          model: cfg.model,
          moodModel: cfg.moodModel,
          key: cfg.key
        });
        log("ui: " + cmd);
        return;
      }
      if (cmd === "llmKeyClear") {
        ui.llmDraft = null;
        send({ cmd: cmd });
        log("ui: " + cmd);
        return;
      }
      if (cmd === "iconSnapshotSave") {
        var sname = ($("iconSnapshotName") && $("iconSnapshotName").value) || ui.iconSnapName || "";
        ui.iconSnapName = "";
        send({ cmd: cmd, name: sname.trim() });
        log("ui: iconSnapshotSave " + sname.trim());
        return;
      }
      if (cmd === "iconSnapshotRestore" || cmd === "iconSnapshotDelete") {
        var sid = ($("iconSnapshotSelect") && $("iconSnapshotSelect").value) || ui.iconSnapSelected || "";
        if (!sid) { toast("先选一份快照", "warn"); return; }
        if (cmd === "iconSnapshotDelete") ui.iconSnapSelected = "";
        send({ cmd: cmd, id: sid });
        log("ui: " + cmd + " " + sid);
        return;
      }
      if (SIMPLE_CMDS[cmd]) {
        send({ cmd: cmd });
        if (cmd === "desktopIconsToggle") log("ui: " + cmd);
        return;
      }
      log("ui: unhandled cmd " + cmd);
      return;
    }

    if (target.dataset.regenerate) {
      // 重写这一首（M19）：内核取词 → 生成 → 写回同一个文件；正在放别的歌就只入库，不打断桌面。
      var regenLlm = ui.llmDraft || {};
      send({
        cmd: "libraryRegenerate",
        id: target.dataset.regenerate,
        provider: regenLlm.provider || "",
        base: regenLlm.base || "",
        model: regenLlm.model || "",
        key: regenLlm.key || "",
        hint: regenLlm.hint || ""
      });
      log("ui: libraryRegenerate " + target.dataset.regenerate);
      return;
    }

    if (target.dataset.lx) {
      if (target.dataset.lx === "add") send({ cmd: "lx", action: "add" });
      else if (target.dataset.lx === "addUrl") PW.submitLxUrlImport();
      else send({ cmd: "lx", action: target.dataset.lx });
      log("ui: lx " + target.dataset.lx);
      return;
    }
    if (target.dataset.lxRemove) { send({ cmd: "lx", action: "remove", file: target.dataset.lxRemove }); log("ui: lx remove " + target.dataset.lxRemove); return; }
    if (target.dataset.open) { send({ cmd: "openFolder", path: target.dataset.open }); return; }
    if (target.dataset.music) {
      var action = target.dataset.music;
      if (action === "toggle" || action === "next" || action === "prev") send({ cmd: "music", action: action });
      return;
    }

    if (target.dataset.dlIndex !== undefined) {
      var dlTrack = PW.listOf(target.dataset.dlList)[parseInt(target.dataset.dlIndex, 10)];
      if (!dlTrack) return;
      send({
        cmd: "musicDownload",
        source: dlTrack.source || "",
        id: dlTrack.id || "",
        name: dlTrack.name || "",
        singer: dlTrack.singer || "",
        album: dlTrack.album || "",
        durationMs: dlTrack.durationMs || 0,
        quality: ui.dlQuality
      });
      log("ui: music download " + PW.trackKey(dlTrack) + " (" + ui.dlQuality + ")");
      return;
    }

    if (target.dataset.favIndex !== undefined) {
      var favTrack = PW.listOf(target.dataset.favList)[parseInt(target.dataset.favIndex, 10)];
      if (!favTrack) return;
      var drop = PW.isFavorite(favTrack);
      send({
        cmd: "music", action: "favoriteToggle",
        source: favTrack.source || "", id: favTrack.id || "",
        name: favTrack.name || "", singer: favTrack.singer || "",
        album: favTrack.album || "", durationMs: favTrack.durationMs || 0,
        remove: drop
      });
      log("ui: favorite " + (drop ? "remove " : "add ") + PW.trackKey(favTrack));
      return;
    }

    if (target.dataset.spOpen) {
      ui.openPlaylist = null;
      if (PW.clearWyList) PW.clearWyList();
      ui.musicListTab = "results";
      ui.playlistNote = "正在打开…";
      PW.renderMusic();
      send({ cmd: "music", action: "playlistOpen", id: target.dataset.spOpen });
      log("ui: playlist open " + target.dataset.spOpen);
      return;
    }

    if (target.dataset.spDel) { send({ cmd: "music", action: "playlistRemove", id: target.dataset.spDel }); log("ui: playlist remove " + target.dataset.spDel); return; }
    if (target.dataset.plClose) { ui.openPlaylist = null; ui.playlistNote = ""; PW.renderMusic(); return; }

    if (target.dataset.musicPlay) {
      var playList = PW.listOf(target.dataset.musicList);
      if (!playList || !playList.length) return;
      var at = parseInt(target.dataset.musicPlay, 10);
      var label = PW.listLabel(target.dataset.musicList);
      // 这份列表整份送给内核当队列，顺带告诉它「来自哪儿」：顺序播放只在这份里走。
      send({ cmd: "music", action: "play", queue: playList, index: at, label: label, listKind: target.dataset.musicList || "" });
      log("ui: music play " + label + " #" + (at + 1) + " / " + playList.length);
      PW.openPlayer(playList, at);
      return;
    }

    if (target.dataset.plAdd) { PW.pushPlaylist({ ids: S.playlist.ids.concat([target.dataset.plAdd]) }); return; }
    if (target.dataset.plRemove) { PW.pushPlaylist({ ids: S.playlist.ids.filter(function (id) { return id !== target.dataset.plRemove; }) }); return; }
    if (target.dataset.plApply) { send({ cmd: "apply", id: target.dataset.plApply }); return; }
    if (target.dataset.plUp || target.dataset.plDown) {
      var ids = S.playlist.ids.slice();
      var index = parseInt(target.dataset.plUp || target.dataset.plDown, 10);
      var swap = target.dataset.plUp ? index - 1 : index + 1;
      if (swap < 0 || swap >= ids.length) return;
      var tmp = ids[index];
      ids[index] = ids[swap];
      ids[swap] = tmp;
      PW.pushPlaylist({ ids: ids });
    }
  });

  document.addEventListener("dblclick", function (event) {
    var card = event.target.closest("[data-card]");
    if (!card) return;
    log("ui: dblclick apply " + card.dataset.card + " (detail=" + event.detail + ")");
    send({ cmd: "apply", id: card.dataset.card });
  });

  // 音源脚本的启用开关：勾一下就改名重启，走 change 而不是 click（click 会先冒泡一次）。
  document.addEventListener("change", function (event) {
    if (PW.handleVideoChange && PW.handleVideoChange(event.target)) return;
    if (PW.handleReaderChange && PW.handleReaderChange(event.target)) return;
    if (PW.handleSettingsNavChange && PW.handleSettingsNavChange(event.target)) return;
    var box = event.target.closest("[data-lx-toggle]");
    if (!box) return;
    send({ cmd: "lx", action: "toggle", file: box.dataset.lxToggle, value: box.checked });
    log("ui: lx toggle " + box.dataset.lxToggle + " -> " + box.checked);
  });

  // 改名格里的字要记住：状态推送会重渲染整页，不然打到一半就没了。
  document.addEventListener("input", function (event) {
    if (PW.handleVideoInput && PW.handleVideoInput(event.target)) return;
    if (PW.handleReaderInput && PW.handleReaderInput(event.target)) return;
    if (event.target && event.target.id === "lybRename") ui.lyricRename = event.target.value;
  });

  $("search").addEventListener("input", function (event) {
    ui.query = event.target.value.trim().toLowerCase();
    renderContent();
  });

  $("btnPause").addEventListener("click", function () {
    send({ cmd: "pause", value: !S.paused });
  });

  $("btnNext").addEventListener("click", function () {
    send({ cmd: "next" });
  });

  // M34：可见的「暂停动画」控件（WCAG 2.2.2——ini 开关不算界面控件，
  // prefers-reduced-motion 也不能替代它）。状态落 ini ui_motion，与 audio_reactive 分开。
  $("btnMotion").addEventListener("click", function () {
    send({ cmd: "setting", key: "uiMotion", value: !uiMotionOn() });
  });

  $("railStatus").addEventListener("click", function () {
    ui.view = "settings";
    renderAll();
  });

  document.addEventListener("keydown", function (event) {
    if (PW.handleDeskTabKeydown(event)) return;
    if (PW.handleVideoKeydown && PW.handleVideoKeydown(event)) return;
    if (PW.handleReaderKeydown && PW.handleReaderKeydown(event)) return;
    if (event.key === "Escape") {
      ui.selectedId = S.current;
      renderAll();
    }
  });

  document.querySelector(".tb-buttons").addEventListener("click", function (event) {
    var button = event.target.closest("[data-win]");
    if (!button) return;
    send({ cmd: button.dataset.win });
  });

  var titlebar = $("titlebar");
  titlebar.addEventListener("pointerdown", function (event) {
    if (event.target.closest("[data-win]")) return;
    if (event.button !== 0) return;
    ui.tbDragStart = { x: event.clientX, y: event.clientY };
  });
  window.addEventListener("pointermove", function (event) {
    if (!ui.tbDragStart) return;
    if ((event.buttons & 1) === 0) { ui.tbDragStart = null; return; }
    var dx = event.clientX - ui.tbDragStart.x;
    var dy = event.clientY - ui.tbDragStart.y;
    if (dx * dx + dy * dy >= 16) {
      ui.tbDragStart = null;
      send({ cmd: "drag" });
    }
  });
  window.addEventListener("pointerup", function () { ui.tbDragStart = null; });
  window.addEventListener("pointercancel", function () { ui.tbDragStart = null; });
  window.addEventListener("blur", function () { ui.tbDragStart = null; PW.setPanelFocused(false); });
  window.addEventListener("focus", function () { PW.setPanelFocused(true); });
  titlebar.addEventListener("dblclick", function (event) {
    ui.tbDragStart = null;
    if (event.target.closest("[data-win]")) return;
    log("ui: titlebar dblclick maximize (detail=" + event.detail + ")");
    send({ cmd: "maximize" });
  });

  // 窗口尺寸变了才重新量条宽（rAF 每帧不 gBCR，§5.2）；顺手对齐一次。
  window.addEventListener("resize", function () {
    var bar = $("mBar");
    if (bar) ui.barWidth = bar.getBoundingClientRect().width;
    if (!ui.musicDragging) PW.paintPosition(PW.interpPos());
  });

  // 页面藏起来时 rAF 自停；露出来再唤起（tick 到达也会唤起，双保险）。
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) PW.ensureProgressLoop();
    if (PW.syncPanelFocusClass) PW.syncPanelFocusClass();
    PW.syncFrameBgVideo();
  });

  // M34：系统「减弱动态效果」开关变化时实时跟进（另一条轴 ui_motion 随 state 推）。
  if (motionMql && motionMql.addEventListener) {
    motionMql.addEventListener("change", applyMotion);
  }

  // §3.1 面板拖放导入：经 WebView2 postMessageWithAdditionalObjects 传递 FileList 真实本机路径。
  function hasDraggedFiles(event) {
    var dt = event && event.dataTransfer;
    if (!dt || !dt.types) return false;
    for (var i = 0; i < dt.types.length; i++) {
      if (dt.types[i] === "Files") return true;
    }
    return false;
  }
  function setDropOverlay(visible) {
    var el = $("dropOverlay");
    if (!el) return;
    el.hidden = !visible;
  }
  window.addEventListener("dragenter", function (event) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    ui.dragDepth++;
    if (S.settings && S.settings.dragDropImport !== false) setDropOverlay(true);
  });
  window.addEventListener("dragover", function (event) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  });
  window.addEventListener("dragleave", function (event) {
    if (ui.dragDepth > 0) ui.dragDepth--;
    if (ui.dragDepth === 0) setDropOverlay(false);
  });
  window.addEventListener("drop", function (event) {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    ui.dragDepth = 0;
    setDropOverlay(false);
    var files = event.dataTransfer && event.dataTransfer.files
      ? Array.prototype.slice.call(event.dataTransfer.files) : [];
    if (!files.length) return;
    if (host && host.postMessageWithAdditionalObjects) {
      host.postMessageWithAdditionalObjects(JSON.stringify({ cmd: "dropImport", count: files.length }), files);
      log("ui: dropImport files=" + files.length);
    } else {
      toast("当前预览环境不支持原生文件拖放导入", "warn");
    }
  });

  // ------------------------------------------------------------------ boot

  try {
    var params = new URLSearchParams(location.search);
    if (params.get("view")) ui.view = params.get("view");
    if (params.get("probe")) {
      setTimeout(function () {
        var r = document.getElementById("stage").getBoundingClientRect();
        document.title = "stage " + Math.round(r.width) + "x" + Math.round(r.height) +
          " side " + Math.round(document.getElementById("side").getBoundingClientRect().width);
      }, 500);
    }
  } catch (e) { }

  PW.renderMiniPlayer();

  if (host) {
    host.addEventListener("message", function (event) {
      var message = event.data;
      if (!message || !message.type) return;
      if (message.type === "state") applyState(message);
      else if (message.type === "statePatch") applyStatePatch(message);
      else if (message.type === "status") applyStatus(message);
      else if (message.type === "thumb") applyThumb(message);
      else if (message.type === "lyricThumb") PW.applyLyricThumb(message);
      else if (message.type === "propertyState") PW.applyPropertyState(message);
      else if (message.type === "musicState") PW.applyMusicState(message);
      else if (message.type === "musicTick") PW.applyMusicTick(message);
      else if (message.type === "musicSearch") PW.applyMusicSearch(message);
      else if (message.type === "musicPlatforms") PW.applyMusicPlatforms(message);
      else if (message.type === "musicPlaylist") PW.applyMusicPlaylist(message);
      else if (message.type === "musicPlaylists") PW.applyMusicPlaylists(message);
      else if (message.type === "musicFavorites") PW.applyMusicFavorites(message);
      else if (message.type === "musicCharts") PW.applyMusicCharts(message);
      else if (message.type === "musicChart") PW.applyMusicChart(message);
      else if (message.type === "lyricDoc") PW.applyLyricDoc(message);
      else if (message.type === "downloadState") PW.applyDownloadState(message);
      else if (PW.handleMusicAccountMessage && PW.handleMusicAccountMessage(message)) { /* handled */ }
      else if (PW.handleVideoMessage && PW.handleVideoMessage(message)) { /* handled */ }
      else if (PW.handleReaderMessage && PW.handleReaderMessage(message)) { /* handled */ }
      else if (message.type === "coreInfo") {
        if (message.core) S.core = message.core;
        if (S.core && S.core.ready && ui.view === "music" && !ui.musicPlatforms.length) { PW.askPlatforms(); PW.askLists(); }
        if ((ui.view === "video" || (ui.view === "ai" && ui.aiSubTab === "video-source")) && PW.ensureVideoInit) PW.ensureVideoInit();
        if ((ui.view === "reader" || (ui.view === "ai" && ui.aiSubTab === "reader-source")) && PW.ensureReaderInit) PW.ensureReaderInit();
      }
      else if (message.type === "panelTrayHide") { if (PW.videoOnTrayHide) PW.videoOnTrayHide(!!message.videoTrayPause, message.detachedMode); }
      else if (message.type === "probe") applyProbe(message);
      else if (message.type === "lxState") PW.applyLxState(message);
      else if (message.type === "panelFocus") PW.setPanelFocused(!!message.active);
      else if (message.type === "dropOverlay") setDropOverlay(!!message.visible);
      else if (message.type === "openDesktopShelfTab") { ui.view = "desktop"; ui.desktopSubTab = "shelf"; renderAll(); }
      else if (message.type === "openDesktopIslandTab") { ui.view = "desktop"; ui.desktopSubTab = "island"; renderAll(); }
      else if (message.type === "openDesktopWidgetsTab") { ui.view = "desktop"; ui.desktopSubTab = "widgets"; renderAll(); }
      else if (message.type === "openVideoTab") { ui.view = "video"; renderAll(); if (PW.ensureVideoInit) PW.ensureVideoInit(); }
      else if (message.type === "openReaderTab") { ui.view = "reader"; renderAll(); if (PW.ensureReaderInit) PW.ensureReaderInit(); }
      else if (message.type === "openMusicTab") { ui.view = "music"; renderAll(); if (!ui.musicPlatforms.length) PW.askPlatforms(); PW.askLists(); }
      else if (message.type === "toast") toast(message.text, message.level);
    });
    send({ cmd: "ready" });
    if (ui.view === "music") { PW.askPlatforms(); if (PW.ensureWyLazyInit) PW.ensureWyLazyInit(); }
    if (ui.view === "video" && PW.ensureVideoInit) PW.ensureVideoInit();
    if (ui.view === "reader" && PW.ensureReaderInit) PW.ensureReaderInit();
  } else {
    // Opened outside the app (design check in a browser): show sample data.
    applyState(mockState());
    document.title = "Loom · 织境 · 预览";
  }

  function mockState() {
    function item(title, kind, origin, w, h) {
      return { id: "C:\\demo\\" + title, title: title, kind: kind, kindLabel: kind === "video" ? "视频" : kind === "web" ? "网页" : "图片", ext: kind === "video" ? "MP4" : kind === "web" ? "HTML" : "JPG", origin: origin, w: w || 0, h: h || 0, size: 12.4, thumb: null, src: null, folder: "C:\\demo\\" + title };
    }
    return {
      items: [item("Gargantua 卡冈图雅黑洞", "video", "WE 工坊", 1920, 1080), item("极光雪原", "web", "本地"), item("深海光带", "web", "本地"), item("雨窗城市", "web", "本地"), item("夜空延时摄影", "video", "WE 工坊", 3840, 2160), item("雪山晨光", "image", "本地", 5760, 3840), item("Neon Drive", "video", "WE 工程", 1920, 1080), item("湖面倒影", "image", "本地", 3840, 2160)],
      current: "C:\\demo\\Gargantua 卡冈图雅黑洞", paused: false,
      playlist: { enabled: true, shuffle: false, interval: 600, ids: ["C:\\demo\\极光雪原", "C:\\demo\\雨窗城市"] },
      settings: { fps: 30, pauseFullscreen: true, pauseMaximized: false, autostart: true },
      status: { attached: true, surfaces: 1, render: "运行中", error: "ok", title: "Gargantua 卡冈图雅黑洞", paused: false, fps: 30 },
      folders: [{ path: "E:\\loom\\wallpapers", origin: "本地" }, { path: "D:\\steam\\steamapps\\workshop\\content\\431960", origin: "WE 工坊" }]
    };
  }
  PW.SIMPLE_CMDS = SIMPLE_CMDS; PW.applyProbe = applyProbe; PW.applyState = applyState; PW.applyStatePatch = applyStatePatch;
  PW.applyStatus = applyStatus; PW.applyThumb = applyThumb; PW.hasDraggedFiles = hasDraggedFiles; PW.mockState = mockState;
  PW.renderAll = renderAll; PW.renderContent = renderContent; PW.setDropOverlay = setDropOverlay; PW.titlebar = titlebar;
})();
