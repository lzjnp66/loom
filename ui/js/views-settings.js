/* Loom（织境）控制面板模块：settings */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var host = PW.host, mock = PW.mock, S = PW.S, ui = PW.ui, motionMql = PW.motionMql, send = PW.send, log = PW.log, $ = PW.$, esc = PW.esc, midEllipsis = PW.midEllipsis, placeholder = PW.placeholder, toast = PW.toast, switchHtml = PW.switchHtml, moreHtml = PW.moreHtml, sectionHead = PW.sectionHead, itemById = PW.itemById, motionAllowed = PW.motionAllowed, applyPanelTextShadow = PW.applyPanelTextShadow;

  // ------------------------------------------------------------------ settings view


  // 音源脚本：文件层面的东西（装了哪些、开没开）+ 边车报的（真跑起来了吗、能取哪些平台）。
  // 边车的回答是异步来的，所以按名字合并，不另存一份列表。

  /**
   * 边车重载要几秒：只要还有启用的脚本没报「运行中」，就每隔 2.5 秒问一次，
   * 最多问 40 秒（脚本自己起不来时不要一直问下去）。
   */
  function lxPoll() {
    clearTimeout(ui.lxPollTimer);
    if (ui.view !== "settings") return;
    var scripts = (S.lx && S.lx.scripts) || [];
    var pending = scripts.some(function (item) { return item.enabled && !lxRuntime(item.name, item.version); });
    if (!pending) { ui.lxPollTries = 0; return; }
    if (ui.lxPollTries++ > 16) return;
    ui.lxPollTimer = setTimeout(function () {
      send({ cmd: "lx", action: "list" });
      lxPoll();
    }, 2500);
  }

  /**
   * 边车报的某个脚本的运行状态。LX 库里那份和我们装的可能是同一个音源、同一个名字
   * （甚至同一个版本），所以先按版本号认：版本对得上才算它；边车不报版本（我们自己丢进去的
   * 散装 .js 就报不出）时退一步算候选，版本明显不同的不认。
   */
  function lxRuntime(name, version) {
    var loose = null;
    for (var i = 0; i < ui.lxLoaded.length; i++) {
      var item = ui.lxLoaded[i];
      if (!item || item.name !== name) continue;
      var platforms = item.sources ? Object.keys(item.sources) : [];
      var runtime = {
        alive: !!item.alive,
        platforms: platforms,
        text: item.alive
          ? (platforms.length ? "运行中 · " + platforms.join("/") : "运行中 · 没报平台")
          : "没在跑"
      };
      if (!version) return runtime;                   // 文件自己没有版本：认第一个同名的
      if (item.version === version) return runtime;   // 版本对上：就是它
      if (!item.version && !loose) loose = runtime;   // 边车报不出：留作候选
    }
    return loose;
  }

  /** 一个音源脚本 = 两行卡片：名字/版本/状态点/平台在上，开关与移除在下。 */
  function lxRowHtml(script) {
    var runtime = lxRuntime(script.name, script.version);
    var state, stateText;
    if (runtime && runtime.alive) { state = "on"; stateText = "运行中"; }
    else if (runtime) { state = "warn"; stateText = "没在跑"; }
    else if (script.enabled) { state = "warn"; stateText = S.lx.core ? "等着边车重载" : "边车没在跑"; }
    else { state = "off"; stateText = "已停用"; }
    var platforms = (runtime && runtime.platforms) || [];

    return '<div class="lx-row lx-card' + (script.enabled ? "" : " off") + '">' +
      '<div class="lx-card-head">' +
        '<b class="lx-name" title="' + esc(script.name) + '">' + esc(script.name) + "</b>" +
        (script.version ? '<span class="lx-ver">' + esc(script.version) + "</span>" : "") +
        '<span class="lx-state ' + state + '"><i></i>' + stateText + "</span>" +
        (platforms.length ? '<span class="lx-chips">' + platforms.map(function (platform) {
          return '<i title="这个脚本负责 ' + esc(platform) + " 平台\">" + esc(platform) + "</i>";
        }).join("") + "</span>" : "") +
      "</div>" +
      '<div class="lx-card-foot">' +
        '<label class="switch small" title="' + (script.enabled ? "停用：只把 .js 改成 .js.off" : "启用") + '">' +
          '<input type="checkbox" data-lx-toggle="' + esc(script.file) + '"' + (script.enabled ? " checked" : "") + "><span></span></label>" +
        '<span class="lx-note">' + (script.enabled ? "开着" : "停用中") +
          (script.note ? " · " + esc(script.note) : "") + "</span>" +
        '<button class="btn tiny danger" data-lx-remove="' + esc(script.file) + '" title="只是移到 lx\\removed，不删文件">移除</button>' +
      "</div>" +
      "</div>";
  }

  /**
   * The 音源脚本 card inside the 音乐 section: head (title + one line + 「?」展开的细节),
   * one summary line (enabled count + folder), one toolbar, then the list.
   */
  function lyricSourceBlock() {
    var lx = S.lx || { scripts: [] };
    var scripts = lx.scripts || [];
    var enabled = scripts.filter(function (item) { return item.enabled; }).length;
    var folder = lx.folder || "";

    return '<div class="block" id="lxBlock">' +
      '<div class="block-head">' +
        '<b>音源脚本</b>' +
        '' +
        moreHtml("加进来、停用、移除，边车都会重启重载；停用只是把 .js 改成 .js.off，" +
          "移除是把它挪进 lx\\removed，都不会删你的文件（有的脚本里带着卡密）。") +
      "</div>" +
      '<div class="lx-sum">' +
        '<span class="lx-sum-count"><b>' + enabled + "</b> 个启用 / " + scripts.length + " 个已装</span>" +
        '<span class="lx-sum-sep">·</span>' +
        '<span class="lx-sum-folder mono" data-lx-folder title="' + esc(folder) + '">' +
          esc(folder ? midEllipsis(folder, 42) : "（还不知道文件夹在哪儿）") + "</span>" +
        (ui.lxNote ? '<span class="lx-sum-core">' + esc(ui.lxNote) + "</span>" : "") +
      "</div>" +
      '<div class="lx-tools">' +
        '<button class="btn tiny primary" data-lx="add">添加脚本…</button>' +
        '<button class="btn tiny ghost" data-lx="openFolder">打开文件夹</button>' +
        '<button class="btn tiny ghost" data-lx="list">刷新状态</button>' +
      "</div>" +
      (lx.urlImportEnabled !== false
        ? '<div class="lx-url-row">' +
            '<input type="url" id="lxUrlInput" class="lx-url-input" placeholder="粘贴在线音源 .js 链接（https://…）" value="' +
              esc(ui.lxUrlDraft) + '"' + (lx.importingUrl ? " disabled" : "") + ' autocomplete="off">' +
            '<button class="btn tiny primary" data-lx="addUrl"' + (lx.importingUrl ? " disabled" : "") + ">" +
              (lx.importingUrl ? "导入中…" : "在线导入") + "</button>" +
          "</div>"
        : "") +
      '<div class="lx-list">' +
        (scripts.length ? scripts.map(lxRowHtml).join("")
          : '<div class="lx-empty">还没有音源脚本。点「添加脚本…」选一个 .js。</div>') +
      "</div></div>";
  }

  function panelAppearanceSection(s) {
    var bgMode = s.panelBgMode || "none";
    var bgPath = s.panelBgPath || "";
    var bgMissing = !!s.panelBgMissing;
    var bgOpacity = typeof s.panelBgOpacity === "number" ? s.panelBgOpacity : 65;
    var bgVideo = !!s.panelBgVideo;
    var bgName = bgPath ? bgPath.split(/[\\/]/).pop() : "";
    var opt = function (val, label) {
      return '<option value="' + val + '"' + (bgMode === val ? " selected" : "") + ">" + label + "</option>";
    };

    var html = '<div class="section">' + sectionHead("面板外观") +
      '<div class="row"><div class="info"><label for="setPanelBgMode"><b>相框背景</b>' +
        "<span>纯透明时直接透出桌面；霓虹光雾保留透明透底并随情绪色缓慢流动；贴图后小框产生真实毛玻璃层次（零重启实时切换）</span></label></div>" +
      '<div class="ctl"><select id="setPanelBgMode">' +
        opt("none", "纯透明（默认）") +
        opt("neon", "透明 · 霓虹光雾流动") +
        opt("image", "本地图片（含 GIF）") +
        opt("wallpaper", "跟随当前桌面壁纸") +
      "</select></div></div>";

    if (bgMode === "image" || bgPath) {
      html += '<div class="row"><div class="info"><b>本地图片</b>' +
        (bgName
          ? '<span title="' + esc(bgPath) + '">当前：' + esc(bgName) + "</span>"
          : "<span>尚未选择图片，当前按纯透明显示</span>") +
        (bgMissing ? '<span class="warn-line">图片文件不存在，已自动回退为纯透明</span>' : "") +
        "</div>" +
        '<div class="ctl">' +
          '<button class="btn" data-cmd="panelBgPick">选择图片…</button>' +
          (bgPath ? '<button class="btn ghost" data-cmd="panelBgClear">清除</button>' : "") +
        "</div></div>";
    }

    if (bgMode !== "none") {
      var opTitle = bgMode === "neon" ? "光雾显影强度" : "底图不透明度";
      var opDesc = bgMode === "neon"
        ? "调节透明底上霓虹光雾的浓淡；窗口失焦、暂停动画或系统减弱动效时自动静止"
        : "调节相框贴图显影强度，小框会自动启用毛玻璃透出层次";
      html += '<div class="row"><div class="info"><label for="setPanelBgOpacity"><b>' + opTitle + "</b>" +
        "<span>" + opDesc + "</span></label></div>" +
        '<div class="ctl shd">' +
          '<input type="range" id="setPanelBgOpacity" min="20" max="100" step="5" value="' + bgOpacity + '">' +
          '<span class="shd-v" id="setPanelBgOpacityVal">' + bgOpacity + "%</span>" +
        "</div></div>";
    }

    if (bgMode === "wallpaper") {
      html += '<div class="row"><div class="info"><label for="setPanelBgVideo"><b>视频壁纸动态底图</b>' +
        "<span>默认取静态封面（零开销）；开启后播静音动态帧，窗口失焦或暂停动画时自动冻结</span></label></div>" +
        '<div class="ctl">' + switchHtml("setPanelBgVideo", bgVideo, true) + "</div></div>";
    }

    return html + "</div>";
  }

  function renderSettings() {
    var s = S.settings;
    var lyric = s.lyric || { custom: false, template: false, commandLine: null, builtIn: "", folder: "" };
    // 状态推送会重渲染整页：先记住输入框焦点和光标，插完 HTML 再放回去。
    var focused = document.activeElement;
    var focusId = focused && (focused.id === "lxUrlInput" || focused.id === "setVideoExternalPlayer" || focused.id === "setVideoDanmakuApi" || focused.id === "setReaderTtsHttp")
      ? focused.id : null;
    var caret = 0;
    if (focusId) { try { caret = focused.selectionStart || 0; } catch (error) { caret = 0; } }
    var html = "";

    html += '<div class="section">' + sectionHead("渲染") +
      '<div class="row"><div class="info"><b>帧率上限</b></div>' +
      '<div class="ctl"><select id="setFps">' +
        [24, 30, 60].map(function (fps) {
          return '<option value="' + fps + '"' + (s.fps === fps ? " selected" : "") + ">" + fps + " 帧</option>";
        }).join("") + "</select></div></div>" +
      "</div>";

    html += panelAppearanceSection(s);

    html += '<div class="section">' + sectionHead("什么时候不画") +
      '<div class="row"><div class="info"><b>全屏程序在跑时暂停</b></div>' +
      '<div class="ctl">' + switchHtml("setFullscreen", s.pauseFullscreen) + "</div></div>" +
      '<div class="row"><div class="info"><b>窗口最大化时暂停</b></div>' +
      '<div class="ctl">' + switchHtml("setMaximized", s.pauseMaximized) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setPauseStopsMusic"><b>暂停壁纸时同时暂停音乐</b><span>默认仅暂停壁纸渲染；开启后暂停壁纸会同步暂停音乐</span></label></div>' +
      '<div class="ctl">' + switchHtml("setPauseStopsMusic", !!s.pauseStopsMusic, true) + "</div></div>" +
      "</div>";

    html += '<div class="section">' + sectionHead("壁纸库") +
      '<div class="row"><div class="info"><b>添加文件夹</b></div>' +
      '<div class="ctl"><button class="btn" data-cmd="addFolder">选择文件夹…</button></div></div>' +
      '<div class="row"><div class="info"><b>重新扫描</b></div>' +
      '<div class="ctl"><button class="btn" data-cmd="rescan">重新扫描</button></div></div>' +
      '<div class="row"><div class="info"><b>正在扫描的位置</b><div class="folder-list">' +
        (S.folders.length ? S.folders.map(function (folder) {
          return '<div><em>' + esc(folder.origin) + "</em><span title=\"" + esc(folder.path) + "\">" + esc(folder.path) + "</span></div>";
        }).join("") : "<div>（没有可用的壁纸文件夹）</div>") +
      "</div></div></div>" +
      "</div>";

    var ma = s.musicAccount || { enabled: true, priority: "account_first", quality: "exhigh", wy: { loggedIn: false }, tx: { loggedIn: false } };
    var maOn = ma.enabled !== false;
    var wyAcc = ma.wy || {};
    var txAcc = ma.tx || {};
    var accStatusLine = function (acc) {
      if (!acc.loggedIn) return "未登录（关闭期间不发起任何账号请求）";
      return esc(acc.nickname || acc.uid || "已登录") +
        (acc.vipType > 0 && acc.vipLabel ? "（" + esc(acc.vipLabel) + "）" : "") +
        (acc.verified ? " · 在线状态正常" : " · 已加密保存");
    };
    var maOptPrio = function (val, label) {
      return '<option value="' + val + '"' + ((ma.priority || "account_first") === val ? " selected" : "") + ">" + label + "</option>";
    };
    var maOptQual = function (val, label) {
      return '<option value="' + val + '"' + ((ma.quality || "exhigh") === val ? " selected" : "") + ">" + label + "</option>";
    };
    var maBlock = '<div class="row"><div class="info"><label for="setMusicAccountEnabled"><b>官方账号直连（网易云 / QQ 音乐）</b>' +
      "<span>扫码登录网易云或 QQ 音乐后，可直接播放账号权限曲目并浏览只读歌单/每日推荐（关闭后隐藏入口且零请求）</span></label></div>" +
      '<div class="ctl">' + switchHtml("setMusicAccountEnabled", maOn, true) + "</div></div>";
    if (maOn) {
      maBlock += '<div class="row"><div class="info"><b>当前网易云账号</b><span>' + accStatusLine(wyAcc) + "</span></div>" +
        '<div class="ctl"><button class="btn" data-ma-action="open" data-ma-platform="wy">' + (wyAcc.loggedIn ? "管理账号…" : "扫码登录…") + "</button></div></div>" +
        '<div class="row"><div class="info"><b>当前 QQ 音乐账号</b><span>' + accStatusLine(txAcc) + "</span></div>" +
        '<div class="ctl"><button class="btn" data-ma-action="open" data-ma-platform="tx">' + (txAcc.loggedIn ? "管理账号…" : "扫码登录…") + "</button></div></div>" +
        '<div class="row"><div class="info"><label for="setMusicAccountPriority"><b>账号曲目取址优先级</b><span>未安装 LX 脚本时，仅账号直链也能直接播放</span></label></div>' +
        '<div class="ctl"><select id="setMusicAccountPriority">' +
          maOptPrio("account_first", "官方账号优先（试听/无权限自动回退 LX）") +
          maOptPrio("lx_first", "LX 音源优先（失败回退官方账号）") +
          maOptPrio("account_only", "仅官方账号直链") +
        "</select></div></div>" +
        '<div class="row"><div class="info"><label for="setMusicAccountQuality"><b>账号播放音质上限</b><span>超出账号权限时平台自动向下匹配</span></label></div>' +
        '<div class="ctl"><select id="setMusicAccountQuality">' +
          maOptQual("standard", "标准 128k") +
          maOptQual("exhigh", "极高 320k（默认）") +
          maOptQual("lossless", "无损 FLAC") +
          maOptQual("hires", "Hi-Res") +
        "</select></div></div>";
    }

    html += '<div class="section">' + sectionHead("音乐") +
      '<div class="row"><div class="info"><b>媒体键控制音乐</b>' +
        moreHtml("这几个键是独占的：打开时网易云、Spotify 之类就拿不到它们了，冲突的话关掉这一项。") +
        "</div>" +
      '<div class="ctl">' + switchHtml("setMediaKeys", s.mediaKeys) + "</div></div>" +
      '<div class="row"><div class="info"><b>正在播放</b><span>' +
        (S.music.track ? esc(S.music.track.name + (S.music.track.singer ? " - " + S.music.track.singer : "")) : "还没有在放") +
        " · 队列 " + S.music.queue.length + " 首</span></div>" +
      '<div class="ctl"><button class="btn" data-view="music">去音乐页</button></div></div>' +
      maBlock +
      lyricSourceBlock() +
      "</div>";

    html += '<div class="section">' + sectionHead("歌词") +
      PW.lyricSourceRow() +
      PW.lyricShadowRow() +
      '<div class="row"><div class="info"><b>歌词置顶</b>' +
        moreHtml("悬浮在所有窗口之上、背景透明、不跟随壁纸切换。面板在前台时不显示，切到别的窗口才看得到；" +
          "全屏程序或锁屏时自动让路。开着时桌面壁纸层不再画词，关掉立刻交还。") +
        "</div>" +
      '<div class="ctl">' + switchHtml("setLyricTopmost", S.settings.lyricTopmost) + "</div></div>" +
      '<div class="row"><div class="info"><b>歌词渲染器</b>' +
        moreHtml("内置的那份是淡入淡出的标准做法；想换效果就选一个自己的文件。" +
          "换完立刻重建表面重新注入，不用重启壁纸。") +
        (lyric.commandLine ? '<span class="warn-line">这次是命令行 --lyric-layer ' + esc(lyric.commandLine) +
          " 指定的，面板里改了也要等下次启动才生效。</span>" : "") +
        '<div class="folder-list">' +
          '<div><em>当前</em><span title="' + esc(lyric.custom ? lyric.path : lyric.builtIn) + '">' +
            (lyric.custom ? esc(lyric.name || lyric.path) : "内置（lyric-layer.js）") + "</span></div>" +
          (lyric.custom && !lyric.exists ? '<div><em>注意</em></div>' : "") +
        "</div></div>" +
      '<div class="ctl"><select id="setLyricRenderer">' +
        '<option value="builtin"' + (lyric.custom ? "" : " selected") + ">内置</option>" +
        '<option value="custom"' + (lyric.custom ? " selected" : "") + ">自定义文件</option>" +
        "</select></div></div>" +
      '<div class="row"><div class="info"><b>AI 与歌词动画制作</b><span>在专属工作台使用 0 Token 情绪模板、AI 定制或管理动画库</span></div>' +
      '<div class="ctl">' +
        '<button class="btn" data-view="ai">去 AI 工作台 ›</button>' +
        '<button class="btn ghost" data-view="lyrics">打开动画库 ›</button>' +
        (lyric.folder ? '<button class="btn ghost icon" data-open="' + esc(lyric.folder) + '" title="打开放渲染器的文件夹">' +
          '<svg viewBox="0 0 24 24"><path d="M3 7.5h6l2 2.5h10v9.5H3z"/></svg></button>' : "") +
      "</div></div>" +
      "</div>";

    html += navCustomSection(s) + videoSettingsSection(s) + (PW.readerSettingsSection ? PW.readerSettingsSection(s) : "");

    html += '<div class="section">' + sectionHead("系统") +
      '<div class="row"><div class="info"><b>任务栏透明与桌面图标</b><span>任务栏透明/磨砂、双击或热键显隐桌面图标与坐标快照</span></div>' +
      '<div class="ctl"><button class="btn" data-view="desktop">去桌面页 ›</button></div></div>' +
      '<div class="row"><div class="info"><b>开机自动启动</b>' +
        (s.autostartStatus === "invalid"
          ? '<span class="warn-line">配置失效：注册表指向旧位置或不存在' +
              (s.autostartPath ? "（" + esc(midEllipsis(s.autostartPath, 42)) + "）" : "") +
            "</span>"
          : "") +
      "</div>" +
      '<div class="ctl">' +
        (s.autostartStatus === "invalid"
          ? '<button class="btn tiny primary" data-cmd="autostartRepair">一键修复</button>'
          : "") +
        switchHtml("setAutostart", s.autostart) +
      "</div></div>" +
      '<div class="row"><div class="info"><b>日志</b></div>' +
      '<div class="ctl"><button class="btn" data-cmd="openLog">打开日志</button></div></div>' +
      '<div class="row"><div class="info"><b>退出 Loom（织境）</b></div>' +
      '<div class="ctl"><button class="btn danger" data-cmd="quit">退出</button></div></div>' +
      "</div>";

    $("content").innerHTML = html;

    var fps = $("setFps");
    if (fps) fps.onchange = function () { send({ cmd: "setting", key: "fps", value: parseInt(fps.value, 10) }); };
    var bgModeEl = $("setPanelBgMode");
    if (bgModeEl) {
      bgModeEl.onchange = function () {
        S.settings.panelBgMode = bgModeEl.value;
        PW.updateFrameBackdrop();
        if (PW.applyPanelTextShadow) PW.applyPanelTextShadow();
        PW.renderContent();
        send({ cmd: "setting", key: "panelBgMode", value: bgModeEl.value });
      };
    }
    var bgOpEl = $("setPanelBgOpacity");
    var bgOpValEl = $("setPanelBgOpacityVal");
    if (bgOpEl) {
      bgOpEl.oninput = function () {
        var v = Math.max(20, Math.min(100, parseInt(bgOpEl.value, 10) || 65));
        if (bgOpValEl) bgOpValEl.textContent = v + "%";
        S.settings.panelBgOpacity = v;
        document.documentElement.style.setProperty("--frame-bg-opacity", (v / 100).toFixed(2));
      };
      bgOpEl.onchange = function () {
        var v = Math.max(20, Math.min(100, parseInt(bgOpEl.value, 10) || 65));
        send({ cmd: "setting", key: "panelBgOpacity", value: v });
      };
    }
    var bgVidEl = $("setPanelBgVideo");
    if (bgVidEl) {
      bgVidEl.onchange = function () {
        S.settings.panelBgVideo = bgVidEl.checked;
        PW.updateFrameBackdrop();
        send({ cmd: "setting", key: "panelBgVideo", value: bgVidEl.checked });
      };
    }
    var fullscreen = $("setFullscreen");
    if (fullscreen) fullscreen.onchange = function () { send({ cmd: "setting", key: "pauseFullscreen", value: fullscreen.checked }); };
    var maximized = $("setMaximized");
    if (maximized) maximized.onchange = function () { send({ cmd: "setting", key: "pauseMaximized", value: maximized.checked }); };
    var pauseMusic = $("setPauseStopsMusic");
    if (pauseMusic) pauseMusic.onchange = function () { send({ cmd: "setting", key: "pauseStopsMusic", value: pauseMusic.checked }); };
    var shadowRange = $("setShadowStrength");
    var shadowValue = $("setShadowValue");
    if (shadowRange) {
      shadowRange.oninput = function () {
        if (shadowValue) shadowValue.textContent = shadowRange.value;
      };
      shadowRange.onchange = function () {
        send({ cmd: "lyricShadow", on: S.settings.lyricShadow !== false, strength: parseInt(shadowRange.value, 10) });
      };
    }
    var shadowOn = $("setShadowOn");
    if (shadowOn) shadowOn.onchange = function () {
      send({ cmd: "lyricShadow", on: shadowOn.checked, strength: shadowRange ? parseInt(shadowRange.value, 10) : 70 });
    };
    var lyricSrc = $("setLyricSource");
    if (lyricSrc) lyricSrc.onchange = function () { send({ cmd: "lyricSourceDefault", value: lyricSrc.value }); };
    var autostart = $("setAutostart");
    if (autostart) autostart.onchange = function () { send({ cmd: "setting", key: "autostart", value: autostart.checked }); };
    var mediaKeys = $("setMediaKeys");
    if (mediaKeys) mediaKeys.onchange = function () { send({ cmd: "setting", key: "mediaKeys", value: mediaKeys.checked }); };
    var maEnabled = $("setMusicAccountEnabled");
    if (maEnabled) maEnabled.onchange = function () { send({ cmd: "setting", key: "musicAccountEnabled", value: maEnabled.checked }); };
    var maPriority = $("setMusicAccountPriority");
    if (maPriority) maPriority.onchange = function () { send({ cmd: "setting", key: "musicAccountPriority", value: maPriority.value }); };
    var maQuality = $("setMusicAccountQuality");
    if (maQuality) maQuality.onchange = function () { send({ cmd: "setting", key: "musicAccountQuality", value: maQuality.value }); };
    var vidEnabled = $("setVideoEnabled");
    if (vidEnabled) vidEnabled.onchange = function () { send({ cmd: "setting", key: "videoEnabled", value: vidEnabled.checked }); };
    var vidSniff = $("setVideoSniff");
    if (vidSniff) vidSniff.onchange = function () { send({ cmd: "setting", key: "videoSniff", value: vidSniff.checked }); };
    var vidAdFilter = $("setVideoAdFilter");
    if (vidAdFilter) vidAdFilter.onchange = function () { send({ cmd: "setting", key: "videoAdFilter", value: vidAdFilter.checked }); };
    var vidTrayPause = $("setVideoTrayPause");
    if (vidTrayPause) vidTrayPause.onchange = function () { send({ cmd: "setting", key: "videoTrayPause", value: vidTrayPause.checked }); };
    var vidPauseMusic = $("setVideoPauseMusic");
    if (vidPauseMusic) vidPauseMusic.onchange = function () { send({ cmd: "setting", key: "videoPauseMusic", value: vidPauseMusic.checked }); };
    var vidCastOn = $("setVideoCastEnabled");
    if (vidCastOn) vidCastOn.onchange = function () { send({ cmd: "setting", key: "videoCastEnabled", value: vidCastOn.checked }); };
    var vidAiOn = $("setVideoAiAssist");
    if (vidAiOn) vidAiOn.onchange = function () { send({ cmd: "setting", key: "videoAiAssist", value: vidAiOn.checked }); };
    var vidExtInput = $("setVideoExternalPlayer");
    if (vidExtInput) vidExtInput.onchange = function () { send({ cmd: "setting", key: "videoExternalPlayer", value: vidExtInput.value }); };
    var vidDmInput = $("setVideoDanmakuApi");
    if (vidDmInput) vidDmInput.onchange = function () { send({ cmd: "setting", key: "videoDanmakuApi", value: vidDmInput.value }); };
    if (PW.bindReaderSettings) PW.bindReaderSettings();
    var lyricTopmost = $("setLyricTopmost");
    if (lyricTopmost) lyricTopmost.onchange = function () { send({ cmd: "setting", key: "lyricTopmost", value: lyricTopmost.checked }); };
    var lyricRenderer = $("setLyricRenderer");
    if (lyricRenderer) {
      lyricRenderer.onchange = function () {
        if (lyricRenderer.value === "builtin") send({ cmd: "setting", key: "lyricRenderer", value: "builtin" });
        else send({ cmd: "lyricPick" });     // 自定义必须挑一个文件
      };
    }
    lxPoll();
    var lxUrlInput = $("lxUrlInput");
    if (lxUrlInput) {
      lxUrlInput.oninput = function () { ui.lxUrlDraft = lxUrlInput.value; };
      lxUrlInput.onkeydown = function (event) {
        if (event.key === "Enter") {
          event.preventDefault();
          submitLxUrlImport();
        }
      };
    }
    if (focusId) {
      var againById = $(focusId);
      if (againById && document.activeElement !== againById) {
        againById.focus();
        try { againById.setSelectionRange(caret, caret); } catch (error) { }
      }
    }
  }

  function applyLxState(message) {
    ui.lxLoaded = message.loaded || [];
    ui.lxNote = message.error || "";
    log("ui: lx loaded " + ui.lxLoaded.length + (ui.lxNote ? " (" + ui.lxNote + ")" : ""));
    if (ui.view === "settings") PW.renderContent();
  }

  function submitLxUrlImport() {
    var input = $("lxUrlInput");
    var raw = (input ? input.value : ui.lxUrlDraft) || "";
    var url = raw.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) {
      toast("请先输入以 http:// 或 https:// 开头的音源脚本链接", "warn");
      return;
    }
    ui.lxUrlDraft = "";
    if (input) input.value = "";
    send({ cmd: "lx", action: "addUrl", url: url });
  }

  function syncFrameBgVideo() {
    var vid = $("frameBgVideo");
    if (!vid) return;
    var root = document.documentElement;
    var canPlay = root.classList.contains("win-frame-has-bg") &&
      !vid.hidden &&
      !!vid.getAttribute("src") &&
      ui.panelFocused !== false &&
      !document.hidden &&
      motionAllowed();
    if (canPlay) {
      try {
        var p = vid.play();
        if (p && typeof p.catch === "function") p.catch(function () { });
      } catch (e) { }
    } else {
      try { vid.pause(); } catch (e) { }
    }
  }

  function syncPanelFocusClass() {
    document.documentElement.classList.toggle("panel-blurred", ui.panelFocused === false || !!document.hidden);
  }

  function setPanelFocused(active) {
    ui.panelFocused = !!active;
    syncPanelFocusClass();
    syncFrameBgVideo();
  }

  function clearSrcAttr(el) {
    if (!el) return;
    if (el.getAttribute && el.getAttribute("src")) {
      if (el.removeAttribute) el.removeAttribute("src");
      else el.src = "";
    }
  }

  function clearFrameBgMedia(img, vid) {
    if (img) {
      img.onerror = null;
      img.hidden = true;
      clearSrcAttr(img);
    }
    if (vid) {
      vid.onerror = null;
      vid.onloadeddata = null;
      try { vid.pause(); } catch (e) { }
      vid.hidden = true;
      clearSrcAttr(vid);
      try { if (vid.load) vid.load(); } catch (e) { }
    }
  }

  function updateFrameBackdrop() {
    var root = document.documentElement;
    var img = $("frameBgImg");
    var vid = $("frameBgVideo");
    var neon = $("frameBgNeon");
    var isFrame = root.classList.contains("win-frame");
    var rawOp = S.settings && typeof S.settings.panelBgOpacity === "number" ? S.settings.panelBgOpacity : 65;
    var opacity = Math.max(20, Math.min(100, Number(rawOp) || 65));
    root.style.setProperty("--frame-bg-opacity", (opacity / 100).toFixed(2));
    syncPanelFocusClass();

    var mode = (S.settings && S.settings.panelBgMode) || "none";
    var allowVideo = !!(S.settings && S.settings.panelBgVideo);
    var kind = "none", src = "", fallbackImg = "", sampleUrl = "";

    if (isFrame && mode === "neon") {
      clearFrameBgMedia(img, vid);
      root.classList.remove("win-frame-has-bg");
      root.classList.add("win-frame-neon");
      if (neon) neon.hidden = false;
      ui.frameBgKind = "neon";
      ui.frameBgSrc = "";
      ui.frameBgSampleUrl = "";
      return;
    }

    root.classList.remove("win-frame-neon");
    if (neon) neon.hidden = true;

    if (isFrame && mode === "image") {
      var bgUrl = (S.settings && S.settings.panelBgUrl) ? String(S.settings.panelBgUrl) : "";
      if (bgUrl) { kind = "image"; src = bgUrl; sampleUrl = bgUrl; }
    } else if (isFrame && mode === "wallpaper") {
      var cur = itemById(S.current);
      if (cur && cur.kind === "video" && allowVideo && cur.src) {
        kind = "video";
        src = String(cur.src);
        fallbackImg = cur.thumb ? String(cur.thumb) : "";
        sampleUrl = fallbackImg;
      } else if (cur && cur.kind === "image" && cur.src) {
        kind = "image";
        src = String(cur.src);
        sampleUrl = cur.thumb ? String(cur.thumb) : src;
      } else if (cur && cur.thumb) {
        kind = "image";
        src = String(cur.thumb);
        sampleUrl = src;
      }
    }

    if (kind === "none" || !src || (!img && !vid)) {
      root.classList.remove("win-frame-has-bg");
      clearFrameBgMedia(img, vid);
      ui.frameBgKind = "none";
      ui.frameBgSrc = "";
      ui.frameBgSampleUrl = "";
      return;
    }

    if (kind === "image" && img) {
      clearFrameBgMedia(null, vid);
      if (ui.frameBgKind !== "image" || ui.frameBgSrc !== src) {
        img.onerror = function () {
          root.classList.remove("win-frame-has-bg");
          img.hidden = true;
          ui.frameBgKind = "none";
          ui.frameBgSrc = "";
          ui.frameBgSampleUrl = "";
          applyPanelTextShadow();
        };
        img.src = src;
      }
      img.hidden = false;
      root.classList.add("win-frame-has-bg");
      ui.frameBgKind = "image";
      ui.frameBgSrc = src;
      ui.frameBgSampleUrl = sampleUrl;
      return;
    }

    if (kind === "video" && vid) {
      if (ui.frameBgKind !== "video" || ui.frameBgSrc !== src) {
        clearFrameBgMedia(img, null);
        vid.onerror = function () {
          try { vid.pause(); } catch (e) { }
          vid.hidden = true;
          if (fallbackImg && img) {
            img.src = fallbackImg;
            img.hidden = false;
            root.classList.add("win-frame-has-bg");
            ui.frameBgKind = "image";
            ui.frameBgSrc = fallbackImg;
            ui.frameBgSampleUrl = fallbackImg;
          } else {
            root.classList.remove("win-frame-has-bg");
            ui.frameBgKind = "none";
            ui.frameBgSrc = "";
            ui.frameBgSampleUrl = "";
          }
          applyPanelTextShadow();
        };
        vid.onloadeddata = function () { syncFrameBgVideo(); };
        vid.src = src;
      }
      if (img && ui.frameBgKind === "video") img.hidden = true;
      vid.hidden = false;
      root.classList.add("win-frame-has-bg");
      ui.frameBgKind = "video";
      ui.frameBgSrc = src;
      ui.frameBgSampleUrl = sampleUrl;
      syncFrameBgVideo();
    }
  }

  /** 设置页「歌词阴影」那一行：开关 + 强度滑块（写 ini lyric_shadow / lyric_shadow_strength）。 */
  function lyricShadowRow() {
    var on = S.settings.lyricShadow !== false;
    var strength = Number(S.settings.lyricShadowStrength);
    if (!isFinite(strength)) strength = 70;
    return '<div class="row"><div class="info"><b>歌词阴影</b></div>' +
      '<div class="ctl shd">' +
        '<input type="range" id="setShadowStrength" min="0" max="100" step="5" value="' + strength + '"' +
          (on ? "" : " disabled") + ' title="阴影强度">' +
        '<span class="shd-v" id="setShadowValue">' + strength + '</span>' +
        switchHtml("setShadowOn", on) +
      "</div></div>";
  }

  /** 设置页「默认歌词源」那一行（auto/lrc/qs，写 ini lyric_source）。 */
  function lyricSourceRow() {
    var mode = ((S.settings && S.settings.lyricSource) || "auto");
    var opt = function (value, label) {
      return '<option value="' + value + '"' + (mode === value ? " selected" : "") + ">" + label + "</option>";
    };
    return '<div class="row"><div class="info"><b>默认歌词源</b></div>' +
      '<div class="ctl"><select id="setLyricSource">' +
        opt("auto", "自动") + opt("lrc", "只平台") + opt("qs", "总是试汽水") +
      "</select></div></div>";
  }

  var NAV_LABELS = {
    library: "壁纸",
    music: "音乐",
    video: "影视",
    reader: "阅读",
    desktop: "桌面",
    ai: "AI 工作台"
  };

  function navCustomSection(s) {
    var order = PW.normalizedNavOrder ? PW.normalizedNavOrder() : ["library", "music", "video", "reader", "desktop", "ai"];
    var hidden = PW.normalizedNavHidden ? PW.normalizedNavHidden() : [];
    var visibleCount = order.length - hidden.length;
    var rows = order.map(function (id, idx) {
      var vis = hidden.indexOf(id) < 0;
      var disableHide = vis && visibleCount <= 1;
      return '<div class="nav-custom-row">' +
        '<span><b>' + esc(NAV_LABELS[id] || id) + "</b></span>" +
        '<div class="nav-custom-actions">' +
          '<button class="btn tiny ghost" data-nav-move="-1" data-nav-id="' + id + '"' + (idx === 0 ? " disabled" : "") + ' title="上移">↑</button>' +
          '<button class="btn tiny ghost" data-nav-move="1" data-nav-id="' + id + '"' + (idx === order.length - 1 ? " disabled" : "") + ' title="下移">↓</button>' +
          switchHtml("navVis_" + id, vis, true, 'data-nav-toggle="' + id + '"' + (disableHide ? " disabled" : "")) +
        "</div></div>";
    }).join("");
    return '<div class="section">' + sectionHead("侧边栏栏目", "自定义 6 个一级栏目的显示与排序（至少保留 1 栏可见，设置入口常驻左下角）") +
      '<div class="row"><div class="nav-custom-list">' + rows + "</div></div>" +
      '<div class="row"><div class="info"><b>恢复默认排列</b></div>' +
      '<div class="ctl"><button class="btn ghost" data-nav-reset="1">恢复默认顺序与显示</button></div></div>' +
      "</div>";
  }

  function videoSettingsSection(s) {
    var vidOn = s.videoEnabled !== false;
    var sniffOn = s.videoSniff !== false;
    var adOn = s.videoAdFilter !== false;
    var trayPause = s.videoTrayPause !== false;
    var pauseMusic = s.videoPauseMusic !== false;
    var castOn = s.videoCastEnabled !== false;
    var aiOn = s.videoAiAssist !== false;
    var extPath = s.videoExternalPlayer || "";
    var dmApi = s.videoDanmakuApi || "";
    return '<div class="section">' + sectionHead("影视播放器", "本地/订阅影视源聚合观看（关闭即零后台进程、零数据库建表）") +
      '<div class="row"><div class="info"><label for="setVideoEnabled"><b>启用影视引擎</b><span>关闭后不扫描 video\\sources，隐藏并停用全部影视接口</span></label></div>' +
      '<div class="ctl">' + switchHtml("setVideoEnabled", vidOn, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setVideoSniff"><b>网页隐藏嗅探（V2）</b><span>源标记 sniff 时拉起受控隐藏 WebView2 捕获真实流（越界严格拦截）</span></label></div>' +
      '<div class="ctl">' + switchHtml("setVideoSniff", sniffOn, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setVideoAdFilter"><b>HLS 去插播广告</b><span>过滤 m3u8 中基于 DISCONTINUITY 与规则匹配的广告切片</span></label></div>' +
      '<div class="ctl">' + switchHtml("setVideoAdFilter", adOn, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setVideoTrayPause"><b>隐藏到托盘时自动暂停</b><span>未投屏/未小窗时收起面板自动暂停视频释放解码</span></label></div>' +
      '<div class="ctl">' + switchHtml("setVideoTrayPause", trayPause, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setVideoPauseMusic"><b>播影视时暂停音乐并收起歌词</b><span>视频开播时自动暂停音乐、隐藏桌面歌词（不改写原设置）</span></label></div>' +
      '<div class="ctl">' + switchHtml("setVideoPauseMusic", pauseMusic, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setVideoCastEnabled"><b>允许投放到桌面壁纸层</b><span>接管目标显示器底层并释放原壁纸节省 GPU，退出自动恢复</span></label></div>' +
      '<div class="ctl">' + switchHtml("setVideoCastEnabled", castOn, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setVideoAiAssist"><b>写源工作台启用 AI 辅助（V4）</b><span>复用 AI 工作台配置辅助生成与修复源规则；关闭后隐藏入口并零调用</span></label></div>' +
      '<div class="ctl">' + switchHtml("setVideoAiAssist", aiOn, true) + "</div></div>" +
      '<div class="row"><div class="info"><label for="setVideoExternalPlayer"><b>外部播放器（PotPlayer / MPV）</b><span>填好可执行路径后，播放器控制栏显示「外部播放器」按钮</span></label></div>' +
      '<div class="ctl" style="flex-wrap:wrap;">' +
        '<input type="text" class="vid-input" id="setVideoExternalPlayer" placeholder="选择 PotPlayerMini64.exe / mpv.exe" value="' + esc(extPath) + '">' +
        '<button class="btn ghost" data-video-set="pickExt">选择…</button>' +
        (extPath ? '<button class="btn ghost" data-video-set="clearExt">清除</button>' : "") +
      "</div></div>" +
      '<div class="row"><div class="info"><label for="setVideoDanmakuApi"><b>第三方弹幕接口（可选）</b><span>源未带弹幕时才按此 http(s) 地址请求；留空即关闭、零隐式外连</span></label></div>' +
      '<div class="ctl" style="flex-wrap:wrap;">' +
        '<input type="url" class="vid-input" id="setVideoDanmakuApi" placeholder="https://example.com/dm?url={{url}}" value="' + esc(dmApi) + '">' +
        (dmApi ? '<button class="btn ghost" data-video-set="clearDm">清除</button>' : "") +
      "</div></div>" +
      '<div class="row"><div class="info"><b>打开影视与源管理</b></div>' +
      '<div class="ctl">' +
        '<button class="btn" data-view="video">去影视页 ›</button>' +
        '<button class="btn ghost" data-video-action="openFolder">打开源目录</button>' +
      "</div></div></div>";
  }

  function handleSettingsNavClick(target) {
    if (target.dataset && target.dataset.readerSet === "openFolder") {
      send({ cmd: "reader", action: "openSourcesFolder" });
      return true;
    }
    if (target.dataset && target.dataset.readerSet === "clearHttp") {
      send({ cmd: "setting", key: "readerTtsHttp", value: "" });
      return true;
    }
    if (target.dataset && target.dataset.videoSet) {
      var act = target.dataset.videoSet;
      if (act === "pickExt") send({ cmd: "video", action: "pickExternalPlayer" });
      else if (act === "clearExt") send({ cmd: "setting", key: "videoExternalPlayer", value: "" });
      else if (act === "clearDm") send({ cmd: "setting", key: "videoDanmakuApi", value: "" });
      return true;
    }
    if (target.dataset.navReset) {
      var defOrder = ["library", "music", "video", "reader", "desktop", "ai"];
      S.settings.navOrder = defOrder.slice();
      S.settings.navHidden = [];
      PW.renderRail();
      PW.renderContent();
      send({ cmd: "setting", key: "navOrder", value: defOrder });
      send({ cmd: "setting", key: "navHidden", value: [] });
      return true;
    }
    if (target.dataset.navMove) {
      var id = target.dataset.navId || "";
      var delta = parseInt(target.dataset.navMove, 10) || 0;
      var order = PW.normalizedNavOrder ? PW.normalizedNavOrder() : [];
      var idx = order.indexOf(id);
      var swap = idx + delta;
      if (idx < 0 || swap < 0 || swap >= order.length) return true;
      var tmp = order[idx];
      order[idx] = order[swap];
      order[swap] = tmp;
      S.settings.navOrder = order;
      PW.renderRail();
      PW.renderContent();
      send({ cmd: "setting", key: "navOrder", value: order });
      return true;
    }
    return false;
  }

  function handleSettingsNavChange(target) {
    if (!target.dataset || !target.dataset.navToggle) return false;
    var id = target.dataset.navToggle;
    var hidden = PW.normalizedNavHidden ? PW.normalizedNavHidden() : [];
    var order = PW.normalizedNavOrder ? PW.normalizedNavOrder() : [];
    if (target.checked) {
      hidden = hidden.filter(function (x) { return x !== id; });
    } else {
      if (order.length - hidden.length <= 1) {
        target.checked = true;
        toast("至少保留 1 个可见栏目", "warn");
        return true;
      }
      if (hidden.indexOf(id) < 0) hidden.push(id);
    }
    S.settings.navHidden = hidden;
    PW.renderRail();
    PW.renderContent();
    send({ cmd: "setting", key: "navHidden", value: hidden });
    return true;
  }

  PW.applyLxState = applyLxState;
  PW.handleSettingsNavChange = handleSettingsNavChange;
  PW.handleSettingsNavClick = handleSettingsNavClick;
  PW.lxPoll = lxPoll;
  PW.lxRowHtml = lxRowHtml;
  PW.lxRuntime = lxRuntime;
  PW.lyricShadowRow = lyricShadowRow;
  PW.lyricSourceBlock = lyricSourceBlock;
  PW.lyricSourceRow = lyricSourceRow;
  PW.renderSettings = renderSettings;
  PW.setPanelFocused = setPanelFocused;
  PW.submitLxUrlImport = submitLxUrlImport;
  PW.syncFrameBgVideo = syncFrameBgVideo;
  PW.syncPanelFocusClass = syncPanelFocusClass;
  PW.updateFrameBackdrop = updateFrameBackdrop;
})();
