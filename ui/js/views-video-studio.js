/* Loom（织境）控制面板模块：views-video-studio（§3.5 V4 写源工作台：规则编辑器 / 分步调试日志器 / AI 写修源） */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var S = PW.S, ui = PW.ui, send = PW.send, $ = PW.$, esc = PW.esc, toast = PW.toast;

  var EXAMPLE_TEMPLATE = {
    schema: "penguin.video.source/1",
    id: "example-cms",
    name: "示例采集站",
    group: "默认",
    enabled: true,
    baseUrl: "https://api.example.com",
    allowedHosts: ["api.example.com", "*.cdn.example.com"],
    headers: { Referer: "https://www.example.com/" },
    explore: {
      url: "{{baseUrl}}/api.php/provide/vod/?ac=list",
      categories: "$.class[*]",
      categoryName: "$.type_name",
      categoryId: "$.type_id",
      listUrl: "{{baseUrl}}/api.php/provide/vod/?ac=detail&t={{categoryId}}&pg={{page}}",
      list: "$.list[*]",
      name: "$.vod_name",
      cover: "$.vod_pic",
      remark: "$.vod_remarks",
      detailId: "$.vod_id"
    },
    search: {
      url: "{{baseUrl}}/api.php/provide/vod/?ac=detail&wd={{key}}&pg={{page}}",
      list: "$.list[*]",
      name: "$.vod_name",
      cover: "$.vod_pic",
      remark: "$.vod_remarks",
      detailId: "$.vod_id"
    },
    detail: {
      url: "{{baseUrl}}/api.php/provide/vod/?ac=detail&ids={{detailId}}",
      name: "$.list[0].vod_name",
      cover: "$.list[0].vod_pic",
      intro: "$.list[0].vod_content##<[^>]+>##",
      lines: "@js: result.list[0].vod_play_from.split('$$$')",
      episodes: "@js: result.list[0].vod_play_url.split('$$$').map(l => l.split('#').map(e => { const [n, u] = e.split('$'); return { name: n, url: u }; }))"
    },
    play: { mode: "direct" },
    adFilter: { discontinuity: true, patterns: [] },
    danmaku: null
  };

  function vs() {
    return ui.video;
  }

  function renderStudioHost() {
    if (ui.view === "ai" && ui.aiSubTab === "video-source" && PW.renderAiWorkbench) {
      PW.renderAiWorkbench();
    } else if (ui.view === "video" && PW.renderVideo) {
      PW.renderVideo();
    }
  }

  function isStudioVisible() {
    return (ui.view === "ai" && ui.aiSubTab === "video-source") || (ui.view === "video" && vs().subTab === "studio");
  }

  function studio() {
    var st = vs();
    if (!st.studio) {
      st.studio = {
        draftText: JSON.stringify(EXAMPLE_TEMPLATE, null, 2),
        sourceId: "",
        step: "all",
        query: "",
        categoryId: "",
        detailId: "",
        episodeUrl: "",
        checkStream: true,
        debugBusy: false,
        debugResult: null,
        aiMode: "generate",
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

  function parseDraft() {
    var ds = studio();
    try {
      var obj = JSON.parse(ds.draftText || "{}");
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        ds.parseError = "根节点必须是 JSON 对象";
        return null;
      }
      if (obj.schema !== "penguin.video.source/1") {
        ds.parseError = "schema 必须为 penguin.video.source/1";
        return obj;
      }
      if (!String(obj.id || "").trim() || !String(obj.name || "").trim() || !String(obj.baseUrl || "").trim()) {
        ds.parseError = "请补齐 id、name 与 baseUrl";
        return obj;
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
      var ta = $("vidStudioJson");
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

  function videoStudioOpenSource(src, opts) {
    var ds = studio();
    var target = src || EXAMPLE_TEMPLATE;
    ds.draftText = JSON.stringify(target, null, 2);
    ds.sourceId = src && src.id ? String(src.id) : "";
    ds.debugResult = null;
    ds.aiError = "";
    ds.aiStatus = "";
    ds.dirty = false;
    parseDraft();
    vs().subTab = "studio";
    ui.aiSubTab = "video-source";
    if (PW.renderAiWorkbench && !(opts && opts.stayInVideo)) {
      ui.view = "ai";
      if (PW.renderAll) PW.renderAll();
      else PW.renderAiWorkbench();
    } else if (ui.view === "video" && PW.renderVideo) {
      PW.renderVideo();
    }
  }

  function videoStudioNewTemplate() {
    var blank = JSON.parse(JSON.stringify(EXAMPLE_TEMPLATE));
    blank.id = "custom-source-" + String(Date.now()).slice(-4);
    blank.name = "新建影视源";
    blank.group = "自定义";
    videoStudioOpenSource(blank);
  }

  function addBlockedHostToDraft(host) {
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

    PW.videoApi("/v1/video/debug", {
      method: "POST",
      body: {
        source: obj,
        step: ds.step || "all",
        query: ds.query || "",
        categoryId: ds.categoryId || "",
        detailId: ds.detailId || "",
        episodeUrl: ds.episodeUrl || "",
        checkStream: ds.checkStream !== false
      }
    }).then(function (res) {
      ds.debugBusy = false;
      if (res && res.logs) {
        ds.debugResult = res;
        if (res.artifacts) {
          if (!ds.detailId && res.artifacts.detailId) ds.detailId = res.artifacts.detailId;
          if (!ds.episodeUrl && res.artifacts.episodeUrl) ds.episodeUrl = res.artifacts.episodeUrl;
        }
      } else {
        ds.debugResult = {
          ok: false,
          blockedHosts: [],
          errors: [(res && res.error) || "调试请求失败"],
          logs: [{ step: ds.step || "all", stage: "request", level: "error", message: (res && res.error) || "调试请求失败" }],
          summary: { total: 1, ok: 0, warn: 0, error: 1, blocked: 0 }
        };
      }
      if (isStudioVisible()) renderStudioHost();
    }).catch(function (err) {
      var msg = (err && err.message) ? err.message : String(err || "调试请求异常");
      ds.debugBusy = false;
      ds.debugResult = {
        ok: false,
        blockedHosts: [],
        errors: [msg],
        logs: [{ step: ds.step || "all", stage: "request", level: "error", message: msg }],
        summary: { total: 1, ok: 0, warn: 0, error: 1, blocked: 0 }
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
    PW.videoApi("/v1/video/sources/import", {
      method: "POST",
      body: { source: obj }
    }).then(function (res) {
      if (res && res.ok) {
        vs().sources = res.sources || [];
        ds.sourceId = obj.id;
        ds.dirty = false;
        toast("已保存影视源「" + obj.name + "」");
        renderStudioHost();
      } else {
        var msg = (res && res.errors && res.errors[0] && res.errors[0].error) || (res && res.error) || "保存失败";
        toast(msg, "warn");
      }
    });
  }

  function triggerAiAssist() {
    var ds = studio();
    if (S.settings && S.settings.videoAiAssist === false) {
      toast("AI 辅助写源已关闭（video_ai_assist=0）", "warn");
      return;
    }
    if (ds.aiBusy) return;
    var isFix = ds.aiMode === "fix";
    var curSource = null;
    try { curSource = JSON.parse(ds.draftText || ""); } catch (e) { curSource = ds.draftText || ""; }
    if (!isFix && !String(ds.aiBaseUrl || "").trim() && !String(ds.aiSample || "").trim() && !String(ds.aiHint || "").trim()) {
      toast("请至少填写目标站点 baseUrl、响应样本或生成要求", "warn");
      return;
    }

    ds.aiBusy = true;
    ds.aiError = "";
    ds.aiStatus = isFix ? "正在结合调试日志与白名单修复源规则…" : "正在生成 penguin.video.source/1 源规则…";
    renderStudioHost();

    var dbg = ds.debugResult;
    send({
      cmd: "video",
      action: "aiAssist",
      mode: isFix ? "fix" : "generate",
      baseUrl: ds.aiBaseUrl || (curSource && typeof curSource === "object" ? (curSource.baseUrl || "") : ""),
      source: curSource,
      sampleHtml: ds.aiSample || "",
      debugLogs: dbg && Array.isArray(dbg.logs) ? dbg.logs.slice(-30) : [],
      blockedHosts: dbg && Array.isArray(dbg.blockedHosts) ? dbg.blockedHosts : [],
      hint: ds.aiHint || ""
    });
  }

  function debugLogsHtml(ds) {
    if (ds.debugBusy) {
      return '<div class="empty-state" style="padding:20px 10px;"><p>正在按步骤执行白名单与规则调试…</p></div>';
    }
    var res = ds.debugResult;
    if (!res) {
      return '<div class="empty-state" style="padding:20px 10px;"><p>选择调试步骤（推荐先跑「全链路」或「发现/搜索」），实时查看 HTTP 响应、规则抽取预览与白名单拦截情况。</p></div>';
    }

    var blocked = Array.isArray(res.blockedHosts) ? res.blockedHosts : [];
    var blockedHtml = blocked.length
      ? '<div class="vid-blocked-banner" style="flex-direction:column;align-items:stretch;">' +
          '<div><b>检测到 ' + blocked.length + ' 个域名未在白名单内（已严格拦截）：</b></div>' +
          '<div class="vid-ctrl-group" style="flex-wrap:wrap;margin-top:4px;">' +
            blocked.map(function (h) {
              return '<span class="vid-blocked-chip"><code>' + esc(h) + "</code>" +
                '<button class="btn tiny primary" data-studio-allow-host="' + esc(h) + '">+ 加入草稿白名单</button></span>';
            }).join("") +
          "</div></div>"
      : "";

    var cfHtml = res.cfChallenge
      ? '<div class="vid-blocked-banner">' +
          '<div><b>检测到人机验证：</b>' + esc(res.challengeHost || res.challengeUrl || "目标站点") + "</div>" +
          '<button class="btn tiny primary" data-studio-action="shieldAndDebug">点击过盾并重新调试</button>' +
        "</div>"
      : "";

    var sum = res.summary || { total: 0, ok: 0, warn: 0, error: 0, blocked: 0 };
    var summaryBar = '<div class="vid-dbg-summary">' +
      '<span class="vid-status-pill ' + (res.ok ? "ok" : (res.cfChallenge ? "warn" : (sum.blocked > 0 ? "blocked" : "err"))) + '">' +
        (res.ok ? "全部通过" : (res.cfChallenge ? "需过盾" : (sum.blocked > 0 ? ("拦截 " + sum.blocked + " 项") : ("异常 " + sum.error + " 项")))) +
      "</span>" +
      '<span class="vid-card-sub">共 ' + sum.total + " 步 · 成功 " + sum.ok + " · 警告 " + sum.warn + " · 失败 " + sum.error + " · 拦截 " + sum.blocked + "</span>" +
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
        '<div class="vid-ctrl-row"><b>AI 辅助写 / 修源</b>' +
          '<button class="btn tiny ghost" data-view="settings">去系统设置开启</button></div>' +
        '<p class="vid-card-sub" style="margin:6px 0 0;">当前配置了 <code>video_ai_assist=0</code>，AI 辅助入口已停用；源规则编辑器与分步调试器仍可完全离线独立使用。</p>' +
      "</div>";
    }

    var aiCfg = (S.settings && S.settings.lyric && S.settings.lyric.ai) || {};
    var curProv = aiCfg.provider || {};
    var modelLabel = (curProv.name ? curProv.name + " · " : "") + (curProv.model || "未选模型");
    var isFix = ds.aiMode === "fix";

    return '<div class="vid-studio-card">' +
      '<div class="vid-ctrl-row">' +
        '<div class="vid-ctrl-group"><b>AI 辅助写 / 修源</b><span class="vid-card-sub">' + esc(modelLabel) + "</span></div>" +
        '<div class="vid-ctrl-group">' +
          '<button class="btn tiny ' + (!isFix ? "primary" : "ghost") + '" data-studio-aimode="generate">生成新源</button>' +
          '<button class="btn tiny ' + (isFix ? "primary" : "ghost") + '" data-studio-aimode="fix">按调试日志修复</button>' +
          '<button class="btn tiny ghost" data-ai-tab="lyric">配置模型</button>' +
        "</div>" +
      "</div>" +
      '<div class="vid-studio-ai-grid">' +
        '<div class="vid-studio-field"><label for="vidStudioAiBase">目标站点 baseUrl</label>' +
          '<input class="vid-input" id="vidStudioAiBase" type="url" placeholder="https://api.example.com" value="' + esc(ds.aiBaseUrl || "") + '"></div>' +
        '<div class="vid-studio-field"><label for="vidStudioAiHint">补充要求（如：采集站 JSON / HTML 页面 / 嗅探模式）</label>' +
          '<input class="vid-input" id="vidStudioAiHint" type="text" placeholder="例如：详情页按 @css:.ep-list a@href 解析" value="' + esc(ds.aiHint || "") + '"></div>' +
      "</div>" +
      '<div class="vid-studio-field" style="margin-top:8px;"><label for="vidStudioAiSample">站点 HTML / JSON 样本片段（可选，帮助模型一次写准选择器）</label>' +
        '<textarea class="vid-textarea vid-studio-sample" id="vidStudioAiSample" placeholder="粘贴接口返回的 JSON 或网页 HTML 结构片段…">' + esc(ds.aiSample || "") + "</textarea></div>" +
      '<div class="vid-ctrl-row" style="margin-top:8px;">' +
        '<span class="vid-card-sub">' + esc(ds.aiError || ds.aiStatus || (isFix ? "将附带当前草稿、最近调试日志与被拦域名交给模型修复" : "只输出纯 penguin.video.source/1 JSON，写入上方编辑器")) + "</span>" +
        '<button class="btn tiny primary" data-studio-action="runAi"' + (ds.aiBusy ? " disabled" : "") + ">" + (ds.aiBusy ? "生成中…" : (isFix ? "AI 修复当前源" : "AI 生成源 JSON")) + "</button>" +
      "</div>" +
    "</div>";
  }

  function videoStudioHtml() {
    var st = vs();
    var ds = studio();
    var obj = parseDraft();
    var fId = obj && obj.id ? String(obj.id) : "";
    var fName = obj && obj.name ? String(obj.name) : "";
    var fGroup = obj && obj.group ? String(obj.group) : "";
    var fBase = obj && obj.baseUrl ? String(obj.baseUrl) : "";
    var fHosts = obj && Array.isArray(obj.allowedHosts) ? obj.allowedHosts.join(", ") : "";
    var fMode = (obj && obj.play && obj.play.mode) ? String(obj.play.mode).toLowerCase() : "direct";

    var loadOptions = '<option value="">载入已有源…</option>' +
      st.sources.map(function (s) {
        return '<option value="' + esc(s.id) + '"' + (ds.sourceId === s.id ? " selected" : "") + ">" + esc(s.name + " (" + s.id + ")") + "</option>";
      }).join("");

    var stepOptions = [
      ["all", "全链路（校验→发现/搜索→详情→播放→弹幕）"],
      ["validate", "仅校验 Schema 与静态白名单"],
      ["explore", "仅调试：发现（分类 + 列表）"],
      ["search", "仅调试：关键词搜索"],
      ["detail", "仅调试：详情与选集"],
      ["play", "仅调试：播放解析与 m3u8 白名单"],
      ["danmaku", "仅调试：源自带弹幕"]
    ].map(function (it) {
      return '<option value="' + it[0] + '"' + (ds.step === it[0] ? " selected" : "") + ">" + esc(it[1]) + "</option>";
    }).join("");

    return '<div class="vid-studio">' +
      '<div class="vid-head-bar">' +
        '<div class="vid-ctrl-group">' +
          '<select class="vid-select" id="vidStudioPickSource" aria-label="载入已有影视源">' + loadOptions + "</select>" +
          '<button class="btn tiny ghost" data-studio-action="newBlank">新建草稿</button>' +
          '<button class="btn tiny ghost" data-studio-action="loadExample">示例模板</button>' +
          '<button class="btn tiny ghost" data-studio-action="format">格式化 JSON</button>' +
        "</div>" +
        '<div class="vid-ctrl-group">' +
          '<button class="btn tiny primary" data-studio-action="save">保存至影视源' + (ds.dirty ? " *" : "") + "</button>" +
        "</div>" +
      "</div>" +

      '<div class="vid-studio-grid">' +
        '<div class="vid-studio-card">' +
          '<div class="vid-ctrl-row"><b>源规则编辑器</b>' +
            '<span class="vid-status-pill ' + (ds.parseError ? "err" : "ok") + '">' + esc(ds.parseError || "JSON 结构就绪") + "</span></div>" +
          '<div class="vid-studio-meta-grid">' +
            '<div class="vid-studio-field"><label for="vidStudioId">源 ID</label><input class="vid-input" id="vidStudioId" value="' + esc(fId) + '"></div>' +
            '<div class="vid-studio-field"><label for="vidStudioName">站点名称</label><input class="vid-input" id="vidStudioName" value="' + esc(fName) + '"></div>' +
            '<div class="vid-studio-field"><label for="vidStudioGroup">分组</label><input class="vid-input" id="vidStudioGroup" value="' + esc(fGroup) + '"></div>' +
            '<div class="vid-studio-field"><label for="vidStudioPlayMode">播放模式</label>' +
              '<select class="vid-select" id="vidStudioPlayMode">' +
                '<option value="direct"' + (fMode === "direct" ? " selected" : "") + ">direct（直链 / m3u8）</option>" +
                '<option value="parse"' + (fMode === "parse" ? " selected" : "") + ">parse（规则二次解析）</option>" +
                '<option value="sniff"' + (fMode === "sniff" ? " selected" : "") + ">sniff（隐藏 WebView2 嗅探）</option>" +
              "</select></div>" +
          "</div>" +
          '<div class="vid-studio-field" style="margin-top:6px;"><label for="vidStudioBaseUrl">baseUrl</label>' +
            '<input class="vid-input" id="vidStudioBaseUrl" type="url" value="' + esc(fBase) + '"></div>' +
          '<div class="vid-studio-field" style="margin-top:6px;"><label for="vidStudioHosts">allowedHosts（逗号分隔，静态白名单）</label>' +
            '<input class="vid-input" id="vidStudioHosts" value="' + esc(fHosts) + '" placeholder="api.example.com, *.cdn.example.com"></div>' +
          '<div class="vid-studio-field" style="margin-top:8px;"><label for="vidStudioJson">完整 JSON 规则源码</label>' +
            '<textarea class="vid-textarea vid-studio-code" id="vidStudioJson" spellcheck="false">' + esc(ds.draftText || "") + "</textarea></div>" +
        "</div>" +

        '<div class="vid-studio-card">' +
          '<div class="vid-ctrl-row"><b>分步调试日志器</b>' +
            '<div class="vid-ctrl-group">' +
              '<select class="vid-select" id="vidStudioStep" aria-label="调试步骤">' + stepOptions + "</select>" +
              '<button class="btn tiny ghost" data-studio-action="openShield">网页过盾</button>' +
              '<button class="btn tiny primary" data-studio-action="runDebug"' + (ds.debugBusy ? " disabled" : "") + ">" + (ds.debugBusy ? "调试中…" : "开始调试") + "</button>" +
            "</div>" +
          "</div>" +
          '<div class="vid-studio-meta-grid">' +
            '<div class="vid-studio-field"><label for="vidStudioQuery">搜索关键词（query）</label><input class="vid-input" id="vidStudioQuery" placeholder="如：测试" value="' + esc(ds.query || "") + '"></div>' +
            '<div class="vid-studio-field"><label for="vidStudioCatId">分类 ID（可选）</label><input class="vid-input" id="vidStudioCatId" placeholder="自动取首项" value="' + esc(ds.categoryId || "") + '"></div>' +
            '<div class="vid-studio-field"><label for="vidStudioDetailId">详情 ID（detailId，可选）</label><input class="vid-input" id="vidStudioDetailId" placeholder="自动取发现/搜索首条" value="' + esc(ds.detailId || "") + '"></div>' +
            '<div class="vid-studio-field"><label for="vidStudioEpUrl">剧集 URL（可选）</label><input class="vid-input" id="vidStudioEpUrl" placeholder="自动取详情第 1 集" value="' + esc(ds.episodeUrl || "") + '"></div>' +
          "</div>" +
          '<div class="vid-ctrl-row" style="margin:6px 0 8px;">' +
            '<span class="vid-card-sub">预检视频流与 m3u8 分片白名单</span>' +
            PW.switchHtml("vidStudioCheckStream", ds.checkStream !== false, true) +
          "</div>" +
          debugLogsHtml(ds) +
        "</div>" +
      "</div>" +
      aiAssistPanelHtml(ds) +
    "</div>";
  }

  function handleVideoStudioClick(target) {
    var ds = studio();
    if (target.dataset && target.dataset.studioAllowHost) {
      addBlockedHostToDraft(target.dataset.studioAllowHost);
      return true;
    }
    if (target.dataset && target.dataset.studioAimode) {
      ds.aiMode = target.dataset.studioAimode === "fix" ? "fix" : "generate";
      renderStudioHost();
      return true;
    }
    var act = target.dataset && target.dataset.studioAction;
    if (!act) return false;
    if (act === "newBlank") { videoStudioNewTemplate(); return true; }
    if (act === "loadExample") { videoStudioOpenSource(EXAMPLE_TEMPLATE); return true; }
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
      if (PW.openVideoShield) {
        PW.openVideoShield({ source: shieldObj, url: targetUrl }, function () {
          if (act === "shieldAndDebug") runDebug();
        });
      }
      return true;
    }
    if (act === "runAi") { triggerAiAssist(); return true; }
    return false;
  }

  function handleVideoStudioChange(target) {
    var ds = studio();
    if (target.id === "vidStudioPickSource") {
      var sid = target.value;
      var found = vs().sources.find(function (s) { return s.id === sid; });
      if (found) videoStudioOpenSource(found);
      return true;
    }
    if (target.id === "vidStudioStep") { ds.step = target.value || "all"; return true; }
    if (target.id === "vidStudioCheckStream") { ds.checkStream = !!target.checked; return true; }
    if (target.id === "vidStudioId") { patchDraftField(function (o) { o.id = target.value.trim(); }); return true; }
    if (target.id === "vidStudioName") { patchDraftField(function (o) { o.name = target.value.trim(); }); return true; }
    if (target.id === "vidStudioGroup") { patchDraftField(function (o) { o.group = target.value.trim() || "默认"; }); return true; }
    if (target.id === "vidStudioBaseUrl") { patchDraftField(function (o) { o.baseUrl = target.value.trim(); }); return true; }
    if (target.id === "vidStudioPlayMode") {
      patchDraftField(function (o) {
        if (!o.play || typeof o.play !== "object") o.play = {};
        o.play.mode = target.value || "direct";
      });
      return true;
    }
    if (target.id === "vidStudioHosts") {
      patchDraftField(function (o) {
        o.allowedHosts = String(target.value || "").split(/[,\s]+/).map(function (x) { return x.trim(); }).filter(Boolean);
      });
      return true;
    }
    return false;
  }

  function handleVideoStudioInput(target) {
    var ds = studio();
    if (target.id === "vidStudioJson") {
      ds.draftText = target.value;
      ds.dirty = true;
      parseDraft();
      return true;
    }
    if (target.id === "vidStudioQuery") { ds.query = target.value; return true; }
    if (target.id === "vidStudioCatId") { ds.categoryId = target.value; return true; }
    if (target.id === "vidStudioDetailId") { ds.detailId = target.value; return true; }
    if (target.id === "vidStudioEpUrl") { ds.episodeUrl = target.value; return true; }
    if (target.id === "vidStudioAiBase") { ds.aiBaseUrl = target.value; return true; }
    if (target.id === "vidStudioAiHint") { ds.aiHint = target.value; return true; }
    if (target.id === "vidStudioAiSample") { ds.aiSample = target.value; return true; }
    return false;
  }

  function handleVideoStudioMessage(message) {
    if (!message || message.type !== "videoAiAssistResult") return false;
    var ds = studio();
    ds.aiBusy = false;
    if (!message.ok) {
      ds.aiError = message.error || "AI 生成失败";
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
      ds.aiStatus = "已填入工作台（" + (message.usedModel || "model") + " · " + (message.promptVersion || "v1") + "），可直接点「开始调试」验货";
      toast("AI 源规则已生成，建议先运行分步调试验证");
    }
    if (isStudioVisible()) renderStudioHost();
    return true;
  }

  PW.addBlockedHostToDraft = addBlockedHostToDraft;
  PW.handleVideoStudioChange = handleVideoStudioChange;
  PW.handleVideoStudioClick = handleVideoStudioClick;
  PW.handleVideoStudioInput = handleVideoStudioInput;
  PW.handleVideoStudioMessage = handleVideoStudioMessage;
  PW.videoStudioHtml = videoStudioHtml;
  PW.videoStudioNewTemplate = videoStudioNewTemplate;
  PW.videoStudioOpenSource = videoStudioOpenSource;
})();
