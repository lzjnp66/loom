/* Loom（织境）控制面板模块：music */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var host = PW.host, mock = PW.mock, S = PW.S, ui = PW.ui, motionMql = PW.motionMql, send = PW.send, log = PW.log, motionAllowed = PW.motionAllowed, accentEntry = PW.accentEntry, applyMoodAccent = PW.applyMoodAccent, $ = PW.$, esc = PW.esc, placeholder = PW.placeholder, toast = PW.toast, musicSubTabsHtml = PW.musicSubTabsHtml, switchHtml = PW.switchHtml;

  // ------------------------------------------------------------------ music view

  // M25 §5.1：tick 只给基准，帧率交给 rAF 插值（和桌面歌词层同一套算法）。

  // 歌单 / 我的喜欢（都存在边车的 sqlite 里，页面只管显示）

  // 排行榜：点一下就整份换掉当前队列

  // 正在播放页：歌词文档由内核推过来（和桌面那层同一个 LyraDoc），这里按位置挑当前行

  // 歌单改名：点 ✎ 之后这一行变成输入框

  function askLists() {
    ui.listsAsked = true;
    send({ cmd: "music", action: "playlists" });
    send({ cmd: "music", action: "favorites" });
    if (!ui.chartsAsked) { ui.chartsAsked = true; send({ cmd: "music", action: "charts" }); }
  }

  function platformLabel(source) {
    if (source === "all") return "全平台";
    if (source === "file") return "本地";
    for (var i = 0; i < ui.musicPlatforms.length; i++)
      if (ui.musicPlatforms[i].source === source) return ui.musicPlatforms[i].label;
    return source;
  }

  function askPlatforms() {
    ui.platformsAsked = true;
    send({ cmd: "music", action: "platforms" });
  }

  function timeText(ms) {
    if (!ms || ms < 0) return "0:00";
    var total = Math.floor(ms / 1000);
    var minutes = Math.floor(total / 60);
    var seconds = total % 60;
    return minutes + ":" + (seconds < 10 ? "0" : "") + seconds;
  }

  function trackKey(track) {
    return track ? (track.source || "") + ":" + (track.id || "") : "";
  }

  function musicDuration() {
    var music = S.music;
    if (music.durationMs > 0) return music.durationMs;
    if (music.track && music.track.durationMs) return music.track.durationMs;
    return 0;
  }

  function currentIs(track) {
    return !!S.music.track && trackKey(S.music.track) === trackKey(track);
  }

  /** 页面上的四个列表：点一行就要把整份列表当队列送回去，所以按名字取。 */
  function listOf(name) {
    if (name === "queue") return S.music.queue || [];
    if (name === "playlist") return (ui.openPlaylist && ui.openPlaylist.tracks) || [];
    if (name === "wy") return ui.wy.tracks || [];
    if (name === "tx") return ui.tx.tracks || [];
    if (name === "favs") return ui.favorites;
    return ui.musicResults;
  }

  function isFavorite(track) {
    var key = trackKey(track);
    for (var i = 0; i < ui.favorites.length; i++) if (trackKey(ui.favorites[i]) === key) return true;
    return false;
  }

  function heartIcon() {
    return '<svg viewBox="0 0 24 24"><path d="M12 20.2s-7.2-4.5-7.2-9.3a4.1 4.1 0 017.2-2.6 4.1 4.1 0 017.2 2.6c0 4.8-7.2 9.3-7.2 9.3z"/></svg>';
  }


  function musicRow(track, index, list) {
    var active = currentIs(track);
    var marker = active && S.music.playing ? "▶" : String(index + 1);
    var fav = isFavorite(track);
    var dlOn = !(S.settings && S.settings.downloadEnabled === false) && track && track.source !== "file";
    var srcTag = (list === "results" && ui.musicSource === "all" && track && track.source)
      ? '<span class="tagf">' + esc(platformLabel(track.source)) + "</span>"
      : "";
    return '<div class="mrow' + (active ? " on" : "") + '" data-music-play="' + index +
      '" data-music-list="' + list + '">' +
      '<span class="idx">' + marker + "</span>" +
      '<div class="txt"><div class="t">' + esc(track.name || track.id) + "</div>" +
      '<div class="s">' + esc(track.singer || "未知歌手") +
        (track.album ? " · " + esc(track.album) : "") + "</div></div>" +
      srcTag +
      (dlOn
        ? '<button class="btn tiny ghost" data-dl-index="' + index + '" data-dl-list="' + list +
          '" title="下载这首单曲（' + esc(ui.dlQuality) + '）">↓</button>'
        : "") +
      '<button class="fav' + (fav ? " on" : "") + '" data-fav-index="' + index +
        '" data-fav-list="' + list + '" title="' + (fav ? "从「我的喜欢」里去掉" : "加进「我的喜欢」") + '">' +
        heartIcon() + "</button>" +
      '<span class="dur">' + (track.durationMs ? timeText(track.durationMs) : "—") + "</span>" +
      "</div>";
  }

  function toggleIcon() {
    return S.music.playing
      ? '<svg viewBox="0 0 24 24"><path d="M9 5v14M15 5v14"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg>';
  }


  function musicMoodSnippetHtml() {
    var entry = accentEntry();
    var mood = entry && entry.mood;
    if (!mood) {
      return '<div class="ms-mood empty">' +
        '<span class="ms-mood-title">歌曲情绪</span>' +
        '<span class="ms-mood-empty">播放绑定动画或生成情绪画像后，主区顶光与交互焦点将跟随这首歌的情绪色。</span>' +
      "</div>";
    }
    var palette = mood.palette || [];
    var swatches = palette.map(function (c) {
      return '<span class="lyb-swatch" style="background:' + esc(c) + '" title="' + esc(c) + '"></span>';
    }).join("");
    var sections = (mood.sections || []).slice(0, 6);
    var bars = sections.length
      ? '<div class="ms-sec-bars">' + sections.map(function (s) {
          var w = Math.max(8, Math.min(100, Math.round((Number(s.intensity) || 0) * 100)));
          return '<div class="ms-sec-col" title="' + esc(s.name + " · 强度 " + s.intensity) + '">' +
            '<span class="ms-sec-fill" style="height:' + w + '%"></span></div>';
        }).join("") + "</div>"
      : "";
    return '<div class="ms-mood">' +
      '<div class="ms-mood-head">' +
        '<b class="lyb-mood-label">' + esc(mood.label) + "</b>" +
        '<span class="ms-mood-meta">明暗 ' + esc(String(mood.valence)) + " · 唤醒 " + esc(String(mood.arousal)) + "</span>" +
        '<span class="ms-mood-swatches">' + swatches + "</span>" +
      "</div>" +
      bars +
    "</div>";
  }

  function musicLyricPreviewHtml(track) {
    var lines = PW.lyricsOf();
    if (!track) {
      return '<div class="ms-lyric-preview empty">选一首歌播放，实时歌词与逐字进度会同步在这里与桌面。</div>';
    }
    if (!lines.length) {
      return '<div class="ms-lyric-preview empty" data-view="player">当前歌曲还没有歌词，点此进入播放页切换或导入。</div>';
    }
    var idx = PW.activeLyricIndex(lines, PW.interpPos());
    var start = Math.max(0, (idx < 0 ? 0 : idx) - 1);
    var end = Math.min(lines.length, start + 3);
    if (end - start < 3 && start > 0) start = Math.max(0, end - 3);
    var slice = lines.slice(start, end).map(function (line, offset) {
      var cur = (start + offset) === idx;
      return '<div class="ms-lp-line' + (cur ? " on" : "") + '">' + esc(line.text || "♪") + "</div>";
    }).join("");
    return '<div class="ms-lyric-preview" data-view="player" title="打开正在播放看整份歌词">' + slice + "</div>";
  }

  function renderMiniPlayer() {
    var el = $("miniPlayer");
    if (!el) return;
    if (ui.view === "player") {
      document.body.classList.remove("with-mini-player");
      el.hidden = true;
      el.innerHTML = "";
      return;
    }
    document.body.classList.add("with-mini-player");
    el.hidden = false;
    var music = S.music || {};
    var track = music.track;
    var duration = musicDuration();
    var lyricsOn = S.settings.lyrics !== false;
    var topmostOn = !!S.settings.lyricTopmost;

    el.innerHTML =
      '<div class="mp-left">' +
        '<button class="mp-art' + (track ? "" : " empty") + '" data-view="player" title="打开正在播放（歌词）">' +
          (track ? "♪" : "") + "</button>" +
        '<div class="mp-meta">' +
          '<div class="mp-title now-title" data-view="player" title="打开正在播放（歌词）">' +
            esc(track ? (track.name || track.id) : "还没在放歌") + "</div>" +
          '<div class="mp-sub">' + esc(track
            ? (track.singer || "未知歌手") + (track.album ? " · " + track.album : "")
            : "到音乐页搜一首或点榜单开播") + "</div>" +
        "</div>" +
        '<button class="fav' + (track && isFavorite(track) ? " on" : "") + '" data-fav-now="1" title="' +
          (track && isFavorite(track) ? "从「我的喜欢」里去掉" : "加进「我的喜欢」") + '">' + heartIcon() + "</button>" +
      "</div>" +
      '<div class="mp-center">' +
        '<div class="mp-controls">' +
          '<button class="btn ghost icon tiny-ctl" data-music="prev" title="上一首"><svg viewBox="0 0 24 24"><path d="M19 5l-9 7 9 7z"/><path d="M5 5v14"/></svg></button>' +
          '<button class="btn primary round mp-play" data-music="toggle" id="mToggle" title="播放 / 暂停">' + toggleIcon() + "</button>" +
          '<button class="btn ghost icon tiny-ctl" data-music="next" title="下一首"><svg viewBox="0 0 24 24"><path d="M5 5l9 7-9 7z"/><path d="M19 5v14"/></svg></button>' +
        "</div>" +
        '<div class="mp-prog">' +
          '<span class="times" id="mNow">0:00</span>' +
          '<div class="bar" id="mBar"><div class="bar-fill" id="mFill"></div><div class="bar-knob" id="mKnob"></div></div>' +
          '<span class="times" id="mDur">' + timeText(duration) + "</span>" +
        "</div>" +
      "</div>" +
      '<div class="mp-right">' +
        '<label class="vol" title="音量"><svg viewBox="0 0 24 24"><path d="M4 10v4h3l5 4V6l-5 4H4z"/><path d="M16 9.5a4 4 0 010 5"/></svg>' +
        '<input type="range" id="mVol" min="0" max="100" value="' + (music.volume || 0) + '"></label>' +
        '<div class="mp-sw" title="桌面歌词"><span>词</span>' +
          '<label class="switch small"><input type="checkbox" data-mini-setting="lyrics"' + (lyricsOn ? " checked" : "") + '><span></span></label></div>' +
        '<div class="mp-sw" title="歌词置顶"><span>顶</span>' +
          '<label class="switch small"><input type="checkbox" data-mini-setting="lyricTopmost"' + (topmostOn ? " checked" : "") + '><span></span></label></div>' +
        '<button class="btn ghost tiny" data-view="lyrics" title="打开歌词动画库">动画库</button>' +
        '<button class="btn ghost tiny" data-view="player" title="看整份歌词与导出">歌词 ›</button>' +
      "</div>";

    var swList = el.querySelectorAll("[data-mini-setting]");
    for (var i = 0; i < swList.length; i++) {
      (function (input) {
        input.onchange = function () {
          var key = input.dataset.miniSetting;
          if (!key) return;
          S.settings[key] = input.checked;
          send({ cmd: "setting", key: key, value: input.checked });
          var synced = key === "lyrics" ? $("setLyricsDesktop") : $("setLyricTopmost");
          if (synced) synced.checked = input.checked;
        };
      })(swList[i]);
    }
    PW.bindBar();
    PW.bindVolume();
    PW.updateProgress();
  }

  function renderMusic() {
    var music = S.music;
    var track = music.track;
    if (PW.ensureWyLazyInit) PW.ensureWyLazyInit();

    // 这一页有输入框，而状态推送会重画整页：记住当前聚焦输入框与光标，插完 HTML 再恢复。
    var focused = document.activeElement;
    var focusId = focused && focused.id;
    var caret = 0;
    if (focusId === "mQuery" || focusId === "mPlUrl" || focusId === "mPlRename") {
      try { caret = focused.selectionStart || 0; } catch (error) { caret = 0; }
    }

    var html = musicSubTabsHtml("music") + '<div class="music">';
    var maCfg = PW.musicAccountCfg ? PW.musicAccountCfg() : { enabled: false, wy: {}, tx: {} };
    var maOn = !!maCfg.enabled;
    if (!maOn && (ui.musicDiscoverTab === "wy" || ui.musicDiscoverTab === "tx")) ui.musicDiscoverTab = "charts";

    // 1. 顶部搜索与平台条
    html += '<div class="mq-top">';
    var capHtml = maOn && PW.musicAccountCapsuleHtml ? PW.musicAccountCapsuleHtml() : "";
    if (ui.musicPlatforms.length > 1 || capHtml) {
      html += '<div class="mq-top-head">';
      if (ui.musicPlatforms.length > 1) {
        html += '<div class="mq-src">' +
          '<button class="chipf' + (ui.musicSource === "all" ? " active" : "") +
          '" data-music-source="all">全平台</button>' +
          ui.musicPlatforms.map(function (platform) {
            return '<button class="chipf' + (platform.source === ui.musicSource ? " active" : "") +
              '" data-music-source="' + esc(platform.source) + '">' + esc(platform.label) + "</button>";
          }).join("") + "</div>";
      }
      if (capHtml) html += capHtml;
      html += "</div>";
    }
    html += '<div class="mq">' +
      '<label class="search wide"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>' +
      '<input id="mQuery" type="search" placeholder="搜歌名或歌手，回车搜索…" autocomplete="off" value="' + esc(ui.musicQuery) + '"></label>' +
      '<button class="btn primary" id="mSearchBtn"' + (ui.musicSearching ? " disabled" : "") + ">" +
      (ui.musicSearching ? "搜索中…" : "搜索") + "</button>" +
      '<button class="btn ghost" id="mOpenLocal" title="选择本机音频文件播放（自动加载同目录同名 .yrc / .lrc 歌词）">本地音频…</button>' +
      '<span class="mq-note">' + esc(ui.musicNote || (music.core
        ? "搜" + platformLabel(ui.musicSource) + " · 音源脚本取址"
        : "边车未运行：搜索与播放需启动 node")) + "</span>" +
      "</div></div>";

    // 2. 单张可切换发现条（排行榜 / 我的歌单 / 导入歌单）
    var mine = ui.charts.filter(function (chart) { return chart.source === ui.musicSource; });
    var discoverBody = "";
    if (ui.musicDiscoverTab === "charts") {
      discoverBody = mine.length
        ? '<div class="charts">' +
            mine.map(function (chart) {
              return '<button class="chipf' + (ui.chartBusy === chart.id ? " active" : "") +
                '" data-chart="' + esc(chart.id) + '" data-chart-source="' + esc(chart.source) +
                '" title="用「' + esc(chart.name) + '」换掉当前队列">' + esc(chart.name) + "</button>";
            }).join("") +
            (ui.chartNote ? '<span class="mq-note">' + esc(ui.chartNote) + "</span>" : "") +
          "</div>"
        : '<div class="discover-empty">' + esc(ui.chartNote || "当前平台暂未提供榜单，或可切到上方其他平台。") + "</div>";
    } else if (ui.musicDiscoverTab === "playlists") {
      discoverBody = ui.savedPlaylists.length
        ? '<div class="pl-chips">' +
            ui.savedPlaylists.map(function (row) {
              var on = ui.openPlaylist && ui.openPlaylist.id === row.id;
              if (ui.renamingId === row.id) {
                return '<span class="pl-chip renaming">' +
                  '<input class="pl-rename" id="mPlRename" type="text" maxlength="80" spellcheck="false"' +
                    ' value="' + esc(ui.renamingText) + '" placeholder="歌单名字">' +
                  '<button class="pl-del ok" data-sp-rename-ok="1" title="确定">✓</button>' +
                  '<button class="pl-del" data-sp-rename-cancel="1" title="算了">×</button>' +
                  "</span>";
              }
              return '<span class="pl-chip' + (on ? " on" : "") + '">' +
                '<button class="pl-name" data-sp-open="' + esc(row.id) + '" title="' + esc(row.name) + '">' +
                  esc(row.name) + '<em class="n">' + (row.count || 0) + "</em></button>" +
                '<button class="pl-del" data-sp-edit="' + esc(row.id) + '" title="改名">✎</button>' +
                '<button class="pl-del" data-sp-del="' + esc(row.id) + '" title="从列表里去掉（不动文件）">×</button>' +
                "</span>";
            }).join("") +
          "</div>"
        : '<div class="discover-empty">还没有保存的歌单，切到「导入歌单」粘链接或导入 .lxmc。</div>';
    } else if (ui.musicDiscoverTab === "wy" && maOn) {
      if (maCfg.wy && maCfg.wy.loggedIn && !ui.wy.playlistsAsked && !ui.wy.playlistsBusy && S.music.core) {
        ui.wy.playlistsAsked = true;
        ui.wy.playlistsBusy = true;
        send({ cmd: "musicAccount", platform: "wy", action: "playlists" });
      }
      discoverBody = PW.renderWyLibraryDiscoverHtml ? PW.renderWyLibraryDiscoverHtml() : "";
    } else if (ui.musicDiscoverTab === "tx" && maOn) {
      if (maCfg.tx && maCfg.tx.loggedIn && !ui.tx.playlistsAsked && !ui.tx.playlistsBusy && S.music.core) {
        ui.tx.playlistsAsked = true;
        ui.tx.playlistsBusy = true;
        send({ cmd: "musicAccount", platform: "tx", action: "playlists" });
      }
      discoverBody = PW.renderTxLibraryDiscoverHtml ? PW.renderTxLibraryDiscoverHtml() : "";
    } else {
      discoverBody = '<div class="pl-bar">' +
        '<label class="pl-input"><svg viewBox="0 0 24 24"><path d="M10 13a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1.3 1.3"/>' +
          '<path d="M14 11a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1.3-1.3"/></svg>' +
          '<input id="mPlUrl" type="text" spellcheck="false" autocomplete="off" value="' + esc(ui.playlistUrl) +
            '" placeholder="粘网易云 / QQ / 酷狗歌单链接…"></label>' +
        '<button class="btn" id="mPlGo"' + (ui.playlistBusy ? " disabled" : "") + ">" +
          (ui.playlistBusy ? "解析中…" : "解析歌单") + "</button>" +
        '<button class="btn ghost" id="mPlImport">导入 .lxmc…</button>' +
        (ui.playlistNote ? '<span class="pl-note">' + esc(ui.playlistNote) + "</span>" : "") +
        "</div>";
    }

    html += '<section class="discover-strip">' +
      '<div class="discover-tabs">' +
        '<button class="chipf' + (ui.musicDiscoverTab === "charts" ? " active" : "") + '" data-music-discover="charts">排行榜' +
          (mine.length ? " " + mine.length : "") + "</button>" +
        '<button class="chipf' + (ui.musicDiscoverTab === "playlists" ? " active" : "") + '" data-music-discover="playlists">我的歌单' +
          (ui.savedPlaylists.length ? " " + ui.savedPlaylists.length : "") + "</button>" +
        '<button class="chipf' + (ui.musicDiscoverTab === "import" ? " active" : "") + '" data-music-discover="import">导入歌单</button>' +
        (maOn ? '<button class="chipf' + (ui.musicDiscoverTab === "wy" ? " active" : "") + '" data-music-discover="wy">网易云曲库</button>' : "") +
        (maOn ? '<button class="chipf' + (ui.musicDiscoverTab === "tx" ? " active" : "") + '" data-music-discover="tx">QQ 曲库</button>' : "") +
        (ui.chartNote && ui.musicDiscoverTab !== "charts" ? '<span class="mq-note">' + esc(ui.chartNote) + "</span>" : "") +
      "</div>" +
      '<div class="discover-body">' + discoverBody + "</div>" +
      "</section>";

    // 3. 7:5 主列表 + 右侧歌词情绪控制卡
    var cloudPlat = (maOn && !ui.openPlaylist)
      ? (ui.tx.activeKind ? "tx" : (ui.wy.activeKind ? "wy" : ""))
      : "";
    var cloudSt = cloudPlat ? ui[cloudPlat] : null;
    var activeTab = ui.musicListTab;
    if (!activeTab) {
      if (ui.openPlaylist || cloudPlat || ui.musicResults.length) activeTab = "results";
      else if (music.queue.length) activeTab = "queue";
      else if (ui.favorites.length) activeTab = "favs";
      else activeTab = "results";
    }

    var resultRows = ui.openPlaylist ? (ui.openPlaylist.tracks || [])
      : (cloudSt ? (cloudSt.tracks || []) : ui.musicResults);
    var resultList = ui.openPlaylist ? "playlist" : (cloudPlat || "results");
    var resultTitle = "搜索结果";
    if (ui.openPlaylist) {
      resultTitle = ui.openPlaylist.name || "歌单";
    } else if (cloudSt) {
      if (cloudSt.activeKind === "daily") {
        resultTitle = (cloudPlat === "tx" ? "QQ 每日推荐" : "网易云每日推荐");
      } else {
        var cMeta = cloudSt.activePlaylistMeta;
        var cName = (cMeta && cMeta.name) || (cloudPlat === "tx" ? "QQ 音乐歌单" : "网易云歌单");
        resultTitle = (cMeta && cMeta.totalCount > resultRows.length)
          ? (cName + "（前" + resultRows.length + "/共" + cMeta.totalCount + "首）")
          : cName;
      }
    }
    var resultEmpty = ui.openPlaylist ? "这个歌单里没有歌"
      : (cloudPlat ? ("这个" + (cloudPlat === "tx" ? "QQ 音乐" : "网易云") + "列表里暂无可播放曲目")
        : "还没有结果。搜「海阔天空」试试，或点上方排行榜 / 歌单。");

    var listHtml = "";
    if (activeTab === "queue") {
      listHtml = '<div class="mlist" id="mQueue">' +
        (music.queue.length
          ? music.queue.map(function (row, i) { return musicRow(row, i, "queue"); }).join("")
          : '<div class="mempty">放一首歌（或点一个排行榜），这份列表就变成顺序播放的队列。</div>') +
        "</div>";
    } else if (activeTab === "favs") {
      listHtml = '<div class="mlist" id="mFavs">' +
        (ui.favorites.length
          ? ui.favorites.map(function (row, i) { return musicRow(row, i, "favs"); }).join("")
          : '<div class="mempty">点行尾那颗心，歌就存这儿；存在边车的 sqlite 里，下次启动还在。</div>') +
        "</div>";
    } else {
      listHtml = '<div class="mlist" id="mResults">' +
        (resultRows.length
          ? resultRows.map(function (row, i) { return musicRow(row, i, resultList); }).join("")
          : '<div class="mempty">' + esc(resultEmpty) + "</div>") +
        "</div>";
    }

    var ai = PW.llmAi();
    var aiState = ai.busy ? "生成中…"
      : (!PW.llmKeyReady(ai) ? "未填密钥" : (/失败|错误|超时/.test(ai.status || "") ? ai.status : ""));
    var tagsHtml = PW.heroTags(track);

    html += '<div class="music-grid">' +
      '<section class="music-main-pane">' +
        '<div class="mlist-tabs">' +
          '<button class="chipf' + (activeTab === "results" ? " active" : "") + '" data-music-tab="results">' +
            esc(resultTitle) + (resultRows.length ? " " + resultRows.length : "") + "</button>" +
          '<button class="chipf' + (activeTab === "queue" ? " active" : "") + '" data-music-tab="queue">' +
            "播放队列" + (music.queue.length ? " " + music.queue.length : "") + "</button>" +
          '<button class="chipf' + (activeTab === "favs" ? " active" : "") + '" data-music-tab="favs">' +
            "我的喜欢" + (ui.favorites.length ? " " + ui.favorites.length : "") + "</button>" +
          (ui.openPlaylist ? '<button class="mcol-x" data-pl-close="1" title="收起这个歌单">收起歌单</button>' : "") +
          (!ui.openPlaylist && cloudPlat ? '<button class="mcol-x" data-ma-action="closeList" title="回到搜索结果">收起曲库</button>' : "") +
          (activeTab === "queue" && music.queueLabel ? '<span class="mq-note">来自 ' + esc(music.queueLabel) + "</span>" : "") +
        "</div>" +
        listHtml +
      "</section>" +
      '<aside class="music-side-card">' +
        '<div class="ms-head">' +
          '<div class="ms-track">' +
            '<div class="now-title" data-view="player" title="打开正在播放（歌词）">' +
              esc(track ? (track.name || track.id) : "还没在放歌") + "</div>" +
          "</div>" +
          '<button class="btn ghost tiny" data-view="player" title="打开完整歌词与导出">完整歌词 ›</button>' +
        "</div>" +
        (tagsHtml ? '<div class="now-tags">' + tagsHtml + "</div>" : "") +
        (music.resolving ? '<div class="mq-note">' + esc(music.resolveStatus || "正在解析播放地址…") + "</div>" : "") +
        musicMoodSnippetHtml() +
        '<div class="lyric-bar">' +
          '<div class="lb-group" title="放歌时歌词会叠在壁纸底部，跟着时间走；关掉就不画">' +
            '<span class="lb-title">桌面歌词</span>' +
            switchHtml("setLyricsDesktop", S.settings.lyrics) +
          "</div>" +
          '<span class="lb-sep"></span>' +
          '<div class="lb-group" title="歌词悬浮在所有窗口之上；面板在前台时不显示，切到别的窗口才看得到">' +
            '<span class="lb-title">歌词置顶</span>' +
            switchHtml("setLyricTopmost", S.settings.lyricTopmost) +
          "</div>" +
        "</div>" +
        PW.lyricOwnBar() +
        musicLyricPreviewHtml(track) +
      "</aside>" +
      "</div>";

    html += "</div>";
    $("content").innerHTML = html;

    var input = $("mQuery");
    if (input) {
      input.oninput = function () { ui.musicQuery = input.value; };
      input.onkeydown = function (event) { if (event.key === "Enter") doSearch(); };
    }

    var plInput = $("mPlUrl");
    if (plInput) {
      plInput.oninput = function () { ui.playlistUrl = plInput.value; };
      plInput.onkeydown = function (event) { if (event.key === "Enter") resolvePlaylist(); };
    }
    var plGo = $("mPlGo");
    if (plGo) plGo.onclick = resolvePlaylist;
    var plImport = $("mPlImport");
    if (plImport) {
      plImport.onclick = function () {
        ui.playlistNote = "选一个 .lxmc 文件…";
        renderMusic();
        send({ cmd: "music", action: "playlistImport" });
        log("ui: playlist import");
      };
    }

    var renameBox = $("mPlRename");
    if (renameBox) {
      renameBox.oninput = function () { ui.renamingText = renameBox.value; };
      renameBox.onkeydown = function (event) {
        if (event.key === "Enter") { event.preventDefault(); confirmRename(); }
        else if (event.key === "Escape") { event.stopPropagation(); ui.renamingId = null; renderMusic(); }
      };
    }

    if (focusId === "mPlRename" && renameBox) {
      renameBox.focus();
      try { renameBox.setSelectionRange(caret, caret); } catch (error) { }
    } else if (renameBox && !focusId) {
      renameBox.focus();
      try { renameBox.select(); } catch (error) { }
    } else if (focusId === "mPlUrl" && plInput) {
      plInput.focus();
      try { plInput.setSelectionRange(caret, caret); } catch (error) { }
    } else if (focusId === "mQuery" && input) {
      input.focus();
      try { input.setSelectionRange(caret, caret); } catch (error) { }
    }
    var go = $("mSearchBtn");
    if (go) go.onclick = doSearch;
    var openLocal = $("mOpenLocal");
    if (openLocal) openLocal.onclick = function () { send({ cmd: "music", action: "openLocal" }); };
    var lyricsSwitch = $("setLyricsDesktop");
    if (lyricsSwitch) {
      lyricsSwitch.onchange = function () {
        S.settings.lyrics = lyricsSwitch.checked;
        send({ cmd: "setting", key: "lyrics", value: lyricsSwitch.checked });
        renderMiniPlayer();
      };
    }
    var lyricTopmost = $("setLyricTopmost");
    if (lyricTopmost) {
      lyricTopmost.onchange = function () {
        S.settings.lyricTopmost = lyricTopmost.checked;
        send({ cmd: "setting", key: "lyricTopmost", value: lyricTopmost.checked });
        renderMiniPlayer();
      };
    }
  }

  function doSearch() {
    var text = (ui.musicQuery || "").trim();
    if (!text || ui.musicSearching) return;
    ui.musicSearching = true;
    ui.musicNote = "搜索中…";
    ui.openPlaylist = null;          // 搜了就看搜索结果，歌单还留在「我的歌单」里
    if (PW.clearWyList) PW.clearWyList();
    ui.musicListTab = "results";
    renderMusic();
    log("ui: music search " + text + " via " + ui.musicSource);
    send({ cmd: "music", action: "search", query: text, source: ui.musicSource, limit: 20 });
  }

  function resolvePlaylist() {
    var link = (ui.playlistUrl || "").trim();
    if (!link || ui.playlistBusy) return;
    ui.playlistBusy = true;
    ui.playlistNote = "正在解析…（平台接口有点慢，最多等一会儿）";
    renderMusic();
    log("ui: playlist resolve " + link);
    send({ cmd: "music", action: "playlistUrl", url: link });
  }

  /** 排行榜：整份换队列这件事由内核做，页面只等 musicChart 回来再去播放页。 */
  function resolveChart(source, id, name) {
    if (!id) return;
    ui.chartBusy = id;
    ui.chartNote = "正在取「" + (name || id) + "」…";
    renderMusic();
    log("ui: chart " + source + ":" + id + " " + (name || ""));
    send({ cmd: "music", action: "chart", source: source, id: id, name: name || "" });
  }

  /** 歌单改名：只改名字，id 不动（歌单里的歌、正在放的那份都还是它）。 */
  function confirmRename() {
    var id = ui.renamingId;
    if (!id) return;
    var name = (ui.renamingText || "").trim();
    if (!name) { toast("歌单名不能是空的", "warn"); return; }
    ui.savedPlaylists = ui.savedPlaylists.map(function (row) {
      if (row.id !== id) return row;
      return { id: row.id, name: name, source: row.source, count: row.count };
    });
    if (ui.openPlaylist && ui.openPlaylist.id === id) ui.openPlaylist.name = name;
    ui.renamingId = null;
    ui.renamingText = "";
    renderMusic();
    send({ cmd: "music", action: "playlistRename", id: id, name: name });
    log("ui: playlist rename " + id + " -> " + name);
  }

  /** 点一行时告诉内核「这份列表叫什么」：队列标题和「按 X 播放」都靠它。 */
  function listLabel(listName) {
    if (listName === "queue") return S.music.queueLabel || "队列";
    if (listName === "favs") return "我的喜欢";
    if (listName === "playlist") return (ui.openPlaylist && ui.openPlaylist.name) || "歌单";
    if (listName === "wy") return ui.wy.activeKind === "daily" ? "网易云每日推荐" : ((ui.wy.activePlaylistMeta && ui.wy.activePlaylistMeta.name) || "网易云歌单");
    return "搜索结果";
  }

  function applyMusicState(message) {
    var previous = trackKey(S.music.track);
    var previousIndex = S.music.index;
    S.music = {
      playing: !!message.playing,
      paused: !!message.paused,
      open: !!message.open,
      positionMs: message.positionMs || 0,
      durationMs: message.durationMs || 0,
      volume: typeof message.volume === "number" ? message.volume : S.music.volume,
      track: message.track || null,
      queue: message.queue || [],
      index: typeof message.index === "number" ? message.index : -1,
      core: !!message.core,
      queueLabel: message.queueLabel || "",
      resolving: !!message.resolving,
      resolveStatus: message.resolveStatus || "",
      speed: (typeof message.speed === "number" && isFinite(message.speed) && message.speed > 0) ? message.speed : 1
    };
    // 权威快照（换歌/暂停/seek 确认）：基准立即吸附（§5.4）。唯一例外：seek 刚发出、
    // 内核 Seek 后立刻回的快照可能还带旧位置（播放器 seek 未落地）——同歌且离目标远就
    // 保持吸附在目标，等靠近目标的权威消息；换歌无条件清保护，新歌基准说了算。
    var sameTrack = trackKey(S.music.track) === previous && S.music.index === previousIndex;
    if (!(ui.seekHold && sameTrack && PW.nowMs() < ui.seekHold.until
        && Math.abs(S.music.positionMs - ui.seekHold.target) > 1500)) {
      ui.seekHold = null;
      PW.setTickBase(S.music.positionMs, S.music.playing);
    }
    if (trackKey(S.music.track) !== previous) {
      ui.musicDragging = false;
      log("ui: music track " + trackKey(S.music.track) + " " + (S.music.track ? S.music.track.name : ""));
    }
    if (S.music.core && !ui.musicPlatforms.length && !ui.platformsAsked) askPlatforms();
    if (!S.music.core) { ui.listsAsked = false; ui.chartsAsked = false; }   // 边车还没起来：下一次状态推送再问一遍
    if (S.music.core && !ui.listsAsked) askLists();
    applyMoodAccent();
    if (ui.view === "music") renderMusic();
    else if (ui.view === "player") {
      // 换歌或换了序号要整块重画（封面、标题、「第几首」、心），其余只挪进度条。
      if (trackKey(S.music.track) !== previous || S.music.index !== previousIndex) PW.renderPlayer();
      else { PW.updateProgress(); PW.updateLyrics(); }
    } else {
      PW.updateProgress();
      if (ui.view === "settings" || ui.view === "ai") PW.renderContent();   // settings & ai workbench reflect active track
    }
    if (ui.view !== "player") {
      if (trackKey(S.music.track) !== previous || S.music.index !== previousIndex || !$("mBar")) renderMiniPlayer();
      else PW.updateProgress();
    }
  }

  function applyMusicTick(tick) {
    var pos = tick.positionMs || 0;
    if (ui.seekHold && PW.nowMs() < ui.seekHold.until && Math.abs(pos - ui.seekHold.target) > 1500) {
      // seek 之后还在途的旧位置 tick：不重定基准、不摆位置（§5.4 不回跳）。
      if (tick.durationMs) S.music.durationMs = tick.durationMs;
      return;
    }
    ui.seekHold = null;
    var wasPlaying = !!S.music.playing;
    S.music.positionMs = pos;
    if (tick.durationMs) S.music.durationMs = tick.durationMs;
    S.music.playing = !!tick.playing;
    S.music.speed = (typeof tick.speed === "number" && isFinite(tick.speed) && tick.speed > 0) ? tick.speed : 1;
    if (S.music.playing !== wasPlaying) applyMoodAccent();
    PW.setTickBase(pos, S.music.playing);   // tick 只给基准，位置交给 rAF 插值（§5.1）
    if (!motionAllowed()) {
      // M34 动效暂停：不跑连续插值，tick 到就画一次（位置是必要信息，4Hz 离散更新）。
      if (!ui.musicDragging) PW.paintPosition(PW.interpPos());
      PW.updateLyrics();
    } else {
      PW.ensureProgressLoop();
    }
  }

  function applyMusicSearch(message) {
    ui.musicSearching = false;
    ui.musicResults = message.tracks || [];
    var where = platformLabel(message.source || ui.musicSource);
    ui.musicNote = message.error
      ? "搜索失败：" + message.error
      : (ui.musicResults.length ? where + " · 找到 " + ui.musicResults.length + " 首" : where + " · 没有找到这首歌");
    log("ui: music search -> " + ui.musicResults.length + " track(s)"
      + (message.error ? " error=" + message.error : ""));
    if (ui.view === "music") renderMusic();
  }

  /** The sidecar's platform list: [{source,label}], filled in once per page. */
  function applyMusicPlatforms(message) {
    var list = message.platforms || [];
    if (message.error) log("ui: platform list failed: " + message.error);
    if (!list.length) { ui.platformsAsked = false; return; }   // core not up yet: try again later
    ui.musicPlatforms = list;
    var known = list.some(function (platform) { return platform.source === ui.musicSource; });
    if (!known && ui.musicSource !== "all") ui.musicSource = list[0].source;
    log("ui: platforms " + list.map(function (platform) { return platform.source; }).join(","));
    if (ui.view === "music") renderMusic();
  }

  /** 歌单解析/导入回来了：成功就摊在左栏，失败只留一行原因。 */
  function applyMusicPlaylist(message) {
    ui.playlistBusy = false;
    if (message.error) {
      ui.playlistNote = message.error;
      log("ui: playlist failed: " + message.error);
      toast(message.error, "warn");
    } else if (message.playlist) {
      ui.openPlaylist = message.playlist;
      ui.musicListTab = "results";
      var count = (ui.openPlaylist.tracks || []).length;
      ui.playlistNote = "「" + (ui.openPlaylist.name || "歌单") + "」" + count + " 首";
      ui.playlistUrl = "";
      log("ui: playlist " + ui.openPlaylist.id + " -> " + count + " track(s)");
    }
    if (ui.view === "music") renderMusic();
  }

  function applyMusicPlaylists(message) {
    ui.savedPlaylists = message.playlists || [];
    if (ui.openPlaylist && !ui.savedPlaylists.some(function (row) { return row.id === ui.openPlaylist.id; }))
      ui.openPlaylist = null;        // 被删掉的那个正好摊开着
    log("ui: saved playlists " + ui.savedPlaylists.length);
    if (ui.view === "music") renderMusic();
  }

  function applyMusicFavorites(message) {
    ui.favorites = message.tracks || [];
    log("ui: favorites " + ui.favorites.length);
    if (ui.view === "music") { renderMusic(); paintPlayerHeart(); }
    else paintPlayerHeart();
  }

  /** 播放页那颗心：收藏状态一变就地改，不整页重画（不然歌词会滚回去）。 */
  function paintPlayerHeart() {
    var heart = document.querySelector("[data-fav-now]");
    if (!heart) return;
    var on = !!S.music.track && isFavorite(S.music.track);
    heart.classList.toggle("on", on);
    heart.title = on ? "从「我的喜欢」里去掉" : "加进「我的喜欢」";
  }

  function applyMusicCharts(message) {
    ui.charts = message.charts || [];
    // 空的只说明边车还没起来：下次进音乐页再问一遍，不然这一排按钮永远不出现。
    ui.chartsAsked = ui.charts.length > 0;
    log("ui: charts " + ui.charts.length);
    if (ui.view === "music") renderMusic();
  }

  /** 榜单到手：内核已经把队列换成这份榜单并从第一首放起来了，页面直接去播放页。 */
  function applyMusicChart(message) {
    ui.chartBusy = null;
    var chart = message.chart || {};
    if (message.error) {
      // 取失败：内核那边已经弹过提示了，这儿只把「正在取…」换成原因。
      ui.chartNote = "没拿到歌：" + message.error;
      log("ui: chart failed: " + message.error);
      if (ui.view === "music") renderMusic();
      return;
    }
    ui.chartNote = "";
    log("ui: chart \"" + (chart.name || "") + "\" -> " + ((chart.tracks || []).length) + " track(s)");
    ui.view = "player";
    PW.renderAll();
  }

  function applyDownloadState(message) {
    var wasActive = !!ui.downloadState.active;
    var prevLast = ui.downloadState.lastPath || "";
    ui.downloadState = {
      active: !!message.active,
      trackKey: message.trackKey || "",
      name: message.name || "",
      quality: message.quality || ui.dlQuality,
      bytes: message.bytes || 0,
      total: message.total || 0,
      percent: typeof message.percent === "number" ? message.percent : -1,
      status: message.status || "",
      lastPath: message.lastPath || "",
      lastName: message.lastName || ""
    };
    if (ui.view !== "player") return;
    var statusEl = $("dlStatus");
    if (wasActive && ui.downloadState.active && statusEl && prevLast === ui.downloadState.lastPath) {
      statusEl.textContent = ui.downloadState.status || "下载中…";
      return;
    }
    PW.renderPlayer();
  }

  function applyLyricDoc(message) {
    ui.lyricSrcPick = null;
    ui.lyricDoc = message.doc || null;
    ui.lyricShown = -2;
    var count = (ui.lyricDoc && ui.lyricDoc.lines && ui.lyricDoc.lines.length) || 0;
    log("ui: lyric doc " + count + " line(s)");
    if (ui.view === "player") PW.renderPlayer();
    else if (ui.view === "music") renderMusic();
  }

  PW.applyDownloadState = applyDownloadState;
  PW.applyLyricDoc = applyLyricDoc;
  PW.applyMusicChart = applyMusicChart;
  PW.applyMusicCharts = applyMusicCharts;
  PW.applyMusicFavorites = applyMusicFavorites;
  PW.applyMusicPlatforms = applyMusicPlatforms;
  PW.applyMusicPlaylist = applyMusicPlaylist;
  PW.applyMusicPlaylists = applyMusicPlaylists;
  PW.applyMusicSearch = applyMusicSearch;
  PW.applyMusicState = applyMusicState;
  PW.applyMusicTick = applyMusicTick;
  PW.askLists = askLists;
  PW.askPlatforms = askPlatforms;
  PW.confirmRename = confirmRename;
  PW.currentIs = currentIs;
  PW.doSearch = doSearch;
  PW.heartIcon = heartIcon;
  PW.isFavorite = isFavorite;
  PW.listLabel = listLabel;
  PW.listOf = listOf;
  PW.musicDuration = musicDuration;
  PW.musicLyricPreviewHtml = musicLyricPreviewHtml;
  PW.musicMoodSnippetHtml = musicMoodSnippetHtml;
  PW.musicRow = musicRow;
  PW.paintPlayerHeart = paintPlayerHeart;
  PW.platformLabel = platformLabel;
  PW.renderMiniPlayer = renderMiniPlayer;
  PW.renderMusic = renderMusic;
  PW.resolveChart = resolveChart;
  PW.resolvePlaylist = resolvePlaylist;
  PW.timeText = timeText;
  PW.toggleIcon = toggleIcon;
  PW.trackKey = trackKey;
})();
