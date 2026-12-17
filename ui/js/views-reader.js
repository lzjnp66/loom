/* Loom（织境）控制面板模块：views-reader（§3.6 R1 书架/发现/聚合搜索/书源管理/Legado转换/净化规则） */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var S = PW.S, ui = PW.ui, send = PW.send, $ = PW.$, esc = PW.esc, toast = PW.toast;
  var shelfOpenSeq = 0;

  function rd() {
    return ui.reader;
  }

  function readerApi(path, opts) {
    if (!S.core || !S.core.ready || !S.core.baseUrl || !S.core.token) {
      send({ cmd: "reader", action: "getCoreInfo" });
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

  function ensureReaderInit() {
    var st = rd();
    if (S.settings && S.settings.readerEnabled === false) return;
    if (!S.core || !S.core.ready) {
      send({ cmd: "reader", action: "getCoreInfo" });
      return;
    }
    if (st.initialized) return;
    st.initialized = true;
    PW.loadReaderPrefs();
    loadReaderLists();
  }

  function loadReaderLists() {
    var st = rd();
    readerApi("/v1/reader/shelf").then(function (res) {
      if (res && res.ok) {
        st.shelf = res.shelf || [];
        if (ui.view === "reader") renderReader();
      }
    });
    readerApi("/v1/reader/sources").then(function (res) {
      if (res && res.ok) {
        st.sources = res.sources || [];
        st.subscriptions = res.subscriptions || [];
        if (!st.exploreSourceId && st.sources.length) {
          var first = st.sources.find(function (s) { return s.enabled; }) || st.sources[0];
          st.exploreSourceId = first ? first.id : "";
        }
        if (ui.view === "ai" && ui.aiSubTab === "reader-source" && PW.renderAiWorkbench) PW.renderAiWorkbench();
        else if (ui.view === "reader") renderReader();
      }
    });
    readerApi("/v1/reader/replace-rules").then(function (res) {
      if (res && res.ok) st.replaceRules = res.rules || [];
    });
  }

  function fetchExplore(sourceId, categoryId, page) {
    var st = rd();
    if (!sourceId) return;
    st.exploreSourceId = sourceId;
    st.exploreCategoryId = categoryId || "";
    st.explorePage = Math.max(1, Number(page) || 1);
    st.exploreLoading = true;
    st.exploreError = "";
    st.exploreBlockedHost = "";
    st.exploreCfChallenge = false;
    if (ui.view === "reader") renderReader();

    var q = "/v1/reader/explore?sourceId=" + encodeURIComponent(sourceId) +
      "&categoryId=" + encodeURIComponent(st.exploreCategoryId) +
      "&page=" + st.explorePage;
    readerApi(q).then(function (res) {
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
      if (ui.view === "reader") renderReader();
    });
  }

  function runSearch(query) {
    if (PW.runProgressiveReaderSearch) { PW.runProgressiveReaderSearch(query); return; }
    var st = rd();
    var q = String(query || st.searchQuery || "").trim();
    if (!q) { toast("先输入想搜的书名或作者", "warn"); return; }
    st.searchQuery = q; st.subTab = "search"; st.searchLoading = true; st.searchResults = []; st.searchStatus = [];
    if (ui.view === "reader") renderReader();
    readerApi("/v1/reader/search?q=" + encodeURIComponent(q) + "&page=1").then(function (res) {
      st.searchLoading = false;
      if (res && res.ok) { st.searchResults = res.results || []; st.searchStatus = res.sourceStatus || []; }
      else toast((res && res.error) || "搜索失败", "warn");
      if (ui.view === "reader") renderReader();
    });
  }

  function openShelfBook(bookId) {
    var st = rd();
    if (st.subTab === "read" && st.book && PW.flushReaderProgress) PW.flushReaderProgress();
    var book = st.shelf.find(function (b) { return b.id === bookId; });
    if (!book) return;
    var openSeq = ++shelfOpenSeq;
    if (PW.stopReaderHttpTts) PW.stopReaderHttpTts(true);
    send({ cmd: "reader", action: "ttsStop" });
    st.book = book;
    st.subTab = "read";
    st.loading = true;
    st.error = "";
    st.blockedHost = "";
    st.cfChallenge = false;
    st.chapterData = null;
    st.comicPageIdx = 0;
    if (ui.view === "reader") renderReader();

    var failToc = function (res) {
      st.loading = false; st.error = (res && res.error) || "目录加载失败";
      st.blockedHost = (res && res.blockedHost) || ""; st.cfChallenge = !!(res && res.cfChallenge);
      if (ui.view === "reader") renderReader();
    };
    var openWithChapters = function (chapters, prog) {
      st.chapters = chapters || [];
      PW.loadReaderChapter(prog ? (Number(prog.chapterIndex) || 0) : 0, prog ? (Number(prog.scrollRatio) || 0) : 0);
    };

    var hasQuickHint = book.kind === "online" && book.bookType !== "comic" && (book.cachedCount > 0 || (book.progress && book.progress.chapterUrl));
    Promise.all([
      readerApi("/v1/reader/toc?bookId=" + encodeURIComponent(book.id) + (hasQuickHint ? "&cachedOnly=1" : "")),
      readerApi("/v1/reader/progress?bookId=" + encodeURIComponent(book.id)).catch(function () { return null; }),
    ]).then(function (pair) {
      if (openSeq !== shelfOpenSeq) return;
      var res = pair[0], progRes = pair[1];
      var prog = (progRes && progRes.ok && progRes.progress) ? progRes.progress : book.progress;
      if (prog) book.progress = prog;
      if (hasQuickHint) {
        var cachedCh = (res && res.ok && Array.isArray(res.chapters)) ? res.chapters : [];
        var idx = prog ? (Number(prog.chapterIndex) || 0) : 0;
        var targetCh = cachedCh[idx];
        if ((targetCh && (targetCh.cached || targetCh.url)) || (prog && prog.chapterUrl)) {
          st.tocFromCacheOnly = !!(res && res.fromCacheOnly);
          openWithChapters(cachedCh, prog);
          if (res && res.fromCacheOnly) {
            readerApi("/v1/reader/toc?bookId=" + encodeURIComponent(book.id) + "&interactive=0").then(function (full) {
              if (openSeq !== shelfOpenSeq || !st.book || st.book.id !== book.id) return;
              if (full && full.ok && Array.isArray(full.chapters) && full.chapters.length) {
                st.chapters = full.chapters; st.tocFromCacheOnly = false;
                if (ui.view === "reader" && st.subTab === "read" && st.tocOpen) { if ($("rdTocList") && PW.updateReaderTocList) PW.updateReaderTocList(); else renderReader(); }
              }
            }).catch(function () { });
          }
          return;
        }
        readerApi("/v1/reader/toc?bookId=" + encodeURIComponent(book.id)).then(function (fullRes) {
          if (openSeq !== shelfOpenSeq) return;
          if (!fullRes || !fullRes.ok) { failToc(fullRes); return; }
          openWithChapters(fullRes.chapters, prog);
        });
        return;
      }
      if (!res || !res.ok) { failToc(res); return; }
      openWithChapters(res.chapters, prog);
    });
  }

  function openOnlineDetail(sourceId, detailUrl) {
    if (PW.openReaderOnlineDetailFast) { PW.openReaderOnlineDetailFast(sourceId, detailUrl); return; }
    var st = rd();
    st.subTab = "detail";
    st.detail = { sourceId: sourceId, detailUrl: detailUrl, name: "加载中…", chapters: [], loading: true };
    if (ui.view === "reader") renderReader();
    readerApi("/v1/reader/detail?sourceId=" + encodeURIComponent(sourceId) + "&detailUrl=" + encodeURIComponent(detailUrl)).then(function (res) {
      st.detail = (!res || !res.ok)
        ? { sourceId: sourceId, detailUrl: detailUrl, name: "详情加载失败", intro: (res && res.error) || "", blockedHost: (res && res.blockedHost) || "", cfChallenge: !!(res && res.cfChallenge), chapters: [] }
        : res;
      if (ui.view === "reader") renderReader();
    });
  }

  function addAndReadDetail(startIndex) {
    var st = rd();
    var d = st.detail;
    if (!d || d.loading) return;
    readerApi("/v1/reader/shelf", {
      method: "POST",
      body: {
        sourceId: d.sourceId,
        detailUrl: d.detailUrl,
        tocUrl: d.tocUrl || d.detailUrl,
        bookType: d.bookType || "text",
        name: d.name,
        author: d.author || "",
        cover: d.cover || "",
        intro: d.intro || "",
        chapterCount: (d.chapters && d.chapters.length) || 0,
        latestChapter: d.latestChapter || "",
      },
    }).then(function (res) {
      if (!res || !res.ok || !res.book) {
        toast((res && res.error) || "加入书架失败", "warn");
        return;
      }
      st.shelf = res.shelf || st.shelf;
      st.book = res.book;
      st.chapters = d.chapters || [];
      st.subTab = "read";
      var hasExplicit = typeof startIndex === "number" && !isNaN(startIndex);
      var resumeProg = (!hasExplicit && res.book.progress) ? res.book.progress : null;
      var targetIdx = hasExplicit ? startIndex : (resumeProg ? (Number(resumeProg.chapterIndex) || 0) : 0);
      var targetRatio = resumeProg ? (Number(resumeProg.scrollRatio) || 0) : 0;
      PW.loadReaderChapter(targetIdx, targetRatio);
    });
  }

  function importLocalPaths(paths) {
    if (!Array.isArray(paths) || !paths.length) return;
    var st = rd();
    var tasks = paths.map(function (p) {
      return readerApi("/v1/reader/shelf", {
        method: "POST",
        body: { action: "importLocal", path: p, groupName: "本地书" },
      });
    });
    Promise.all(tasks).then(function (results) {
      var okCnt = 0;
      var lastErr = "";
      results.forEach(function (r) {
        if (r && r.ok) {
          okCnt++;
          if (r.shelf) st.shelf = r.shelf;
        } else if (r && r.error) {
          lastErr = r.error;
        }
      });
      if (okCnt > 0) toast("已导入 " + okCnt + " 本本地书籍（仅保存路径引用）");
      else if (lastErr) toast(lastErr, "warn");
      if (ui.view === "reader") renderReader();
    });
  }

  function subTabsHtml() {
    var st = rd();
    var tabs = [
      ["shelf", "书架 (" + st.shelf.length + ")"],
      ["discover", "发现"],
      ["search", "聚合搜索"],
    ];
    if (st.detail) tabs.push(["detail", "书籍详情"]);
    if (st.book) tabs.push(["read", "正在读"]);
    tabs.push(["sources", "书源 (" + st.sources.length + ")"]);
    tabs.push(["replace", "正文净化 (" + st.replaceRules.length + ")"]);
    return '<div class="sub-tabs" role="tablist" aria-label="阅读分区">' +
      tabs.map(function (t) {
        return '<button class="sub-tab' + (st.subTab === t[0] ? " active" : "") + '" data-rd-tab="' + t[0] + '">' + esc(t[1]) + "</button>";
      }).join("") +
    "</div>";
  }

  function shelfHtml() {
    var st = rd();
    var groups = ["all"];
    st.shelf.forEach(function (b) {
      var g = b.groupName || "默认";
      if (groups.indexOf(g) < 0) groups.push(g);
    });
    var filtered = st.shelf.filter(function (b) {
      return st.shelfGroup === "all" || (b.groupName || "默认") === st.shelfGroup;
    });

    var bar = '<div class="rd-head-bar">' +
      '<div class="rd-ctrl-group">' +
        '<button class="btn tiny primary" data-rd-act="pickLocal">导入本地书（TXT/EPUB/MD/PDF）…</button>' +
        '<button class="btn tiny ghost" data-rd-tab="discover">去书源发现</button>' +
      "</div>" +
      '<div class="rd-chips">' + groups.map(function (g) {
        return '<button class="rd-chip' + (st.shelfGroup === g ? " active" : "") + '" data-rd-grp="' + esc(g) + '">' + (g === "all" ? "全部" : esc(g)) + "</button>";
      }).join("") + "</div></div>";

    if (!filtered.length) {
      return bar + '<div class="empty-state"><h3>书架还是空的</h3>' +
        "<p>支持直接拖入或导入本地 TXT / EPUB / Markdown / PDF（仅保存路径，不复制原文件），也可导入书源或 Legado 书源后在线阅读小说与漫画。</p></div>";
    }

    return bar + '<div class="rd-grid">' + filtered.map(function (b) {
      var prog = b.progress;
      var progTxt = prog ? ("读至 " + (prog.chapterTitle || ("第" + (prog.chapterIndex + 1) + "章"))) : (b.latestChapter || "未开读");
      var badge = b.kind === "local" ? String(b.format || "TXT").toUpperCase() : (b.bookType === "comic" ? "漫画" : "网文");
      return '<div class="rd-card">' +
        '<button class="rd-cover-btn" data-rd-open="' + esc(b.id) + '" data-rd-kind="shelf">' +
          '<div class="rd-cover">' +
            (b.cover ? '<img src="' + esc(b.cover) + '" alt="" loading="lazy">' : '<div class="rd-cover-ph">' + esc(b.name) + "</div>") +
            '<span class="rd-badge-tl">' + esc(badge) + "</span>" +
            (b.cachedCount > 0 ? '<span class="rd-badge-br">已缓 ' + b.cachedCount + " 章</span>" : "") +
          "</div>" +
          '<div class="rd-card-body">' +
            '<div class="rd-card-title" title="' + esc(b.name) + '">' + esc(b.name) + "</div>" +
            '<div class="rd-card-sub">' + esc((b.author ? b.author + " · " : "") + progTxt) + "</div>" +
          "</div>" +
        "</button>" +
        '<div class="rd-card-foot">' +
          '<span class="rd-card-sub">' + esc(b.groupName || "默认") + "</span>" +
          '<button class="btn tiny danger" data-rd-act="removeShelf" data-rd-id="' + esc(b.id) + '">移出</button>' +
        "</div></div>";
    }).join("") + "</div>";
  }

  function onlineCardsHtml(items) {
    if (!items || !items.length) return "";
    return '<div class="rd-grid">' + items.map(function (it) {
      return '<div class="rd-card">' +
        '<button class="rd-cover-btn" data-rd-open="' + esc(it.detailUrl) + '" data-rd-kind="online" data-rd-src="' + esc(it.sourceId) + '">' +
          '<div class="rd-cover">' +
            (it.cover ? '<img src="' + esc(it.cover) + '" alt="" loading="lazy">' : '<div class="rd-cover-ph">' + esc(it.name) + "</div>") +
            '<span class="rd-badge-tl">' + esc(it.sourceName || it.sourceId) + "</span>" +
          "</div>" +
          '<div class="rd-card-body">' +
            '<div class="rd-card-title" title="' + esc(it.name) + '">' + esc(it.name) + "</div>" +
            '<div class="rd-card-sub">' + esc(it.author || it.latestChapter || "") + "</div>" +
          "</div>" +
        "</button></div>";
    }).join("") + "</div>";
  }

  function discoverHtml() {
    var st = rd();
    var enabled = st.sources.filter(function (s) { return s.enabled; });
    if (!enabled.length) {
      return '<div class="empty-state"><h3>还没有启用的书源</h3>' +
        "<p>软件零内置第三方书源。你可以导入 Loom 书源 JSON、一键转换 Legado 书源，或加载 example.com 示例模板。</p>" +
        '<button class="btn primary" data-rd-tab="sources">去管理 / 导入书源</button></div>';
    }
    var sel = '<select class="rd-select" id="rdExploreSource">' + enabled.map(function (s) {
      return '<option value="' + esc(s.id) + '"' + (st.exploreSourceId === s.id ? " selected" : "") + ">" + esc(s.name) + "</option>";
    }).join("") + "</select>";
    var cats = st.exploreCategories.length
      ? '<div class="rd-chips">' + st.exploreCategories.map(function (c) {
        return '<button class="rd-chip' + (String(st.exploreCategoryId) === String(c.id) ? " active" : "") + '" data-rd-act="exploreCat" data-rd-val="' + esc(c.id) + '">' + esc(c.name) + "</button>";
      }).join("") + "</div>"
      : "";
    var body = st.exploreLoading
      ? '<div class="empty-state"><p>正在加载发现书单…</p></div>'
      : ((st.exploreBlockedHost || st.exploreError)
        ? '<div class="rd-blocked-banner">' + (st.exploreBlockedHost ? "<b>白名单拦截：</b>" + esc(st.exploreBlockedHost) + " · " : "") + esc(st.exploreError) +
            (st.exploreCfChallenge ? ' <button class="btn tiny primary" style="margin-left:8px;" data-rd-act="shieldExplore">点击过盾并重试</button>' : "") +
          "</div>"
        : (st.exploreItems.length
          ? onlineCardsHtml(st.exploreItems) + '<div class="rd-ctrl-group" style="justify-content:center;"><button class="btn tiny ghost" data-rd-act="explorePage" data-rd-val="-1"' + (st.explorePage <= 1 ? " disabled" : "") + '>上一页</button><span class="rd-card-sub">第 ' + st.explorePage + ' 页</span><button class="btn tiny ghost" data-rd-act="explorePage" data-rd-val="1">下一页</button></div>'
          : '<div class="empty-state"><p>点上方「加载分类」或输入书名搜索</p></div>'));

    return '<div class="rd-head-bar">' +
      '<div class="rd-ctrl-group">' + sel + '<button class="btn tiny ghost" data-rd-act="refreshExplore">加载分类</button></div>' +
      '<div class="rd-search-bar"><input type="search" class="rd-input" id="rdQuickSearch" placeholder="聚合搜索书名/作者…" value="' + esc(st.searchQuery) + '"><button class="btn primary" data-rd-act="quickSearch">搜索</button></div>' +
    "</div>" + cats + body;
  }

  function searchHtml() {
    var st = rd();
    var searchable = (st.sources || []).filter(function (s) { return s.enabled && s.search && s.search.url; });
    var srcSel = '<select class="rd-select" id="rdSearchSource"><option value="">全部启用源</option>' +
      searchable.map(function (s) { return '<option value="' + esc(s.id) + '"' + (st.searchSourceId === s.id ? " selected" : "") + ">" + esc(s.name) + "</option>"; }).join("") + "</select>";
    var bar = '<div class="rd-head-bar"><div class="rd-search-bar">' + srcSel +
      '<input type="search" class="rd-input" id="rdSearchInput" placeholder="输入书名并发搜索…" value="' + esc(st.searchQuery) + '">' +
      '<button class="btn primary" data-rd-act="runSearch">聚合搜索</button></div></div>';
    var pills = st.searchStatus.length
      ? '<div class="rd-status-strip">' + st.searchStatus.map(function (s) {
        if (s.cfChallenge) return '<button class="rd-status-pill blocked" style="cursor:pointer;" data-rd-act="shieldSearchSrc" data-rd-id="' + esc(s.sourceId) + '" title="点击弹窗过盾">' + esc(s.sourceName + " · 需过盾（点击验证）") + "</button>";
        var cls = s.blockedHost ? "blocked" : (s.ok ? "ok" : "err");
        return '<span class="rd-status-pill ' + cls + '">' + esc(s.sourceName + " · " + (s.blockedHost ? ("拦截 " + s.blockedHost) : (s.ok ? (s.count + " 本 · " + s.ms + "ms") : s.error))) + "</span>";
      }).join("") + "</div>"
      : "";
    var prog = st.searchLoading && st.searchResults.length ? '<div class="rd-card-sub" style="margin:6px 0;">正在搜索剩余书源（' + (st.searchDone || 0) + "/" + (st.searchTotal || 0) + "）…</div>" : "";
    var body = (st.searchLoading && !st.searchResults.length)
      ? '<div class="empty-state"><p>正在并发搜索书源（' + (st.searchDone || 0) + "/" + (st.searchTotal || 1) + "）…</p></div>"
      : (st.searchResults.length ? prog + onlineCardsHtml(st.searchResults) : '<div class="empty-state"><p>' + (st.searchQuery ? "没有搜到匹配书籍" : "输入书名开始跨源聚合搜索") + "</p></div>");
    return bar + pills + body;
  }

  function detailHtml() {
    var st = rd();
    var d = st.detail;
    if (!d) return "";
    if (d.loading) return '<div class="empty-state"><p>正在加载书籍详情与目录…</p></div>';
    if (d.blockedHost || (d.intro && !d.chapters.length && d.name === "详情加载失败")) {
      return '<div class="rd-blocked-banner">' + (d.blockedHost ? "<b>白名单拦截：</b>" + esc(d.blockedHost) + " · " : "") + esc(d.intro || "加载失败") + (d.cfChallenge ? ' <button class="btn tiny primary" style="margin-left:8px;" data-rd-act="shieldDetail">点击过盾并重试</button>' : "") + "</div>";
    }
    var chs = d.chapters || [];
    var tocHint = d.tocTruncated ? "（已加载部分）" : (d.tocLoading ? "（后台补齐全部目录中…）" : "");
    return '<div class="rd-src-card">' +
      '<div class="rd-src-head"><div><h2 style="margin:0 0 6px;">' + esc(d.name) + '</h2><div class="rd-src-meta">' + esc((d.author || "未知作者") + " · " + (d.sourceName || d.sourceId) + " · 共 " + chs.length + " 章" + tocHint) + "</div></div>" +
      '<div class="rd-ctrl-group"><button class="btn primary" data-rd-act="addAndRead">加入书架并阅读</button></div></div>' +
      (d.intro ? '<p style="margin:6px 0;font-size:13px;line-height:1.6;">' + esc(d.intro) + "</p>" : "") +
      '<div style="max-height:320px;overflow-y:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:6px;margin-top:8px;">' +
        chs.map(function (c) {
          return '<button class="rd-toc-item" data-rd-act="addAndReadCh" data-rd-val="' + c.index + '">' + esc(c.title) + "</button>";
        }).join("") +
      "</div></div>";
  }

  function sourcesHtml() {
    var st = rd();
    var bar = '<div class="rd-head-bar"><div class="rd-ctrl-group">' +
      '<button class="btn tiny primary" data-rd-act="openImport">导入 Loom / Legado JSON…</button>' +
      '<button class="btn tiny ghost" data-rd-act="importFile">导入本地 .json…</button>' +
      '<button class="btn tiny ghost" data-rd-act="openSub">添加订阅 URL</button>' +
      '<button class="btn tiny ghost" data-rd-act="loadSample">示例模板</button>' +
      '<button class="btn tiny ghost" data-rd-act="exportBackup">导出备份</button>' +
      '<button class="btn tiny ghost" data-rd-act="openFolder">打开源目录</button>' +
      '<button class="btn tiny ghost" data-ai-jump="reader-source">AI 写源工作台 ›</button>' +
    "</div></div>";
    var cards = st.sources.length
      ? '<div class="rd-src-list">' + st.sources.map(function (s) {
        var rw = Array.isArray(s.needsRewrite) ? s.needsRewrite.length : 0;
        return '<div class="rd-src-card">' +
          '<div class="rd-src-head">' +
            '<b>' + esc(s.name) + ' <span class="rd-card-sub">[' + esc(s.type === "comic" ? "漫画" : "文字") + " · " + esc(s.group || "小说") + "]</span> " +
            (rw > 0 ? '<span class="rd-warn-tag">含 ' + rw + ' 项需改写规则</span>' : "") + "</b>" +
            PW.switchHtml("rdSrc_" + esc(s.id), !!s.enabled, true, 'data-rd-src-toggle="' + esc(s.id) + '"') +
          "</div>" +
          '<div class="rd-src-meta">' + esc(s.baseUrl) + " · 白名单: " + esc((s.allowedHosts || []).join(", ")) + (s.timeoutMs ? " · 超时: " + esc(String(s.timeoutMs)) + "ms" : "") + "</div>" +
          '<div class="rd-src-foot"><span class="rd-card-sub">' + esc(s.pingNote || ("id: " + s.id)) + "</span>" +
            '<div class="rd-ctrl-group">' +
              (rw > 0 ? '<button class="btn tiny primary" data-rd-act="rewriteSrc" data-rd-id="' + esc(s.id) + '">AI 改写</button>' : "") +
              '<button class="btn tiny ghost" data-rd-act="editSrc" data-rd-id="' + esc(s.id) + '">调试</button>' +
              '<button class="btn tiny ghost" data-rd-act="shieldSrc" data-rd-id="' + esc(s.id) + '">过盾</button>' +
              '<button class="btn tiny ghost" data-rd-act="pingSrc" data-rd-id="' + esc(s.id) + '">测速</button>' +
              '<button class="btn tiny danger" data-rd-act="delSrc" data-rd-id="' + esc(s.id) + '">删除</button>' +
            "</div></div></div>";
      }).join("") + "</div>"
      : '<div class="empty-state"><p>暂无书源，可导入 Loom 书源 JSON 或 Legado 开源阅读书源 JSON。</p></div>';
    var subs = st.subscriptions.length
      ? '<div class="section"><h3>远程订阅</h3><div class="rd-src-list">' + st.subscriptions.map(function (sub) {
        return '<div class="rd-src-card"><div class="rd-src-head"><b>' + esc(sub.name || sub.url) + "</b>" +
          '<div class="rd-ctrl-group"><button class="btn tiny ghost" data-rd-act="subRefresh" data-rd-id="' + esc(sub.id) + '">更新</button>' +
          '<button class="btn tiny danger" data-rd-act="subDel" data-rd-id="' + esc(sub.id) + '">移除</button></div></div>' +
          '<div class="rd-src-meta">' + esc(sub.url) + (sub.lastError ? " · 错误: " + esc(sub.lastError) : "") + "</div></div>";
      }).join("") + "</div></div>"
      : "";
    return bar + cards + subs;
  }

  function replaceRulesHtml() {
    var st = rd();
    var bar = '<div class="rd-head-bar"><div class="rd-ctrl-group">' +
      '<button class="btn tiny primary" data-rd-act="openReplaceAdd">新增净化规则</button>' +
      '<button class="btn tiny ghost" data-rd-act="importReplaceFile">导入 Legado 替换规则 .json…</button>' +
    "</div></div>";
    var list = st.replaceRules.length
      ? '<div class="rd-src-list">' + st.replaceRules.map(function (r) {
        return '<div class="rd-src-card">' +
          '<div class="rd-src-head"><b>' + esc(r.name || r.pattern) + ' <span class="rd-card-sub">[' + esc(r.scope || "global") + "]</span></b>" +
            PW.switchHtml("rdRep_" + esc(r.id), !!r.enabled, true, 'data-rd-rep-toggle="' + esc(r.id) + '"') +
          "</div>" +
          '<div class="rd-src-meta">匹配: <code>' + esc(r.pattern) + "</code> → 替换为: <code>" + esc(r.replacement || "(删除)") + "</code></div>" +
          '<div class="rd-src-foot"><span class="rd-card-sub">' + (r.isRegex ? "正则模式" : "纯文本") + "</span>" +
            '<button class="btn tiny danger" data-rd-act="delReplace" data-rd-id="' + esc(r.id) + '">删除</button></div></div>';
      }).join("") + "</div>"
      : '<div class="empty-state"><p>暂无正文净化规则，可手动添加或导入 Legado replaceRule JSON。</p></div>';
    return bar + list;
  }

  function renderReader() {
    var box = $("content");
    if (!box) return;
    if (S.settings && S.settings.readerEnabled === false) {
      box.innerHTML = '<div class="empty-state"><h3>阅读栏目已关闭</h3>' +
        "<p>当前配置了 <code>reader_enabled=0</code>，边车未挂载阅读服务且未创建任何书架数据表。</p>" +
        '<button class="btn primary" data-view="settings">去系统设置开启</button></div>';
      return;
    }
    ensureReaderInit();
    var st = rd();
    var html = '<div class="rd-shell">' + subTabsHtml();
    if (st.subTab === "shelf") html += shelfHtml();
    else if (st.subTab === "discover") html += discoverHtml();
    else if (st.subTab === "search") html += searchHtml();
    else if (st.subTab === "detail") html += detailHtml();
    else if (st.subTab === "read") html += PW.renderReaderPage();
    else if (st.subTab === "replace") html += replaceRulesHtml();
    else if (st.subTab === "studio") html += PW.readerStudioHtml();
    else html += sourcesHtml();
    html += "</div>";
    box.innerHTML = html;
    if (st.subTab === "read" && st.book && !st.loading && !st.error) {
      PW.syncReaderLayoutAfterMount();
    }
  }

  function openReaderDialog(mode) {
    var dlg = $("readerDialog");
    if (!dlg) return;
    var st = rd();
    st.dialogMode = mode;
    if (mode === "import") {
      var pv = st.importPreview;
      dlg.innerHTML = '<h3>导入书源（Loom JSON / Legado 开源阅读 JSON）</h3>' +
        '<p class="rd-card-sub">自动转换常见 Legado 规则；含复杂 Rhino/XPath 规则将标出并保留原文；导入前请确认预填白名单域名。</p>' +
        '<textarea class="rd-textarea" id="rdImportArea" placeholder="在此粘贴单条或数组 JSON…">' + esc(st.importText || "") + "</textarea>" +
        (pv ? '<div class="rd-report-box"><div><b>转换报告：</b>' + esc(pv.summary || "") + "</div>" +
          '<div><b>预填 allowedHosts：</b>' + esc((pv.allowedHosts || []).join(", ") || "（无）") + "</div></div>" : "") +
        '<div class="rd-ctrl-row" style="margin-top:12px;">' +
          '<button class="btn tiny ghost" data-rd-act="previewImport">预览转换与白名单</button>' +
          '<div class="rd-ctrl-group">' +
            '<button class="btn tiny ghost" data-rd-act="closeDialog">取消</button>' +
            '<button class="btn tiny primary" data-rd-act="submitImport">确认导入</button>' +
          "</div></div>";
    } else if (mode === "subscribe") {
      dlg.innerHTML = '<h3>添加书源订阅 URL</h3>' +
        '<div style="display:flex;flex-direction:column;gap:10px;margin:12px 0;">' +
          '<input class="rd-input" id="rdSubName" placeholder="订阅名称（可选）" value="' + esc(st.subName || "") + '">' +
          '<input class="rd-input" id="rdSubUrl" type="url" placeholder="https://example.com/book-sources.json" value="' + esc(st.subUrl || "") + '">' +
        "</div>" +
        '<div class="rd-ctrl-row"><button class="btn tiny ghost" data-rd-act="closeDialog">取消</button>' +
          '<button class="btn tiny primary" data-rd-act="submitSub">拉取并订阅</button></div>';
    } else if (mode === "switch") {
      var sr = st.switchResult;
      dlg.innerHTML = '<h3>一键换源 · ' + esc((st.book && st.book.name) || "") + "</h3>" +
        (st.switchBusy ? '<p class="rd-card-sub">正在并发搜索其它启用书源…</p>' :
          (sr && !sr.matched && Array.isArray(sr.chapters)
            ? '<p class="rd-card-sub">已切到新源，但未自动匹配到同名/同号章节，请从目标目录手选起始章：</p>' +
              '<div style="max-height:300px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;">' +
                sr.chapters.map(function (c) {
                  return '<button class="rd-toc-item" data-rd-act="pickSwitchCh" data-rd-val="' + c.index + '">' + esc(c.title) + "</button>";
                }).join("") + "</div>"
            : (st.switchHits.length
              ? '<div style="max-height:300px;overflow-y:auto;display:flex;flex-direction:column;gap:8px;margin:10px 0;">' +
                  st.switchHits.map(function (h) {
                    return '<button class="rd-src-card" style="cursor:pointer;text-align:left;" data-rd-act="applySwitch" data-rd-src="' + esc(h.sourceId) + '" data-rd-url="' + esc(h.detailUrl) + '">' +
                      "<b>" + esc(h.name) + "</b><span class=\"rd-card-sub\">" + esc((h.sourceName || h.sourceId) + " · " + (h.author || "")) + "</span></button>";
                  }).join("") + "</div>"
              : '<p class="rd-card-sub">其它启用书源未搜到同名书籍</p>'))) +
        '<div class="rd-ctrl-row" style="margin-top:10px;"><span></span><button class="btn tiny ghost" data-rd-act="closeDialog">关闭</button></div>';
    } else if (mode === "replaceAdd") {
      var d = st.replaceDraft;
      dlg.innerHTML = '<h3>新增正文净化替换规则</h3>' +
        '<div style="display:flex;flex-direction:column;gap:10px;margin:12px 0;">' +
          '<input class="rd-input" id="rdRepName" placeholder="规则名称" value="' + esc(d.name || "") + '">' +
          '<input class="rd-input" id="rdRepPat" placeholder="匹配正则或文本（例：本章未完.*）" value="' + esc(d.pattern || "") + '">' +
          '<input class="rd-input" id="rdRepTo" placeholder="替换为（留空表示删除）" value="' + esc(d.replacement || "") + '">' +
          '<label class="rd-ctrl-group"><input type="checkbox" id="rdRepRegex"' + (d.isRegex !== false ? " checked" : "") + "> 正则表达式</label>" +
        "</div>" +
        '<div class="rd-ctrl-row"><button class="btn tiny ghost" data-rd-act="closeDialog">取消</button>' +
          '<button class="btn tiny primary" data-rd-act="submitReplace">保存</button></div>';
    }
    if (!dlg.open && dlg.showModal) dlg.showModal();
  }

  function closeReaderDialog() {
    var dlg = $("readerDialog");
    if (dlg && dlg.open && dlg.close) dlg.close();
  }

  function handleReaderClick(target) {
    if (PW.handleReaderMediaClick && PW.handleReaderMediaClick(target)) return true;
    if (PW.handleReaderStudioClick && PW.handleReaderStudioClick(target)) return true;
    if (PW.handleReaderShieldClick && PW.handleReaderShieldClick(target, { fetchExplore: fetchExplore, openOnlineDetail: openOnlineDetail, runSearch: runSearch, openShelfBook: openShelfBook })) return true;
    var st = rd();
    if (target.dataset.rdTab) {
      if (st.subTab === "read" && target.dataset.rdTab !== "read" && st.book && PW.flushReaderProgress) PW.flushReaderProgress();
      st.subTab = target.dataset.rdTab;
      renderReader();
      return true;
    }
    if (target.dataset.rdGrp) {
      st.shelfGroup = target.dataset.rdGrp;
      renderReader();
      return true;
    }
    if (target.dataset.rdOpen) {
      if (target.dataset.rdKind === "shelf") openShelfBook(target.dataset.rdOpen);
      else openOnlineDetail(target.dataset.rdSrc, target.dataset.rdOpen);
      return true;
    }
    if (target.dataset.rdCh !== undefined) {
      PW.loadReaderChapter(parseInt(target.dataset.rdCh, 10) || 0, 0);
      return true;
    }

    var act = target.dataset.rdAct;
    if (!act) return false;
    if (act === "pickLocal") { send({ cmd: "reader", action: "pickLocalBook" }); return true; }
    if (act === "removeShelf") {
      readerApi("/v1/reader/shelf", { method: "POST", body: { action: "remove", id: target.dataset.rdId } }).then(function (r) {
        if (r && r.ok) { st.shelf = r.shelf || []; renderReader(); }
      });
      return true;
    }
    if (act === "refreshExplore") { fetchExplore(st.exploreSourceId, st.exploreCategoryId, st.explorePage); return true; }
    if (act === "exploreCat") { fetchExplore(st.exploreSourceId, target.dataset.rdVal || "", 1); return true; }
    if (act === "explorePage") { fetchExplore(st.exploreSourceId, st.exploreCategoryId, Math.max(1, st.explorePage + (parseInt(target.dataset.rdVal, 10) || 0))); return true; }
    if (act === "quickSearch") { runSearch(($("rdQuickSearch") && $("rdQuickSearch").value) || ""); return true; }
    if (act === "runSearch") { runSearch(($("rdSearchInput") && $("rdSearchInput").value) || ""); return true; }
    if (act === "addAndRead") { addAndReadDetail(null); return true; }
    if (act === "addAndReadCh") { addAndReadDetail(parseInt(target.dataset.rdVal, 10) || 0); return true; }
    if (act === "backShelf") { if (st.book && PW.flushReaderProgress) PW.flushReaderProgress(); st.immersive = false; st.subTab = "shelf"; renderReader(); return true; }
    if (act === "toggleToc") { st.tocOpen = !st.tocOpen; st.typoOpen = false; renderReader(); return true; }
    if (act === "toggleTypo") { st.typoOpen = !st.typoOpen; st.tocOpen = false; renderReader(); return true; }
    if (act === "toggleImmersive") { st.immersive = !st.immersive; renderReader(); return true; }
    if (act === "prevCh") { PW.loadReaderChapter(st.chapterIndex - 1, 0); return true; }
    if (act === "nextCh") { PW.loadReaderChapter(st.chapterIndex + 1, 0); return true; }
    if (act === "pagePrev") { PW.stepReaderPage(-1); return true; }
    if (act === "pageNext") { PW.stepReaderPage(1); return true; }
    if (act === "reloadCh") { PW.loadReaderChapter(st.chapterIndex, 0); return true; }
    if (act === "setTheme") { st.theme = target.dataset.rdVal || "paper"; PW.saveReaderPrefs(); renderReader(); return true; }
    if (act === "setPageMode") { st.pageMode = target.dataset.rdVal || "scroll"; st.pageIdx = 0; PW.saveReaderPrefs(); renderReader(); return true; }
    if (act === "setCols") { st.cols = Number(target.dataset.rdVal) === 2 ? 2 : 1; PW.saveReaderPrefs(); renderReader(); return true; }
    if (act === "toggleIndent") { st.indent = !st.indent; PW.saveReaderPrefs(); renderReader(); return true; }
    if (act === "cacheMore" && st.book) {
      readerApi("/v1/reader/cache", { method: "POST", body: { bookId: st.book.id, startIndex: st.chapterIndex + 1, count: 10 } }).then(function (r) {
        if (r && r.ok) toast("已新增缓存 " + (r.newlyCached || 0) + " 章");
        else toast((r && r.error) || "缓存失败", "warn");
      });
      return true;
    }
    if (act === "clearCache" && st.book) {
      readerApi("/v1/reader/cache", { method: "POST", body: { action: "clear", bookId: st.book.id } }).then(function (r) {
        if (r && r.ok) { st.chapters.forEach(function (c) { c.cached = false; }); toast("已清理本书章节缓存"); renderReader(); }
      });
      return true;
    }
    if (act === "openSwitch" && st.book) {
      st.switchHits = [];
      st.switchResult = null;
      st.switchBusy = true;
      openReaderDialog("switch");
      readerApi("/v1/reader/switch/search?name=" + encodeURIComponent(st.book.name) + "&author=" + encodeURIComponent(st.book.author || "") + "&excludeSourceId=" + encodeURIComponent(st.book.sourceId || "")).then(function (r) {
        st.switchBusy = false;
        st.switchHits = (r && r.ok && r.hits) ? r.hits : [];
        openReaderDialog("switch");
      });
      return true;
    }
    if (act === "applySwitch" && st.book) {
      var curCh = st.chapters[st.chapterIndex] || {};
      readerApi("/v1/reader/switch/apply", {
        method: "POST",
        body: { bookId: st.book.id, targetSourceId: target.dataset.rdSrc, targetDetailUrl: target.dataset.rdUrl, currentChapterTitle: curCh.title || "", currentChapterIndex: st.chapterIndex },
      }).then(function (r) {
        if (!r || !r.ok) { toast((r && r.error) || "换源失败", "warn"); return; }
        st.book = r.book || st.book;
        st.chapters = r.chapters || [];
        loadReaderLists();
        if (r.matched) {
          closeReaderDialog();
          toast("已换源并定位至：" + (r.targetChapter ? r.targetChapter.title : ""));
          PW.loadReaderChapter(r.targetIndex, 0);
        } else {
          st.switchResult = r;
          openReaderDialog("switch");
        }
      });
      return true;
    }
    if (act === "pickSwitchCh") { closeReaderDialog(); PW.loadReaderChapter(parseInt(target.dataset.rdVal, 10) || 0, 0); return true; }
    if (act === "openImport") { st.importPreview = null; openReaderDialog("import"); return true; }
    if (act === "importFile") { send({ cmd: "reader", action: "importSourceFile" }); return true; }
    if (act === "openSub") { openReaderDialog("subscribe"); return true; }
    if (act === "loadSample") { send({ cmd: "reader", action: "loadSample" }); return true; }
    if (act === "exportBackup") { send({ cmd: "reader", action: "exportSourceFile" }); return true; }
    if (act === "openFolder") { send({ cmd: "reader", action: "openSourcesFolder" }); return true; }
    if (act === "closeDialog") { closeReaderDialog(); return true; }
    if (act === "previewImport") {
      var txt = ($("rdImportArea") && $("rdImportArea").value) || st.importText || "";
      st.importText = txt;
      readerApi("/v1/reader/sources/preview", { method: "POST", body: { content: txt } }).then(function (r) {
        if (r && r.ok) { st.importPreview = r; openReaderDialog("import"); }
        else toast((r && r.error) || "预览失败", "warn");
      });
      return true;
    }
    if (act === "submitImport") {
      var impTxt = ($("rdImportArea") && $("rdImportArea").value) || st.importText || "";
      readerApi("/v1/reader/sources/import", { method: "POST", body: { content: impTxt } }).then(function (r) {
        if (r && r.ok) { st.sources = r.sources || []; closeReaderDialog(); toast("已导入 " + (r.importedCount || 0) + " 个书源"); renderReader(); }
        else toast((r && r.error) || "导入失败", "warn");
      });
      return true;
    }
    if (act === "submitSub") {
      var su = ($("rdSubUrl") && $("rdSubUrl").value) || st.subUrl || "";
      var sn = ($("rdSubName") && $("rdSubName").value) || st.subName || "";
      readerApi("/v1/reader/sources/subscribe", { method: "POST", body: { url: su, name: sn } }).then(function (r) {
        if (r && r.ok) { st.sources = r.sources || []; st.subscriptions = r.subscriptions || []; closeReaderDialog(); toast("订阅成功，已导入 " + (r.importedCount || 0) + " 个书源"); renderReader(); }
        else toast((r && r.error) || "订阅失败", "warn");
      });
      return true;
    }
    if (act === "pingSrc") {
      readerApi("/v1/reader/sources/ping", { method: "POST", body: { id: target.dataset.rdId } }).then(function (r) {
        var note = r && r.ok ? ("连通 · " + r.ms + "ms") : ("失败 · " + ((r && (r.blockedHost || r.error)) || "超时"));
        st.sources.forEach(function (s) { if (s.id === target.dataset.rdId) s.pingNote = note; });
        renderReader();
      });
      return true;
    }
    if (act === "editSrc" || act === "rewriteSrc") {
      var hitSrc = st.sources.find(function (s) { return s.id === target.dataset.rdId; });
      if (PW.readerStudioOpenSource) PW.readerStudioOpenSource(hitSrc || null, { aiMode: act === "rewriteSrc" ? "rewrite" : "" });
      return true;
    }
    if (act === "delSrc") { readerApi("/v1/reader/sources/delete", { method: "POST", body: { id: target.dataset.rdId } }).then(function (r) { if (r && r.ok) { st.sources = r.sources || []; renderReader(); } }); return true; }
    if (act === "subRefresh") { readerApi("/v1/reader/sources/sub-refresh", { method: "POST", body: { id: target.dataset.rdId } }).then(function (r) { if (r && r.ok) { st.sources = r.sources || []; st.subscriptions = r.subscriptions || []; toast("订阅已更新"); renderReader(); } }); return true; }
    if (act === "subDel") { readerApi("/v1/reader/sources/sub-remove", { method: "POST", body: { id: target.dataset.rdId } }).then(function (r) { if (r && r.ok) { st.subscriptions = r.subscriptions || []; renderReader(); } }); return true; }
    if (act === "openReplaceAdd") { openReaderDialog("replaceAdd"); return true; }
    if (act === "importReplaceFile") { send({ cmd: "reader", action: "importReplaceFile" }); return true; }
    if (act === "submitReplace") {
      var d = { name: ($("rdRepName") && $("rdRepName").value) || "", pattern: ($("rdRepPat") && $("rdRepPat").value) || "", replacement: ($("rdRepTo") && $("rdRepTo").value) || "", isRegex: !!($("rdRepRegex") && $("rdRepRegex").checked) };
      readerApi("/v1/reader/replace-rules", { method: "POST", body: d }).then(function (r) {
        if (r && r.ok) { st.replaceRules = r.rules || []; closeReaderDialog(); renderReader(); }
        else toast((r && r.error) || "保存失败", "warn");
      });
      return true;
    }
    if (act === "delReplace") { readerApi("/v1/reader/replace-rules", { method: "POST", body: { action: "remove", id: target.dataset.rdId } }).then(function (r) { if (r && r.ok) { st.replaceRules = r.rules || []; renderReader(); } }); return true; }
    return false;
  }

  function handleReaderChange(target) {
    if (PW.handleReaderMediaChange && PW.handleReaderMediaChange(target)) return true;
    if (PW.handleReaderStudioChange && PW.handleReaderStudioChange(target)) return true;
    var st = rd();
    if (target.id === "rdExploreSource") { fetchExplore(target.value, "", 1); return true; }
    if (target.id === "rdSearchSource") { st.searchSourceId = target.value || ""; return true; }
    if (target.id === "rdFontSel") { st.fontFamily = target.value; PW.saveReaderPrefs(); renderReader(); return true; }
    if (target.id === "rdReplaceToggle") { st.applyReplace = target.checked; PW.saveReaderPrefs(); PW.loadReaderChapter(st.chapterIndex, 0); return true; }
    if (target.dataset && target.dataset.rdSrcToggle) {
      readerApi("/v1/reader/sources/toggle", { method: "POST", body: { id: target.dataset.rdSrcToggle, enabled: target.checked } }).then(function (r) {
        if (r && r.ok) { st.sources = r.sources || []; renderReader(); }
      });
      return true;
    }
    if (target.dataset && target.dataset.rdRepToggle) {
      readerApi("/v1/reader/replace-rules", { method: "POST", body: { action: "toggle", id: target.dataset.rdRepToggle, enabled: target.checked } }).then(function (r) {
        if (r && r.ok) { st.replaceRules = r.rules || []; renderReader(); }
      });
      return true;
    }
    return false;
  }

  function handleReaderInput(target) {
    if (PW.handleReaderStudioInput && PW.handleReaderStudioInput(target)) return true;
    var st = rd();
    if (target.id === "rdQuickSearch" || target.id === "rdSearchInput") { st.searchQuery = target.value; return true; }
    if (target.id === "rdTocSearch") { st.tocQuery = target.value; if (PW.updateReaderTocList) PW.updateReaderTocList(); return true; }
    if (target.id === "rdImportArea") { st.importText = target.value; return true; }
    if (target.id === "rdSubUrl") { st.subUrl = target.value; return true; }
    if (target.id === "rdSubName") { st.subName = target.value; return true; }
    if (target.id === "rdFontSize") { st.fontSize = Number(target.value) || 18; PW.saveReaderPrefs(); renderReader(); return true; }
    if (target.id === "rdLineHeight") { st.lineHeight = Number(target.value) || 1.75; PW.saveReaderPrefs(); renderReader(); return true; }
    if (target.id === "rdParaGap") { st.paraGap = Number(target.value) || 14; PW.saveReaderPrefs(); renderReader(); return true; }
    if (target.id === "rdPaddingH") { st.paddingH = Number(target.value) || 48; PW.saveReaderPrefs(); renderReader(); return true; }
    return false;
  }

  function handleReaderKeydown(event) {
    var st = rd();
    if (ui.view !== "reader" || st.subTab !== "read") return false;
    if (event.key === "Escape" && event.target && event.target.id === "rdTocSearch" && !event.isComposing) {
      if (st.tocQuery) { st.tocQuery = ""; event.target.value = ""; if (PW.updateReaderTocList) PW.updateReaderTocList(); }
      else { st.tocOpen = false; renderReader(); }
      return true;
    }
    var tag = event.target && event.target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return false;
    if (event.key === "ArrowRight" || event.key === " ") {
      event.preventDefault();
      PW.stepReaderPage(1);
      return true;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      PW.stepReaderPage(-1);
      return true;
    }
    if (event.key === "Escape" && st.immersive) {
      st.immersive = false;
      renderReader();
      return true;
    }
    return false;
  }

  function handleReaderMessage(message) {
    if (!message || !message.type) return false;
    if (PW.handleReaderMediaMessage && PW.handleReaderMediaMessage(message)) return true;
    if (PW.handleReaderStudioMessage && PW.handleReaderStudioMessage(message)) return true;
    var st = rd();
    if (message.type === "readerPickedBooks" || message.type === "readerDroppedBooks") {
      st.subTab = "shelf";
      ui.view = "reader";
      PW.renderAll();
      importLocalPaths(message.paths || []);
      return true;
    }
    if (message.type === "readerImportText" || message.type === "readerSample") {
      st.importText = message.content || "";
      st.importPreview = null;
      openReaderDialog("import");
      return true;
    }
    if (message.type === "readerReplaceUpdated") {
      if (Array.isArray(message.rules)) st.replaceRules = message.rules;
      if (ui.view === "reader") renderReader();
      return true;
    }
    return false;
  }

  PW.ensureReaderInit = ensureReaderInit;
  PW.handleReaderChange = handleReaderChange;
  PW.handleReaderClick = handleReaderClick;
  PW.handleReaderInput = handleReaderInput;
  PW.handleReaderKeydown = handleReaderKeydown;
  PW.handleReaderMessage = handleReaderMessage;
  PW.readerApi = readerApi;
  PW.renderReader = renderReader;
})();
