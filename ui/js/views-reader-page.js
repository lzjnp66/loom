/* Loom（织境）控制面板模块：views-reader-page（§3.6 R1 正文阅读器、排版主题、翻页、目录、换源） */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var S = PW.S, ui = PW.ui, $ = PW.$, esc = PW.esc, toast = PW.toast;

  var PREF_KEY = "pw_reader_prefs_v1";
  var FONT_MAP = {
    system: "system-ui, -apple-system, 'Microsoft YaHei UI', sans-serif",
    serif: "'Songti SC', 'SimSun', 'Noto Serif SC', Georgia, serif",
    sans: "'PingFang SC', 'Microsoft YaHei UI', sans-serif",
    mono: "'Cascadia Mono', Consolas, monospace",
  };
  var progressTimer = null;
  var pendingProgressPayload = null;
  var chapterLoadSeq = 0;
  var restoringScroll = false;

  function rd() {
    return ui.reader;
  }

  function clampRatio(v) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) return 0;
    if (n >= 1) return 1;
    return n;
  }

  function loadReaderPrefs() {
    var st = rd();
    try {
      var raw = window.localStorage ? window.localStorage.getItem(PREF_KEY) : "";
      if (!raw) return;
      var p = JSON.parse(raw);
      if (!p || typeof p !== "object") return;
      if (p.theme === "paper" || p.theme === "dark" || p.theme === "glass") st.theme = p.theme;
      if (p.pageMode === "scroll" || p.pageMode === "paged") st.pageMode = p.pageMode;
      if (FONT_MAP[p.fontFamily]) st.fontFamily = p.fontFamily;
      if (Number(p.fontSize) >= 12 && Number(p.fontSize) <= 36) st.fontSize = Number(p.fontSize);
      if (Number(p.lineHeight) >= 1.2 && Number(p.lineHeight) <= 2.6) st.lineHeight = Number(p.lineHeight);
      if (Number(p.paraGap) >= 0 && Number(p.paraGap) <= 40) st.paraGap = Number(p.paraGap);
      if (Number(p.paddingH) >= 12 && Number(p.paddingH) <= 160) st.paddingH = Number(p.paddingH);
      if (p.cols === 1 || p.cols === 2) st.cols = p.cols;
      if (typeof p.indent === "boolean") st.indent = p.indent;
      if (typeof p.applyReplace === "boolean") st.applyReplace = p.applyReplace;
    } catch (e) { /* ignore storage errors */ }
  }

  function saveReaderPrefs() {
    var st = rd();
    try {
      if (!window.localStorage) return;
      window.localStorage.setItem(PREF_KEY, JSON.stringify({
        theme: st.theme,
        pageMode: st.pageMode,
        fontFamily: st.fontFamily,
        fontSize: st.fontSize,
        lineHeight: st.lineHeight,
        paraGap: st.paraGap,
        paddingH: st.paddingH,
        cols: st.cols,
        indent: st.indent,
        applyReplace: st.applyReplace,
      }));
    } catch (e) { /* ignore */ }
  }

  function pushReaderLiveSnapshot(scrollRatio) {
    var st = rd();
    if (!st.book || st.book.bookType === "comic" || st.book.format === "pdf" || !st.chapterData) {
      PW.send({ cmd: "reader", action: "syncLive", active: false });
      return;
    }
    var ch = st.chapters[st.chapterIndex] || {};
    var ratio = typeof scrollRatio === "number" ? scrollRatio : currentScrollRatio();
    PW.send({
      cmd: "reader",
      action: "syncLive",
      active: true,
      bookId: st.book.id || "",
      bookName: st.book.name || "",
      chapterIndex: st.chapterIndex || 0,
      chapterCount: Math.max(1, (st.chapters && st.chapters.length) || 1),
      chapterTitle: ch.title || st.chapterData.title || "",
      content: st.chapterData.content || "",
      scrollRatio: ratio,
    });
  }

  function syncLocalBookProgress(payload) {
    if (!payload || !payload.bookId) return;
    var st = rd();
    var prog = {
      bookId: payload.bookId,
      chapterIndex: payload.chapterIndex,
      chapterTitle: payload.chapterTitle || "",
      chapterUrl: payload.chapterUrl || "",
      charOffset: payload.charOffset || 0,
      scrollRatio: payload.scrollRatio || 0,
      updatedAt: Date.now(),
    };
    if (st.book && st.book.id === payload.bookId) st.book.progress = prog;
    if (Array.isArray(st.shelf)) {
      for (var i = 0; i < st.shelf.length; i++) {
        if (st.shelf[i] && st.shelf[i].id === payload.bookId) {
          st.shelf[i].progress = prog;
          st.shelf[i].updatedAt = prog.updatedAt;
          break;
        }
      }
    }
  }

  function buildProgressPayload(explicitRatio) {
    var st = rd();
    if (!st.book || !st.book.id) return null;
    var ch = st.chapters[st.chapterIndex] || {};
    var ratio = typeof explicitRatio === "number" ? clampRatio(explicitRatio) : currentScrollRatio();
    return {
      bookId: st.book.id,
      chapterIndex: Math.max(0, Number(st.chapterIndex) || 0),
      chapterTitle: ch.title || (st.chapterData && st.chapterData.title) || "",
      chapterUrl: ch.url || "",
      charOffset: Math.round(ratio * ((st.chapterData && st.chapterData.content && st.chapterData.content.length) || 0)),
      scrollRatio: ratio,
    };
  }

  function postProgress(payload, keepalive) {
    if (!payload || !payload.bookId) return;
    if (keepalive && S.core && S.core.ready && S.core.baseUrl && S.core.token && typeof fetch === "function") {
      try {
        var base = String(S.core.baseUrl).replace(/\/$/, "");
        fetch(base + "/v1/reader/progress", {
          method: "POST",
          headers: { "x-penguin-token": S.core.token, "content-type": "application/json; charset=utf-8" },
          body: JSON.stringify(payload),
          keepalive: true,
        }).catch(function () { });
        return;
      } catch (e) { /* fallback to readerApi */ }
    }
    PW.readerApi("/v1/reader/progress", { method: "POST", body: payload });
  }

  function flushReaderProgress(opts) {
    clearTimeout(progressTimer);
    progressTimer = null;
    var st = rd();
    var payload = null;
    if (opts && typeof opts.ratio === "number") {
      payload = buildProgressPayload(opts.ratio);
    } else if (st.book && st.subTab === "read" && st.chapterData && $("rdViewport")) {
      payload = buildProgressPayload();
    } else if (pendingProgressPayload) {
      payload = pendingProgressPayload;
    } else if (st.book && st.subTab === "read" && st.chapterData) {
      payload = buildProgressPayload(clampRatio(st.scrollRatio));
    }
    pendingProgressPayload = null;
    if (!payload) return;
    st.scrollRatio = payload.scrollRatio;
    syncLocalBookProgress(payload);
    pushReaderLiveSnapshot(payload.scrollRatio);
    postProgress(payload, !!(opts && opts.keepalive));
  }

  function scheduleSaveProgress(scrollRatio) {
    var payload = buildProgressPayload(scrollRatio);
    if (!payload) return;
    var st = rd();
    st.scrollRatio = payload.scrollRatio;
    syncLocalBookProgress(payload);
    pendingProgressPayload = payload;
    clearTimeout(progressTimer);
    progressTimer = setTimeout(function () {
      var p = pendingProgressPayload;
      pendingProgressPayload = null;
      progressTimer = null;
      if (!p) return;
      pushReaderLiveSnapshot(p.scrollRatio);
      postProgress(p, false);
    }, 350);
  }

  function currentScrollRatio() {
    var st = rd();
    if (st.book && st.book.bookType === "comic" && st.comicMode !== "strip") {
      var pagesLen = (st.chapterData && Array.isArray(st.chapterData.comicPages))
        ? st.chapterData.comicPages.length
        : ((st.chapterData && Array.isArray(st.chapterData.images)) ? st.chapterData.images.length : 0);
      return pagesLen > 1 ? clampRatio((Number(st.comicPageIdx) || 0) / (pagesLen - 1)) : 0;
    }
    if ((!st.book || (st.book.bookType !== "comic" && st.book.format !== "pdf")) && st.pageMode === "paged") {
      return st.pageCount > 1 ? clampRatio((Number(st.pageIdx) || 0) / (st.pageCount - 1)) : 0;
    }
    var vp = $("rdViewport");
    if (!vp) return clampRatio(st.scrollRatio);
    var maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
    return maxScroll > 0 ? clampRatio(vp.scrollTop / maxScroll) : clampRatio(st.scrollRatio);
  }

  function triggerPreCache() {
    var st = rd();
    var count = (S.settings && S.settings.readerCacheChapters != null) ? Number(S.settings.readerCacheChapters) : 3;
    if (!st.book || st.book.kind !== "online" || st.book.bookType === "comic" || count <= 0) return;
    if (Array.isArray(st.chapters) && st.chapters.length > 0) {
      var start = st.chapterIndex + 1;
      var end = Math.min(st.chapters.length, start + count);
      var allCached = true;
      for (var i = start; i < end; i++) {
        if (!st.chapters[i] || !st.chapters[i].cached) { allCached = false; break; }
      }
      if (allCached) return;
    }
    PW.readerApi("/v1/reader/cache", {
      method: "POST",
      body: { bookId: st.book.id, startIndex: st.chapterIndex + 1, count: count },
    }).then(function (res) {
      if (res && res.ok && Array.isArray(res.cachedIndices)) {
        var set = {};
        res.cachedIndices.forEach(function (i) { set[i] = true; });
        st.chapters.forEach(function (c) { c.cached = !!set[c.index]; });
      }
    });
  }

  function loadReaderChapter(index, restoreRatio) {
    var st = rd();
    if (!st.book) return;
    clearTimeout(progressTimer);
    progressTimer = null;
    pendingProgressPayload = null;
    var seq = ++chapterLoadSeq;
    var maxIdx = Math.max(0, st.chapters.length - 1);
    var idx = st.chapters.length > 0 ? Math.max(0, Math.min(maxIdx, Number(index) || 0)) : Math.max(0, Number(index) || 0);
    var ch = st.chapters[idx] || {};
    var targetRatio = clampRatio(restoreRatio);
    st.chapterIndex = idx;
    st.pageIdx = 0;
    st.comicPageIdx = 0;
    st.scrollRatio = targetRatio;
    st.comicUserScrolled = false;
    st.loading = true;
    st.error = "";
    st.blockedHost = "";
    st.cfChallenge = false;
    st.tocOpen = false;
    if (ui.view === "reader") PW.renderReader();

    var chUrl = ch.url || ((st.book.progress && Number(st.book.progress.chapterIndex) === idx && st.book.progress.chapterUrl) || "");
    PW.readerApi("/v1/reader/chapter", {
      method: "POST",
      body: {
        bookId: st.book.id,
        sourceId: st.book.sourceId || "",
        chapterIndex: idx,
        chapterUrl: chUrl,
        chapterTitle: ch.title || "",
        applyReplace: st.applyReplace !== false,
        useCache: true,
      },
    }).then(function (res) {
      if (seq !== chapterLoadSeq) return;
      st.loading = false;
      if (!res || !res.ok) {
        st.error = (res && res.error) || "章节加载失败";
        st.blockedHost = (res && res.blockedHost) || "";
        st.cfChallenge = !!(res && res.cfChallenge);
      } else {
        st.cfChallenge = false;
        st.chapterData = res;
        if (st.chapters[idx] && res.cached) st.chapters[idx].cached = true;
        if (st.book && st.book.bookType === "comic" && st.comicMode !== "strip") {
          var pagesLen = Array.isArray(res.comicPages) ? res.comicPages.length : (Array.isArray(res.images) ? res.images.length : 0);
          st.comicPageIdx = pagesLen > 1 ? Math.min(pagesLen - 1, Math.round(targetRatio * (pagesLen - 1))) : 0;
        }
        flushReaderProgress({ ratio: targetRatio });
        triggerPreCache();
      }
      if (ui.view === "reader") {
        PW.renderReader();
        syncReaderLayoutAfterMount(targetRatio);
      }
    });
  }

  function syncReaderLayoutAfterMount(restoreRatio) {
    var st = rd();
    var targetRatio = typeof restoreRatio === "number" ? clampRatio(restoreRatio) : clampRatio(st.scrollRatio);
    if (st.book && st.book.bookType === "comic") {
      var cvp = $("rdViewport");
      if (cvp && st.comicMode === "strip") {
        if (targetRatio > 0) {
          var maxCScroll = Math.max(0, cvp.scrollHeight - cvp.clientHeight);
          restoringScroll = true;
          cvp.scrollTop = Math.round(maxCScroll * targetRatio);
          restoringScroll = false;
        }
        cvp.onscroll = function () {
          if (restoringScroll) return;
          st.comicUserScrolled = true;
          scheduleSaveProgress();
        };
      }
      if (PW.syncComicStageAfterMount) PW.syncComicStageAfterMount(targetRatio);
      return;
    }
    if (st.book && st.book.format === "pdf") return;
    var vp = $("rdViewport");
    var art = $("rdArticle");
    if (!vp || !art) return;

    if (st.pageMode === "paged") {
      var w = Math.max(320, vp.clientWidth - st.paddingH * 2);
      var colCount = st.cols === 2 ? 2 : 1;
      var gap = colCount === 2 ? 40 : 48;
      var colW = colCount === 2 ? Math.max(160, Math.floor((w - gap) / 2)) : w;
      art.style.width = w + "px";
      art.style.columnWidth = colW + "px";
      art.style.columnGap = gap + "px";
      art.style.padding = "0 " + st.paddingH + "px";
      var totalW = art.scrollWidth || w;
      var step = w + gap;
      st.pageCount = Math.max(1, Math.round((totalW + gap) / step));
      if (typeof restoreRatio === "number") {
        st.pageIdx = st.pageCount > 1 ? Math.min(st.pageCount - 1, Math.round(targetRatio * (st.pageCount - 1))) : 0;
      } else {
        st.pageIdx = Math.max(0, Math.min(st.pageCount - 1, st.pageIdx));
      }
      st.scrollRatio = st.pageCount > 1 ? clampRatio(st.pageIdx / (st.pageCount - 1)) : 0;
      art.style.transform = "translateX(-" + (st.pageIdx * step) + "px)";
      var ind = $("rdPageInd");
      if (ind) ind.textContent = "第 " + (st.pageIdx + 1) + " / " + st.pageCount + " 页";
    } else {
      art.style.width = "";
      art.style.columnWidth = "";
      art.style.columnGap = "";
      art.style.transform = "";
      art.style.padding = "0 " + st.paddingH + "px";
      if (targetRatio > 0) {
        var maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
        restoringScroll = true;
        vp.scrollTop = Math.round(maxScroll * targetRatio);
        restoringScroll = false;
      }
    }

    vp.onscroll = function () {
      if (restoringScroll) return;
      if (st.pageMode === "scroll") scheduleSaveProgress();
    };
  }

  function stepReaderPage(delta) {
    var st = rd();
    if (st.book && st.book.bookType === "comic" && PW.stepComicPage) {
      PW.stepComicPage(delta);
      return;
    }
    if (st.pageMode === "paged") {
      var nextPage = st.pageIdx + delta;
      if (nextPage >= 0 && nextPage < st.pageCount) {
        st.pageIdx = nextPage;
        syncReaderLayoutAfterMount();
        scheduleSaveProgress();
        return;
      }
    }
    if (delta > 0 && st.chapterIndex + 1 < st.chapters.length) {
      loadReaderChapter(st.chapterIndex + 1, 0);
    } else if (delta < 0 && st.chapterIndex > 0) {
      loadReaderChapter(st.chapterIndex - 1, 0);
    } else {
      toast(delta > 0 ? "已经是最后一章了" : "已经是第一章了");
    }
  }

  function formatChapterBodyHtml(data) {
    if (!data) return "";
    if (data.format === "md" && data.html) return data.html;
    var text = String(data.content || "").trim();
    if (!text) return "<p>（本章暂无正文内容）</p>";
    var st = rd();
    var ttsOn = st.tts && (st.tts.active || st.tts.playing || st.tts.paused);
    var activePara = ttsOn ? Number(st.tts.paragraphIndex) : -1;
    var paraIdx = 0;
    return text.split(/\n+/).map(function (line) {
      var t = line.trim();
      if (!t) return "";
      var idx = paraIdx++;
      var cls = "rd-para" + (idx === activePara ? " rd-para-active" : "");
      return '<p class="' + cls + '" data-rd-para="' + idx + '">' + esc(t) + "</p>";
    }).join("");
  }

  function tocListHtml() {
    var st = rd();
    var q = String(st.tocQuery || "").trim().toLowerCase();
    var rows = st.chapters.filter(function (c) {
      return !q || String(c.title || "").toLowerCase().indexOf(q) >= 0;
    });
    return rows.map(function (c) {
      return '<button class="rd-toc-item' + (c.index === st.chapterIndex ? " active" : "") + '" data-rd-ch="' + c.index + '">' +
        '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(c.title) + "</span>" +
        (c.cached ? '<span class="rd-cached-dot" title="已缓存"></span>' : "") +
      "</button>";
    }).join("");
  }

  function tocDrawerHtml() {
    var st = rd();
    if (!st.tocOpen) return "";
    return '<div class="rd-toc-drawer">' +
      '<div class="rd-ctrl-row">' +
        '<b id="rdTocCount">目录（' + st.chapters.length + " 章）</b>" +
        '<button class="btn tiny ghost" data-rd-act="toggleToc">关闭</button>' +
      "</div>" +
      '<input class="rd-input" id="rdTocSearch" placeholder="筛选章节标题…" value="' + esc(st.tocQuery) + '">' +
      '<div class="rd-toc-list" id="rdTocList">' +
        tocListHtml() +
      "</div>" +
    "</div>";
  }

  function typoPopoverHtml() {
    var st = rd();
    if (!st.typoOpen) return "";
    var optFont = function (v, l) { return '<option value="' + v + '"' + (st.fontFamily === v ? " selected" : "") + ">" + l + "</option>"; };
    return '<div class="rd-typo-popover">' +
      '<div class="rd-ctrl-row"><b>排版与阅读主题</b><button class="btn tiny ghost" data-rd-act="toggleTypo">收起</button></div>' +
      '<div class="rd-typo-row"><span>主题</span><div class="rd-chips">' +
        [["paper", "护眼纸张"], ["dark", "深色夜间"], ["glass", "透明毛玻璃"]].map(function (t) {
          return '<button class="rd-chip' + (st.theme === t[0] ? " active" : "") + '" data-rd-act="setTheme" data-rd-val="' + t[0] + '">' + t[1] + "</button>";
        }).join("") +
      "</div></div>" +
      '<div class="rd-typo-row"><span>翻页方式</span><div class="rd-chips">' +
        '<button class="rd-chip' + (st.pageMode === "scroll" ? " active" : "") + '" data-rd-act="setPageMode" data-rd-val="scroll">上下滚动</button>' +
        '<button class="rd-chip' + (st.pageMode === "paged" ? " active" : "") + '" data-rd-act="setPageMode" data-rd-val="paged">左右翻页</button>' +
      "</div></div>" +
      '<div class="rd-typo-row"><span>字体</span><select class="rd-select" id="rdFontSel">' +
        optFont("system", "系统默认") + optFont("serif", "宋体 / 衬线") + optFont("sans", "黑体 / 无衬线") + optFont("mono", "等宽字体") +
      "</select></div>" +
      '<div class="rd-typo-row"><span>字号 ' + st.fontSize + 'px</span><input type="range" id="rdFontSize" min="13" max="32" value="' + st.fontSize + '"></div>' +
      '<div class="rd-typo-row"><span>行距 ' + st.lineHeight + '</span><input type="range" id="rdLineHeight" min="1.3" max="2.5" step="0.05" value="' + st.lineHeight + '"></div>' +
      '<div class="rd-typo-row"><span>段距 ' + st.paraGap + 'px</span><input type="range" id="rdParaGap" min="4" max="32" value="' + st.paraGap + '"></div>' +
      '<div class="rd-typo-row"><span>左右边距 ' + st.paddingH + 'px</span><input type="range" id="rdPaddingH" min="16" max="120" step="4" value="' + st.paddingH + '"></div>' +
      '<div class="rd-typo-row"><span>分栏与缩进</span><div class="rd-ctrl-group">' +
        '<button class="rd-chip' + (st.cols === 1 ? " active" : "") + '" data-rd-act="setCols" data-rd-val="1">单栏</button>' +
        '<button class="rd-chip' + (st.cols === 2 ? " active" : "") + '" data-rd-act="setCols" data-rd-val="2">双栏</button>' +
        '<button class="rd-chip' + (st.indent ? " active" : "") + '" data-rd-act="toggleIndent">首行缩进</button>' +
      "</div></div>" +
      '<div class="rd-typo-row"><span>正文净化替换</span>' +
        PW.switchHtml("rdReplaceToggle", st.applyReplace !== false, true) +
      "</div>" +
    "</div>";
  }

  function renderReaderPage() {
    var st = rd();
    if (PW.ensureReaderMediaState) PW.ensureReaderMediaState();
    if (!st.book) {
      return '<div class="empty-state"><h3>还没有打开的书籍</h3>' +
        '<p>从书架、发现或聚合搜索选一本书即可开始阅读。</p>' +
        '<button class="btn primary" data-rd-tab="shelf">回到书架</button></div>';
    }

    var ch = st.chapters[st.chapterIndex] || {};
    var chTitle = (st.chapterData && st.chapterData.title) || ch.title || ("第 " + (st.chapterIndex + 1) + " 章");
    var isOnline = st.book.kind === "online";
    var isComic = st.book.bookType === "comic";
    var isPdf = st.book.format === "pdf";
    var clsWrap = "rd-reader-wrap rd-theme-" + st.theme + (st.immersive ? " rd-immersive" : "");

    var bodyHtml = "";
    if (st.loading) {
      bodyHtml = '<div class="empty-state"><p>正在加载章节内容…</p></div>';
    } else if (st.blockedHost || st.error) {
      bodyHtml = '<div style="padding:24px;max-width:720px;margin:0 auto;">' +
        '<div class="rd-blocked-banner">' +
          (st.blockedHost ? "<b>白名单拦截：</b>" + esc(st.blockedHost) + " · " : "") +
          esc(st.error || "加载失败") +
        "</div>" +
        '<div class="rd-ctrl-group" style="margin-top:12px;">' +
          (isOnline && st.cfChallenge ? '<button class="btn tiny primary" data-rd-act="shieldChapter">点击过盾并重试</button>' : "") +
          '<button class="btn tiny ' + (isOnline && st.cfChallenge ? "ghost" : "primary") + '" data-rd-act="reloadCh">重试本章</button>' +
          (isOnline ? '<button class="btn tiny ghost" data-rd-act="openSwitch">一键换源</button>' : "") +
        "</div></div>";
    } else if (isComic && PW.renderComicStage) {
      bodyHtml = PW.renderComicStage(st);
    } else if (isPdf && PW.renderPdfStage) {
      bodyHtml = PW.renderPdfStage(st);
    } else {
      var artCls = "rd-article" + (st.indent ? " rd-indent" : "") + (st.cols === 2 ? " rd-cols-2" : "") + (st.pageMode === "paged" ? " paged" : "");
      var artStyle = "font-family:" + (FONT_MAP[st.fontFamily] || FONT_MAP.system) +
        ";font-size:" + st.fontSize + "px;line-height:" + st.lineHeight +
        ";--rd-para-gap:" + st.paraGap + "px;";
      bodyHtml = '<article class="' + artCls + '" id="rdArticle" style="' + artStyle + '">' +
        '<h2 class="rd-ch-title">' + esc(chTitle) + "</h2>" +
        formatChapterBodyHtml(st.chapterData) +
      "</article>";
    }

    var hitzones = (!isComic && !isPdf && st.pageMode === "paged" && !st.loading && !st.error)
      ? '<div class="rd-hitzone prev" data-rd-act="pagePrev" title="上一页"></div>' +
        '<div class="rd-hitzone mid" data-rd-act="toggleTypo" title="排版设置"></div>' +
        '<div class="rd-hitzone next" data-rd-act="pageNext" title="下一页"></div>'
      : "";

    var comicCtrls = isComic
      ? '<div class="rd-ctrl-group">' +
          '<button class="rd-chip' + (st.comicMode === "strip" ? " active" : "") + '" data-rd-act="setComicMode" data-rd-val="strip">条漫</button>' +
          '<button class="rd-chip' + (st.comicMode === "single" ? " active" : "") + '" data-rd-act="setComicMode" data-rd-val="single">单页</button>' +
          '<button class="rd-chip' + (st.comicMode === "double" ? " active" : "") + '" data-rd-act="setComicMode" data-rd-val="double">双页</button>' +
          '<button class="rd-chip' + (st.comicScale === "fit-width" ? " active" : "") + '" data-rd-act="setComicScale" data-rd-val="fit-width">适宽</button>' +
          '<button class="rd-chip' + (st.comicScale === "fit-height" ? " active" : "") + '" data-rd-act="setComicScale" data-rd-val="fit-height">适高</button>' +
          '<button class="rd-chip' + (st.comicScale === "original" ? " active" : "") + '" data-rd-act="setComicScale" data-rd-val="original">原寸</button>' +
        "</div>"
      : "";

    var comicPagesLen = (isComic && st.chapterData && Array.isArray(st.chapterData.comicPages))
      ? st.chapterData.comicPages.length
      : ((isComic && st.chapterData && Array.isArray(st.chapterData.images)) ? st.chapterData.images.length : 0);
    var footLabel = isComic
      ? ((st.comicMode !== "strip" && comicPagesLen > 0 ? ("第 " + (st.comicPageIdx + 1) + " / " + comicPagesLen + " 页 · ") : "") +
          "第 " + (st.chapterIndex + 1) + " / " + Math.max(1, st.chapters.length) + " 话")
      : ((st.pageMode === "paged" ? ("第 " + (st.pageIdx + 1) + " / " + st.pageCount + " 页 · ") : "") +
          "第 " + (st.chapterIndex + 1) + " / " + Math.max(1, st.chapters.length) + " 章");

    var ttsBar = (!isComic && !isPdf && PW.renderTtsBar) ? PW.renderTtsBar(st) : "";

    return '<div class="' + clsWrap + '">' +
      '<div class="rd-topbar">' +
        '<button class="btn tiny ghost" data-rd-act="backShelf">← 书架</button>' +
        '<div class="rd-topbar-title">' + esc(st.book.name) + '<span class="rd-topbar-sub">' + esc(chTitle) + "</span></div>" +
        '<div class="rd-ctrl-group">' +
          (!isPdf ? '<button class="btn tiny ghost" data-rd-act="toggleToc">目录</button>' : "") +
          (isOnline ? '<button class="btn tiny ghost" data-rd-act="openSwitch">换源</button>' : "") +
          (isOnline && !isComic ? '<button class="btn tiny ghost" data-rd-act="cacheMore" title="缓存后续10章">缓存</button>' : "") +
          (isOnline && !isComic ? '<button class="btn tiny ghost" data-rd-act="clearCache" title="清理本书缓存">清缓</button>' : "") +
          comicCtrls +
          (!isComic && !isPdf ? '<button class="btn tiny ' + (st.tts && st.tts.open ? "primary" : "ghost") + '" data-rd-act="toggleTtsBar">听书</button>' : "") +
          (!isComic && !isPdf ? '<button class="btn tiny ' + (S.settings && S.settings.readerFloatVisible ? "primary" : "ghost") + '" data-rd-act="toggleFloat">浮窗</button>' : "") +
          (!isComic && !isPdf ? '<button class="btn tiny ' + (!(S.settings && S.settings.readerIslandLine === false) ? "primary" : "ghost") + '" data-rd-act="toggleIslandLine">微读</button>' : "") +
          (!isComic && !isPdf ? '<button class="btn tiny ghost" data-rd-act="toggleTypo">排版/主题</button>' : "") +
          '<button class="btn tiny ghost" data-rd-act="toggleImmersive">' + (st.immersive ? "退出全屏" : "全屏") + "</button>" +
        "</div>" +
      "</div>" +
      ttsBar +
      '<div class="rd-viewport' + (!isComic && !isPdf && st.pageMode === "paged" ? " paged" : "") + (isPdf ? " rd-viewport-pdf" : "") + '" id="rdViewport">' +
        bodyHtml + hitzones +
      "</div>" +
      tocDrawerHtml() +
      (!isComic && !isPdf ? typoPopoverHtml() : "") +
      (isPdf ? "" : ('<div class="rd-footbar">' +
        '<button class="btn tiny ghost" data-rd-act="prevCh"' + (st.chapterIndex <= 0 ? " disabled" : "") + ">" + (isComic ? "上一话" : "上一章") + "</button>" +
        '<span id="rdPageInd">' + footLabel + "</span>" +
        '<button class="btn tiny ghost" data-rd-act="nextCh"' + (st.chapterIndex + 1 >= st.chapters.length ? " disabled" : "") + ">" + (isComic ? "下一话" : "下一章") + "</button>" +
      "</div>")) +
    "</div>";
  }

  function openReaderShield(opts, onSuccess) {
    toast("正在打开网页过盾窗口，请在弹窗内完成人机验证…");
    return PW.readerApi("/v1/reader/shield", {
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

  function handleReaderShieldClick(target, cbs) {
    var act = target && target.dataset && target.dataset.rdAct;
    if (!act) return false;
    var st = rd();
    var c = cbs || {};
    if (act === "shieldSrc") {
      var sid = target.dataset.rdId || "";
      openReaderShield({ sourceId: sid }, function () {
        st.sources.forEach(function (s) { if (s.id === sid) s.pingNote = "已过盾 · WebView2 代抓就绪"; });
        if (ui.view === "reader" && PW.renderReader) PW.renderReader();
      });
      return true;
    }
    if (act === "shieldExplore") {
      openReaderShield({ sourceId: st.exploreSourceId }, function () {
        if (c.fetchExplore) c.fetchExplore(st.exploreSourceId, st.exploreCategoryId, st.explorePage);
      });
      return true;
    }
    if (act === "shieldDetail" && st.detail) {
      openReaderShield({ sourceId: st.detail.sourceId, url: st.detail.detailUrl }, function () {
        if (c.openOnlineDetail) c.openOnlineDetail(st.detail.sourceId, st.detail.detailUrl);
      });
      return true;
    }
    if (act === "shieldSearchSrc") {
      openReaderShield({ sourceId: target.dataset.rdId || "" }, function () {
        if (c.runSearch) c.runSearch(st.searchQuery);
      });
      return true;
    }
    if (act === "shieldChapter" && st.book) {
      var curCh = st.chapters[st.chapterIndex] || {};
      openReaderShield({ sourceId: st.book.sourceId || "", url: curCh.url || st.book.tocUrl || st.book.detailUrl || "" }, function () {
        if ((!st.chapters || !st.chapters.length) && c.openShelfBook) c.openShelfBook(st.book.id);
        else loadReaderChapter(st.chapterIndex, 0);
      });
      return true;
    }
    return false;
  }

  function runProgressiveReaderSearch(query) {
    var st = rd();
    var q = String(query || st.searchQuery || "").trim();
    if (!q) { toast("先输入想搜的书名或作者", "warn"); return; }
    st.searchQuery = q;
    st.subTab = "search";
    st.searchResults = [];
    st.searchStatus = [];
    var enabled = (st.sources || []).filter(function (s) { return s.enabled && s.search && s.search.url; });
    if (st.searchSourceId) enabled = enabled.filter(function (s) { return s.id === st.searchSourceId; });
    var seq = (st.searchSeq || 0) + 1;
    st.searchSeq = seq;
    st.searchLoading = true;
    st.searchDone = 0;
    st.searchTotal = Math.max(1, enabled.length);
    if (ui.view === "reader" && PW.renderReader) PW.renderReader();

    if (enabled.length <= 1) {
      var singleUrl = "/v1/reader/search?q=" + encodeURIComponent(q) + "&page=1&timeoutMs=8000"
        + (enabled.length === 1 ? ("&sourceIds=" + encodeURIComponent(enabled[0].id)) : "");
      PW.readerApi(singleUrl).then(function (res) {
        if (st.searchSeq !== seq) return;
        st.searchLoading = false;
        st.searchDone = 1;
        if (res && res.ok) {
          st.searchResults = res.results || [];
          st.searchStatus = res.sourceStatus || [];
        } else {
          toast((res && res.error) || "搜索失败", "warn");
        }
        if (ui.view === "reader" && PW.renderReader) PW.renderReader();
      });
      return;
    }

    var cursor = 0;
    function runWorker() {
      if (st.searchSeq !== seq || cursor >= enabled.length) return Promise.resolve();
      var src = enabled[cursor++];
      var url = "/v1/reader/search?q=" + encodeURIComponent(q) + "&page=1&timeoutMs=8000&sourceIds=" + encodeURIComponent(src.id);
      return PW.readerApi(url).then(function (res) {
        if (st.searchSeq !== seq) return;
        if (res && res.ok) {
          if (Array.isArray(res.results)) st.searchResults = st.searchResults.concat(res.results);
          if (Array.isArray(res.sourceStatus)) st.searchStatus = st.searchStatus.concat(res.sourceStatus);
        } else {
          st.searchStatus.push({
            sourceId: src.id,
            sourceName: src.name,
            ok: false,
            error: (res && res.error) || "请求失败",
            cfChallenge: !!(res && res.cfChallenge),
            blockedHost: (res && res.blockedHost) || "",
          });
        }
        st.searchDone = (st.searchDone || 0) + 1;
        if (st.searchDone >= st.searchTotal) st.searchLoading = false;
        if (ui.view === "reader" && PW.renderReader) PW.renderReader();
        return runWorker();
      });
    }
    var pool = Math.min(4, enabled.length);
    for (var i = 0; i < pool; i++) runWorker();
  }

  function openReaderOnlineDetailFast(sourceId, detailUrl) {
    var st = rd();
    var seq = (st.detailSeq || 0) + 1;
    st.detailSeq = seq;
    st.subTab = "detail";
    st.detail = { sourceId: sourceId, detailUrl: detailUrl, name: "加载中…", chapters: [], loading: true };
    if (ui.view === "reader" && PW.renderReader) PW.renderReader();

    PW.readerApi("/v1/reader/detail?sourceId=" + encodeURIComponent(sourceId) + "&detailUrl=" + encodeURIComponent(detailUrl) + "&initialTocPages=1").then(function (res) {
      if (st.detailSeq !== seq) return;
      if (!res || !res.ok) {
        st.detail = {
          sourceId: sourceId,
          detailUrl: detailUrl,
          name: "详情加载失败",
          intro: (res && res.error) || "",
          blockedHost: (res && res.blockedHost) || "",
          cfChallenge: !!(res && res.cfChallenge),
          chapters: [],
        };
        if (ui.view === "reader" && PW.renderReader) PW.renderReader();
        return;
      }
      st.detail = res;
      if (res.tocPartial) {
        st.detail.tocLoading = true;
        if (ui.view === "reader" && PW.renderReader) PW.renderReader();
        PW.readerApi("/v1/reader/toc?sourceId=" + encodeURIComponent(sourceId) + "&tocUrl=" + encodeURIComponent(res.tocUrl || detailUrl)).then(function (tocRes) {
          if (st.detailSeq !== seq) return;
          if (tocRes && tocRes.ok && Array.isArray(tocRes.chapters)) {
            if (st.detail && st.detail.sourceId === sourceId && st.detail.detailUrl === detailUrl) {
              st.detail.chapters = tocRes.chapters;
              st.detail.chapterCount = tocRes.chapters.length;
              st.detail.tocPartial = false;
              st.detail.tocLoading = false;
              st.detail.tocTruncated = !!tocRes.tocTruncated;
            }
            if (st.book && st.book.sourceId === sourceId && (st.book.detailUrl === detailUrl || st.book.tocUrl === res.tocUrl)) {
              st.chapters = tocRes.chapters;
            }
          } else if (st.detail) {
            st.detail.tocLoading = false;
          }
          if (ui.view === "reader" && PW.renderReader) PW.renderReader();
        });
        return;
      }
      if (ui.view === "reader" && PW.renderReader) PW.renderReader();
    });
  }

  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("pagehide", function () { flushReaderProgress({ keepalive: true }); });
    window.addEventListener("beforeunload", function () { flushReaderProgress({ keepalive: true }); });
  }
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) flushReaderProgress({ keepalive: true });
    });
  }

  PW.flushReaderProgress = flushReaderProgress;
  PW.handleReaderShieldClick = handleReaderShieldClick;
  PW.loadReaderChapter = loadReaderChapter;
  PW.loadReaderPrefs = loadReaderPrefs;
  PW.openReaderOnlineDetailFast = openReaderOnlineDetailFast;
  PW.openReaderShield = openReaderShield;
  PW.pushReaderLiveSnapshot = pushReaderLiveSnapshot;
  PW.renderReaderPage = renderReaderPage;
  PW.runProgressiveReaderSearch = runProgressiveReaderSearch;
  PW.saveReaderPrefs = saveReaderPrefs;
  PW.scheduleSaveProgress = scheduleSaveProgress;
  PW.stepReaderPage = stepReaderPage;
  PW.syncLocalBookProgress = syncLocalBookProgress;
  PW.syncReaderLayoutAfterMount = syncReaderLayoutAfterMount;
  PW.updateReaderTocList = function () {
    var list = $("rdTocList");
    if (list) list.innerHTML = tocListHtml();
    var cnt = $("rdTocCount");
    if (cnt) cnt.textContent = "目录（" + rd().chapters.length + " 章）";
  };
})();
