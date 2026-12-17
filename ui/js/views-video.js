/* Loom（织境）控制面板模块：views-video（§3.5 V1 发现/聚合搜索/详情选集/换源/收藏历史/源管理） */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var S = PW.S, ui = PW.ui, send = PW.send, $ = PW.$, esc = PW.esc, toast = PW.toast;

  function vs() {
    return ui.video;
  }

  function ensureVideoInit() {
    var st = vs();
    if (S.settings && S.settings.videoEnabled === false) return;
    if (!S.core || !S.core.ready) {
      send({ cmd: "video", action: "getCoreInfo" });
      return;
    }
    if (st.initialized) return;
    st.initialized = true;
    send({ cmd: "video", action: "listScreens" });
    loadVideoSourcesAndLists(true);
  }

  function loadVideoSourcesAndLists(autoExplore) {
    var st = vs();
    PW.videoApi("/v1/video/sources").then(function (res) {
      if (res && res.ok) {
        st.sources = res.sources || [];
        st.subscriptions = res.subscriptions || [];
        if (!st.exploreSourceId && st.sources.length) {
          var firstEnabled = st.sources.find(function (s) { return s.enabled; }) || st.sources[0];
          st.exploreSourceId = firstEnabled ? firstEnabled.id : "";
        }
        if (autoExplore && st.exploreSourceId && !st.exploreItems.length) {
          fetchExplore(st.exploreSourceId, "", 1);
        } else if (ui.view === "video" || (ui.view === "ai" && ui.aiSubTab === "video-source" && PW.renderAiWorkbench)) {
          if (ui.view === "ai" && PW.renderAiWorkbench) PW.renderAiWorkbench();
          else renderVideo();
        }
      }
    });
    PW.videoApi("/v1/video/history").then(function (res) {
      if (res && res.ok) st.history = res.history || [];
    });
    PW.videoApi("/v1/video/favorites").then(function (res) {
      if (res && res.ok) st.favorites = res.favorites || [];
    });
  }

  function fetchExplore(sourceId, categoryId, page) {
    var st = vs();
    if (!sourceId) return;
    st.exploreSourceId = sourceId;
    st.exploreCategoryId = categoryId || "";
    st.explorePage = Math.max(1, Number(page) || 1);
    st.exploreLoading = true;
    st.exploreError = "";
    st.exploreBlockedHost = "";
    st.exploreCfChallenge = false;
    if (ui.view === "video") renderVideo();

    var q = "/v1/video/explore?sourceId=" + encodeURIComponent(sourceId)
      + "&categoryId=" + encodeURIComponent(st.exploreCategoryId)
      + "&page=" + st.explorePage;
    PW.videoApi(q).then(function (res) {
      st.exploreLoading = false;
      if (res && res.ok) {
        st.exploreCategories = res.categories || [];
        st.exploreCategoryId = res.categoryId || st.exploreCategoryId;
        st.exploreItems = res.items || [];
        st.exploreCfChallenge = false;
      } else {
        st.exploreItems = [];
        st.exploreError = (res && res.error) || "发现页加载失败";
        st.exploreBlockedHost = (res && res.blockedHost) || "";
        st.exploreCfChallenge = !!(res && res.cfChallenge);
      }
      if (ui.view === "video") renderVideo();
    });
  }

  function runVideoSearch(query) {
    var st = vs();
    var q = String(query || st.searchQuery || "").trim();
    if (!q) { toast("先输入想搜的影视名称", "warn"); return; }
    st.searchQuery = q; st.subTab = "search"; st.searchResults = []; st.searchStatus = [];
    var enabled = (st.sources || []).filter(function (s) { return s.enabled && s.search && s.search.url; });
    if (st.searchSourceId) enabled = enabled.filter(function (s) { return s.id === st.searchSourceId; });
    var seq = (st.searchSeq || 0) + 1;
    st.searchSeq = seq; st.searchLoading = true; st.searchDone = 0; st.searchTotal = Math.max(1, enabled.length);
    if (ui.view === "video") renderVideo();

    if (enabled.length <= 1) {
      var singleUrl = "/v1/video/search?q=" + encodeURIComponent(q) + "&page=1&timeoutMs=8000"
        + (enabled.length === 1 ? ("&sourceIds=" + encodeURIComponent(enabled[0].id)) : "");
      PW.videoApi(singleUrl).then(function (res) {
        if (st.searchSeq !== seq) return;
        st.searchLoading = false; st.searchDone = 1;
        if (res && res.ok) { st.searchResults = res.results || []; st.searchStatus = res.sourceStatus || []; }
        else toast((res && res.error) || "搜索失败", "warn");
        if (ui.view === "video") renderVideo();
      });
      return;
    }

    var cursor = 0;
    function runWorker() {
      if (st.searchSeq !== seq || cursor >= enabled.length) return Promise.resolve();
      var src = enabled[cursor++];
      return PW.videoApi("/v1/video/search?q=" + encodeURIComponent(q) + "&page=1&timeoutMs=8000&sourceIds=" + encodeURIComponent(src.id)).then(function (res) {
        if (st.searchSeq !== seq) return;
        if (res && res.ok) {
          if (Array.isArray(res.results)) st.searchResults = st.searchResults.concat(res.results);
          if (Array.isArray(res.sourceStatus)) st.searchStatus = st.searchStatus.concat(res.sourceStatus);
        } else {
          st.searchStatus.push({ sourceId: src.id, sourceName: src.name, ok: false, error: (res && res.error) || "请求失败", cfChallenge: !!(res && res.cfChallenge), blockedHost: (res && res.blockedHost) || "" });
        }
        st.searchDone = (st.searchDone || 0) + 1;
        if (st.searchDone >= st.searchTotal) st.searchLoading = false;
        if (ui.view === "video") renderVideo();
        return runWorker();
      });
    }
    for (var i = 0; i < Math.min(4, enabled.length); i++) runWorker();
  }

  function openVideoDetail(sourceId, detailId, resumeOpts) {
    var st = vs();
    if (!sourceId || !detailId) return;
    st.subTab = "detail";
    st.detail = { sourceId: sourceId, detailId: detailId, name: "加载中…", lines: [], episodes: [], loading: true };
    if (ui.view === "video") renderVideo();

    var q = "/v1/video/detail?sourceId=" + encodeURIComponent(sourceId) + "&detailId=" + encodeURIComponent(detailId);
    PW.videoApi(q).then(function (res) {
      if (!res || !res.ok) {
        st.detail = {
          sourceId: sourceId,
          detailId: detailId,
          name: "详情加载失败",
          intro: (res && res.error) || "",
          blockedHost: (res && res.blockedHost) || "",
          cfChallenge: !!(res && res.cfChallenge),
          lines: [],
          episodes: [],
        };
        if (ui.view === "video") renderVideo();
        return;
      }
      st.detail = res;
      var lineIdx = 0;
      var epIdx = 0;
      var seekSec = 0;
      if (resumeOpts && resumeOpts.epIndex !== undefined) {
        lineIdx = Number(resumeOpts.lineIndex) || 0;
        epIdx = Number(resumeOpts.epIndex) || 0;
        seekSec = Number(resumeOpts.seekToSec) || 0;
      } else if (res.history) {
        lineIdx = Number(res.history.lineIndex) || 0;
        epIdx = Number(res.history.epIndex) || 0;
        seekSec = Number(res.history.positionSec) || 0;
      }
      var groups = res.episodes || [];
      if (lineIdx >= groups.length) lineIdx = 0;
      var eps = groups[lineIdx] || [];
      if (epIdx >= eps.length) epIdx = 0;
      st.lineIndex = lineIdx;
      st.epIndex = epIdx;
      if (PW.videoApplySkipMeta) PW.videoApplySkipMeta(res.skip || null);
      if (PW.videoLoadSourceSubtitles) PW.videoLoadSourceSubtitles(res.subtitles || []);
      if (eps.length) {
        PW.videoPlayEpisode(epIdx, { lineIndex: lineIdx, seekToSec: seekSec });
      } else if (ui.view === "video") {
        renderVideo();
      }
    });
  }

  function subTabsHtml() {
    var st = vs();
    var tabs = [
      ["discover", "发现"],
      ["search", "聚合搜索"],
    ];
    if (st.detail) tabs.push(["detail", "正在看"]);
    tabs.push(["favorites", "追剧收藏"]);
    tabs.push(["history", "观看历史"]);
    tabs.push(["sources", "影视源 (" + st.sources.length + ")"]);

    return '<div class="sub-tabs" role="tablist" aria-label="影视分区">' +
      tabs.map(function (t) {
        return '<button class="sub-tab' + (st.subTab === t[0] ? " active" : "") + '" data-video-tab="' + t[0] + '">' + esc(t[1]) + "</button>";
      }).join("") +
    "</div>";
  }

  function cardsGridHtml(items, mode) {
    if (!items || !items.length) return "";
    return '<div class="vid-grid">' + items.map(function (item) {
      var title = item.name || item.detailId || "未命名";
      var initial = title.charAt(0).toUpperCase();
      var poster = item.cover
        ? '<img src="' + esc(item.cover) + '" alt="" loading="lazy">'
        : '<div class="vid-poster-ph">' + esc(initial) + "</div>";
      var subText = mode === "history"
        ? ((item.epName || ("第" + ((item.epIndex || 0) + 1) + "集")) + " · " + PW.formatVideoSec(item.positionSec))
        : (item.sourceName || item.sourceId || "");
      return '<button class="vid-card" data-video-open="' + esc(item.detailId) + '" data-video-source="' + esc(item.sourceId) + '"' +
        (mode === "history"
          ? ' data-video-line="' + (item.lineIndex || 0) + '" data-video-ep="' + (item.epIndex || 0) + '" data-video-pos="' + (item.positionSec || 0) + '"'
          : "") + ">" +
        '<div class="vid-poster">' +
          poster +
          (item.remark ? '<span class="vid-remark">' + esc(item.remark) + "</span>" : "") +
          (item.sourceId ? '<span class="vid-src-badge">' + esc(item.sourceName || item.sourceId) + "</span>" : "") +
        "</div>" +
        '<div class="vid-card-body">' +
          '<div class="vid-card-title" title="' + esc(title) + '">' + esc(title) + "</div>" +
          '<div class="vid-card-sub">' + esc(subText) + "</div>" +
        "</div>" +
      "</button>";
    }).join("") + "</div>";
  }

  function discoverHtml() {
    var st = vs();
    var enabledSources = st.sources.filter(function (s) { return s.enabled; });
    if (!enabledSources.length) {
      return '<div class="empty-state"><h3>还没有启用的影视源</h3>' +
        "<p>软件不内置任何第三方影视源。你可以导入本地 Loom 影视源 JSON、添加订阅链接，或加载 example.com 示例模板查看格式。</p>" +
        '<div class="vid-ctrl-group" style="justify-content:center;margin-top:10px;">' +
          '<button class="btn primary" data-video-tab="sources">去管理 / 导入影视源</button>' +
        "</div></div>";
    }

    var srcSelect = '<select class="vid-select" id="vidExploreSource">' +
      enabledSources.map(function (s) {
        return '<option value="' + esc(s.id) + '"' + (st.exploreSourceId === s.id ? " selected" : "") + ">" + esc(s.name) + "</option>";
      }).join("") + "</select>";

    var catChips = st.exploreCategories.length
      ? '<div class="vid-chips">' + st.exploreCategories.map(function (c) {
        return '<button class="vid-chip' + (String(st.exploreCategoryId) === String(c.id) ? " active" : "") +
          '" data-video-cat="' + esc(c.id) + '">' + esc(c.name) + "</button>";
      }).join("") + "</div>"
      : "";

    var body = "";
    if (st.exploreLoading) {
      body = '<div class="empty-state"><p>正在加载分类列表…</p></div>';
    } else if (st.exploreBlockedHost || st.exploreError) {
      body = '<div class="vid-blocked-banner"><span>' +
        (st.exploreBlockedHost ? "<b>白名单拦截：</b>" + esc(st.exploreBlockedHost) + " · " : "") +
        esc(st.exploreError) + "</span>" +
        (st.exploreCfChallenge ? '<button class="btn tiny primary" style="margin-left:8px;" data-video-action="shieldExplore">点击过盾并重试</button>' : "") +
        "</div>";
    } else if (!st.exploreItems.length) {
      body = '<div class="empty-state"><p>该分类下暂无片源</p></div>';
    } else {
      body = cardsGridHtml(st.exploreItems, "explore") +
        '<div class="vid-pager">' +
          '<button class="btn tiny ghost" data-video-page="-1"' + (st.explorePage <= 1 ? " disabled" : "") + ">上一页</button>" +
          '<span class="vid-card-sub">第 ' + st.explorePage + " 页</span>" +
          '<button class="btn tiny ghost" data-video-page="1">下一页</button>' +
        "</div>";
    }

    return '<div class="vid-head-bar">' +
      '<div class="vid-ctrl-group">' + srcSelect +
        '<button class="btn tiny ghost" data-video-action="refreshExplore">刷新</button>' +
      "</div>" +
      '<div class="vid-search-bar">' +
        '<input type="search" class="vid-input" id="vidQuickSearch" placeholder="全源聚合搜索片名…" value="' + esc(st.searchQuery) + '">' +
        '<button class="btn primary" data-video-action="search">搜索</button>' +
      "</div>" +
    "</div>" + catChips + body;
  }

  function searchHtml() {
    var st = vs();
    var searchable = (st.sources || []).filter(function (s) { return s.enabled && s.search && s.search.url; });
    var srcSel = '<select class="vid-select" id="vidSearchSource"><option value="">全部启用源</option>' +
      searchable.map(function (s) { return '<option value="' + esc(s.id) + '"' + (st.searchSourceId === s.id ? " selected" : "") + ">" + esc(s.name) + "</option>"; }).join("") + "</select>";
    var bar = '<div class="vid-head-bar"><div class="vid-search-bar">' + srcSel +
      '<input type="search" class="vid-input" id="vidSearchInput" placeholder="输入片名聚合搜索…" value="' + esc(st.searchQuery) + '">' +
      '<button class="btn primary" data-video-action="searchRun">聚合搜索</button></div></div>';

    var pills = st.searchStatus.length
      ? '<div class="vid-status-strip">' + st.searchStatus.map(function (s) {
        var cls = s.blockedHost ? "blocked" : (s.ok ? "ok" : "err");
        var txt = s.sourceName + " · " + (s.blockedHost ? ("拦截 " + s.blockedHost) : (s.ok ? (s.count + " 条 · " + s.ms + "ms") : s.error));
        return '<span class="vid-status-pill ' + cls + '">' + esc(txt) + "</span>" +
          (s.cfChallenge ? '<button class="btn tiny primary" data-video-action="shieldSearchSrc" data-video-source="' + esc(s.sourceId) + '">过盾</button>' : "");
      }).join("") + "</div>"
      : "";

    var prog = st.searchLoading && st.searchResults.length ? '<div class="vid-card-sub" style="margin:6px 0;">正在搜索剩余影视源（' + (st.searchDone || 0) + "/" + (st.searchTotal || 0) + "）…</div>" : "";
    var body = (st.searchLoading && !st.searchResults.length)
      ? '<div class="empty-state"><p>正在并发搜索影视源（' + (st.searchDone || 0) + "/" + (st.searchTotal || 1) + "）…</p></div>"
      : (st.searchResults.length
        ? prog + cardsGridHtml(st.searchResults, "search")
        : '<div class="empty-state"><p>' + (st.searchQuery ? "没有搜到匹配片源" : "输入片名开始跨源聚合搜索") + "</p></div>");

    return bar + pills + body;
  }

  function detailHtml() {
    var st = vs();
    var d = st.detail;
    if (!d) return '<div class="empty-state"><p>先选一部影片</p></div>';
    if (d.loading) return '<div class="empty-state"><p>正在加载详情与选集…</p></div>';

    var lines = d.lines || [];
    var groups = d.episodes || [];
    var activeEps = groups[Number(st.lineIndex) || 0] || [];

    var linesHtml = lines.length
      ? '<div class="vid-chips">' + lines.map(function (ln, idx) {
        return '<button class="vid-chip' + (idx === Number(st.lineIndex) ? " active" : "") + '" data-video-line-idx="' + idx + '">' + esc(ln) + "</button>";
      }).join("") + "</div>"
      : "";

    var epsHtml = activeEps.length
      ? '<div class="vid-ep-grid">' + activeEps.map(function (ep, idx) {
        return '<button class="vid-ep-btn' + (idx === Number(st.epIndex) ? " active" : "") + '" data-video-ep-idx="' + idx + '" title="' + esc(ep.name) + '">' + esc(ep.name) + "</button>";
      }).join("") + "</div>"
      : '<p class="vid-card-sub">当前线路暂无剧集</p>';

    var challengeBanner = (d.cfChallenge || d.blockedHost)
      ? '<div class="vid-blocked-banner"><span>' +
          (d.blockedHost ? "<b>白名单拦截：</b>" + esc(d.blockedHost) + " · " : "") +
          esc(d.intro || "页面需要人机验证") + "</span>" +
          (d.cfChallenge ? '<button class="btn tiny primary" style="margin-left:8px;" data-video-action="shieldDetail">点击过盾并重试</button>' : "") +
        "</div>"
      : "";

    return PW.videoPlayerStageHtml() +
      challengeBanner +
      '<div class="vid-detail-meta">' +
        '<div class="vid-detail-top">' +
          '<div style="flex:1;min-width:220px;">' +
            '<h2 class="vid-detail-title">' + esc(d.name || d.detailId) + "</h2>" +
            (d.intro ? '<p class="vid-detail-intro">' + esc(d.intro) + "</p>" : "") +
          "</div>" +
          '<div class="vid-ctrl-group">' +
            '<button class="btn tiny ' + (d.favorite ? "primary" : "ghost") + '" data-video-action="toggleFav">' + (d.favorite ? "★ 已追剧收藏" : "☆ 追剧收藏") + "</button>" +
            '<button class="btn tiny ghost" data-video-action="openSwitch">换源续播</button>' +
          "</div>" +
        "</div>" +
        linesHtml +
        epsHtml +
      "</div>";
  }

  function favoritesHtml() {
    var st = vs();
    if (!st.favorites.length) {
      return '<div class="empty-state"><h3>追剧收藏还是空的</h3><p>在影片详情页点「追剧收藏」即可加入这里。</p></div>';
    }
    return '<div class="vid-grid">' + st.favorites.map(function (f) {
      var title = f.name || f.detailId;
      return '<div class="vid-card">' +
        '<button style="all:unset;cursor:pointer;display:flex;flex-direction:column;flex:1;" data-video-open="' + esc(f.detailId) + '" data-video-source="' + esc(f.sourceId) + '">' +
          '<div class="vid-poster">' +
            (f.cover ? '<img src="' + esc(f.cover) + '" alt="">' : '<div class="vid-poster-ph">' + esc(title.charAt(0)) + "</div>") +
            (f.remark ? '<span class="vid-remark">' + esc(f.remark) + "</span>" : "") +
          "</div>" +
          '<div class="vid-card-body"><div class="vid-card-title">' + esc(title) + '</div><div class="vid-card-sub">' + esc(f.sourceId) + "</div></div>" +
        "</button>" +
        '<div style="padding:0 10px 8px;display:flex;justify-content:flex-end;">' +
          '<button class="btn tiny danger" data-video-fav-del="' + esc(f.key) + '" data-video-source="' + esc(f.sourceId) + '" data-video-detail="' + esc(f.detailId) + '">取消收藏</button>' +
        "</div></div>";
    }).join("") + "</div>";
  }

  function historyHtml() {
    var st = vs();
    if (!st.history.length) {
      return '<div class="empty-state"><h3>还没有观看记录</h3><p>播放任意剧集后会自动记忆看到第几集、第几秒。</p></div>';
    }
    return '<div class="vid-head-bar"><span class="vid-card-sub">点击卡片按历史进度继续播放</span>' +
      '<button class="btn tiny danger" data-video-action="clearHistory">清空历史</button></div>' +
      cardsGridHtml(st.history, "history");
  }

  function sourcesHtml() {
    var st = vs();
    var groups = ["all"];
    st.sources.forEach(function (s) {
      var g = s.group || "默认";
      if (groups.indexOf(g) < 0) groups.push(g);
    });

    var toolbar = '<div class="vid-head-bar">' +
      '<div class="vid-ctrl-group">' +
        '<button class="btn tiny primary" data-video-action="openImport">导入 JSON / 剪贴板</button>' +
        '<button class="btn tiny ghost" data-video-action="importFile">导入本地 .json…</button>' +
        '<button class="btn tiny ghost" data-video-action="openSub">添加远程订阅</button>' +
        '<button class="btn tiny ghost" data-video-action="loadSample">示例模板</button>' +
        '<button class="btn tiny ghost" data-video-action="exportBackup">导出备份</button>' +
        '<button class="btn tiny ghost" data-video-action="openFolder">打开源目录</button>' +
        '<button class="btn tiny ghost" data-ai-jump="video-source">AI 写源工作台 ›</button>' +
      "</div>" +
      '<div class="vid-chips">' + groups.map(function (g) {
        return '<button class="vid-chip' + (st.sourceGroup === g ? " active" : "") + '" data-video-group="' + esc(g) + '">' + (g === "all" ? "全部" : esc(g)) + "</button>";
      }).join("") + "</div></div>";

    var filtered = st.sources.filter(function (s) {
      return st.sourceGroup === "all" || (s.group || "默认") === st.sourceGroup;
    });

    var cards = filtered.length
      ? '<div class="vid-src-list">' + filtered.map(function (s) {
        return '<div class="vid-src-card">' +
          '<div class="vid-src-head">' +
            '<b>' + esc(s.name) + ' <span class="vid-card-sub">[' + esc(s.group || "默认") + "]</span></b>" +
            PW.switchHtml("vidSrc_" + esc(s.id), !!s.enabled, true, 'data-video-src-toggle="' + esc(s.id) + '"') +
          "</div>" +
          '<div class="vid-src-meta">' + esc(s.baseUrl) + " · 白名单: " + esc((s.allowedHosts || []).join(", ")) + "</div>" +
          '<div class="vid-src-foot">' +
            '<span class="vid-card-sub" id="vidPing_' + esc(s.id) + '">' + (s.pingNote ? esc(s.pingNote) : ("id: " + esc(s.id))) + "</span>" +
            '<div class="vid-ctrl-group">' +
              '<button class="btn tiny ghost" data-video-edit="' + esc(s.id) + '">编辑/调试</button>' +
              '<button class="btn tiny ghost" data-video-ping="' + esc(s.id) + '">测速</button>' +
              '<button class="btn tiny ghost" data-video-action="shieldSrc" data-video-source="' + esc(s.id) + '">过盾</button>' +
              '<button class="btn tiny danger" data-video-src-del="' + esc(s.id) + '">删除</button>' +
            "</div>" +
          "</div>" +
        "</div>";
      }).join("") + "</div>"
      : '<div class="empty-state"><p>暂无影视源，可点上方按钮导入或加载 example.com 示例模板。</p></div>';

    var subsHtml = st.subscriptions.length
      ? '<div class="section"><h3>远程订阅</h3><div class="vid-src-list">' + st.subscriptions.map(function (sub) {
        return '<div class="vid-src-card">' +
          '<div class="vid-src-head"><b>' + esc(sub.name || sub.url) + "</b>" +
            '<span class="vid-card-sub">' + (sub.sourceIds ? sub.sourceIds.length : 0) + " 源</span></div>" +
          '<div class="vid-src-meta">' + esc(sub.url) + (sub.lastError ? " · 错误: " + esc(sub.lastError) : "") + "</div>" +
          '<div class="vid-ctrl-group">' +
            '<button class="btn tiny ghost" data-video-sub-refresh="' + esc(sub.id) + '">更新</button>' +
            '<button class="btn tiny danger" data-video-sub-del="' + esc(sub.id) + '">移除订阅</button>' +
          "</div></div>";
      }).join("") + "</div></div>"
      : "";

    return toolbar + cards + subsHtml;
  }

  function renderVideo() {
    var box = $("content");
    if (!box) return;
    if (S.settings && S.settings.videoEnabled === false) {
      PW.videoDestroyPlayer();
      box.innerHTML = '<div class="empty-state"><h3>影视功能已关闭</h3>' +
        "<p>当前配置了 <code>video_enabled=0</code>，边车未挂载影视服务、零后台开销。</p>" +
        '<button class="btn primary" data-view="settings">去系统设置开启</button></div>';
      return;
    }

    ensureVideoInit();
    var st = vs();
    var html = '<div class="vid-shell">' + subTabsHtml();
    if (st.subTab === "discover") html += discoverHtml();
    else if (st.subTab === "search") html += searchHtml();
    else if (st.subTab === "detail") html += detailHtml();
    else if (st.subTab === "favorites") html += favoritesHtml();
    else if (st.subTab === "history") html += historyHtml();
    else if (st.subTab === "studio") html += (PW.videoStudioHtml ? PW.videoStudioHtml() : "");
    else html += sourcesHtml();
    html += "</div>";
    box.innerHTML = html;

    if (st.subTab === "detail" && st.detail && !st.detail.loading && st.proxyUrl) {
      PW.videoMountPlayer();
    }
  }

  function openVideoDialog(mode) {
    var dlg = $("videoDialog");
    if (!dlg) return;
    var st = vs();
    st.dialogMode = mode;
    if (mode === "import") {
      dlg.innerHTML = '<h3>导入 Loom 影视源 JSON</h3>' +
        '<p class="vid-card-sub">支持单条对象或批量数组（schema: penguin.video.source/1）。</p>' +
        '<textarea class="vid-textarea" id="vidImportArea" placeholder="在此粘贴影视源 JSON…">' + esc(st.importText || "") + "</textarea>" +
        '<div class="vid-ctrl-row" style="margin-top:12px;">' +
          '<button class="btn tiny ghost" data-video-action="pasteClipboard">读取剪贴板</button>' +
          '<div class="vid-ctrl-group">' +
            '<button class="btn tiny ghost" data-video-action="closeDialog">取消</button>' +
            '<button class="btn tiny primary" data-video-action="submitImport">导入</button>' +
          "</div>" +
        "</div>";
    } else if (mode === "subscribe") {
      dlg.innerHTML = '<h3>添加影视源订阅 URL</h3>' +
        '<div style="display:flex;flex-direction:column;gap:10px;margin:12px 0;">' +
          '<input class="vid-input" id="vidSubName" placeholder="订阅名称（可选）" value="' + esc(st.subName || "") + '">' +
          '<input class="vid-input" id="vidSubUrl" type="url" placeholder="https://example.com/sources.json" value="' + esc(st.subUrl || "") + '">' +
        "</div>" +
        '<div class="vid-ctrl-row">' +
          '<button class="btn tiny ghost" data-video-action="closeDialog">取消</button>' +
          '<button class="btn tiny primary" data-video-action="submitSub">拉取并订阅</button>' +
        "</div>";
    } else if (mode === "switch") {
      var hits = st.switchResults || [];
      dlg.innerHTML = '<h3>换源同进度续播 · ' + esc((st.detail && st.detail.name) || "") + "</h3>" +
        (st.switchBusy
          ? '<p class="vid-card-sub">正在搜索其它可用源…</p>'
          : (hits.length
            ? '<div style="max-height:300px;overflow-y:auto;display:flex;flex-direction:column;gap:8px;margin:10px 0;">' +
                hits.map(function (h) {
                  return '<button class="nav-custom-row" style="cursor:pointer;text-align:left;color:inherit;" data-video-switch-pick="' + esc(h.detailId) + '" data-video-source="' + esc(h.sourceId) + '">' +
                    "<span><b>" + esc(h.name) + '</b> · <span class="vid-card-sub">' + esc(h.sourceName || h.sourceId) + "</span></span>" +
                    '<span class="vid-card-sub">' + esc(h.remark || "切换") + "</span>" +
                  "</button>";
                }).join("") + "</div>"
            : '<p class="vid-card-sub">其它启用源未找到同名片源</p>')) +
        '<div class="vid-ctrl-row" style="margin-top:10px;"><span></span>' +
          '<button class="btn tiny ghost" data-video-action="closeDialog">关闭</button>' +
        "</div>";
    }
    if (!dlg.open && dlg.showModal) dlg.showModal();
  }

  function closeVideoDialog() {
    var dlg = $("videoDialog");
    if (dlg && dlg.open && dlg.close) dlg.close();
  }

  function handleVideoClick(target) {
    if (PW.handleVideoPlayerClick(target)) return true;
    if (PW.handleVideoOverlayClick && PW.handleVideoOverlayClick(target)) return true;
    if (PW.handleVideoStudioClick && PW.handleVideoStudioClick(target)) return true;
    var st = vs();

    if (target.dataset.videoTab) {
      if (st.fullscreen && target.dataset.videoTab !== "detail" && PW.videoSetFullscreen) PW.videoSetFullscreen(false);
      st.subTab = target.dataset.videoTab;
      renderVideo();
      return true;
    }
    if (target.dataset.videoCat !== undefined) {
      fetchExplore(st.exploreSourceId, target.dataset.videoCat, 1);
      return true;
    }
    if (target.dataset.videoPage) {
      var delta = parseInt(target.dataset.videoPage, 10) || 0;
      fetchExplore(st.exploreSourceId, st.exploreCategoryId, Math.max(1, st.explorePage + delta));
      return true;
    }
    if (target.dataset.videoOpen) {
      var resume = target.dataset.videoEp !== undefined ? {
        lineIndex: Number(target.dataset.videoLine) || 0,
        epIndex: Number(target.dataset.videoEp) || 0,
        seekToSec: Number(target.dataset.videoPos) || 0,
      } : null;
      openVideoDetail(target.dataset.videoSource, target.dataset.videoOpen, resume);
      return true;
    }
    if (target.dataset.videoLineIdx !== undefined) {
      st.lineIndex = parseInt(target.dataset.videoLineIdx, 10) || 0;
      var eps = (st.detail && st.detail.episodes && st.detail.episodes[st.lineIndex]) || [];
      if (eps.length) PW.videoPlayEpisode(Math.min(st.epIndex, eps.length - 1), { lineIndex: st.lineIndex, seekToSec: st.currentTime || 0 });
      else renderVideo();
      return true;
    }
    if (target.dataset.videoEpIdx !== undefined) {
      PW.videoPlayEpisode(parseInt(target.dataset.videoEpIdx, 10) || 0, { lineIndex: st.lineIndex });
      return true;
    }
    if (target.dataset.videoSwitchPick) {
      var keepEp = st.epIndex || 0;
      var keepPos = st.currentTime || 0;
      closeVideoDialog();
      openVideoDetail(target.dataset.videoSource, target.dataset.videoSwitchPick, {
        lineIndex: 0,
        epIndex: keepEp,
        seekToSec: keepPos,
      });
      return true;
    }
    if (target.dataset.videoGroup) {
      st.sourceGroup = target.dataset.videoGroup;
      renderVideo();
      return true;
    }
    if (target.dataset.videoEdit) {
      var editHit = st.sources.find(function (s) { return s.id === target.dataset.videoEdit; });
      if (PW.videoStudioOpenSource) PW.videoStudioOpenSource(editHit || null);
      return true;
    }
    if (target.dataset.videoPing) {
      var sid = target.dataset.videoPing;
      var noteEl = $("vidPing_" + sid);
      if (noteEl) noteEl.textContent = "测速中…";
      PW.videoApi("/v1/video/sources/ping", { method: "POST", body: { id: sid } }).then(function (res) {
        var msg = res && res.ok ? ("连通 · " + res.ms + "ms")
          : (res && res.cfChallenge ? "需人机验证（点过盾）" : ("失败 · " + ((res && (res.blockedHost || res.error)) || "超时")));
        for (var i = 0; i < st.sources.length; i++) {
          if (st.sources[i].id === sid) st.sources[i].pingNote = msg;
        }
        if (ui.view === "video") renderVideo();
      });
      return true;
    }
    if (target.dataset.videoSrcDel) {
      PW.videoApi("/v1/video/sources/delete", { method: "POST", body: { id: target.dataset.videoSrcDel } }).then(function (res) {
        if (res && res.ok) { st.sources = res.sources || []; toast("已删除影视源"); renderVideo(); }
      });
      return true;
    }
    if (target.dataset.videoSubRefresh) {
      PW.videoApi("/v1/video/sources/sub-refresh", { method: "POST", body: { id: target.dataset.videoSubRefresh } }).then(function (res) {
        if (res && res.ok) {
          st.sources = res.sources || [];
          st.subscriptions = res.subscriptions || [];
          toast("订阅已更新（" + (res.importedCount || 0) + " 个源）");
        } else {
          toast("更新订阅失败：" + ((res && res.error) || ""), "warn");
        }
        renderVideo();
      });
      return true;
    }
    if (target.dataset.videoSubDel) {
      PW.videoApi("/v1/video/sources/sub-remove", { method: "POST", body: { id: target.dataset.videoSubDel } }).then(function (res) {
        if (res && res.ok) { st.subscriptions = res.subscriptions || []; renderVideo(); }
      });
      return true;
    }
    if (target.dataset.videoFavDel) {
      PW.videoApi("/v1/video/favorites", {
        method: "POST",
        body: { action: "remove", sourceId: target.dataset.videoSource, detailId: target.dataset.videoDetail, key: target.dataset.videoFavDel },
      }).then(function (res) {
        if (res && res.ok) { st.favorites = res.favorites || []; renderVideo(); }
      });
      return true;
    }

    var act = target.dataset.videoAction;
    if (!act) return false;
    if (act === "refreshExplore") { fetchExplore(st.exploreSourceId, st.exploreCategoryId, st.explorePage); return true; }
    if (act === "shieldExplore") {
      openVideoShield({ sourceId: st.exploreSourceId }, function () {
        fetchExplore(st.exploreSourceId, st.exploreCategoryId, st.explorePage);
      });
      return true;
    }
    if (act === "shieldSearchSrc") {
      openVideoShield({ sourceId: target.dataset.videoSource || "" }, function () {
        runVideoSearch(st.searchQuery);
      });
      return true;
    }
    if (act === "shieldDetail" && st.detail) {
      openVideoShield({ sourceId: st.detail.sourceId, detailId: st.detail.detailId }, function () {
        openVideoDetail(st.detail.sourceId, st.detail.detailId);
      });
      return true;
    }
    if (act === "shieldSrc") {
      var shieldSid = target.dataset.videoSource || "";
      openVideoShield({ sourceId: shieldSid }, function () {
        st.sources.forEach(function (s) { if (s.id === shieldSid) s.pingNote = "已过盾 · WebView2 代抓就绪"; });
        if (ui.view === "video") renderVideo();
      });
      return true;
    }
    if (act === "search") { runVideoSearch(($("vidQuickSearch") && $("vidQuickSearch").value) || ""); return true; }
    if (act === "searchRun") { runVideoSearch(($("vidSearchInput") && $("vidSearchInput").value) || ""); return true; }
    if (act === "toggleFav" && st.detail) {
      var drop = !!st.detail.favorite;
      PW.videoApi("/v1/video/favorites", {
        method: "POST",
        body: { action: drop ? "remove" : "add", sourceId: st.detail.sourceId, detailId: st.detail.detailId, name: st.detail.name, cover: st.detail.cover },
      }).then(function (res) {
        if (res && res.ok) { st.detail.favorite = !!res.favorite; st.favorites = res.favorites || []; renderVideo(); }
      });
      return true;
    }
    if (act === "openSwitch" && st.detail) {
      st.switchBusy = true;
      st.switchResults = [];
      openVideoDialog("switch");
      var otherIds = st.sources.filter(function (s) { return s.enabled && s.id !== st.detail.sourceId; }).map(function (s) { return s.id; });
      if (!otherIds.length) { st.switchBusy = false; openVideoDialog("switch"); return true; }
      PW.videoApi("/v1/video/search?q=" + encodeURIComponent(st.detail.name || "") + "&sourceIds=" + encodeURIComponent(otherIds.join(","))).then(function (res) {
        st.switchBusy = false;
        st.switchResults = (res && res.ok && res.results) ? res.results : [];
        openVideoDialog("switch");
      });
      return true;
    }
    if (act === "clearHistory") {
      PW.videoApi("/v1/video/history", { method: "POST", body: { action: "clear" } }).then(function (res) {
        if (res && res.ok) { st.history = []; renderVideo(); }
      });
      return true;
    }
    if (act === "openImport") { openVideoDialog("import"); return true; }
    if (act === "openSub") { openVideoDialog("subscribe"); return true; }
    if (act === "closeDialog") { closeVideoDialog(); return true; }
    if (act === "importFile") { send({ cmd: "video", action: "importFile" }); return true; }
    if (act === "exportBackup") { send({ cmd: "video", action: "exportFile" }); return true; }
    if (act === "openFolder") { send({ cmd: "video", action: "openSourcesFolder" }); return true; }
    if (act === "loadSample") { send({ cmd: "video", action: "loadSample" }); return true; }
    if (act === "pasteClipboard") {
      if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.readText) {
        navigator.clipboard.readText().then(function (txt) {
          st.importText = txt || "";
          var area = $("vidImportArea");
          if (area) area.value = st.importText;
        }).catch(function () { toast("读取剪贴板失败，请直接 Ctrl+V 粘贴", "warn"); });
      }
      return true;
    }
    if (act === "submitImport") {
      var rawText = ($("vidImportArea") && $("vidImportArea").value) || st.importText || "";
      if (!rawText.trim()) { toast("先粘贴影视源 JSON", "warn"); return true; }
      PW.videoApi("/v1/video/sources/import", { method: "POST", body: { content: rawText } }).then(function (res) {
        if (res && res.ok) {
          st.sources = res.sources || [];
          st.importText = "";
          closeVideoDialog();
          toast("已导入 " + (res.importedCount || 0) + " 个影视源");
          renderVideo();
        } else {
          toast((res && res.error) || "导入校验失败", "warn");
        }
      });
      return true;
    }
    if (act === "submitSub") {
      var u = ($("vidSubUrl") && $("vidSubUrl").value) || st.subUrl || "";
      var n = ($("vidSubName") && $("vidSubName").value) || st.subName || "";
      if (!u.trim()) { toast("请输入订阅链接", "warn"); return true; }
      PW.videoApi("/v1/video/sources/subscribe", { method: "POST", body: { url: u.trim(), name: n.trim() } }).then(function (res) {
        if (res && res.ok) {
          st.sources = res.sources || [];
          st.subscriptions = res.subscriptions || [];
          st.subUrl = "";
          st.subName = "";
          closeVideoDialog();
          toast("订阅导入成功（" + (res.importedCount || 0) + " 个源）");
          renderVideo();
        } else {
          toast("订阅失败：" + ((res && res.error) || ""), "warn");
        }
      });
      return true;
    }
    return false;
  }

  function handleVideoChange(target) {
    if (PW.handleVideoPlayerChange(target)) return true;
    if (PW.handleVideoOverlayChange && PW.handleVideoOverlayChange(target)) return true;
    if (PW.handleVideoStudioChange && PW.handleVideoStudioChange(target)) return true;
    var st = vs();
    if (target.id === "vidExploreSource") {
      fetchExplore(target.value, "", 1);
      return true;
    }
    if (target.id === "vidSearchSource") {
      st.searchSourceId = target.value || "";
      return true;
    }
    if (target.dataset && target.dataset.videoSrcToggle) {
      PW.videoApi("/v1/video/sources/toggle", {
        method: "POST",
        body: { id: target.dataset.videoSrcToggle, enabled: target.checked },
      }).then(function (res) {
        if (res && res.ok) { st.sources = res.sources || []; renderVideo(); }
      });
      return true;
    }
    return false;
  }

  function handleVideoInput(target) {
    if (PW.handleVideoPlayerInput(target)) return true;
    if (PW.handleVideoOverlayInput && PW.handleVideoOverlayInput(target)) return true;
    if (PW.handleVideoStudioInput && PW.handleVideoStudioInput(target)) return true;
    var st = vs();
    if (target.id === "vidQuickSearch" || target.id === "vidSearchInput") { st.searchQuery = target.value; return true; }
    if (target.id === "vidImportArea") { st.importText = target.value; return true; }
    if (target.id === "vidSubUrl") { st.subUrl = target.value; return true; }
    if (target.id === "vidSubName") { st.subName = target.value; return true; }
    return false;
  }

  function handleVideoMessage(message) {
    if (!message || !message.type) return false;
    var st = vs();
    if (message.type === "videoSourcesUpdated") {
      if (Array.isArray(message.sources)) st.sources = message.sources;
      if (ui.view === "video") renderVideo();
      return true;
    }
    if (message.type === "videoSample") {
      st.importText = message.content || "";
      openVideoDialog("import");
      return true;
    }
    if (message.type === "videoSniffResult") {
      if (PW.handleVideoSniffResult) PW.handleVideoSniffResult(message);
      return true;
    }
    if (message.type === "videoSniffPromoted") {
      if (PW.handleVideoSniffPromoted) PW.handleVideoSniffPromoted(message);
      return true;
    }
    if (PW.handleVideoLinkMessage && PW.handleVideoLinkMessage(message)) return true;
    if (PW.handleVideoStudioMessage && PW.handleVideoStudioMessage(message)) return true;
    return false;
  }

  function openVideoShield(opts, onSuccess) {
    toast("正在打开网页过盾窗口，请在弹窗内完成人机验证…");
    return PW.videoApi("/v1/video/shield", {
      method: "POST",
      body: opts || {},
    }).then(function (res) {
      if (res && res.ok) {
        toast("过盾成功（已启用 WebView2 代抓）");
        if (typeof onSuccess === "function") onSuccess(res);
      } else {
        toast((res && res.error) || "人机验证未通过", "warn");
      }
      return res;
    });
  }

  PW.ensureVideoInit = ensureVideoInit;
  PW.handleVideoChange = handleVideoChange;
  PW.handleVideoClick = handleVideoClick;
  PW.handleVideoInput = handleVideoInput;
  PW.handleVideoMessage = handleVideoMessage;
  PW.openVideoShield = openVideoShield;
  PW.renderVideo = renderVideo;
})();
