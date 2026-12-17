/* Loom（织境）控制面板模块：views-reader-studio（§3.6 R4 书源/漫画源写源工作台：规则编辑器 / 分步调试日志器 / Legado 复杂规则 AI 一键改写） */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var S = PW.S, ui = PW.ui, send = PW.send, $ = PW.$, esc = PW.esc, toast = PW.toast;

  var EXAMPLE_TEXT_TEMPLATE = {
    schema: "penguin.book.source/1",
    id: "example-books",
    name: "示例书站",
    group: "小说",
    type: "text",
    enabled: true,
    baseUrl: "https://www.example.com",
    allowedHosts: ["www.example.com"],
    headers: { Referer: "https://www.example.com/" },
    explore: {
      url: "{{baseUrl}}/category/{{categoryId}}?page={{page}}",
      categories: [{ name: "玄幻", id: "xuanhuan" }],
      list: "@css:.book-item",
      name: "@css:.title@text",
      author: "@css:.author@text",
      cover: "@css:img@attr:src",
      detailUrl: "@css:a@href"
    },
    search: {
      url: "{{baseUrl}}/search?q={{key}}&page={{page}}",
      list: "@css:.result-item",
      name: "@css:.title@text",
      author: "@css:.author@text",
      cover: "@css:img@attr:src",
      detailUrl: "@css:a@href"
    },
    detail: {
      name: "@css:h1.book-title@text",
      author: "@css:.book-author@text",
      cover: "@css:.book-cover img@attr:src",
      intro: "@css:.intro@text",
      tocUrl: "@css:.toc-link@href || {{detailUrl}}"
    },
    toc: {
      list: "@css:.chapter-list a",
      name: "@text",
      url: "@href",
      nextPage: "@css:.next@href"
    },
    content: {
      text: "@css:#content@html##<br\\s*/?>##\\n",
      images: null,
      nextPage: "@css:.next-page@href"
    },
    replaceRules: []
  };

  var EXAMPLE_COMIC_TEMPLATE = {
    schema: "penguin.book.source/1",
    id: "example-comics",
    name: "示例漫画站",
    group: "漫画",
    type: "comic",
    enabled: true,
    baseUrl: "https://comic.example.com",
    allowedHosts: ["comic.example.com", "img.example.com"],
    headers: { Referer: "https://comic.example.com/" },
    explore: {
      url: "{{baseUrl}}/list/{{categoryId}}?page={{page}}",
      categories: [{ name: "热血", id: "hot" }],
      list: "@css:.comic-card",
      name: "@css:.title@text",
      author: "@css:.author@text",
      cover: "@css:img@attr:src",
      detailUrl: "@css:a@href"
    },
    search: {
      url: "{{baseUrl}}/search?q={{key}}&page={{page}}",
      list: "@css:.comic-card",
      name: "@css:.title@text",
      author: "@css:.author@text",
      cover: "@css:img@attr:src",
      detailUrl: "@css:a@href"
    },
    detail: {
      name: "@css:h1.comic-title@text",
      author: "@css:.comic-author@text",
      cover: "@css:.comic-cover img@attr:src",
      intro: "@css:.intro@text",
      tocUrl: "{{detailUrl}}"
    },
    toc: {
      list: "@css:.ep-list a",
      name: "@text",
      url: "@href",
      nextPage: ""
    },
    content: {
      text: null,
      images: "@css:.comic-pages img@attr:src",
      nextPage: ""
    },
    replaceRules: []
  };

  function rd() {
    return ui.reader;
  }

  function renderStudioHost() {
    if (ui.view === "ai" && ui.aiSubTab === "reader-source" && PW.renderAiWorkbench) {
      PW.renderAiWorkbench();
    } else if (ui.view === "reader" && PW.renderReader) {
      PW.renderReader();
    }
  }

  function isStudioVisible() {
    return (ui.view === "ai" && ui.aiSubTab === "reader-source") || (ui.view === "reader" && rd().subTab === "studio");
  }

  function studio() {
    var st = rd();
    if (!st.studio) {
      st.studio = {
        draftText: JSON.stringify(EXAMPLE_TEXT_TEMPLATE, null, 2),
        sourceId: "",
        step: "all",
        query: "",
        categoryId: "",
        detailUrl: "",
        chapterUrl: "",
        checkImages: true,
        debugBusy: false,
        debugResult: null,
        aiMode: "rewrite",
        aiBaseUrl: "",
        aiSample: "",
        aiHint: "",
        aiBusy: false,
        aiStatus: "",
        aiError: "",
        parseError: "",
        dirty: false
      };
    }
    return st.studio;
  }

  function detectNeedsRewrite(obj) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
    var out = [];
    var seen = {};
    var add = function (field, reason, rule) {
      if (seen[field]) return;
      seen[field] = true;
      out.push({ field: field, reason: reason, rule: rule });
    };
    var sections = {
      explore: ["url", "list", "name", "author", "cover", "detailUrl"],
      search: ["url", "list", "name", "author", "cover", "detailUrl"],
      detail: ["name", "author", "cover", "intro", "tocUrl"],
      toc: ["list", "name", "url", "nextPage"],
      content: ["text", "images", "nextPage"]
    };
    Object.keys(sections).forEach(function (secName) {
      var sec = obj[secName];
      if (!sec || typeof sec !== "object" || Array.isArray(sec)) return;
      sections[secName].forEach(function (k) {
        var val = sec[k];
        if (typeof val !== "string") return;
        var rule = val.trim();
        if (!rule) return;
        var field = secName + "." + k;
        if (/^@XPath:/i.test(rule) || /^\/\//.test(rule)) {
          add(field, "XPath 规则需改写为 @css: 或 JSONPath", rule);
        } else if (/@put:\s*\{|@get:\s*\{/i.test(rule)) {
          add(field, "@put/@get 跨规则状态需改写", rule);
        } else if (/(?:<js>|@js:)/i.test(rule) && /\b(?:java|Packages|org\.jsoup|Jsoup|cookie|cache|source)\s*\./i.test(rule)) {
          add(field, "脚本依赖 Rhino/java.*/Jsoup API，需改写为 pw.* 沙箱脚本", rule);
        }
      });
    });
    if (Array.isArray(obj.needsRewrite)) {
      obj.needsRewrite.forEach(function (it) {
        if (it && it.field && !seen[it.field]) {
          add(it.field, it.reason || "需改写", it.rule || "");
        }
      });
    }
    return out;
  }

  function parseDraft() {
    var ds = studio();
    try {
      var obj = JSON.parse(ds.draftText || "{}");
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        ds.parseError = "根节点必须是 JSON 对象";
        return null;
      }
      if (obj.schema !== "penguin.book.source/1") {
        ds.parseError = "schema 必须为 penguin.book.source/1";
        return obj;
      }
      if (!String(obj.id || "").trim() || !String(obj.name || "").trim() || !String(obj.baseUrl || "").trim()) {
        ds.parseError = "请补齐 id、name 与 baseUrl";
        return obj;
      }
      if (obj.timeoutMs !== undefined && obj.timeoutMs !== null && obj.timeoutMs !== "") {
        var tNum = Number(obj.timeoutMs);
        if (!isFinite(tNum) || tNum < 1000 || tNum > 60000) {
          ds.parseError = "timeoutMs 须为 1000～60000 毫秒";
          return obj;
        }
      }
      ds.parseError = "";
      return obj;
    } catch (err) {
      ds.parseError = "JSON 语法错误：" + (err && err.message ? err.message : String(err));
      return null;
    }
  }

  function updateDraftFromObj(obj, syncTextarea) {
    var ds = studio();
    ds.draftText = JSON.stringify(obj, null, 2);
    ds.dirty = true;
    parseDraft();
    if (syncTextarea) {
      var ta = $("rdStudioJson");
      if (ta) ta.value = ds.draftText;
    }
  }

  function patchDraftField(mutator) {
    var obj = parseDraft();
    if (!obj) {
      toast("当前 JSON 语法无效，请先修复后再同步表单字段", "warn");
      return;
    }
    mutator(obj);
    updateDraftFromObj(obj, false);
    if (isStudioVisible()) renderStudioHost();
  }

  function readerStudioOpenSource(src, opts) {
    var ds = studio();
    var target = src || EXAMPLE_TEXT_TEMPLATE;
    ds.draftText = JSON.stringify(target, null, 2);
    ds.sourceId = src && src.id ? String(src.id) : "";
    ds.debugResult = null;
    ds.aiError = "";
    ds.aiStatus = "";
    ds.dirty = false;
    var rw = detectNeedsRewrite(target);
    if (opts && opts.aiMode) {
      ds.aiMode = opts.aiMode;
    } else if (rw.length > 0) {
      ds.aiMode = "rewrite";
    } else if (src) {
      ds.aiMode = "fix";
    }
    parseDraft();
    rd().subTab = "studio";
    ui.aiSubTab = "reader-source";
    if (PW.renderAiWorkbench && !(opts && opts.stayInReader)) {
      ui.view = "ai";
      if (PW.renderAll) PW.renderAll();
      else PW.renderAiWorkbench();
    } else if (ui.view === "reader" && PW.renderReader) {
      PW.renderReader();
    }
  }

  function readerStudioNewTemplate(bookType) {
    var tpl = bookType === "comic" ? EXAMPLE_COMIC_TEMPLATE : EXAMPLE_TEXT_TEMPLATE;
    var blank = JSON.parse(JSON.stringify(tpl));
    blank.id = (bookType === "comic" ? "custom-comic-" : "custom-book-") + String(Date.now()).slice(-4);
    blank.name = bookType === "comic" ? "新建漫画源" : "新建文字书源";
    blank.group = bookType === "comic" ? "漫画" : "自定义";
    readerStudioOpenSource(blank, { aiMode: "generate" });
  }

  function readerStudioAddBlockedHost(host) {
    var clean = String(host || "").trim().toLowerCase();
    if (!clean) return false;
    var obj = parseDraft();
    if (!obj) {
      toast("草稿 JSON 语法有误，无法自动补入白名单", "warn");
      return false;
    }
    if (!Array.isArray(obj.allowedHosts)) obj.allowedHosts = [];
    var exists = obj.allowedHosts.some(function (h) { return String(h || "").trim().toLowerCase() === clean; });
    if (!exists) obj.allowedHosts.push(clean);
    updateDraftFromObj(obj, false);
    toast("已将 " + clean + " 加入草稿 allowedHosts（保存或重新调试即可生效）");
    if (isStudioVisible()) renderStudioHost();
    return true;
  }

  function runDebug() {
    var ds = studio();
    if (ds.debugBusy) return;
    var obj = null;
    try {
      obj = JSON.parse(ds.draftText || "");
    } catch (err) {
      ds.parseError = "JSON 语法错误：" + (err && err.message ? err.message : String(err));
      toast(ds.parseError, "warn");
      renderStudioHost();
      return;
    }
    ds.debugBusy = true;
    ds.debugResult = null;
    renderStudioHost();

    PW.readerApi("/v1/reader/debug", {
      method: "POST",
      body: {
        source: obj,
        step: ds.step || "all",
        query: ds.query || "",
        categoryId: ds.categoryId || "",
        detailUrl: ds.detailUrl || "",
        chapterUrl: ds.chapterUrl || "",
        checkImages: ds.checkImages !== false
      }
    }).then(function (res) {
      ds.debugBusy = false;
      if (res && res.logs) {
        ds.debugResult = res;
        if (res.source) {
          ds.draftText = JSON.stringify(res.source, null, 2);
          parseDraft();
        }
        if (res.artifacts) {
          if (!ds.detailUrl && res.artifacts.detailUrl) ds.detailUrl = res.artifacts.detailUrl;
          if (!ds.chapterUrl && res.artifacts.chapterUrl) ds.chapterUrl = res.artifacts.chapterUrl;
        }
      } else {
        ds.debugResult = {
          ok: false,
          blockedHosts: [],
          needsRewrite: detectNeedsRewrite(obj),
          errors: [(res && res.error) || "调试请求失败"],
          logs: [{ step: ds.step || "all", stage: "request", level: "error", message: (res && res.error) || "调试请求失败" }],
          summary: { total: 1, ok: 0, warn: 0, error: 1, blocked: 0, rewrite: 0 }
        };
      }
      if (isStudioVisible()) renderStudioHost();
    }).catch(function (err) {
      var msg = (err && err.message) ? err.message : String(err || "调试请求异常");
      ds.debugBusy = false;
      ds.debugResult = {
        ok: false,
        blockedHosts: [],
        needsRewrite: detectNeedsRewrite(obj),
        errors: [msg],
        logs: [{ step: ds.step || "all", stage: "request", level: "error", message: msg }],
        summary: { total: 1, ok: 0, warn: 0, error: 1, blocked: 0, rewrite: 0 }
      };
      if (isStudioVisible()) renderStudioHost();
    });
  }

  function saveStudioDraft() {
    var ds = studio();
    var obj = parseDraft();
    if (!obj || ds.parseError) {
      toast(ds.parseError || "草稿校验未通过，无法保存", "warn");
      return;
    }
    PW.readerApi("/v1/reader/sources/import", {
      method: "POST",
      body: { source: obj }
    }).then(function (res) {
      if (res && res.ok) {
        rd().sources = res.sources || [];
        ds.sourceId = obj.id;
        ds.dirty = false;
        toast("已保存书源「" + obj.name + "」");
        renderStudioHost();
      } else {
        var msg = (res && res.errors && res.errors[0] && res.errors[0].error) || (res && res.error) || "保存失败";
        toast(msg, "warn");
      }
    });
  }

  function triggerAiAssist(modeOverride) {
    var ds = studio();
    if (S.settings && S.settings.videoAiAssist === false) {
      toast("AI 辅助写源已关闭（video_ai_assist=0）", "warn");
      return;
    }
    if (ds.aiBusy) return;
    if (modeOverride) ds.aiMode = modeOverride;
    var mode = (ds.aiMode === "fix" || ds.aiMode === "generate") ? ds.aiMode : "rewrite";
    var curSource = null;
    try { curSource = JSON.parse(ds.draftText || ""); } catch (e) { curSource = ds.draftText || ""; }
    var needsRewrite = (curSource && typeof curSource === "object") ? detectNeedsRewrite(curSource) : [];

    if (mode === "generate" && !String(ds.aiBaseUrl || "").trim() && !String(ds.aiSample || "").trim() && !String(ds.aiHint || "").trim()) {
      toast("请至少填写目标站点 baseUrl、响应样本或生成要求", "warn");
      return;
    }
    if (mode === "rewrite" && (!curSource || typeof curSource !== "object")) {
      toast("请先在上方编辑器填入或载入待改写的书源 JSON", "warn");
      return;
    }

    ds.aiBusy = true;
    ds.aiError = "";
    ds.aiStatus = mode === "rewrite"
      ? "正在把 @XPath / Rhino java.* / @put 规则一键改写为 penguin.book.source/1…"
      : (mode === "fix" ? "正在结合调试日志与白名单修复书源规则…" : "正在生成 penguin.book.source/1 源规则…");
    renderStudioHost();

    var dbg = ds.debugResult;
    var bookType = (curSource && typeof curSource === "object" && curSource.type === "comic") ? "comic" : "text";
    send({
      cmd: "reader",
      action: "aiAssist",
      mode: mode,
      bookType: bookType,
      baseUrl: ds.aiBaseUrl || (curSource && typeof curSource === "object" ? (curSource.baseUrl || "") : ""),
      source: curSource,
      sampleHtml: ds.aiSample || "",
      debugLogs: dbg && Array.isArray(dbg.logs) ? dbg.logs.slice(-30) : [],
      blockedHosts: dbg && Array.isArray(dbg.blockedHosts) ? dbg.blockedHosts : [],
      needsRewrite: needsRewrite,
      hint: ds.aiHint || ""
    });
  }

  function rewriteBannerHtml(needsRewrite) {
    if (!needsRewrite || !needsRewrite.length) return "";
    var aiOn = !(S.settings && S.settings.videoAiAssist === false);
    return '<div class="rd-rewrite-banner">' +
      '<div class="vid-ctrl-row">' +
        '<b>检测到 ' + needsRewrite.length + ' 项不可直转 Legado 规则（需改写）：</b>' +
        (aiOn
          ? '<button class="btn tiny primary" data-rdstudio-action="runAiRewrite">一键交 AI 改写</button>'
          : '<span class="rd-card-sub">（AI 辅助已关闭，可手工改写为 @css:/JSONPath/pw.*）</span>') +
      "</div>" +
      '<div class="rd-rewrite-list">' + needsRewrite.map(function (it) {
        return '<div class="rd-rewrite-item"><code>' + esc(it.field) + "</code> · " + esc(it.reason || "需改写") +
          (it.rule ? ' <code class="rd-rewrite-rule">' + esc(String(it.rule).slice(0, 120)) + "</code>" : "") + "</div>";
      }).join("") + "</div>" +
    "</div>";
  }

  function debugLogsHtml(ds) {
    if (ds.debugBusy) {
      return '<div class="empty-state" style="padding:20px 10px;"><p>正在按步骤执行白名单与书源规则调试…</p></div>';
    }
    var res = ds.debugResult;
    if (!res) {
      return '<div class="empty-state" style="padding:20px 10px;"><p>选择调试步骤（推荐先跑「全链路」），实时查看 HTTP 响应、规则抽取预览、被拦域名与 Legado 需改写项。</p></div>';
    }

    var blocked = Array.isArray(res.blockedHosts) ? res.blockedHosts : [];
    var blockedHtml = blocked.length
      ? '<div class="vid-blocked-banner" style="flex-direction:column;align-items:stretch;">' +
          '<div><b>检测到 ' + blocked.length + ' 个域名未在白名单内（已严格拦截）：</b></div>' +
          '<div class="vid-ctrl-group" style="flex-wrap:wrap;margin-top:4px;">' +
            blocked.map(function (h) {
              return '<span class="vid-blocked-chip"><code>' + esc(h) + "</code>" +
                '<button class="btn tiny primary" data-rdstudio-allow-host="' + esc(h) + '">+ 加入草稿白名单</button></span>';
            }).join("") +
          "</div></div>"
      : "";
    var cfHtml = res.cfChallenge
      ? '<div class="vid-blocked-banner">' +
          '<div><b>检测到 Cloudflare 人机验证：</b>' + esc(res.challengeHost || res.challengeUrl || "目标站点") + "</div>" +
          '<button class="btn tiny primary" data-rdstudio-action="shieldAndDebug">点击过盾并重新调试</button>' +
        "</div>"
      : "";

    var sum = res.summary || { total: 0, ok: 0, warn: 0, error: 0, blocked: 0, rewrite: 0 };
    var statusText = res.ok
      ? "全部通过"
      : (sum.blocked > 0 ? ("拦截 " + sum.blocked + " 项")
        : (sum.error > 0 ? ("异常 " + sum.error + " 项") : ("需改写 " + (sum.rewrite || 0) + " 项")));
    var summaryBar = '<div class="vid-dbg-summary">' +
      '<span class="vid-status-pill ' + (res.ok ? "ok" : ((sum.blocked > 0 || sum.rewrite > 0) ? "blocked" : "err")) + '">' + statusText + "</span>" +
      '<span class="vid-card-sub">共 ' + sum.total + " 步 · 成功 " + sum.ok + " · 警告 " + sum.warn + " · 失败 " + sum.error + " · 拦截 " + sum.blocked + (sum.rewrite ? " · 需改写 " + sum.rewrite : "") + "</span>" +
    "</div>";

    var rows = (res.logs || []).map(function (item) {
      var lvl = item.level || "info";
      var badgeCls = lvl === "ok" ? "ok" : (lvl === "blocked" ? "blocked" : (lvl === "error" ? "err" : (lvl === "warn" ? "warn" : "info")));
      var lvlLabel = lvl === "ok" ? "通过" : (lvl === "blocked" ? "已拦截" : (lvl === "error" ? "错误" : (lvl === "warn" ? "警告" : "信息")));
      var details = "";
      if (item.rawSnippet || item.extractedPreview || item.rule) {
        details = '<details class="vid-dbg-details"><summary>查看请求/抽取详情</summary>' +
          (item.rule ? '<div class="vid-dbg-kv"><b>规则：</b><code>' + esc(item.rule) + "</code></div>" : "") +
          (item.extractedPreview ? '<pre class="vid-dbg-pre">' + esc(item.extractedPreview) + "</pre>" : "") +
          (item.rawSnippet ? '<pre class="vid-dbg-pre">' + esc(item.rawSnippet) + "</pre>" : "") +
        "</details>";
      }
      return '<div class="vid-dbg-log lvl-' + esc(lvl) + '">' +
        '<div class="vid-dbg-log-head">' +
          '<span class="vid-status-pill ' + badgeCls + '">' + lvlLabel + "</span>" +
          "<b>" + esc(item.step || "") + (item.stage ? " / " + esc(item.stage) : "") + "</b>" +
          (item.ms ? '<span class="vid-card-sub">' + item.ms + "ms</span>" : "") +
          (item.blockedHost ? '<span class="vid-blocked-host-tag">拦截域名: ' + esc(item.blockedHost) + "</span>" : "") +
          (item.rewriteField ? '<span class="vid-blocked-host-tag">需改写: ' + esc(item.rewriteField) + "</span>" : "") +
        "</div>" +
        '<div class="vid-dbg-log-msg">' + esc(item.message || "") + "</div>" +
        (item.url ? '<div class="vid-dbg-log-url" title="' + esc(item.url) + '">' + esc(item.url) + "</div>" : "") +
        details +
      "</div>";
    }).join("");

    return blockedHtml + cfHtml + summaryBar + '<div class="vid-dbg-list">' + rows + "</div>";
  }

  function aiAssistPanelHtml(ds) {
    if (S.settings && S.settings.videoAiAssist === false) {
      return '<div class="vid-studio-card">' +
        '<div class="vid-ctrl-row"><b>AI 写/修书源 &amp; Legado 复杂规则改写</b>' +
          '<button class="btn tiny ghost" data-view="settings">去系统设置开启</button></div>' +
        '<p class="vid-card-sub" style="margin:6px 0 0;">当前配置了 <code>video_ai_assist=0</code>，AI 改写/写源入口已停用；规则编辑器与分步调试器仍可完全离线独立使用。</p>' +
      "</div>";
    }

    var aiCfg = (S.settings && S.settings.lyric && S.settings.lyric.ai) || {};
    var curProv = aiCfg.provider || {};
    var modelLabel = (curProv.name ? curProv.name + " · " : "") + (curProv.model || "未选模型");
    var mode = (ds.aiMode === "fix" || ds.aiMode === "generate") ? ds.aiMode : "rewrite";
    var btnText = ds.aiBusy ? "生成中…" : (mode === "rewrite" ? "一键 AI 改写复杂规则" : (mode === "fix" ? "按调试日志修复" : "AI 生成书源 JSON"));
    var defaultDesc = mode === "rewrite"
      ? "自动扫描 @XPath / Rhino java.* / @put 并改写为可直跑的 penguin.book.source/1 JSON"
      : (mode === "fix" ? "将附带当前草稿、最近调试日志与被拦域名交给模型修复" : "只输出纯 penguin.book.source/1 JSON，写入上方编辑器");

    return '<div class="vid-studio-card">' +
      '<div class="vid-ctrl-row">' +
        '<div class="vid-ctrl-group"><b>AI 写/修书源 &amp; Legado 复杂规则改写</b><span class="vid-card-sub">' + esc(modelLabel) + "</span></div>" +
        '<div class="vid-ctrl-group">' +
          '<button class="btn tiny ' + (mode === "rewrite" ? "primary" : "ghost") + '" data-rdstudio-aimode="rewrite">Legado 规则改写</button>' +
          '<button class="btn tiny ' + (mode === "fix" ? "primary" : "ghost") + '" data-rdstudio-aimode="fix">按调试日志修复</button>' +
          '<button class="btn tiny ' + (mode === "generate" ? "primary" : "ghost") + '" data-rdstudio-aimode="generate">生成新源</button>' +
          '<button class="btn tiny ghost" data-ai-tab="lyric">配置模型</button>' +
        "</div>" +
      "</div>" +
      '<div class="vid-studio-ai-grid">' +
        '<div class="vid-studio-field"><label for="rdStudioAiBase">目标站点 baseUrl</label>' +
          '<input class="vid-input" id="rdStudioAiBase" type="url" placeholder="https://www.example.com" value="' + esc(ds.aiBaseUrl || "") + '"></div>' +
        '<div class="vid-studio-field"><label for="rdStudioAiHint">补充要求（如：文字站/漫画站、改写说明）</label>' +
          '<input class="vid-input" id="rdStudioAiHint" type="text" placeholder="例如：把 XPath 目录与正文改写为 @css: 选择器" value="' + esc(ds.aiHint || "") + '"></div>' +
      "</div>" +
      '<div class="vid-studio-field" style="margin-top:8px;"><label for="rdStudioAiSample">站点 HTML / JSON 样本片段（可选）</label>' +
        '<textarea class="vid-textarea vid-studio-sample" id="rdStudioAiSample" placeholder="粘贴目标页面 HTML 结构或接口返回样本…">' + esc(ds.aiSample || "") + "</textarea></div>" +
      '<div class="vid-ctrl-row" style="margin-top:8px;">' +
        '<span class="vid-card-sub">' + esc(ds.aiError || ds.aiStatus || defaultDesc) + "</span>" +
        '<button class="btn tiny primary" data-rdstudio-action="runAi"' + (ds.aiBusy ? " disabled" : "") + ">" + btnText + "</button>" +
      "</div>" +
    "</div>";
  }

  function readerStudioHtml() {
    var st = rd();
    var ds = studio();
    var obj = parseDraft();
    var fId = obj && obj.id ? String(obj.id) : "";
    var fName = obj && obj.name ? String(obj.name) : "";
    var fGroup = obj && obj.group ? String(obj.group) : "";
    var fType = (obj && obj.type === "comic") ? "comic" : "text";
    var fBase = obj && obj.baseUrl ? String(obj.baseUrl) : "";
    var fHosts = obj && Array.isArray(obj.allowedHosts) ? obj.allowedHosts.join(", ") : "";
    var fTimeout = (obj && obj.timeoutMs !== undefined && obj.timeoutMs !== null && obj.timeoutMs !== "")
      ? String(obj.timeoutMs) : "";
    var needsRewrite = obj ? detectNeedsRewrite(obj) : [];

    var loadOptions = '<option value="">载入已有书源…</option>' +
      st.sources.map(function (s) {
        var rw = Array.isArray(s.needsRewrite) ? s.needsRewrite.length : 0;
        return '<option value="' + esc(s.id) + '"' + (ds.sourceId === s.id ? " selected" : "") + ">" +
          esc(s.name + " (" + s.id + ")" + (rw > 0 ? " [需改写 " + rw + "]" : "")) + "</option>";
      }).join("");

    var stepOptions = [
      ["all", "全链路（校验→发现/搜索→详情→目录→正文/图床）"],
      ["validate", "仅校验 Schema、白名单与需改写项"],
      ["explore", "仅调试：发现（分类 + 列表）"],
      ["search", "仅调试：关键词搜索"],
      ["detail", "仅调试：详情与目录地址"],
      ["toc", "仅调试：目录列表与分页"],
      ["content", "仅调试：正文抽取 / 漫画图床白名单"]
    ].map(function (it) {
      return '<option value="' + it[0] + '"' + (ds.step === it[0] ? " selected" : "") + ">" + esc(it[1]) + "</option>";
    }).join("");

    return '<div class="vid-studio">' +
      '<div class="vid-head-bar">' +
        '<div class="vid-ctrl-group">' +
          '<select class="vid-select" id="rdStudioPickSource" aria-label="载入已有书源">' + loadOptions + "</select>" +
          '<button class="btn tiny ghost" data-rdstudio-action="newText">新建文字源</button>' +
          '<button class="btn tiny ghost" data-rdstudio-action="newComic">新建漫画源</button>' +
          '<button class="btn tiny ghost" data-rdstudio-action="loadExample">示例模板</button>' +
          '<button class="btn tiny ghost" data-rdstudio-action="format">格式化 JSON</button>' +
        "</div>" +
        '<div class="vid-ctrl-group">' +
          '<button class="btn tiny primary" data-rdstudio-action="save">保存至书源' + (ds.dirty ? " *" : "") + "</button>" +
        "</div>" +
      "</div>" +

      '<div class="vid-studio-grid">' +
        '<div class="vid-studio-card">' +
          '<div class="vid-ctrl-row"><b>书源 / 漫画源规则编辑器</b>' +
            '<span class="vid-status-pill ' + (ds.parseError ? "err" : (needsRewrite.length ? "blocked" : "ok")) + '">' +
              esc(ds.parseError || (needsRewrite.length ? ("含 " + needsRewrite.length + " 项需改写规则") : "JSON 结构就绪")) +
            "</span></div>" +
          rewriteBannerHtml(needsRewrite) +
          '<div class="vid-studio-meta-grid">' +
            '<div class="vid-studio-field"><label for="rdStudioId">源 ID</label><input class="vid-input" id="rdStudioId" value="' + esc(fId) + '"></div>' +
            '<div class="vid-studio-field"><label for="rdStudioName">书源名称</label><input class="vid-input" id="rdStudioName" value="' + esc(fName) + '"></div>' +
            '<div class="vid-studio-field"><label for="rdStudioGroup">分组</label><input class="vid-input" id="rdStudioGroup" value="' + esc(fGroup) + '"></div>' +
            '<div class="vid-studio-field"><label for="rdStudioType">源类型</label>' +
              '<select class="vid-select" id="rdStudioType">' +
                '<option value="text"' + (fType === "text" ? " selected" : "") + ">text（文字小说）</option>" +
                '<option value="comic"' + (fType === "comic" ? " selected" : "") + ">comic（漫画图片）</option>" +
              "</select></div>" +
          "</div>" +
          '<div class="vid-studio-field" style="margin-top:6px;"><label for="rdStudioBaseUrl">baseUrl</label>' +
            '<input class="vid-input" id="rdStudioBaseUrl" type="url" value="' + esc(fBase) + '"></div>' +
          '<div class="vid-studio-field" style="margin-top:6px;"><label for="rdStudioHosts">allowedHosts（逗号分隔，静态白名单）</label>' +
            '<input class="vid-input" id="rdStudioHosts" value="' + esc(fHosts) + '" placeholder="www.example.com, img.example.com"></div>' +
          '<div class="vid-studio-field" style="margin-top:6px;"><label for="rdStudioTimeout">请求超时（ms，1000-60000，留空默认 15000）</label>' +
            '<input class="vid-input" id="rdStudioTimeout" type="number" min="1000" max="60000" step="1000" placeholder="15000" value="' + esc(fTimeout) + '"></div>' +
          '<div class="vid-studio-field" style="margin-top:8px;"><label for="rdStudioJson">完整 JSON 规则源码</label>' +
            '<textarea class="vid-textarea vid-studio-code" id="rdStudioJson" spellcheck="false">' + esc(ds.draftText || "") + "</textarea></div>" +
        "</div>" +

        '<div class="vid-studio-card">' +
          '<div class="vid-ctrl-row"><b>分步调试日志器</b>' +
            '<div class="vid-ctrl-group">' +
              '<select class="vid-select" id="rdStudioStep" aria-label="调试步骤">' + stepOptions + "</select>" +
              '<button class="btn tiny ghost" data-rdstudio-action="openShield">网页过盾</button>' +
              '<button class="btn tiny primary" data-rdstudio-action="runDebug"' + (ds.debugBusy ? " disabled" : "") + ">" + (ds.debugBusy ? "调试中…" : "开始调试") + "</button>" +
            "</div>" +
          "</div>" +
          '<div class="vid-studio-meta-grid">' +
            '<div class="vid-studio-field"><label for="rdStudioQuery">搜索关键词（query）</label><input class="vid-input" id="rdStudioQuery" placeholder="如：测试" value="' + esc(ds.query || "") + '"></div>' +
            '<div class="vid-studio-field"><label for="rdStudioCatId">分类 ID（可选）</label><input class="vid-input" id="rdStudioCatId" placeholder="自动取首项" value="' + esc(ds.categoryId || "") + '"></div>' +
            '<div class="vid-studio-field"><label for="rdStudioDetailUrl">详情 URL（可选）</label><input class="vid-input" id="rdStudioDetailUrl" placeholder="自动取发现/搜索首条" value="' + esc(ds.detailUrl || "") + '"></div>' +
            '<div class="vid-studio-field"><label for="rdStudioChapterUrl">章节 URL（可选）</label><input class="vid-input" id="rdStudioChapterUrl" placeholder="自动取目录第 1 章" value="' + esc(ds.chapterUrl || "") + '"></div>' +
          "</div>" +
          '<div class="vid-ctrl-row" style="margin:6px 0 8px;">' +
            '<label for="rdStudioCheckImages" class="vid-card-sub">预检漫画首图连通与 302 图床白名单（不落盘缓存）</label>' +
            PW.switchHtml("rdStudioCheckImages", ds.checkImages !== false, true) +
          "</div>" +
          debugLogsHtml(ds) +
        "</div>" +
      "</div>" +
      aiAssistPanelHtml(ds) +
    "</div>";
  }

  function handleReaderStudioClick(target) {
    var ds = studio();
    if (target.dataset && target.dataset.rdstudioAllowHost) {
      readerStudioAddBlockedHost(target.dataset.rdstudioAllowHost);
      return true;
    }
    if (target.dataset && target.dataset.rdstudioAimode) {
      var m = target.dataset.rdstudioAimode;
      ds.aiMode = (m === "fix" || m === "generate") ? m : "rewrite";
      renderStudioHost();
      return true;
    }
    var act = target.dataset && target.dataset.rdstudioAction;
    if (!act) return false;
    if (act === "newText") { readerStudioNewTemplate("text"); return true; }
    if (act === "newComic") { readerStudioNewTemplate("comic"); return true; }
    if (act === "loadExample") { readerStudioOpenSource(EXAMPLE_TEXT_TEMPLATE); return true; }
    if (act === "format") {
      var obj = parseDraft();
      if (!obj) { toast(ds.parseError || "JSON 语法有误，无法格式化", "warn"); return true; }
      updateDraftFromObj(obj, true);
      renderStudioHost();
      return true;
    }
    if (act === "save") { saveStudioDraft(); return true; }
    if (act === "runDebug") { runDebug(); return true; }
    if (act === "openShield" || act === "shieldAndDebug") {
      var shieldObj = parseDraft();
      if (!shieldObj) {
        toast(ds.parseError || "草稿 JSON 语法有误，无法打开过盾", "warn");
        return true;
      }
      var targetUrl = (ds.debugResult && ds.debugResult.challengeUrl) || "";
      if (PW.openReaderShield) {
        PW.openReaderShield({ source: shieldObj, url: targetUrl }, function () {
          if (act === "shieldAndDebug") runDebug();
        });
      }
      return true;
    }
    if (act === "runAiRewrite") { triggerAiAssist("rewrite"); return true; }
    if (act === "runAi") { triggerAiAssist(); return true; }
    return false;
  }

  function handleReaderStudioChange(target) {
    var ds = studio();
    if (target.id === "rdStudioPickSource") {
      var sid = target.value;
      var found = rd().sources.find(function (s) { return s.id === sid; });
      if (found) readerStudioOpenSource(found);
      return true;
    }
    if (target.id === "rdStudioStep") { ds.step = target.value || "all"; return true; }
    if (target.id === "rdStudioCheckImages") { ds.checkImages = !!target.checked; return true; }
    if (target.id === "rdStudioId") { patchDraftField(function (o) { o.id = target.value.trim(); }); return true; }
    if (target.id === "rdStudioName") { patchDraftField(function (o) { o.name = target.value.trim(); }); return true; }
    if (target.id === "rdStudioGroup") { patchDraftField(function (o) { o.group = target.value.trim() || "小说"; }); return true; }
    if (target.id === "rdStudioType") {
      patchDraftField(function (o) { o.type = target.value === "comic" ? "comic" : "text"; });
      return true;
    }
    if (target.id === "rdStudioBaseUrl") { patchDraftField(function (o) { o.baseUrl = target.value.trim(); }); return true; }
    if (target.id === "rdStudioHosts") {
      patchDraftField(function (o) {
        o.allowedHosts = String(target.value || "").split(/[,\s]+/).map(function (x) { return x.trim(); }).filter(Boolean);
      });
      return true;
    }
    if (target.id === "rdStudioTimeout") {
      var rawTimeout = String(target.value || "").trim();
      if (!rawTimeout) {
        patchDraftField(function (o) { delete o.timeoutMs; });
        return true;
      }
      var n = Number(rawTimeout);
      if (!isFinite(n) || n < 1000 || n > 60000) {
        toast("请求超时须为 1000～60000 毫秒（1～60 秒）", "warn");
        if (isFinite(n) && n > 0) {
          var clamped = Math.max(1000, Math.min(60000, Math.round(n)));
          patchDraftField(function (o) { o.timeoutMs = clamped; });
        }
        return true;
      }
      patchDraftField(function (o) { o.timeoutMs = Math.round(n); });
      return true;
    }
    return false;
  }

  function handleReaderStudioInput(target) {
    var ds = studio();
    if (target.id === "rdStudioJson") {
      ds.draftText = target.value;
      ds.dirty = true;
      parseDraft();
      return true;
    }
    if (target.id === "rdStudioQuery") { ds.query = target.value; return true; }
    if (target.id === "rdStudioCatId") { ds.categoryId = target.value; return true; }
    if (target.id === "rdStudioDetailUrl") { ds.detailUrl = target.value; return true; }
    if (target.id === "rdStudioChapterUrl") { ds.chapterUrl = target.value; return true; }
    if (target.id === "rdStudioAiBase") { ds.aiBaseUrl = target.value; return true; }
    if (target.id === "rdStudioAiHint") { ds.aiHint = target.value; return true; }
    if (target.id === "rdStudioAiSample") { ds.aiSample = target.value; return true; }
    return false;
  }

  function handleReaderStudioMessage(message) {
    if (!message || message.type !== "readerAiAssistResult") return false;
    var ds = studio();
    ds.aiBusy = false;
    if (!message.ok) {
      ds.aiError = message.error || "AI 改写/生成失败";
      ds.aiStatus = "";
      toast(ds.aiError, "warn");
    } else {
      ds.aiError = "";
      var nextText = message.json || (message.source ? JSON.stringify(message.source, null, 2) : "");
      if (nextText) {
        ds.draftText = nextText;
        ds.dirty = true;
        parseDraft();
      }
      var rwLeft = Array.isArray(message.needsRewrite) ? message.needsRewrite.length : 0;
      ds.aiStatus = "已填入工作台（" + (message.usedModel || "model") + " · " + (message.promptVersion || "v1") +
        (rwLeft === 0 ? " · 复杂规则已清零" : (" · 尚余 " + rwLeft + " 项需检查")) + "），可直接点「开始调试」验货";
      toast("AI 书源规则已填入工作台，建议运行分步调试验证");
    }
    if (isStudioVisible()) renderStudioHost();
    return true;
  }

  PW.handleReaderStudioChange = handleReaderStudioChange;
  PW.handleReaderStudioClick = handleReaderStudioClick;
  PW.handleReaderStudioInput = handleReaderStudioInput;
  PW.handleReaderStudioMessage = handleReaderStudioMessage;
  PW.readerStudioAddBlockedHost = readerStudioAddBlockedHost;
  PW.readerStudioHtml = readerStudioHtml;
  PW.readerStudioNewTemplate = readerStudioNewTemplate;
  PW.readerStudioOpenSource = readerStudioOpenSource;
})();
