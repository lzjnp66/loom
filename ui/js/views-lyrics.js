/* Loom（织境）控制面板模块：lyrics */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var host = PW.host, mock = PW.mock, S = PW.S, ui = PW.ui, motionMql = PW.motionMql, send = PW.send, log = PW.log, accentEntry = PW.accentEntry, $ = PW.$, esc = PW.esc, placeholderStyle = PW.placeholderStyle, placeholder = PW.placeholder, sectionHead = PW.sectionHead, musicSubTabsHtml = PW.musicSubTabsHtml;

  // ------------------------------------------------------------------ lyrics library view (M18)

  /** payload 里的动画库那一块：没起来也给一份空壳，页面不用到处判空。 */
  function lyricLibrary() {
    var lyric = S.settings.lyric || {};
    return lyric.library || { enabled: true, folder: "", entries: [], defaultId: "", currentId: "", matchedBy: "" };
  }

  function lyricEntries() { return lyricLibrary().entries || []; }

  function lyricEntry(id) {
    if (!id) return null;
    var list = lyricEntries();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  /** 选中的那一条：用户点过的 → 当前匹配到的 → 默认动画 → 第一份。 */
  function lyricSelectedEntry() {
    var library = lyricLibrary();
    var one = lyricEntry(ui.lyricSelected);
    if (one) return one;
    return lyricEntry(library.currentId) || lyricEntry(library.defaultId) || lyricEntries()[0] || null;
  }

  function lyricSourceLabel(entry) {
    if (!entry) return "";
    if (entry.source === "ai") return "AI 写的";
    if (entry.source === "template") return "模板";
    if (entry.source === "import") return "导入的";
    return "老的";
  }

  /** payload 的 matchedBy -> 人话。 */
  function lyricMatchLabel(by) {
    if (by === "bound") return "按绑定";
    if (by === "title") return "按歌名";
    if (by === "default") return "默认动画";
    return "内置";
  }

  function sizeText(bytes) {
    var n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
    return (n / 1024).toFixed(1) + " KB";
  }

  function dayText(ms) {
    var n = Number(ms) || 0;
    if (!n) return "—";
    var d = new Date(n);
    if (isNaN(d.getTime())) return "—";
    var pad = function (v) { return (v < 10 ? "0" : "") + v; };
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
      " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  // M29 · 情绪画像：来源人话 / 秒数显示 / 手改表单收口。
  function moodSourceLabel(source) {
    if (source === "pass1") return "模型分析";
    if (source === "heuristic") return "启发式回落";
    if (source === "manual") return "手改";
    return String(source || "");
  }

  function moodSecText(value) {
    var n = Number(value) || 0;
    return String(Math.round(n * 10) / 10);
  }

  /** 手改表单 -> 整份 mood（只动 label/明暗/唤醒/三色/各段强度；段时间与母题原样保留）。 */
  function buildMoodEdit(entry) {
    var mood = entry && entry.mood;
    if (!mood) return null;
    var val = function (id) { var el = $(id); return el ? el.value.trim() : ""; };
    var label = val("lybMoodLabel");
    if (!label) return null;
    var num01 = function (text, fallback) {
      var n = Number(text);
      return isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;
    };
    var palette = [];
    for (var i = 0; i < 3; i++) {
      var c = val("lybMoodColor" + i).toLowerCase();
      if (/^#[0-9a-f]{3}$/.test(c)) {
        c = "#" + c.charAt(1) + c.charAt(1) + c.charAt(2) + c.charAt(2) + c.charAt(3) + c.charAt(3);
      }
      if (!/^#[0-9a-f]{6}$/.test(c)) return null;
      palette.push(c);
    }
    var sections = (mood.sections || []).map(function (s, idx) {
      return { name: s.name, start: s.start, end: s.end, intensity: num01(val("lybMoodInt" + idx), s.intensity) };
    });
    var built = {
      label: label,
      valence: num01(val("lybMoodValence"), mood.valence),
      arousal: num01(val("lybMoodArousal"), mood.arousal),
      palette: palette,
      sections: sections,
      motifs: mood.motifs || []
    };
    if (mood.labelEn) built.labelEn = mood.labelEn;
    if (mood.basis) built.basis = mood.basis;
    if (mood.bpm) built.bpm = mood.bpm;
    return built;
  }

  // M20 · 预览缩略图：图走单独的 lyricThumb 消息（data URI 大，不进整包 state），
  // 行上的 thumbState 字段负责徽标；两者都认，谁先到都不闪错。
  function lyricThumbOf(entry) {
    var one = ui.lyricThumbs[entry.id];
    if (one && one.state === "ok" && one.thumb) return one.thumb;
    return null;
  }

  function lyricThumbError(entry) {
    var one = ui.lyricThumbs[entry.id];
    if (one && one.state === "failed") return one.error || "原因见日志";
    if (entry.thumbState === "failed") return entry.thumbError || "原因见日志";
    return null;
  }

  function applyLyricThumb(message) {
    if (!message || !message.id) return;
    ui.lyricThumbs[message.id] = {
      state: message.state, sha256: message.sha256,
      thumb: message.thumb, error: message.error
    };
    if (ui.view === "lyrics") renderLyrics();
  }

  /** 列表里一行：文件名、来源/模型/绑定几首/大小，右边是「当前 / 默认 / 文件不在了」。 */
  function lyricRowHtml(entry, library, selectedId) {
    var flags = "";
    if (entry.id === library.currentId) flags += '<span class="lyb-flag on">当前</span>';
    if (entry.id === library.defaultId) flags += '<span class="lyb-flag def">默认</span>';
    if (entry.missing) flags += '<span class="lyb-flag warn">文件不在了</span>';
    // M29：情绪画像徽标（label 可点进详情看全份；手改/重新分析在详情里）。
    if (entry.mood && entry.mood.label) {
      flags += '<span class="lyb-flag mood" title="情绪画像：' + esc(entry.mood.label) +
        (entry.mood.source ? "（" + esc(moodSourceLabel(entry.mood.source)) + "）" : "") + '">' +
        esc(entry.mood.label) + "</span>";
    }
    // M20：拍失败要显式说出来（徽标 + 悬停原因），不塞空白图假装没事。
    var thumbFail = lyricThumbError(entry);
    if (thumbFail) flags += '<span class="lyb-flag warn" title="' + esc(thumbFail) + '">预览失败</span>';
    var bound = (entry.bound || []).length;
    var sub = lyricSourceLabel(entry) + (entry.source === "ai" && entry.model ? " · " + entry.model : "") +
      (bound ? " · 绑了 " + bound + " 首" : "") + " · " + sizeText(entry.size);
    var initial = String(entry.songTitle || entry.file || "?").replace(/\.js$/i, "").charAt(0);
    // M20：有缩略图就直接看画面，没有才退回文件名首字。
    var thumb = lyricThumbOf(entry);
    var avatar = thumb
      ? '<span class="lyb-avatar has-img"><img src="' + thumb + '" alt=""></span>'
      : '<span class="lyb-avatar" style="' + placeholderStyle(entry.file) + '">' + esc(initial) + "</span>";
    return '<div class="lyb-row' + (entry.id === selectedId ? " selected" : "") + '"' +
      ' data-lyb="select" data-lyric-id="' + esc(entry.id) + '" title="' + esc(entry.file) + '">' +
      avatar +
      '<div class="lyb-txt"><b>' + esc(entry.file) + "</b><span>" + esc(sub) + "</span></div>" +
      '<div class="lyb-flags">' + flags + "</div></div>";
  }

  /** 右边详情：键值表 + 绑定（每个都能点掉）+ 一组按钮（绑到这首歌 / 设默认 / 改名 / 移除）。 */
  function lyricDetailHtml(entry, library) {
    var folder = library.folder || "";
    if (!entry) {
      return '<div class="lyb-detail"><div class="lyb-empty">还没有动画。先用「选择文件…」「用模板做一份」或「AI 写一版」弄一份，再来这儿管' +
        "：绑定、设默认、改名、移除都在这儿。</div>" +
        '<div class="lyb-actions">' +
          '<button class="btn ghost tiny" data-lyb="import">导入一份…</button>' +
          '<button class="btn ghost tiny" data-lyb="rebuild">整理索引</button>' +
          (folder ? '<button class="btn ghost tiny" data-open="' + esc(folder) + '">打开文件夹</button>' : "") +
        "</div></div>";
    }

    var isCurrent = entry.id === library.currentId;
    var isDefault = entry.id === library.defaultId;
    var playing = !!S.music.track;

    var kv = "";
    function row(name, value) {
      kv += "<em>" + esc(name) + "</em><span>" + value + "</span>";
    }
    row("文件", esc(entry.file) + (entry.missing ? ' <b class="lyb-warn-inline">（文件不在了）</b>' : ""));
    row("歌名", esc(entry.songTitle || "—") + (entry.songArtist ? " · " + esc(entry.songArtist) : ""));
    row("来源", esc(lyricSourceLabel(entry)) + (entry.model ? " · " + esc(entry.model) : ""));
    row("大小", esc(sizeText(entry.size)) + " · " + esc(dayText(entry.updatedAt || entry.createdAt)));
    row("正在放", playing
      ? (isCurrent ? esc(lyricMatchLabel(library.matchedBy)) + "匹配到这一份" : "没在用（这一份不是这首的）")
      : "还没在放歌");
    row("默认", isDefault ? "是：没有专属动画的歌都用它" : (library.defaultId ? "不是" : "还没设"));

    var mood = entry.mood || null;
    var moodCard = "";
    if (mood) {
      var palette = mood.palette || [];
      var swatches = palette.map(function (c) {
        return '<div class="lyb-swatch-chip"><span class="lyb-swatch" style="background:' + esc(c) +
          '" title="' + esc(c) + '"></span><em class="mono">' + esc(c) + "</em></div>";
      }).join("");
      var sections = mood.sections || [];
      var secBars = sections.length
        ? '<div class="lyb-sec-bars">' + sections.map(function (s) {
            var inten = Math.max(0, Math.min(1, Number(s.intensity) || 0));
            var pct = Math.max(8, Math.round(inten * 100));
            return '<div class="lyb-sec-item" title="' + esc(s.name + " " + moodSecText(s.start) + "–" + moodSecText(s.end) + "s · ×" + s.intensity) + '">' +
              '<div class="lyb-sec-top"><span>' + esc(s.name) + '</span><em class="mono">×' + esc(String(s.intensity)) + "</em></div>" +
              '<div class="lyb-sec-track"><span class="lyb-sec-fill" style="width:' + pct + '%"></span></div>' +
              '<div class="lyb-sec-time mono">' + esc(moodSecText(s.start)) + "–" + esc(moodSecText(s.end)) + "s</div>" +
              "</div>";
          }).join("") + "</div>"
        : "";
      var motifs = (mood.motifs || []).length
        ? '<div class="lyb-motif-row">' + mood.motifs.map(function (m) {
            return '<span class="lyb-motif" title="' + esc(m.visual || "") + '">' + esc(m.keyword) + "</span>";
          }).join("") + "</div>"
        : "";
      moodCard = '<div class="lyb-mood-panel">' +
        '<div class="lyb-mood-head">' +
          '<b class="lyb-mood-label">' + esc(mood.label) + "</b>" +
          (mood.labelEn ? '<span class="lyb-mood-en">' + esc(mood.labelEn) + "</span>" : "") +
          '<span class="lyb-mood-metrics">明暗 ' + esc(String(mood.valence)) + " · 唤醒 " + esc(String(mood.arousal)) + "</span>" +
          (mood.source ? '<span class="lyb-mood-src">' + esc(moodSourceLabel(mood.source)) + "</span>" : "") +
        "</div>" +
        (swatches ? '<div class="lyb-swatches">' + swatches + "</div>" : "") +
        secBars +
        motifs +
        "</div>";
    } else {
      row("情绪画像", "还没分析（点下面「重新分析情绪」，或开着 llm_mood_pass 让 AI 写一版）");
    }

    var techKv = "";
    function techRow(name, value) {
      techKv += "<em>" + esc(name) + "</em><span class=\"mono\">" + value + "</span>";
    }
    if (entry.sha256) techRow("文件哈希", esc(String(entry.sha256).slice(0, 12)));
    if (entry.scriptSha256) techRow("正文哈希", esc(String(entry.scriptSha256).slice(0, 12)));
    if (entry.contract) techRow("契约", esc(entry.contract));
    if (entry.style) techRow("风格", esc(entry.style));
    if (entry.styleTier) techRow("风格档", esc(entry.styleTier) + "（M23 自动挑风格的候选标记）");
    if (entry.audioReactive > 0) techRow("音频强度", esc(String(entry.audioReactive)) + "（M23 分析驱动，1=原样）");
    if (mood && mood.basis) techRow("画像依据", esc(mood.basis));
    if (mood && entry.moodAt) techRow("画像时间", esc(dayText(entry.moodAt)));
    var techDetails = techKv
      ? '<details class="lyb-tech"><summary>技术详情（SHA256 / 契约 / 风格参数）</summary>' +
          '<div class="lyb-kv lyb-kv-tech">' + techKv + "</div></details>"
      : "";

    var binds = (entry.bound || []).length
      ? '<div class="lyb-binds">' + entry.bound.map(function (key) {
          return '<span class="lyb-bind">' + esc(key) +
            '<button data-lyb="unbind" data-track="' + esc(key) + '" title="解绑 ' + esc(key) + '">×</button></span>';
        }).join("") + "</div>"
      : '<div class="lyb-binds"><span class="lyb-bind muted">还没绑任何歌：放那首歌的时候按下面的「绑到正在放的这首歌」</span></div>';

    var actions = '<div class="lyb-actions">' +
      '<button class="btn tiny" data-lyb="bind"' + (playing ? "" : " disabled") +
        ' title="' + (playing ? "把这份动画绑到正在放的这首歌上" : "先在音乐页放一首歌") + '">绑到正在放的这首歌</button>' +
      (isDefault
        ? '<button class="btn ghost tiny" data-lyb="undefault">取消默认</button>'
        : '<button class="btn ghost tiny" data-lyb="default">设为默认动画</button>') +
      (entry.source === "ai" && !entry.missing
        ? '<button class="btn ghost tiny" data-lyb="regen">让 AI 重写这一份</button>' : "") +
      // M29：画像三件事——显示 / 手改 / 重新分析（重跑 Pass 1）。
      (mood ? '<button class="btn ghost tiny" data-lyb="mood-edit">' +
        (ui.lyricMoodEdit === entry.id ? "收起手改" : "手改画像") + "</button>" : "") +
      '<button class="btn ghost tiny" data-lyb="mood-reanalyse" title="重跑 Pass 1：按歌词与音频摘要重新估一份画像">重新分析情绪</button>' +
      '<button class="btn ghost tiny" data-lyb="remove">移除（移到 removed\\）</button>' +
      "</div>";

    // M29：手改表单——只动情绪词/明暗/唤醒/三色/各段强度；保存只更新画像，不重写动画。
    var moodEdit = "";
    if (mood && ui.lyricMoodEdit === entry.id) {
      var moodColors = mood.palette || ["", "", ""];
      moodEdit = '<div class="lyb-mood-edit">' +
        '<label>情绪词<input id="lybMoodLabel" value="' + esc(mood.label) + '" autocomplete="off"></label>' +
        '<label>明暗 0–1<input id="lybMoodValence" value="' + esc(String(mood.valence)) + '" autocomplete="off"></label>' +
        '<label>唤醒 0–1<input id="lybMoodArousal" value="' + esc(String(mood.arousal)) + '" autocomplete="off"></label>' +
        moodColors.map(function (c, i) {
          return '<label>色 ' + (i + 1) + '<input id="lybMoodColor' + i + '" value="' + esc(c) + '" autocomplete="off"></label>';
        }).join("") +
        (mood.sections || []).map(function (s, i) {
          return '<label>' + esc(s.name) + ' 强度<input id="lybMoodInt' + i + '" value="' + esc(String(s.intensity)) + '" autocomplete="off"></label>';
        }).join("") +
        '<div class="lyb-mood-edit-actions">' +
          '<button class="btn tiny" data-lyb="mood-save">保存画像</button>' +
          '<button class="btn ghost tiny" data-lyb="mood-edit">收起</button>' +
        "</div>" +
        '<span class="lyb-mood-note">段时间与母题原样保留；保存只更新画像（标「手改」），不重写动画。</span>' +
        "</div>";
    }

    var renameText = ui.lyricRename !== null ? ui.lyricRename : (entry.songTitle || "");
    var rename = '<div class="lyb-rename">' +
      '<input id="lybRename" value="' + esc(renameText) + '" placeholder="改成歌名，文件跟着改名" autocomplete="off">' +
      '<button class="btn tiny" data-lyb="rename">改名</button></div>';

    // M20：详情顶部放 16:9 预览舞台；拍失败就把原因写明。
    var detailThumb = lyricThumbOf(entry);
    var detailFail = lyricThumbError(entry);
    var preview = detailThumb
      ? '<div class="lyb-preview lyb-stage"><img src="' + detailThumb + '" alt="预览"></div>'
      : (detailFail
        ? '<div class="lyb-preview lyb-stage"><span class="fail">预览失败：' + esc(detailFail) + "</span></div>"
        : '<div class="lyb-preview lyb-stage"><div class="lyb-stage-empty">' + placeholder(entry.file, "web") +
          '<span class="lyb-stage-caption">等待生成预览或播放触发</span></div></div>');

    return '<div class="lyb-detail">' +
      "<h2>" + esc(entry.file) + "</h2>" +
      preview +
      moodCard +
      '<div class="lyb-kv">' + kv + "</div>" +
      binds + actions + rename + moodEdit + techDetails +
      "</div>";
  }

  function renderLyrics() {
    var library = lyricLibrary();
    var entries = lyricEntries();
    var needle = (ui.query || "").toLowerCase();
    var shown = entries.filter(function (entry) {
      if (!needle) return true;
      var hay = [entry.file, entry.songTitle, entry.songArtist, entry.model, (entry.bound || []).join(" ")]
        .join(" ").toLowerCase();
      return hay.indexOf(needle) >= 0;
    });
    var selected = lyricSelectedEntry();
    if (selected && shown.indexOf(selected) < 0) selected = shown[0] || null;
    var playing = S.music.track;
    var defaultEntry = lyricEntry(library.defaultId);

    var head = '<div class="lyb-head">' +
      "<span>" + entries.length + " 份动画" + (needle ? " · 匹配 " + shown.length : "") + "</span>" +
      "<span>默认：" + esc(defaultEntry ? defaultEntry.file : "没设（没有专属动画的歌用内置）") + "</span>" +
      "<span>" + (library.enabled === false ? "库关着：ini 里 lyric_library=0"
        : playing ? "正在放：" + esc(playing.name || playing.id) + " · " + esc(lyricMatchLabel(library.matchedBy))
          : "还没在放歌") + "</span>" +
      "</div>";

    var tools = '<div class="lyb-tools">' +
      '<button class="btn ghost tiny" data-lyb="import">导入…</button>' +
      '<button class="btn ghost tiny" data-lyb="rebuild">整理索引</button>' +
      (library.folder
        ? '<button class="btn ghost tiny icon" data-open="' + esc(library.folder) + '" title="打开放动画的文件夹">' +
          '<svg viewBox="0 0 24 24"><path d="M3 7.5h6l2 2.5h10v9.5H3z"/></svg></button>' : "") +
      "</div>";

    var rows = shown.length
      ? shown.map(function (entry) { return lyricRowHtml(entry, library, selected ? selected.id : ""); }).join("")
      : '<div class="lyb-empty-row">' + (entries.length
          ? "没有匹配「" + esc(ui.query) + "」的动画" : "还没有动画：去设置页弄一份，或者在这儿导入") + "</div>";

    $("content").innerHTML = musicSubTabsHtml("lyrics") + head + '<div class="lyb">' +
      '<div class="lyb-list">' + tools + '<div class="lyb-rows">' + rows + "</div></div>" +
      lyricDetailHtml(selected, library) + "</div>";
  }

  /** 正在播放页那一行「这首歌的动画」（M18）：哪一份、怎么匹配上的、写一版 / 换个默认。 */
  function lyricOwnBar() {
    var library = lyricLibrary();
    var entry = lyricEntry(library.currentId);
    var text = entry
      ? "<b>" + esc(entry.file) + "</b>（" + esc(lyricMatchLabel(library.matchedBy)) + "）"
      : "内置渲染器（这首歌没有专属动画）";
    // M23：分析驱动自动风格挑过这份时，把判断依据亮出来（tier × 强度）。
    var auto = (S.settings.lyric && S.settings.lyric.autoStyle) || null;
    if (auto && auto.tier) text += ' · <span title="' + esc(auto.reason || "") + '">自动风格 ' +
      esc(auto.tier) + " ×" + esc(String(auto.intensity)) + "</span>";
    return '<div class="own-anim">' +
      '<span class="oa-title">这首歌的动画</span>' +
      '<span class="oa-text">' + text + "</span>" +
      '<button class="btn ghost tiny" data-view="ai">去 AI 工作台 ›</button>' +
      '<button class="btn ghost tiny" data-view="lyrics">换个默认</button>' +
      "</div>";
  }

  // ---- AI 写动画 -----------------------------------------------------------
  // 让模型照这首歌写一版渲染器。接口、模型名、密钥各存各的：每格离开时发一条命令落盘，
  // 草稿只是为了让状态推送重渲染整页时不打断打字。密钥存下就清空，页面上只留 placeholder。

  var LLM_FIELDS = ["provider", "base", "model", "moodModel", "key", "hint"];
  var LLM_COMMANDS = { base: "llmBase", model: "llmModel", moodModel: "llmMoodModel", key: "llmKey", hint: "llmHint" };

  function llmAi() {
    var ai = (S.settings.lyric && S.settings.lyric.ai) || {};
    if (!ui.llmDraft) {
      var provider = ai.provider || {};
      ui.llmDraft = {
        provider: ai.active || provider.id || "",
        base: provider.base || "",
        model: provider.model || "",
        moodModel: provider.moodModel || "",
        key: "",
        hint: ai.hint || ""
      };
    }
    // 内核自己换过模型（聚合中转换模型重试）：模型格跟着换，否则格子里写的和真用的是两个名字。
    if (typeof ai.modelEpoch === "number" && ai.modelEpoch !== ui.llmEpoch) {
      ui.llmEpoch = ai.modelEpoch;
      if (ui.llmDraft) ui.llmDraft.model = (ai.provider && ai.provider.model) || "";
    }
    return ai;
  }

  /** 现在这份配置能不能直接生成：本地接口（keyRequired=false）不需要密钥。 */
  function llmKeyReady(ai) {
    var provider = (ai && ai.provider) || {};
    return !!provider.keySet || provider.keyRequired === false;
  }

  /** 这首歌自己的动画（M19）：库说「当前匹配到的那一条」就是它；只有 AI 写的才有「重写」按钮。 */
  function aiEntryNow() {
    var library = (S.settings.lyric && S.settings.lyric.library) || null;
    var list = (library && library.entries) || [];
    for (var i = 0; i < list.length; i++)
      if (list[i].current) return list[i];
    return null;
  }

  /** 模型格下面那行小字：一共多少个模型（M34 起原生 select 永远列全部，没有「匹配 N / M」）。 */
  function llmModelNote() {
    var ai = llmAi();
    var all = (ai.provider && ai.provider.models) || [];
    return all.length ? "共 " + all.length + " 个模型" : "";
  }

  /** M34：运行时特性检测——WebView2 Chromium 157 支持 base-select；被降级时退系统下拉不报错。
      在每次渲染时读（不是加载时缓存），运行时降级/测试注入 stub 都能立刻生效。 */
  function baseSelectSupported() {
    return !!(window.CSS && CSS.supports && CSS.supports("appearance", "base-select"));
  }

  /** 模型格（M34）：原生 <select> + appearance:base-select（branded-select-styling 指南）。
      不手写 combobox/ARIA——role/键盘/焦点/top-layer/表单集成都是浏览器自带的。
      选项永远来自完整模型列表、与当前值无关（m33 Bug1「选中后只剩 1 条」从结构上不可能再发生）；
      当前值不在列表里时补一条（内核 ModelChoices 本就会合并手打名字，这里是防御）。
      不做文本搜索：当前网关 6 个模型，原生 typeahead 够用（涨到几十个再另立模块）。 */
  function llmModelSelectHtml() {
    var ai = llmAi();
    var all = (ai.provider && ai.provider.models) || [];
    var value = (ui.llmDraft && ui.llmDraft.model) || "";
    var options = all.slice();
    if (value && options.indexOf(value) < 0) options.unshift(value);
    var html = '<label class="llm-field llm-model-field" for="llmModelSelect"><em>模型</em>' +
      '<select id="llmModelSelect" name="llmModel" class="llm-select llm-model-select" data-llm="model">';
    // 触发器只在支持 base-select 时内嵌；不支持的解析器会忽略 button/selectedcontent，
    // 但干脆不放，退化成纯 <select> 系统下拉最干净（指南的优雅退化路）。
    if (baseSelectSupported()) html += "<button><selectedcontent></selectedcontent></button>";
    if (!options.length) {
      html += '<option value="" selected>（先刷新模型列表）</option>';
    } else {
      if (!value) html += '<option value="" selected disabled>（选择模型）</option>';
      for (var i = 0; i < options.length; i++) {
        html += '<option value="' + esc(options[i]) + '"' +
          (options[i] === value ? " selected" : "") + ">" + esc(options[i]) + "</option>";
      }
    }
    return html + "</select></label>";
  }

  function llmMoodModelSelectHtml() {
    var ai = llmAi();
    var all = (ai.provider && ai.provider.models) || [];
    var value = (ui.llmDraft && ui.llmDraft.moodModel) || "";
    var options = all.slice();
    if (value && options.indexOf(value) < 0) options.unshift(value);
    var html = '<label class="llm-field llm-model-field" for="llmMoodModelSelect">' +
      '<em>情绪模型</em><select id="llmMoodModelSelect" name="llmMoodModel" class="llm-select llm-model-select" data-llm="moodModel">';
    if (baseSelectSupported()) html += "<button><selectedcontent></selectedcontent></button>";
    html += '<option value=""' + (!value ? " selected" : "") + ">跟随主模型</option>";
    for (var i = 0; i < options.length; i++) {
      html += '<option value="' + esc(options[i]) + '"' +
        (options[i] === value ? " selected" : "") + ">" + esc(options[i]) + "</option>";
    }
    return html + "</select></label>";
  }

  function llmCostEstimateHtml(ai) {
    var est = ai && ai.estimate;
    if (!est) return "";
    var notes = [];
    if (est.hasCachedMood) notes.push("Pass 1 画像已缓存");
    else if (est.pass1Tiered) notes.push("Pass 1 轻量档：" + est.moodModel);
    if (est.compactSavedTokens > 0) notes.push("精简参考省 ~" + est.compactSavedTokens + " tokens");
    var last = ai.lastUsage;
    var lastText = "";
    if (last && (last.total_tokens || last.prompt_tokens || last.completion_tokens)) {
      var tot = last.total_tokens || ((last.prompt_tokens || 0) + (last.completion_tokens || 0));
      lastText = " · 上次实耗 " + tot + " tokens";
    }
    return '<span class="llm-cost-note" id="llmCostEstimate">' +
      "单次 AI 预估：~" + (est.totalIn || 0) + " 输入 + ~" + (est.totalOutTypical || 0) + " 输出 tokens" +
      (notes.length ? "（" + esc(notes.join(" · ")) + "）" : "") +
      " · 情绪模板：0 token" + esc(lastText) + "</span>";
  }

  function llmFieldHtml(field, label, placeholder, type) {
    var value = ui.llmDraft[field] || "";
    return '<label class="llm-field"><em>' + label + "</em>" +
      '<input type="' + (type || "text") + '" data-llm="' + field + '"' +
        ' value="' + esc(value) + '" placeholder="' + esc(placeholder) + '"' +
        ' spellcheck="false" autocomplete="off"></label>';
  }

  function llmProviderHtml(ai) {
    var rows = ai.providers || [];
    var active = (ui.llmDraft && ui.llmDraft.provider) || ai.active || "";
    return '<select class="llm-select" data-llm="provider">' + rows.map(function (row) {
      return '<option value="' + esc(row.id) + '"' + (row.id === active ? " selected" : "") + ">" +
        esc(row.name || row.id) + (row.note ? " · " + esc(row.note) : "") +
        (row.keySet ? "（有密钥）" : "") + "</option>";
    }).join("") + "</select>";
  }

  /** 这首歌现在用的那份动画是谁写的（M19 / §13.10）：保留历史版本，再生成产出编号新版。 */
  function ownAnimationHtml(busy) {
    var own = aiEntryNow();
    if (!own) return "";
    var by = own.source === "ai" ? "AI 写的" : (own.source === "import" ? "导入的" : "自己的文件");
    var text = "这首歌现在用的是 <b>" + esc(own.file) + "</b>（" + by +
      (own.model && own.source === "ai" ? " · " + esc(own.model) : "") + "）" +
      (own.missing ? " —— 文件不在了，重新生成一份就回来" : "");
    text = '<span class="llm-own-text">' + text + "</span>";
    if (own.source !== "ai") return '<span class="llm-note llm-own" id="llmOwn">' + text + "</span>";
    var keep = !S.settings.lyric || !S.settings.lyric.ai || S.settings.lyric.ai.keepVersions !== false;
    var btnTitle = keep
      ? "照这首歌的歌词再生成一版（保留旧版在动画库，自动编号并切过去）"
      : "让模型照这首歌的歌词重写这一份（写回同一个文件，不另起一份）";
    return '<span class="llm-note llm-own" id="llmOwn">' + text +
      '<button class="btn ghost tiny" data-regenerate="' + esc(own.id) + '"' + (busy ? " disabled" : "") +
        ' title="' + esc(btnTitle) + '">' + (keep ? "生成新版" : "重写这一份") + "</button></span>";
  }

  function lyricAiBlock(opts) {
    var hideActions = !!(opts && opts.hideActions);
    var ai = llmAi();
    var provider = ai.provider || {};
    var keySet = !!provider.keySet;
    var keyRequired = provider.keyRequired !== false;
    var magpie = provider.id === "magpie";
    // 自建中转没有统一地址（Magpie 就是这种）：留空，格子里给个样子照着填。
    // M31：示例端口改成本机实测的 3425（原来写 8080，照抄即连不上），并注明以实际端口为准。
    var baseHint = magpie ? "http://127.0.0.1:3425/v1（示例，以你网关实际端口为准）" : "https://api.deepseek.com/v1";
    var keyHint = keySet
      ? ("已保存 " + (provider.keyMasked || "") + "，留空不改")
      : (magpie ? "Magpie 的 token（网关免 key 时可留空）"
        : (keyRequired ? "sk-…（DPAPI 加密存在 data\\llm-keys.dat）" : "本地接口可以留空"));

    return '<div class="row"><div class="info"><b>AI 写动画</b></div>' +
      '<div class="llm-provider">' +
        '<label class="llm-field"><em>服务商</em>' + llmProviderHtml(ai) + "</label>" +
        '<button class="btn ghost tiny" data-cmd="llmModels">刷新模型列表</button>' +
        '<button class="btn ghost tiny" data-cmd="llmTest">测试连接</button>' +
      "</div>" +
      '<div class="llm-fields">' +
        llmModelSelectHtml() +
        llmMoodModelSelectHtml() +
        llmFieldHtml("base", "接口", baseHint) +
        '<div class="llm-key-row">' +
          llmFieldHtml("key", "密钥", keyHint, "password") +
          (keySet ? '<button class="btn ghost tiny" data-cmd="llmKeyClear" title="从密钥库里删掉这份密钥">清除</button>' : "") +
        "</div>" +
        llmFieldHtml("hint", "额外要求", "例：满屏大字 + 霓虹扫光，安静的段落静止") +
      "</div>" +
      '<span class="llm-model-note" id="llmModelNote">' + esc(llmModelNote()) + "</span>" +
      llmCostEstimateHtml(ai) +
      ownAnimationHtml(ai.busy) +
      (ai.status ? '<span class="warn-line">' + esc(ai.status) + "</span>" : "") +
      (ai.note ? '<span class="llm-note">' + esc(ai.note) + "</span>" : "") +
      (ai.keyReentry ? '<span class="warn-line">密钥解不开了（换了 Windows 账户或机器）：重新填一次就好</span>' : "") +
      // m33：ini→密钥库迁移因写失败而暂停时，内核把原因推过来——ini 里的密钥还在，别静默。
      (ai.migrationError ? '<span class="warn-line">' + esc(ai.migrationError) + "</span>" : "") +
      "</div>" +
      (hideActions ? "" :
        '<div class="ctl col">' +
          (ai.moodTemplateEnabled !== false
            ? '<button class="btn primary" data-cmd="lyricMoodTemplate"' + (ai.busy ? " disabled" : "") +
                ' title="用本地情绪画像与参数化模板直接生成，不消耗大模型 token">情绪模板生成（0 Token）</button>'
            : "") +
          '<button class="btn ' + (ai.moodTemplateEnabled !== false ? "ghost" : "primary") + '" data-cmd="lyricAi"' + (ai.busy ? " disabled" : "") + ">" +
            (ai.busy ? "正在生成…" : "生成并应用") + "</button>" +
        "</div>") +
      "</div>";
  }

  /** 输入时只动草稿：状态推送会把整页重渲染，靠草稿把用户刚打的值还原回去。
      模型格是原生 select（M34）：选中即 input+change，change 走 onLlmCommit 落盘，
      选项列表与当前值无关，不需要也不该在 input 时重画（重画会打断展开的 picker）。 */
  function onLlmInput(event) {
    var field = event.target.dataset.llm;
    if (ui.llmDraft && LLM_FIELDS.indexOf(field) >= 0) ui.llmDraft[field] = event.target.value;
  }

  /** 离开一格：把这一格发给内核落盘（空着表示"不改"；密钥存下之后不再留在页面上）。 */
  function onLlmCommit(event) {
    var field = event.target.dataset.llm;
    var cmd = LLM_COMMANDS[field];
    if (!cmd) return;
    var value = (event.target.value || "").trim();
    if (field === "key" && value.length === 0) return;
    var message = { cmd: cmd };
    message[field] = value;
    send(message);
    log("ui: " + cmd + (field === "key" ? " (given)" : " " + value));
    if (field === "key") {
      ui.llmDraft.key = "";
      event.target.value = "";     // placeholder 里已经写着「已保存」
    }
  }

  /** 换服务商：接口和模型由内核推回来的那一份算，草稿作废。 */
  function onLlmProvider(event) {
    var id = event.target.value;
    ui.llmDraft = null;
    send({ cmd: "llmProvider", provider: id });
    log("ui: llmProvider " + id);
  }

  function readLlmPayload() {
    var src = ui.llmDraft || {};
    var out = {
      provider: src.provider || "",
      base: src.base || "",
      model: src.model || "",
      moodModel: src.moodModel || "",
      key: src.key || "",
      hint: src.hint || ""
    };
    var nodes = document.querySelectorAll("[data-llm]");
    for (var i = 0; i < nodes.length; i++) {
      var field = nodes[i].dataset.llm;
      if (LLM_FIELDS.indexOf(field) >= 0) out[field] = nodes[i].value || "";
    }
    return out;
  }

  function bindLlmControls() {
    var aiNodes = document.querySelectorAll("[data-llm]");
    for (var a = 0; a < aiNodes.length; a++) {
      if (aiNodes[a].dataset.llm === "provider") {
        aiNodes[a].addEventListener("change", onLlmProvider);
        continue;
      }
      aiNodes[a].addEventListener("input", onLlmInput);
      aiNodes[a].addEventListener("change", onLlmCommit);
    }
  }

  var AI_PROMPT_PRESETS = [
    ["赛博霓虹扫光", "赛博霓虹扫光，高潮段能量脉冲，副歌大字发光，安静段落克制悬浮"],
    ["电影胶片字幕", "电影宽屏质感，底部克制字距与柔和淡入，低饱和暖光"],
    ["脉冲律动舞台", "紧贴节拍与频谱低音律动，高能段有光束切屏，间奏平滑过渡"],
    ["极简呼吸留白", "极简无衬线大字，呼吸感柔和缩放，大量留白不抢壁纸"],
    ["粒子星尘漂浮", "背景轻盈星尘粒子随节奏流动，逐字高亮如微光点亮"]
  ];

  function aiSubTabsHtml(active) {
    var tabs = [
      ["lyric", "歌词动画生成"],
      ["reader-source", "书源 / 漫画源 AI 写源"],
      ["video-source", "影视源 AI 写源"]
    ];
    return '<div class="sub-tabs" role="tablist" aria-label="AI 工作台分区">' +
      tabs.map(function (t) {
        return '<button class="sub-tab' + (active === t[0] ? " active" : "") + '" data-ai-tab="' + t[0] + '">' + esc(t[1]) + "</button>";
      }).join("") +
    "</div>";
  }

  function renderAiWorkbench() {
    var tab = ui.aiSubTab || "lyric";
    var focused = document.activeElement;
    var focusField = focused && focused.dataset ? focused.dataset.llm : null;
    var focusId = focused && focused.id ? focused.id : "";
    var caret = 0;
    if (focusField || focusId) { try { caret = focused.selectionStart || 0; } catch (error) { caret = 0; } }

    var tabsBar = aiSubTabsHtml(tab);
    if (tab === "reader-source") {
      if (PW.ensureReaderInit) PW.ensureReaderInit();
      var rdOff = S.settings && S.settings.readerEnabled === false;
      var rdBody = rdOff
        ? '<div class="empty-state"><h3>阅读栏目已关闭</h3><p>当前配置了 <code>reader_enabled=0</code>，请先开启阅读功能后再调试/写书源。</p><button class="btn primary" data-view="settings">去系统设置开启</button></div>'
        : ('<div class="rd-shell">' +
            '<div class="rd-head-bar"><span class="rd-card-sub">统一在 AI 工作台进行书源 / 漫画源 AI 写源、Legado 改写与分步调试</span>' +
              '<div class="rd-ctrl-group"><button class="btn tiny ghost" data-ai-tab="lyric">模型配置</button>' +
              '<button class="btn tiny ghost" data-ai-jump="reader-sources">去书源管理 ›</button></div></div>' +
            (PW.readerStudioHtml ? PW.readerStudioHtml() : "") +
          "</div>");
      $("content").innerHTML = tabsBar + rdBody;
      if (focusId) {
        var rdAgain = $(focusId);
        if (rdAgain && document.activeElement !== rdAgain) {
          rdAgain.focus();
          try { rdAgain.setSelectionRange(caret, caret); } catch (error) { }
        }
      }
      return;
    }
    if (tab === "video-source") {
      if (PW.ensureVideoInit) PW.ensureVideoInit();
      var vidOff = S.settings && S.settings.videoEnabled === false;
      var vidBody = vidOff
        ? '<div class="empty-state"><h3>影视功能已关闭</h3><p>当前配置了 <code>video_enabled=0</code>，请先开启影视功能后再调试/写影视源。</p><button class="btn primary" data-view="settings">去系统设置开启</button></div>'
        : ('<div class="vid-shell">' +
            '<div class="vid-head-bar"><span class="vid-card-sub">统一在 AI 工作台进行影视源 AI 生成、按日志修源与分步调试</span>' +
              '<div class="vid-ctrl-group"><button class="btn tiny ghost" data-ai-tab="lyric">模型配置</button>' +
              '<button class="btn tiny ghost" data-ai-jump="video-sources">去影视源管理 ›</button></div></div>' +
            (PW.videoStudioHtml ? PW.videoStudioHtml() : "") +
          "</div>");
      $("content").innerHTML = tabsBar + vidBody;
      if (focusId) {
        var vidAgain = $(focusId);
        if (vidAgain && document.activeElement !== vidAgain) {
          vidAgain.focus();
          try { vidAgain.setSelectionRange(caret, caret); } catch (error) { }
        }
      }
      return;
    }

    var ai = llmAi();
    var lyric = (S.settings && S.settings.lyric) || {};

    var track = S.music && S.music.track;
    var entry = accentEntry();
    var mood = entry && entry.mood;
    var palette = mood && Array.isArray(mood.palette) ? mood.palette : [];
    var ready = llmKeyReady(ai);

    var swatches = palette.slice(0, 3).map(function (c) {
      return '<i class="ms-swatch" style="background:' + esc(c) + '"></i>';
    }).join("");

    var html = tabsBar + '<div class="ai-hero">' +
      '<div class="ai-hero-main">' +
        '<div class="ai-hero-badges">' +
          '<span class="tagf ' + (ready ? "on" : "") + '">' + (ready ? "模型配置就绪" : "待填接口密钥") + "</span>" +
          (mood && mood.label ? '<span class="tagf">' + swatches + " " + esc(mood.label) + "</span>" : "") +
        "</div>" +
        "<b>" + esc(track ? (track.name + (track.singer ? " · " + track.singer : "")) : "未选当前歌曲") + "</b>" +
        "<span>" + esc(track
          ? (ai.busy ? "模型正在根据歌曲节奏与情绪编写渲染脚本…" : "点击右侧生成并立即应用到桌面歌词层，自动入库并分析情绪色")
          : "先到「音乐」页播放一首歌，就能针对它的歌词和情绪生成专属动画") + "</span>" +
      "</div>" +
      '<div class="ai-hero-ops">' +
        (ai.moodTemplateEnabled !== false
          ? '<button class="btn primary" data-cmd="lyricMoodTemplate"' + (ai.busy ? " disabled" : "") +
              ' title="用本地情绪画像与参数化模板直接生成，0 token">情绪模板生成（0 Token）</button>'
          : "") +
        '<button class="btn ' + (ai.moodTemplateEnabled !== false ? "ghost" : "primary") + '" data-cmd="lyricAi"' + (ai.busy ? " disabled" : "") + ">" +
          (ai.busy ? "正在生成…" : "AI 定制生成") + "</button>" +
        '<button class="btn ghost" data-view="lyrics">打开动画库 ›</button>' +
        '<button class="btn ghost" data-cmd="lyricTemplate"' + (lyric.template ? "" : " disabled") + ">用模板做一份</button>" +
        '<button class="btn ghost" data-cmd="lyricPick">导入本地脚本…</button>' +
      "</div>" +
    "</div>";

    html += '<div class="ai-presets">' +
      '<span class="ai-presets-label">快速填词风</span>' +
      AI_PROMPT_PRESETS.map(function (p) {
        return '<button class="ai-preset" data-ai-preset="' + esc(p[1]) + '">' + esc(p[0]) + "</button>";
      }).join("") +
    "</div>";

    html += '<div class="section">' +
      sectionHead("模型与提示词配置", "支持网关聚合与自定义提示词，密钥走 Windows DPAPI 本机加密") +
      lyricAiBlock({ hideActions: true }) +
    "</div>";

    var entries = PW.lyricEntries().filter(function (e) { return e.source === "ai"; });
    if (!entries.length) entries = PW.lyricEntries();
    html += '<div class="section">' +
      sectionHead("AI 生成与库内作品", entries.length ? "点任意卡片跳转到「音乐 → 歌词动画库」查看色板与绑定" : "还没有入库的动画") +
      (entries.length
        ? '<div class="ai-gallery">' + entries.slice(0, 6).map(function (e) {
            var ep = e.mood && Array.isArray(e.mood.palette) ? e.mood.palette : [];
            var dots = ep.slice(0, 3).map(function (c) {
              return '<i class="lyb-dot" style="background:' + esc(c) + '"></i>';
            }).join("");
            return '<button class="ai-work-card" data-ai-open-lyric="' + esc(e.id) + '">' +
              '<div class="ai-work-top"><span class="lyb-dots">' + dots + '</span><span class="ai-work-src">' + esc(PW.lyricSourceLabel(e)) + "</span></div>" +
              "<b>" + esc(e.file) + "</b>" +
              "<span>" + esc(e.songTitle ? e.songTitle + (e.songArtist ? " - " + e.songArtist : "") : (e.model || "自定义")) + "</span>" +
            "</button>";
          }).join("") + "</div>"
        : '<div class="empty-state"><b>还没有作品</b>播一首歌后点上方「生成并应用」，成品会自动收藏在这里。</div>') +
    "</div>";

    $("content").innerHTML = html;
    bindLlmControls();

    if (focusField) {
      var again = document.querySelector('[data-llm="' + focusField + '"]');
      if (again && document.activeElement !== again) {
        again.focus();
        try { again.setSelectionRange(caret, caret); } catch (error) { }
      }
    }
  }

  PW.AI_PROMPT_PRESETS = AI_PROMPT_PRESETS;
  PW.LLM_COMMANDS = LLM_COMMANDS;
  PW.LLM_FIELDS = LLM_FIELDS;
  PW.aiEntryNow = aiEntryNow;
  PW.applyLyricThumb = applyLyricThumb;
  PW.baseSelectSupported = baseSelectSupported;
  PW.bindLlmControls = bindLlmControls;
  PW.buildMoodEdit = buildMoodEdit;
  PW.dayText = dayText;
  PW.llmAi = llmAi;
  PW.llmCostEstimateHtml = llmCostEstimateHtml;
  PW.llmFieldHtml = llmFieldHtml;
  PW.llmKeyReady = llmKeyReady;
  PW.llmModelNote = llmModelNote;
  PW.llmModelSelectHtml = llmModelSelectHtml;
  PW.llmMoodModelSelectHtml = llmMoodModelSelectHtml;
  PW.llmProviderHtml = llmProviderHtml;
  PW.lyricAiBlock = lyricAiBlock;
  PW.lyricDetailHtml = lyricDetailHtml;
  PW.lyricEntries = lyricEntries;
  PW.lyricEntry = lyricEntry;
  PW.lyricLibrary = lyricLibrary;
  PW.lyricMatchLabel = lyricMatchLabel;
  PW.lyricOwnBar = lyricOwnBar;
  PW.lyricRowHtml = lyricRowHtml;
  PW.lyricSelectedEntry = lyricSelectedEntry;
  PW.lyricSourceLabel = lyricSourceLabel;
  PW.lyricThumbError = lyricThumbError;
  PW.lyricThumbOf = lyricThumbOf;
  PW.moodSecText = moodSecText;
  PW.moodSourceLabel = moodSourceLabel;
  PW.onLlmCommit = onLlmCommit;
  PW.onLlmInput = onLlmInput;
  PW.onLlmProvider = onLlmProvider;
  PW.ownAnimationHtml = ownAnimationHtml;
  PW.readLlmPayload = readLlmPayload;
  PW.renderAiWorkbench = renderAiWorkbench;
  PW.renderLyrics = renderLyrics;
  PW.sizeText = sizeText;
})();
