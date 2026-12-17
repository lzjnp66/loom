/* Loom（织境）控制面板模块：views-reader-media（§3.6 R2 漫画视图、本地 PDF 舞台、听书 TTS 与设置项） */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var S = PW.S, ui = PW.ui, send = PW.send, $ = PW.$, esc = PW.esc, toast = PW.toast;

  var httpAudio = null;
  var httpAudioUrl = "";
  var httpParas = [];
  var httpRunGen = 0;
  var httpSleepTimer = null;

  function rd() {
    return ui.reader;
  }

  function ensureReaderMediaState() {
    var st = rd();
    if (!st.comicMode) st.comicMode = "strip";
    if (!st.comicScale) st.comicScale = "fit-width";
    if (typeof st.comicPageIdx !== "number") st.comicPageIdx = 0;
    if (!st.tts) {
      st.tts = {
        open: false,
        active: false,
        playing: false,
        paused: false,
        engine: "sapi",
        chapterIndex: 0,
        paragraphIndex: 0,
        paragraphCount: 0,
        rate: 0,
        voice: "",
        sleepMinutes: 0,
        sleepRemainingSec: 0,
        voices: [],
        voicesLoaded: false,
        hasZhVoice: true,
        error: "",
        autoNextChapter: true
      };
    }
    return st;
  }

  function coreEndpoint(path) {
    if (!S.core || !S.core.ready || !S.core.baseUrl || !S.core.token) return "";
    var base = String(S.core.baseUrl).replace(/\/$/, "");
    var sep = path.indexOf("?") >= 0 ? "&" : "?";
    return base + path + sep + "token=" + encodeURIComponent(S.core.token);
  }

  // ---------------------------------------------------------------- 漫画视图（条漫 / 单页 / 双页）

  function getComicPages(chapterData) {
    if (!chapterData) return [];
    if (Array.isArray(chapterData.comicPages) && chapterData.comicPages.length) {
      return chapterData.comicPages;
    }
    if (Array.isArray(chapterData.images)) {
      return chapterData.images.map(function (u, i) {
        return {
          index: i,
          url: u,
          proxyPath: chapterData.sourceId
            ? ("/v1/reader/image?sourceId=" + encodeURIComponent(chapterData.sourceId) + "&url=" + encodeURIComponent(u))
            : "",
          blockedHost: "",
          blockedReason: ""
        };
      });
    }
    return [];
  }

  function comicPageCardHtml(page, scaleCls) {
    if (page.blockedHost) {
      return '<div class="rd-comic-blocked">' +
        '<b>第 ' + (page.index + 1) + ' 页已被白名单拦截：</b>' + esc(page.blockedHost) +
        '<div class="rd-card-sub">' + esc(page.blockedReason || "请将该域名手动加入书源 allowedHosts") + "</div>" +
      "</div>";
    }
    var src = page.proxyPath ? coreEndpoint(page.proxyPath) : "";
    if (!src) {
      return '<div class="rd-comic-blocked">第 ' + (page.index + 1) + " 页代理地址尚未就绪</div>";
    }
    return '<div class="rd-comic-page" data-rd-comic-wrap="' + page.index + '">' +
      '<img class="rd-comic-img ' + scaleCls + '" data-rd-comic-idx="' + page.index + '" src="' + esc(src) + '" alt="第 ' + (page.index + 1) + ' 页" loading="lazy">' +
      '<div class="rd-comic-err" hidden>图片加载失败（第 ' + (page.index + 1) + ' 页）<button class="btn tiny ghost" data-rd-act="retryComicImg" data-rd-val="' + page.index + '">重试</button></div>' +
    "</div>";
  }

  function renderComicStage(st) {
    ensureReaderMediaState();
    var pages = getComicPages(st.chapterData);
    if (!pages.length) {
      return '<div class="empty-state"><p>本章没有解析到漫画图片</p></div>';
    }
    var scaleCls = "scale-" + (st.comicScale || "fit-width");
    var blockedHosts = (st.chapterData && Array.isArray(st.chapterData.blockedHosts)) ? st.chapterData.blockedHosts : [];
    var banner = blockedHosts.length
      ? '<div class="rd-blocked-banner" style="margin:0 16px 12px;"><b>白名单拦截图片域名：</b>' + esc(blockedHosts.join(", ")) + "（严格静态白名单，需手动补充书源 allowedHosts）</div>"
      : "";

    if (st.comicMode === "single" || st.comicMode === "double") {
      var step = st.comicMode === "double" ? 2 : 1;
      var maxStart = Math.max(0, pages.length - 1);
      if (st.comicPageIdx < 0) st.comicPageIdx = 0;
      if (st.comicPageIdx > maxStart) st.comicPageIdx = maxStart;
      var slice = pages.slice(st.comicPageIdx, st.comicPageIdx + step);
      return banner + '<div class="rd-comic-stage paged ' + (st.comicMode === "double" ? "double" : "single") + '">' +
        slice.map(function (p) { return comicPageCardHtml(p, scaleCls); }).join("") +
        '<div class="rd-hitzone prev" data-rd-act="comicPrev" title="上一页"></div>' +
        '<div class="rd-hitzone next" data-rd-act="comicNext" title="下一页"></div>' +
      "</div>";
    }

    return banner + '<div class="rd-comic-stage strip">' +
      pages.map(function (p) { return comicPageCardHtml(p, scaleCls); }).join("") +
    "</div>";
  }

  function stepComicPage(delta) {
    var st = ensureReaderMediaState();
    var pages = getComicPages(st.chapterData);
    if (!pages.length) return;
    if (st.comicMode === "strip") {
      if (delta > 0 && st.chapterIndex + 1 < st.chapters.length) PW.loadReaderChapter(st.chapterIndex + 1, 0);
      else if (delta < 0 && st.chapterIndex > 0) PW.loadReaderChapter(st.chapterIndex - 1, 0);
      return;
    }
    var step = st.comicMode === "double" ? 2 : 1;
    var next = st.comicPageIdx + (delta > 0 ? step : -step);
    if (next >= 0 && next < pages.length) {
      st.comicPageIdx = next;
      if (PW.scheduleSaveProgress) PW.scheduleSaveProgress();
      PW.renderReader();
      return;
    }
    if (delta > 0 && st.chapterIndex + 1 < st.chapters.length) {
      st.comicPageIdx = 0;
      PW.loadReaderChapter(st.chapterIndex + 1, 0);
    } else if (delta < 0 && st.chapterIndex > 0) {
      st.comicPageIdx = 0;
      PW.loadReaderChapter(st.chapterIndex - 1, 0);
    } else {
      toast(delta > 0 ? "已经是最后一话了" : "已经是第一话了");
    }
  }

  function syncComicStageAfterMount(restoreRatio) {
    var st = ensureReaderMediaState();
    var imgs = document.querySelectorAll ? document.querySelectorAll(".rd-comic-img") : [];
    var ratio = typeof restoreRatio === "number" ? restoreRatio : (Number(st.scrollRatio) || 0);
    for (var i = 0; i < imgs.length; i++) {
      (function (img) {
        if (st.comicMode === "strip" && ratio > 0) {
          img.onload = function () {
            if (st.comicMode !== "strip" || st.comicUserScrolled) return;
            var vp = $("rdViewport");
            if (!vp) return;
            var maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
            if (maxScroll > 0) vp.scrollTop = Math.round(maxScroll * ratio);
          };
        }
        img.onerror = function () {
          img.hidden = true;
          var wrap = img.parentElement;
          if (wrap && wrap.querySelector) {
            var errEl = wrap.querySelector(".rd-comic-err");
            if (errEl) errEl.hidden = false;
          }
        };
      })(imgs[i]);
    }
  }

  // ---------------------------------------------------------------- 本地 PDF 舞台

  function formatBytes(n) {
    var b = Number(n) || 0;
    if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + " MB";
    if (b >= 1024) return Math.round(b / 1024) + " KB";
    return b + " B";
  }

  function renderPdfStage(st) {
    var data = st.chapterData || {};
    var pdfSrc = data.pdfUrl ? coreEndpoint(data.pdfUrl) : "";
    if (!pdfSrc) {
      return '<div class="empty-state"><p>边车 PDF 流服务尚未就绪，请稍候点击重试</p>' +
        '<button class="btn tiny primary" data-rd-act="reloadCh">刷新 PDF</button></div>';
    }
    var sizeTxt = data.sizeBytes ? (" · " + formatBytes(data.sizeBytes)) : "";
    return '<div class="rd-pdf-stage">' +
      '<div class="rd-pdf-bar">' +
        '<span class="rd-card-sub">本地 PDF 原路径流式预览' + esc(sizeTxt) + "</span>" +
        '<div class="rd-ctrl-group">' +
          '<button class="btn tiny ghost" data-rd-act="reloadCh">刷新预览</button>' +
          '<button class="btn tiny ghost" data-rd-act="openPdfExternal">系统打开</button>' +
        "</div>" +
      "</div>" +
      '<iframe class="rd-pdf-frame" id="rdPdfFrame" title="本地 PDF 查看器" src="' + esc(pdfSrc) + '"></iframe>' +
    "</div>";
  }

  // ---------------------------------------------------------------- 听书（TTS）：SAPI 离线 + 自定义 HTTP TTS

  function splitParagraphsForTts(content) {
    var raw = String(content || "").replace(/\r\n?/g, "\n");
    if (!raw.trim()) return [];
    var lines = raw.split(/\n+/);
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;
      if (/^!\[[^\]]*\]\([^)]+\)$/.test(line) || /^[-*_]{3,}$/.test(line)) continue;
      line = line.replace(/^#{1,6}\s+/, "").trim();
      if (line) out.push(line);
    }
    return out;
  }

  function currentTtsEngine() {
    var s = S.settings || {};
    if (s.readerTtsEngine === "http" && s.readerTtsHttp) return "http";
    return "sapi";
  }

  function clearHttpAudioOnly() {
    if (httpAudio) {
      try { httpAudio.pause(); } catch (e) { /* ignore */ }
      httpAudio.onended = null;
      httpAudio.onerror = null;
      httpAudio = null;
    }
    if (httpAudioUrl && typeof URL !== "undefined" && URL.revokeObjectURL) {
      try { URL.revokeObjectURL(httpAudioUrl); } catch (e) { /* ignore */ }
      httpAudioUrl = "";
    }
  }

  function clearHttpSleepTimer() {
    if (httpSleepTimer) {
      clearTimeout(httpSleepTimer);
      httpSleepTimer = null;
    }
  }

  function stopReaderHttpTts(quiet) {
    var st = ensureReaderMediaState();
    var wasRunning = st.tts.engine === "http" && (st.tts.active || st.tts.playing || st.tts.paused);
    httpRunGen++;
    clearHttpAudioOnly();
    clearHttpSleepTimer();
    if (st.tts.engine === "http") {
      st.tts.active = false;
      st.tts.playing = false;
      st.tts.paused = false;
      st.tts.sleepMinutes = 0;
    }
    if (wasRunning) send({ cmd: "reader", action: "ttsHttpState", playing: false });
    if (!quiet && ui.view === "reader") PW.renderReader();
  }

  function playHttpParagraph(paraIndex) {
    var st = ensureReaderMediaState();
    if (paraIndex < 0 || paraIndex >= httpParas.length) {
      stopReaderHttpTts(true);
      if (st.tts.autoNextChapter && st.chapterIndex + 1 < st.chapters.length) {
        st.tts.paragraphIndex = 0;
        PW.loadReaderChapter(st.chapterIndex + 1, 0);
        setTimeout(function () { startReaderTts(0); }, 250);
      } else if (ui.view === "reader") {
        PW.renderReader();
      }
      return;
    }

    var endpoint = coreEndpoint("/v1/reader/tts/speak");
    if (!endpoint || typeof fetch !== "function") {
      st.tts.error = "自定义 HTTP TTS 服务不可用";
      stopReaderHttpTts(false);
      return;
    }

    var gen = ++httpRunGen;
    st.tts.engine = "http";
    st.tts.active = true;
    st.tts.playing = true;
    st.tts.paused = false;
    st.tts.paragraphIndex = paraIndex;
    st.tts.paragraphCount = httpParas.length;
    st.tts.error = "";
    send({ cmd: "reader", action: "ttsHttpState", playing: true });
    if (ui.view === "reader") PW.renderReader();

    fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        text: httpParas[paraIndex],
        rate: st.tts.rate,
        voice: st.tts.voice || ""
      })
    }).then(function (res) {
      if (!res.ok) {
        return res.json().catch(function () { return { error: "HTTP " + res.status }; }).then(function (errJson) {
          throw new Error((errJson && errJson.error) || ("HTTP " + res.status));
        });
      }
      return res.blob();
    }).then(function (blob) {
      if (gen !== httpRunGen) return;
      clearHttpAudioOnly();
      if (typeof Audio !== "function" || typeof URL === "undefined" || !URL.createObjectURL) {
        throw new Error("当前环境不支持 Audio 播放");
      }
      httpAudioUrl = URL.createObjectURL(blob);
      httpAudio = new Audio(httpAudioUrl);
      httpAudio.onended = function () {
        if (gen !== httpRunGen) return;
        playHttpParagraph(paraIndex + 1);
      };
      httpAudio.onerror = function () {
        if (gen !== httpRunGen) return;
        st.tts.error = "HTTP TTS 音频解码失败";
        stopReaderHttpTts(false);
      };
      var p = httpAudio.play();
      if (p && p.catch) {
        p.catch(function (err) {
          if (gen !== httpRunGen) return;
          st.tts.error = String((err && err.message) || err);
          stopReaderHttpTts(false);
        });
      }
    }).catch(function (err) {
      if (gen !== httpRunGen) return;
      st.tts.error = String((err && err.message) || err);
      stopReaderHttpTts(false);
    });
  }

  function startReaderTts(startPara) {
    var st = ensureReaderMediaState();
    if (!st.book || st.book.bookType === "comic" || st.book.format === "pdf") {
      toast("当前内容不支持文字朗读", "warn");
      return;
    }
    var paras = splitParagraphsForTts(st.chapterData && st.chapterData.content);
    if (!paras.length) {
      toast("本章没有可朗读的文字段落", "warn");
      return;
    }
    st.tts.open = true;
    var engine = currentTtsEngine();
    st.tts.engine = engine;
    st.tts.rate = (S.settings && S.settings.readerTtsRate != null) ? Number(S.settings.readerTtsRate) : st.tts.rate;
    st.tts.voice = (S.settings && S.settings.readerTtsVoice) || st.tts.voice || "";
    var idx = Math.max(0, Math.min(paras.length - 1, Number(startPara) || 0));

    if (engine === "http") {
      send({ cmd: "reader", action: "ttsStop" });
      httpParas = paras;
      playHttpParagraph(idx);
      return;
    }

    stopReaderHttpTts(true);
    if (!st.tts.voicesLoaded) send({ cmd: "reader", action: "ttsVoices" });
    send({
      cmd: "reader",
      action: "ttsStart",
      bookId: st.book.id,
      chapterIndex: st.chapterIndex,
      chapterTitle: (st.chapterData && st.chapterData.title) || "",
      paragraphs: paras,
      startParagraph: idx,
      rate: st.tts.rate,
      voice: st.tts.voice
    });
  }

  function renderTtsBar(st) {
    ensureReaderMediaState();
    var t = st.tts;
    if (!t.open || !st.book || st.book.bookType === "comic" || st.book.format === "pdf") return "";
    var eng = currentTtsEngine();
    var playBtn = t.playing
      ? '<button class="btn tiny primary" data-rd-act="ttsPause">暂停朗读</button>'
      : (t.paused
        ? '<button class="btn tiny primary" data-rd-act="ttsResume">继续朗读</button>'
        : '<button class="btn tiny primary" data-rd-act="ttsStart">开始朗读</button>');

    var rateOpts = [-5, -3, -1, 0, 1, 2, 3, 5].map(function (r) {
      return '<option value="' + r + '"' + (Number(t.rate) === r ? " selected" : "") + ">语速 " + (r > 0 ? "+" + r : r) + "</option>";
    }).join("");

    var voiceSel = "";
    if (eng === "sapi" && t.voices.length) {
      voiceSel = '<select class="rd-select rd-tts-sel" id="rdTtsVoice" aria-label="朗读语音">' +
        '<option value="">系统默认语音</option>' +
        t.voices.map(function (v) {
          return '<option value="' + esc(v.name) + '"' + (t.voice === v.name ? " selected" : "") + ">" + esc(v.name + " (" + v.culture + ")") + "</option>";
        }).join("") +
      "</select>";
    }

    var sleepOpts = [0, 15, 30, 60].map(function (m) {
      return '<option value="' + m + '"' + (Number(t.sleepMinutes) === m ? " selected" : "") + ">" + (m === 0 ? "不定时" : (m + " 分钟停")) + "</option>";
    }).join("");

    var noZhHint = (eng === "sapi" && t.voicesLoaded && !t.hasZhVoice)
      ? '<span class="rd-warn-tag">未检测到中文 SAPI 语音包，可在设置配置自定义 HTTP TTS</span>'
      : "";

    return '<div class="rd-tts-bar">' +
      '<div class="rd-ctrl-group">' +
        playBtn +
        '<button class="btn tiny ghost" data-rd-act="ttsPrev"' + (!t.active ? " disabled" : "") + ">上句</button>" +
        '<button class="btn tiny ghost" data-rd-act="ttsNext"' + (!t.active ? " disabled" : "") + ">下句</button>" +
        '<button class="btn tiny ghost" data-rd-act="ttsStop"' + (!t.active ? " disabled" : "") + ">停止</button>" +
        '<span class="rd-card-sub">' + (eng === "http" ? "HTTP TTS" : "离线 SAPI") +
          (t.paragraphCount > 0 ? (" · 第 " + (t.paragraphIndex + 1) + "/" + t.paragraphCount + " 段") : "") +
        "</span>" +
      "</div>" +
      '<div class="rd-ctrl-group">' +
        '<select class="rd-select rd-tts-sel" id="rdTtsRate" aria-label="朗读语速">' + rateOpts + "</select>" +
        voiceSel +
        '<select class="rd-select rd-tts-sel" id="rdTtsSleep" aria-label="定时停止">' + sleepOpts + "</select>" +
        '<button class="btn tiny ghost" data-rd-act="toggleTtsBar">收起</button>' +
      "</div>" +
      (noZhHint ? '<div style="width:100%;">' + noZhHint + "</div>" : "") +
      (t.error ? '<div class="rd-blocked-banner" style="width:100%;padding:6px 10px;">' + esc(t.error) + "</div>" : "") +
    "</div>";
  }

  // ---------------------------------------------------------------- 设置页阅读块

  function readerSettingsSection(s) {
    var rdOn = s.readerEnabled !== false;
    var cacheCh = s.readerCacheChapters != null ? Number(s.readerCacheChapters) : 3;
    var ttsHttp = s.readerTtsHttp || "";
    var ttsEng = (s.readerTtsEngine === "http" && ttsHttp) ? "http" : "sapi";
    var musicMode = s.readerMusicMode || "pause";
    var duckVol = s.readerDuckVolume != null ? Number(s.readerDuckVolume) : 25;
    var ttsRate = s.readerTtsRate != null ? Number(s.readerTtsRate) : 0;
    var floatOp = s.readerFloatOpacity != null ? Number(s.readerFloatOpacity) : 78;
    var floatLeaveDim = s.readerFloatLeaveDim !== false;
    var floatLeaveOp = s.readerFloatLeaveOpacity != null ? Number(s.readerFloatLeaveOpacity) : 28;
    var floatPure = !!s.readerFloatPureText;
    var islandLine = s.readerIslandLine !== false;
    var bossHk = s.readerBossHotkey || "off";
    var floatHk = s.readerFloatHotkey || "off";
    var islandHk = s.readerIslandHotkey || "off";

    return '<div class="section">' + PW.sectionHead("阅读栏目", "本地 TXT/EPUB/MD/PDF、漫画图源与听书（关闭即零后台进程、零建表）") +
      '<div class="row"><div class="info"><label for="setReaderEnabled"><b>启用阅读引擎</b><span>关闭后不扫描 books\\sources，停用阅读接口与建表</span></label></div>' +
      '<div class="ctl">' + PW.switchHtml("setReaderEnabled", rdOn, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setReaderCacheChapters"><b>自动预缓存后续章节数</b><span>仅缓存网文纯文本（0 为关闭，上限 20 章；漫画源严禁缓存）</span></label></div>' +
      '<div class="ctl"><select id="setReaderCacheChapters">' +
        [0, 1, 3, 5, 10, 20].map(function (n) {
          return '<option value="' + n + '"' + (cacheCh === n ? " selected" : "") + ">" + (n === 0 ? "关闭预缓存" : ("后续 " + n + " 章")) + "</option>";
        }).join("") + "</select></div></div>" +
      '<div class="row"><div class="info"><label for="setReaderTtsEngine"><b>听书（TTS）引擎</b><span>默认 Windows 离线语音（零外网）；填写接口后可切自定义 HTTP TTS</span></label></div>' +
      '<div class="ctl"><select id="setReaderTtsEngine">' +
        '<option value="sapi"' + (ttsEng === "sapi" ? " selected" : "") + ">Windows 离线语音（SAPI）</option>" +
        '<option value="http"' + (ttsEng === "http" ? " selected" : "") + (ttsHttp ? "" : " disabled") + ">自定义 HTTP TTS</option>" +
      "</select></div></div>" +
      '<div class="row"><div class="info"><label for="setReaderTtsHttp"><b>自定义 HTTP TTS 接口（可选）</b><span>支持 {{text}} / {{rate}} / {{voice}} 占位符；留空即关闭、零隐式外连</span></label></div>' +
      '<div class="ctl" style="flex-wrap:wrap;">' +
        '<input type="url" class="vid-input" id="setReaderTtsHttp" placeholder="http://127.0.0.1:8080/tts?text={{text}}" value="' + esc(ttsHttp) + '">' +
        (ttsHttp ? '<button class="btn ghost" data-reader-set="clearHttp">清除</button>' : "") +
      "</div></div>" +
      '<div class="row"><div class="info"><label for="setReaderMusicMode"><b>听书时背景音乐策略</b><span>正常静默阅读不打扰音乐；开启听书后按此策略联动（与影视互斥）</span></label></div>' +
      '<div class="ctl"><select id="setReaderMusicMode">' +
        '<option value="pause"' + (musicMode === "pause" ? " selected" : "") + ">暂停音乐（默认）</option>" +
        '<option value="duck"' + (musicMode === "duck" ? " selected" : "") + ">压低音乐音量作为背景乐</option>" +
        '<option value="none"' + (musicMode === "none" ? " selected" : "") + ">互不干预</option>" +
      "</select></div></div>" +
      (musicMode === "duck"
        ? '<div class="row"><div class="info"><label for="setReaderDuckVolume"><b>听书压低音乐比例</b><span>背景音乐临时压低至原音量的百分比（5%–80%，停播即刻还原）</span></label></div>' +
          '<div class="ctl shd"><input type="range" id="setReaderDuckVolume" min="5" max="80" step="5" value="' + duckVol + '"><span class="shd-v" id="setReaderDuckVal">' + duckVol + "%</span></div></div>"
        : "") +
      '<div class="row"><div class="info"><label for="setReaderTtsRate"><b>默认朗读语速</b><span>范围 -5 到 +5（0 为标准语速）</span></label></div>' +
      '<div class="ctl"><select id="setReaderTtsRate">' +
        [-5, -3, -1, 0, 1, 2, 3, 5].map(function (r) {
          return '<option value="' + r + '"' + (ttsRate === r ? " selected" : "") + ">" + (r > 0 ? "+" + r : r) + "</option>";
        }).join("") + "</select></div></div>" +
      '<div class="row"><div class="info"><label for="setReaderIslandLine"><b>灵动岛单行微读</b><span>在顶部灵动岛胶囊展示当前阅读行并支持滚轮/点击翻行与朗读控制</span></label></div>' +
      '<div class="ctl">' + PW.switchHtml("setReaderIslandLine", islandLine, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setReaderFloatOpacity"><b>摸鱼浮窗不透明度</b><span>独立无任务栏透明浮窗默认不透明度（20%–100%）</span></label></div>' +
      '<div class="ctl shd"><input type="range" id="setReaderFloatOpacity" min="20" max="100" step="2" value="' + floatOp + '"><span class="shd-v" id="setReaderFloatOpacityVal">' + floatOp + "%</span></div></div>" +
      '<div class="row"><div class="info"><label for="setReaderFloatLeaveDim"><b>移开浮窗自动降透防窥</b><span>鼠标移出摸鱼浮窗时自动压低不透明度</span></label></div>' +
      '<div class="ctl">' + PW.switchHtml("setReaderFloatLeaveDim", floatLeaveDim, true) + "</div></div>" +
      (floatLeaveDim
        ? '<div class="row"><div class="info"><label for="setReaderFloatLeaveOpacity"><b>移开后防窥不透明度</b><span>鼠标移出浮窗后的目标不透明度（10%–95%）</span></label></div>' +
          '<div class="ctl shd"><input type="range" id="setReaderFloatLeaveOpacity" min="10" max="95" step="2" value="' + floatLeaveOp + '"><span class="shd-v" id="setReaderFloatLeaveOpacityVal">' + floatLeaveOp + "%</span></div></div>"
        : "") +
      '<div class="row"><div class="info"><label for="setReaderFloatPureText"><b>摸鱼浮窗纯字悬浮模式</b><span>隐藏浮窗底板与边框，仅保留悬停可现的控制栏与文字描边</span></label></div>' +
      '<div class="ctl">' + PW.switchHtml("setReaderFloatPureText", floatPure, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setReaderBossHotkey"><b>阅读老板键（全局）</b><span>一键秒藏浮窗、微读与桌面微读并暂停听书（按下录制或填 Alt+Q，off 关闭）</span></label></div>' +
      '<div class="ctl"><span class="llm-field" style="width:148px"><input type="text" id="setReaderBossHotkey" value="' + esc(bossHk) + '" placeholder="off 或 Alt+Q" autocomplete="off"></span></div></div>' +
      '<div class="row"><div class="info"><label for="setReaderFloatHotkey"><b>摸鱼浮窗显隐快捷键</b><span>全局切换摸鱼浮窗显示/隐藏（如 Ctrl+Alt+R，off 关闭）</span></label></div>' +
      '<div class="ctl"><span class="llm-field" style="width:148px"><input type="text" id="setReaderFloatHotkey" value="' + esc(floatHk) + '" placeholder="off 或 Ctrl+Alt+R" autocomplete="off"></span></div></div>' +
      '<div class="row"><div class="info"><label for="setReaderIslandHotkey"><b>灵动岛微读切换快捷键</b><span>全局开关顶部灵动岛单行微读（off 关闭）</span></label></div>' +
      '<div class="ctl"><span class="llm-field" style="width:148px"><input type="text" id="setReaderIslandHotkey" value="' + esc(islandHk) + '" placeholder="off 或 Alt+W" autocomplete="off"></span></div></div>' +
      '<div class="row"><div class="info"><b>打开阅读书架与书源管理</b></div>' +
      '<div class="ctl"><button class="btn" data-view="reader">去阅读页 ›</button>' +
        '<button class="btn ghost" data-reader-set="openFolder">打开书源目录</button></div></div></div>';
  }

  function formatHotkeyEvent(ev) {
    var mods = [];
    if (ev.ctrlKey) mods.push("Ctrl");
    if (ev.altKey) mods.push("Alt");
    if (ev.shiftKey) mods.push("Shift");
    if (!mods.length) return "";
    var key = "";
    if (/^Key([A-Z])$/.test(ev.code)) key = RegExp.$1;
    else if (/^Digit([0-9])$/.test(ev.code)) key = RegExp.$1;
    else if (/^F(1[0-2]|[1-9])$/.test(ev.code)) key = ev.code;
    return key ? (mods.join("+") + "+" + key) : "";
  }

  function bindHotkeyInput(id, settingKey) {
    var el = $(id);
    if (!el) return;
    el.onkeydown = function (ev) {
      if (ev.key === "Backspace" || ev.key === "Delete") {
        ev.preventDefault();
        el.value = "off";
        send({ cmd: "setting", key: settingKey, value: "off" });
        return;
      }
      var combo = formatHotkeyEvent(ev);
      if (combo) {
        ev.preventDefault();
        el.value = combo;
        send({ cmd: "setting", key: settingKey, value: combo });
      }
    };
    el.onchange = function () {
      send({ cmd: "setting", key: settingKey, value: (el.value || "").trim() || "off" });
    };
  }

  function bindReaderSettings() {
    var rdEnabled = $("setReaderEnabled");
    if (rdEnabled) rdEnabled.onchange = function () { send({ cmd: "setting", key: "readerEnabled", value: rdEnabled.checked }); };
    var rdCache = $("setReaderCacheChapters");
    if (rdCache) rdCache.onchange = function () { send({ cmd: "setting", key: "readerCacheChapters", value: parseInt(rdCache.value, 10) || 0 }); };
    var rdEng = $("setReaderTtsEngine");
    if (rdEng) rdEng.onchange = function () { send({ cmd: "setting", key: "readerTtsEngine", value: rdEng.value }); };
    var rdHttp = $("setReaderTtsHttp");
    if (rdHttp) rdHttp.onchange = function () { send({ cmd: "setting", key: "readerTtsHttp", value: rdHttp.value }); };
    var rdMusic = $("setReaderMusicMode");
    if (rdMusic) rdMusic.onchange = function () { send({ cmd: "setting", key: "readerMusicMode", value: rdMusic.value }); };
    var rdDuck = $("setReaderDuckVolume");
    var rdDuckVal = $("setReaderDuckVal");
    if (rdDuck) {
      rdDuck.oninput = function () { if (rdDuckVal) rdDuckVal.textContent = rdDuck.value + "%"; };
      rdDuck.onchange = function () { send({ cmd: "setting", key: "readerDuckVolume", value: parseInt(rdDuck.value, 10) || 25 }); };
    }
    var rdRate = $("setReaderTtsRate");
    if (rdRate) rdRate.onchange = function () { send({ cmd: "setting", key: "readerTtsRate", value: parseInt(rdRate.value, 10) || 0 }); };
    var rdIsland = $("setReaderIslandLine");
    if (rdIsland) rdIsland.onchange = function () { send({ cmd: "setting", key: "readerIslandLine", value: rdIsland.checked }); };
    var rdFloatOp = $("setReaderFloatOpacity");
    var rdFloatOpVal = $("setReaderFloatOpacityVal");
    if (rdFloatOp) {
      rdFloatOp.oninput = function () { if (rdFloatOpVal) rdFloatOpVal.textContent = rdFloatOp.value + "%"; };
      rdFloatOp.onchange = function () { send({ cmd: "setting", key: "readerFloatOpacity", value: parseInt(rdFloatOp.value, 10) || 78 }); };
    }
    var rdLeaveDim = $("setReaderFloatLeaveDim");
    if (rdLeaveDim) rdLeaveDim.onchange = function () { send({ cmd: "setting", key: "readerFloatLeaveDim", value: rdLeaveDim.checked }); };
    var rdLeaveOp = $("setReaderFloatLeaveOpacity");
    var rdLeaveOpVal = $("setReaderFloatLeaveOpacityVal");
    if (rdLeaveOp) {
      rdLeaveOp.oninput = function () { if (rdLeaveOpVal) rdLeaveOpVal.textContent = rdLeaveOp.value + "%"; };
      rdLeaveOp.onchange = function () { send({ cmd: "setting", key: "readerFloatLeaveOpacity", value: parseInt(rdLeaveOp.value, 10) || 28 }); };
    }
    var rdPure = $("setReaderFloatPureText");
    if (rdPure) rdPure.onchange = function () { send({ cmd: "setting", key: "readerFloatPureText", value: rdPure.checked }); };
    bindHotkeyInput("setReaderBossHotkey", "readerBossHotkey");
    bindHotkeyInput("setReaderFloatHotkey", "readerFloatHotkey");
    bindHotkeyInput("setReaderIslandHotkey", "readerIslandHotkey");
  }

  // ---------------------------------------------------------------- 事件与消息分发

  function handleReaderMediaClick(target) {
    var st = ensureReaderMediaState();
    var act = target.dataset && target.dataset.rdAct;
    if (target.dataset && target.dataset.rdPara !== undefined && st.tts.open) {
      startReaderTts(parseInt(target.dataset.rdPara, 10) || 0);
      return true;
    }
    if (!act) return false;

    if (act === "setComicMode") {
      var nextMode = target.dataset.rdVal || "strip";
      var curRatio = Number(st.scrollRatio) || 0;
      var pagesLen = getComicPages(st.chapterData).length;
      st.comicMode = nextMode;
      st.comicUserScrolled = false;
      st.comicPageIdx = (nextMode !== "strip" && pagesLen > 1)
        ? Math.max(0, Math.min(pagesLen - 1, Math.round(curRatio * (pagesLen - 1))))
        : 0;
      PW.renderReader();
      if (PW.scheduleSaveProgress) PW.scheduleSaveProgress(curRatio);
      return true;
    }
    if (act === "setComicScale") { st.comicScale = target.dataset.rdVal || "fit-width"; PW.renderReader(); return true; }
    if (act === "comicPrev") { stepComicPage(-1); return true; }
    if (act === "comicNext") { stepComicPage(1); return true; }
    if (act === "retryComicImg") {
      var idx = parseInt(target.dataset.rdVal, 10);
      var wrap = document.querySelector ? document.querySelector('[data-rd-comic-wrap="' + idx + '"]') : null;
      if (wrap) {
        var img = wrap.querySelector(".rd-comic-img");
        var errEl = wrap.querySelector(".rd-comic-err");
        if (errEl) errEl.hidden = true;
        if (img) {
          img.hidden = false;
          var baseSrc = String(img.src || "").replace(/&_r=\d+/, "");
          img.src = baseSrc + (baseSrc.indexOf("?") >= 0 ? "&" : "?") + "_r=" + Date.now();
        }
      }
      return true;
    }
    if (act === "openPdfExternal") {
      if (st.book && st.book.localPath) send({ cmd: "reader", action: "openLocalPdfExternal", path: st.book.localPath });
      return true;
    }
    if (act === "toggleTtsBar") {
      st.tts.open = !st.tts.open;
      if (st.tts.open && !st.tts.voicesLoaded && currentTtsEngine() === "sapi") {
        send({ cmd: "reader", action: "ttsVoices" });
      }
      PW.renderReader();
      return true;
    }
    if (act === "ttsStart") { startReaderTts(st.tts.paragraphIndex || 0); return true; }
    if (act === "ttsPause") {
      if (st.tts.engine === "http") {
        if (httpAudio) httpAudio.pause();
        st.tts.playing = false;
        st.tts.paused = true;
        send({ cmd: "reader", action: "ttsHttpState", playing: false });
        PW.renderReader();
      } else {
        send({ cmd: "reader", action: "ttsPause" });
      }
      return true;
    }
    if (act === "ttsResume") {
      if (st.tts.engine === "http") {
        if (httpAudio) {
          st.tts.playing = true;
          st.tts.paused = false;
          send({ cmd: "reader", action: "ttsHttpState", playing: true });
          httpAudio.play();
          PW.renderReader();
        } else {
          startReaderTts(st.tts.paragraphIndex || 0);
        }
      } else {
        send({ cmd: "reader", action: "ttsResume" });
      }
      return true;
    }
    if (act === "ttsStop") {
      stopReaderHttpTts(false);
      send({ cmd: "reader", action: "ttsStop" });
      return true;
    }
    if (act === "ttsPrev") {
      if (st.tts.engine === "http") playHttpParagraph(Math.max(0, st.tts.paragraphIndex - 1));
      else send({ cmd: "reader", action: "ttsPrev" });
      return true;
    }
    if (act === "ttsNext") {
      if (st.tts.engine === "http") playHttpParagraph(st.tts.paragraphIndex + 1);
      else send({ cmd: "reader", action: "ttsNext" });
      return true;
    }
    if (act === "toggleFloat") {
      if (PW.pushReaderLiveSnapshot) PW.pushReaderLiveSnapshot();
      send({ cmd: "reader", action: "toggleFloat" });
      return true;
    }
    if (act === "toggleIslandLine") {
      if (PW.pushReaderLiveSnapshot) PW.pushReaderLiveSnapshot();
      send({ cmd: "reader", action: "toggleIslandLine" });
      return true;
    }
    return false;
  }

  function handleReaderMediaChange(target) {
    var st = ensureReaderMediaState();
    if (target.id === "rdTtsRate") {
      st.tts.rate = parseInt(target.value, 10) || 0;
      send({ cmd: "reader", action: "ttsRate", value: st.tts.rate });
      return true;
    }
    if (target.id === "rdTtsVoice") {
      st.tts.voice = target.value || "";
      send({ cmd: "reader", action: "ttsVoice", value: st.tts.voice });
      return true;
    }
    if (target.id === "rdTtsSleep") {
      var mins = parseInt(target.value, 10) || 0;
      st.tts.sleepMinutes = mins;
      if (st.tts.engine === "http") {
        clearHttpSleepTimer();
        if (mins > 0) {
          httpSleepTimer = setTimeout(function () { stopReaderHttpTts(false); }, mins * 60000);
        }
      } else {
        send({ cmd: "reader", action: "ttsSleep", minutes: mins });
      }
      return true;
    }
    return false;
  }

  function handleReaderMediaMessage(message) {
    if (!message || !message.type) return false;
    var st = ensureReaderMediaState();
    if (message.type === "readerTtsVoices") {
      st.tts.voices = Array.isArray(message.voices) ? message.voices : [];
      st.tts.hasZhVoice = message.hasZhVoice !== false;
      st.tts.voicesLoaded = true;
      if (message.error) st.tts.error = message.error;
      if (ui.view === "reader") PW.renderReader();
      return true;
    }
    if (message.type === "readerTtsState" && message.state) {
      var s = message.state;
      st.tts.engine = "sapi";
      st.tts.active = !!s.active;
      st.tts.playing = !!s.playing;
      st.tts.paused = !!s.paused;
      st.tts.chapterIndex = Number(s.chapterIndex) || 0;
      st.tts.paragraphIndex = Number(s.paragraphIndex) || 0;
      st.tts.paragraphCount = Number(s.paragraphCount) || 0;
      if (typeof s.rate === "number") st.tts.rate = s.rate;
      if (typeof s.voice === "string") st.tts.voice = s.voice;
      st.tts.sleepMinutes = Number(s.sleepMinutes) || 0;
      st.tts.sleepRemainingSec = Number(s.sleepRemainingSec) || 0;
      st.tts.error = s.error || "";
      if (ui.view === "reader") PW.renderReader();
      return true;
    }
    if (message.type === "readerTtsChapterEnded") {
      st.tts.active = false;
      st.tts.playing = false;
      st.tts.paused = false;
      if (st.tts.autoNextChapter && st.book && st.chapterIndex + 1 < st.chapters.length) {
        PW.loadReaderChapter(st.chapterIndex + 1, 0);
        setTimeout(function () { startReaderTts(0); }, 250);
      } else if (ui.view === "reader") {
        PW.renderReader();
      }
      return true;
    }
    if (message.type === "readerTtsStop") {
      stopReaderHttpTts(false);
      return true;
    }
    if (message.type === "readerRemoteAction") {
      var ra = message.action || "";
      if (ra === "prevChapter" && st.book && st.chapterIndex > 0) {
        PW.loadReaderChapter(st.chapterIndex - 1, 0);
      } else if (ra === "nextChapter" && st.book && st.chapterIndex + 1 < st.chapters.length) {
        PW.loadReaderChapter(st.chapterIndex + 1, 0);
      } else if (ra === "ttsToggle") {
        if (st.tts.playing) {
          if (st.tts.engine === "http" && httpAudio) {
            httpAudio.pause(); st.tts.playing = false; st.tts.paused = true;
            send({ cmd: "reader", action: "ttsHttpState", playing: false });
          } else send({ cmd: "reader", action: "ttsPause" });
        } else if (st.tts.paused) {
          if (st.tts.engine === "http" && httpAudio) {
            st.tts.playing = true; st.tts.paused = false;
            send({ cmd: "reader", action: "ttsHttpState", playing: true });
            httpAudio.play();
          } else send({ cmd: "reader", action: "ttsResume" });
        } else {
          startReaderTts(st.tts.paragraphIndex || 0);
        }
        if (ui.view === "reader") PW.renderReader();
      } else if (ra === "ttsPrev") {
        if (st.tts.engine === "http") playHttpParagraph(Math.max(0, st.tts.paragraphIndex - 1));
        else send({ cmd: "reader", action: "ttsPrev" });
      } else if (ra === "ttsNext") {
        if (st.tts.engine === "http") playHttpParagraph(st.tts.paragraphIndex + 1);
        else send({ cmd: "reader", action: "ttsNext" });
      } else if (ra === "ttsSleepCycle") {
        var curM = Number(st.tts.sleepMinutes) || 0;
        var nextM = curM <= 0 ? 15 : (curM < 30 ? 30 : (curM < 60 ? 60 : 0));
        st.tts.sleepMinutes = nextM;
        if (st.tts.engine === "http") {
          clearHttpSleepTimer();
          if (nextM > 0) httpSleepTimer = setTimeout(function () { stopReaderHttpTts(false); }, nextM * 60000);
        } else send({ cmd: "reader", action: "ttsSleep", minutes: nextM });
        if (ui.view === "reader") PW.renderReader();
      } else if (ra === "bossPauseTts") {
        if (httpAudio && st.tts.playing) {
          httpAudio.pause(); st.tts.playing = false; st.tts.paused = true;
          send({ cmd: "reader", action: "ttsHttpState", playing: false });
          if (ui.view === "reader") PW.renderReader();
        }
      } else if (ra === "bossResumeTts") {
        if (httpAudio && st.tts.paused) {
          st.tts.playing = true; st.tts.paused = false;
          send({ cmd: "reader", action: "ttsHttpState", playing: true });
          httpAudio.play();
          if (ui.view === "reader") PW.renderReader();
        }
      }
      return true;
    }
    return false;
  }

  PW.bindReaderSettings = bindReaderSettings;
  PW.ensureReaderMediaState = ensureReaderMediaState;
  PW.handleReaderMediaChange = handleReaderMediaChange;
  PW.handleReaderMediaClick = handleReaderMediaClick;
  PW.handleReaderMediaMessage = handleReaderMediaMessage;
  PW.readerSettingsSection = readerSettingsSection;
  PW.renderComicStage = renderComicStage;
  PW.renderPdfStage = renderPdfStage;
  PW.renderTtsBar = renderTtsBar;
  PW.splitParagraphsForTts = splitParagraphsForTts;
  PW.startReaderTts = startReaderTts;
  PW.stepComicPage = stepComicPage;
  PW.stopReaderHttpTts = stopReaderHttpTts;
  PW.syncComicStageAfterMount = syncComicStageAfterMount;
})();
