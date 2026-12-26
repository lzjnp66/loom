/* Loom（织境）控制面板模块：library */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var host = PW.host, mock = PW.mock, S = PW.S, ui = PW.ui, motionMql = PW.motionMql, send = PW.send, log = PW.log, $ = PW.$, esc = PW.esc, midEllipsis = PW.midEllipsis, itemById = PW.itemById, selectedItem = PW.selectedItem, placeholderStyle = PW.placeholderStyle, placeholder = PW.placeholder, sizeLabel = PW.sizeLabel, resLabel = PW.resLabel, kindsOf = PW.kindsOf, visibleItems = PW.visibleItems, wallpaperSubTabsHtml = PW.wallpaperSubTabsHtml, switchHtml = PW.switchHtml;

  // ------------------------------------------------------------------ library view

  function cardHtml(item) {
    var isCurrent = item.id === S.current;
    var thumb = item.thumb
      ? '<img src="' + item.thumb + '" alt="">'
      : placeholder(item.title, item.kind);

    var hasRhythm = Array.isArray(item.capabilities) && item.capabilities.indexOf("rhythm") >= 0;
    return '<article class="card' + (item.id === ui.selectedId ? " selected" : "") + '" data-card="' + esc(item.id) + '">' +
      '<div class="thumb">' + thumb +
        '<span class="tag">' + esc(item.kindLabel) + "</span>" +
        (hasRhythm ? '<span class="tag rhythm-tag">音游</span>' : "") +
        (isCurrent ? '<span class="using">正在使用</span>' : "") +
        '<div class="hover"><span class="hover-pill">' + (isCurrent ? "当前桌面壁纸" : "双击应用到桌面") + "</span></div>" +
      "</div>" +
      '<div class="meta">' +
        '<div class="t" title="' + esc(item.title) + '">' + esc(item.title) + "</div>" +
        '<div class="s"><span>' + esc(item.origin) + '</span><span class="dotsep">' + esc(item.ext) + "</span></div>" +
      "</div>" +
      "</article>";
  }

  function renderLibrary() {
    var counts = kindsOf(S.items);
    var chips = [["all", "全部", counts.all], ["video", "视频", counts.video || 0],
                 ["web", "网页", counts.web || 0], ["image", "图片", counts.image || 0]];
    var list = visibleItems();

    var html = wallpaperSubTabsHtml("library") + '<div class="filters">';
    chips.forEach(function (chip) {
      html += '<button class="chipf' + (ui.filter === chip[0] ? " active" : "") + '" data-filter="' + chip[0] + '">' +
        chip[1] + " " + chip[2] + "</button>";
    });
    html += '<span class="count">' + list.length + " 张" + (ui.query ? "匹配" : "") + "</span></div>";

    if (!S.items.length) {
      html += '<div class="empty-state"><b>库还是空的</b>' +
        "把图片、视频或 HTML 放进 wallpapers 文件夹，或者点「添加壁纸文件夹」。<br>" +
        "装了 Wallpaper Engine 的话，它的工程和创意工坊内容会自动出现在这里。<br><br>" +
        '<button class="btn" data-cmd="openWallpapers">打开壁纸文件夹</button></div>';
    } else if (!list.length) {
      html += '<div class="empty-state"><b>没有匹配的壁纸</b>换个关键词或筛选条件试试。</div>';
    } else {
      html += '<div class="grid">';
      list.forEach(function (item) { html += cardHtml(item); });
      html += "</div>";
    }

    $("content").innerHTML = html;
  }

  // ------------------------------------------------------------------ playlist view

  function playlistRows() {
    return S.playlist.ids.map(itemById).filter(Boolean);
  }

  function renderPlaylist() {
    var rows = playlistRows();
    var pool = S.items.filter(function (item) { return S.playlist.ids.indexOf(item.id) < 0; });

    var html = wallpaperSubTabsHtml("playlist") + '<div class="pl-lead">' +
      '<div class="grow"><h3>自动轮换</h3><p>' +
        (S.playlist.enabled
          ? "每 " + Math.round(S.playlist.interval / 60 * 10) / 10 + " 分钟换一张" + (S.playlist.shuffle ? "，随机顺序" : "，按列表顺序")
          : "关着的时候只有你点「下一张」才会换") +
      "</p></div>" +
      '<div class="ctl"><span class="pl-ctl-label">启用</span>' +
      '<label class="switch"><input type="checkbox" id="plEnabled"' + (S.playlist.enabled ? " checked" : "") + "><span></span></label></div>" +
      '<div class="ctl"><span class="pl-ctl-label">随机</span>' +
      '<label class="switch"><input type="checkbox" id="plShuffle"' + (S.playlist.shuffle ? " checked" : "") + "><span></span></label></div>" +
      '<select id="plInterval">' +
        [60, 300, 600, 1800, 3600].map(function (seconds) {
          return '<option value="' + seconds + '"' + (S.playlist.interval === seconds ? " selected" : "") + ">" +
            (seconds / 60) + " 分钟</option>";
        }).join("") +
      "</select></div>";

    if (!rows.length) {
      html += '<div class="empty-state"><b>播放列表是空的</b>从下面挑几张加进来（列表空着的时候，「下一张」会在整个库里走）。</div>';
    } else {
      html += '<div class="pl-list">';
      rows.forEach(function (item, index) {
        html += '<div class="pl-row' + (item.id === S.current ? " playing" : "") + '">' +
          '<span class="n">' + (index + 1) + "</span>" +
          '<div class="th">' + (item.thumb ? '<img src="' + item.thumb + '" alt="">' : "") + "</div>" +
          '<div class="txt"><div class="t">' + esc(item.title) + "</div>" +
            '<div class="s">' + esc(item.kindLabel) + " · " + esc(item.origin) +
            (item.id === S.current ? " · 正在显示" : "") + "</div></div>" +
          '<div class="ops">' +
            '<button class="btn ghost" data-pl-up="' + index + '" title="上移"><svg viewBox="0 0 24 24"><path d="M6 14l6-6 6 6"/></svg></button>' +
            '<button class="btn ghost" data-pl-down="' + index + '" title="下移"><svg viewBox="0 0 24 24"><path d="M6 10l6 6 6-6"/></svg></button>' +
            '<button class="btn ghost" data-pl-apply="' + esc(item.id) + '" title="立即显示"><svg viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg></button>' +
            '<button class="btn ghost danger" data-pl-remove="' + esc(item.id) + '" title="移出列表"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>' +
          "</div></div>";
      });
      html += "</div>";
    }

    if (rows.length && pool.length) {
      html += '<h3 class="pl-add-head">可以加入的</h3><div class="add-grid">';
      pool.slice(0, 40).forEach(function (item) {
        html += '<div class="add-item" data-pl-add="' + esc(item.id) + '">' +
          '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>' +
          '<span class="t">' + esc(item.title) + "</span>" +
          '<span class="add-kind">' + esc(item.kindLabel) + "</span></div>";
      });
      html += "</div>";
    }

    $("content").innerHTML = html;

    var enabled = $("plEnabled");
    var shuffle = $("plShuffle");
    var interval = $("plInterval");
    if (enabled) enabled.onchange = function () { pushPlaylist({ enabled: enabled.checked }); };
    if (shuffle) shuffle.onchange = function () { pushPlaylist({ shuffle: shuffle.checked }); };
    if (interval) interval.onchange = function () { pushPlaylist({ interval: parseInt(interval.value, 10) }); };
  }

  function pushPlaylist(patch) {
    var next = {
      enabled: patch.enabled !== undefined ? patch.enabled : S.playlist.enabled,
      shuffle: patch.shuffle !== undefined ? patch.shuffle : S.playlist.shuffle,
      interval: patch.interval !== undefined ? patch.interval : S.playlist.interval,
      ids: patch.ids !== undefined ? patch.ids : S.playlist.ids
    };
    S.playlist.enabled = next.enabled;
    S.playlist.shuffle = next.shuffle;
    S.playlist.interval = next.interval;
    S.playlist.ids = next.ids;
    send({ cmd: "playlist", enabled: next.enabled, shuffle: next.shuffle, interval: next.interval, ids: next.ids });
    PW.renderContent();
  }


  // ------------------------------------------------------------------ side panel

  // 内核给的是 file:/// 绝对 URI（非 ASCII 已百分号编码）；万一拿到裸路径，补上编码。
  function urlOf(src) {
    return /^[a-z][a-z0-9+.-]*:/i.test(src) ? src : encodeURI(src);
  }

  // 视频预览失败时给出原因，而不是一块黑（M28）。这里只说面板这一路，桌面那一路由内核
  // 先用网页引擎再试一次，两次都不行就换成原因卡——日志里是 video: failed 那一行。
  function watchVideoPreview(video, item, stage) {
    var note = stage.querySelector(".media-note");
    function bad(text) {
      var box = stage.querySelector(".media");
      if (box) {
        box.innerHTML = item.thumb
          ? '<img src="' + item.thumb + '" alt="">'
          : '<div class="empty" style="' + placeholderStyle(item.title) + '">' +
            esc(item.kindLabel) + " · 预览不了</div>";
      }
      if (note) {
        note.hidden = false;
        note.className = "media-note bad";
        note.textContent = text;
      }
      log("ui: video preview failed for " + item.title + ": " + text);
    }
    video.addEventListener("loadedmetadata", function () {
      var vw = video.videoWidth || 0;
      var vh = video.videoHeight || 0;
      var dur = isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 1000) : 0;
      if (vw > 0 || dur > 0) {
        ui.videoMeta[item.id] = { w: vw, h: vh, durationMs: dur };
        if (!item.w && !item.h && vw > 0 && vh > 0) {
          item.w = vw;
          item.h = vh;
        }
        if (item.id === ui.selectedId) renderSide();
      }
    });
    video.addEventListener("loadeddata", function () {
      if (note) note.hidden = true;
    });
    video.addEventListener("error", function () {
      var code = video.error ? video.error.code : 0;
      var why = code === 1 ? "预览被中止"
        : code === 2 ? "读取文件出错"
          : code === 3 ? "解码失败（编码不支持或文件损坏）"
            : code === 4 ? "这个格式面板打不开" : "未知错误";
      bad("面板预览不了：" + why + "（MEDIA_ERR " + code + "）。桌面会先用网页引擎再试一次，"
        + "两次都不行就显示原因卡，日志里是 video: failed 那一行。");
    });
  }

  function updateStage(item) {
    var stage = $("stage");
    if (!item) { stage.innerHTML = ""; ui.lastStageId = null; return; }
    if (ui.lastStageId === item.id) return;
    ui.lastStageId = item.id;

    var media = '<div class="media">';
    var note = "";
    var tag = "";
    if (item.kind === "video" && item.src) {
      media += '<video src="' + esc(urlOf(item.src)) + '" preload="metadata" muted loop autoplay playsinline></video>';
      // 提示条是 .media 的兄弟：预览出错时整块内容会被换成缩略图，理由得留下来。
      note = '<div class="media-note" hidden>加载中…</div>';
      tag = "视频预览";
    } else if (item.kind === "web" && item.src) {
      media += '<iframe src="' + esc(item.src) + '" style="pointer-events:none"></iframe>';
      tag = "网页预览";
    } else if (item.kind === "image" && item.src) {
      media += '<img src="' + esc(item.src) + '" alt="">';
    } else if (item.thumb) {
      media += '<img src="' + item.thumb + '" alt="">';
    } else {
      media += '<div class="empty" style="' + placeholderStyle(item.title) + '">' +
        esc(item.kindLabel) + " · 暂无预览图</div>";
    }
    media += "</div>";
    stage.innerHTML = media + note + (tag ? '<span class="tag">' + tag + "</span>" : "");

    var preview = stage.querySelector("video");
    if (preview) watchVideoPreview(preview, item, stage);
  }


  function probeOf(item) {
    return item ? ui.probes[item.id] || null : null;
  }

  function durationLabel(ms) {
    var total = Math.round(ms / 1000);
    var minutes = Math.floor(total / 60);
    var seconds = total % 60;
    if (!minutes) return seconds + " 秒";
    return minutes + ":" + (seconds < 10 ? "0" : "") + seconds;
  }

  function ensureProbe(item) {
    if (!item || item.kind !== "video") return;
    if (ui.probes[item.id] || ui.probeAsked[item.id]) return;
    ui.probeAsked[item.id] = true;
    send({ cmd: "probe", id: item.id });
  }

  function renderSide() {
    var item = selectedItem();
    ensureProbe(item);
    if (!item) {
      $("side").querySelector(".side-empty").hidden = false;
      $("sideBody").hidden = true;
      updateStage(null);
      return;
    }
    $("side").querySelector(".side-empty").hidden = true;
    $("sideBody").hidden = false;

    updateStage(item);

    $("pvTitle").textContent = item.title;

    var chips = [
      '<b>' + esc(item.kindLabel) + "</b>",
      '<b>' + esc(item.origin) + "</b>",
      '<b>' + esc(item.ext) + "</b>"
    ];
    if (item.id === S.current) chips.unshift('<b class="chip-using">正在使用</b>');
    $("pvChips").innerHTML = chips.join("");

    var apply = $("btnApply");
    var badge = $("pvState");
    var applied = item.id === S.current;
    // 已经贴在桌面上的那张不再给一个灰掉的按钮，改成一枚状态徽标。
    if (badge) badge.hidden = !applied;
    if (apply) {
      apply.hidden = applied;
      apply.disabled = applied;
      apply.textContent = "应用到桌面";
      if (!applied) apply.onclick = function () { send({ cmd: "apply", id: item.id }); };
    }
    $("btnOpenFolder").onclick = function () { send({ cmd: "openFolder", path: item.folder }); };

    // 两列对齐：左边键、右边值。值是空的时候不是留一个「—」，而是说清为什么没有。
    function fact(label, value, empty) {
      var missing = !value || value === "—";
      return "<dt>" + esc(label) + "</dt><dd" + (missing ? ' class="dim"' : "") + ">" +
        esc(missing ? (empty || "—") : value) + "</dd>";
    }
    var probe = item.kind === "video" ? probeOf(item) : null;
    var meta = item.kind === "video" ? (ui.videoMeta[item.id] || null) : null;
    var resEmpty = (item.kind === "video" && probe && !probe.known && !probe.damage)
      ? "随预览读取（不影响播放）"
      : "还没读到（视频要等解码器探测完）";
    var rows = [
      fact("类型", item.kindLabel),
      fact("来源", item.origin),
      fact("分辨率", resLabel(item), resEmpty),
      fact("大小", sizeLabel(item.size), "读不到文件大小")
    ];
    if (item.kind === "video") {
      if (probe) {
        rows.push(fact("编码", probe.codecLabel, "解码器没报编码"));
        var durMs = probe.durationMs || (meta && meta.durationMs) || 0;
        if (durMs) rows.push(fact("时长", durationLabel(durMs)));
        if (probe.container) rows.push(fact("容器", probe.container));
      } else {
        rows.push(fact("编码", "读取中…"));
      }
    }
    var hasRhythmCap = Array.isArray(item.capabilities) && item.capabilities.indexOf("rhythm") >= 0;
    if (hasRhythmCap) {
      var rm = item.rhythm || {};
      var rKeys = Array.isArray(rm.defaultKeys) && rm.defaultKeys.length ? rm.defaultKeys.join(",") : "D,F,J,K";
      var rLanes = rm.lanes || 4;
      rows.push(fact("交互模式", rLanes + "K 下落轨道 · " + rKeys));
    }
    rows.push('<dt>位置</dt><dd class="loc"><span class="mono" title="' + esc(item.folder) + '">' +
      esc(midEllipsis(item.folder, 40)) + "</span>" +
      '<button class="btn tiny ghost" data-open="' + esc(item.folder) + '" title="在文件夹中显示">在文件夹中显示</button></dd>');
    if (hasRhythmCap) {
      var rSet = (S.settings && S.settings.rhythm) || {};
      var musicPlaying = !!(S.music && S.music.playing);
      var rBtn = (item.id === S.current)
        ? (rSet.enabled
          ? '<button type="button" class="btn tiny primary" data-rhythm-action="togglePlay">' + (rSet.active ? "退出音游游玩" : "进入音游游玩") + "</button>"
          : '<button type="button" class="btn tiny primary" data-rhythm-action="enableAndEnter">一键开启并进入游玩</button>')
        : '<button type="button" class="btn tiny primary" data-rhythm-action="applyAndEnter" data-rhythm-id="' + esc(item.id) + '">应用并一键开启游玩</button>';
      var musicTip = musicPlaying ? ""
        : '<div class="muted" style="margin-top:5px;font-size:11.5px;">未播放音乐 · 需使用 Loom 内置音乐播放 <button type="button" class="btn tiny ghost" data-view="music">去播歌 ›</button></div>';
      rows.push("<dt>音游</dt><dd>" + rBtn + musicTip + "</dd>");
    }
    $("pvFacts").innerHTML = rows.join("");

    renderMediaControls(item);
    renderProperties(item);

    var stageVid = $("stage") ? $("stage").querySelector("video") : null;
    if (stageVid) {
      var targetRate = Number(item.speed) || 1;
      try { stageVid.playbackRate = targetRate; } catch (e) { }
    }

    $("pvHint").textContent = item.kind === "web"
      ? "网页壁纸会整页渲染在图标下面，CSS 动画、Canvas、WebGL 都能跑；系统会转发鼠标位置与三键（键盘、滚轮和触控暂不送入页面）。"
      : item.kind === "video"
        ? "默认静音循环播放，可在上方调节倍速与受控音量（仅主屏出声，播音乐或锁屏/全屏挂起时自动静音）。"
        : "图片会加一层很慢的推拉，桌面不会像死图一样钉住。";
  }

  // ------------------------------------------------------------------ §3.1 倍速与受控音量

  var SPEED_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2];

  function wallpaperAudioNoteText(item) {
    if (!S.settings || S.settings.wallpaperAudioEnabled === false)
      return "壁纸声音已在配置中关闭（wallpaper_audio_enabled=0）";
    if (!item || !item.audioOn)
      return "保护规则：默认静音 · 仅主屏出声 · 播音乐/锁屏/全屏自动静音";
    var reason = (S.settings && S.settings.wallpaperAudioMuteReason) || "off";
    if (item.id !== S.current)
      return "已为该壁纸开启声音，应用到桌面后仅主屏出声";
    if (reason === "music") return "正在播音乐：壁纸已自动静音（音乐暂停或停止后恢复）";
    if (reason === "suspended") return "桌面已挂起（暂停/锁屏/全屏/遮挡）：壁纸已同步静音";
    if (reason === "active") return "主屏正在出声（仅主屏，播音乐或挂起时自动静音）";
    return "仅主屏出声 · 播音乐或挂起时自动静音";
  }

  function renderMediaControls(item) {
    var box = $("pvMediaCtrl");
    if (!box) return;
    if (!item || (item.kind !== "video" && item.kind !== "web")) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    var audioPolicyOn = !S.settings || S.settings.wallpaperAudioEnabled !== false;
    if (item.kind === "web" && !audioPolicyOn) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    var speed = Number(item.speed) || 1;
    var audioOn = !!item.audioOn;
    var vol = typeof item.volume === "number" ? item.volume : 50;

    var html = '<h3 class="props-title">播放控制</h3>';
    if (item.kind === "video") {
      html += '<div class="media-speed-row"><span class="props-label" id="pvSpeedLabel">倍速</span><div class="speed-pills" role="group" aria-labelledby="pvSpeedLabel">' +
        SPEED_PRESETS.map(function (r) {
          var active = Math.abs(speed - r) < 0.01;
          return '<button type="button" class="speed-pill' + (active ? " active" : "") + '" data-wp-speed="' + r + '" aria-pressed="' + (active ? "true" : "false") + '">' + r + "x</button>";
        }).join("") +
      "</div></div>";
    }
    if (audioPolicyOn) {
      html += '<div class="media-audio-row">' +
        '<span class="props-label" id="pvAudioLabel">壁纸声音</span>' +
        '<div class="ctl">' +
          '<input type="range" id="pvAudioVol" min="0" max="100" step="5" value="' + vol + '"' + (audioOn ? "" : " disabled") +
            ' aria-label="壁纸音量" aria-valuetext="' + vol + '%" aria-describedby="pvAudioNote">' +
          '<span class="shd-v" id="pvAudioVolVal">' + vol + '%</span>' +
          switchHtml("pvAudioOn", audioOn, true, 'aria-labelledby="pvAudioLabel" aria-describedby="pvAudioNote"') +
        "</div>" +
      "</div>" +
      '<p class="media-audio-note" id="pvAudioNote" aria-live="polite">' + esc(wallpaperAudioNoteText(item)) + "</p>";
    }
    box.innerHTML = html;

    box.querySelectorAll("[data-wp-speed]").forEach(function (btn) {
      btn.onclick = function () {
        var nextSpeed = parseFloat(btn.dataset.wpSpeed);
        item.speed = nextSpeed;
        send({ cmd: "setWallpaperPlayback", id: item.id, speed: nextSpeed });
        renderMediaControls(item);
        var stVid = $("stage") ? $("stage").querySelector("video") : null;
        if (stVid) { try { stVid.playbackRate = nextSpeed; } catch (e) { } }
      };
    });

    var sw = $("pvAudioOn");
    if (sw) {
      sw.onchange = function () {
        item.audioOn = sw.checked;
        send({ cmd: "setWallpaperPlayback", id: item.id, audioOn: sw.checked });
        renderMediaControls(item);
      };
    }
    var slider = $("pvAudioVol");
    var valEl = $("pvAudioVolVal");
    if (slider) {
      slider.oninput = function () {
        var v = parseInt(slider.value, 10);
        if (valEl) valEl.textContent = v + "%";
        slider.setAttribute("aria-valuetext", v + "%");
      };
      slider.onchange = function () {
        var v = parseInt(slider.value, 10);
        item.volume = v;
        send({ cmd: "setWallpaperPlayback", id: item.id, volume: v });
      };
    }
  }

  // ------------------------------------------------------------------ properties
  // wallpaper.json 里声明的旋钮：拖一下就发出去，页面立即变，值被内核写进 ini。


  function propsOf(item) {
    return S.properties && (!S.properties.id || S.properties.id === item.id) ? S.properties : null;
  }

  function renderProperties(item) {
    var box = $("pvProps");
    var set = propsOf(item);
    var items = (set && set.items) || [];
    if (!items.length) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.innerHTML = '<h3 class="props-title">参数</h3>' + items.map(function (property) {
      var value = (set.values || {})[property.key];
      if (typeof value === "undefined") value = property.default;
      var label = '<span class="props-label">' + esc(property.label) + "</span>";
      if (property.type === "toggle") {
        return '<label class="props-row">' + label +
          '<input type="checkbox" data-prop="' + esc(property.key) + '"' + (value ? " checked" : "") + "></label>";
      }
      if (property.type === "select") {
        return '<label class="props-row">' + label + '<select data-prop="' + esc(property.key) + '">' +
          (property.options || []).map(function (option) {
            return '<option value="' + esc(option) + '"' + (String(option) === String(value) ? " selected" : "") + ">" +
              esc(option) + "</option>";
          }).join("") + "</select></label>";
      }
      if (property.type === "slider") {
        return '<label class="props-row">' + label +
          '<input type="range" data-prop="' + esc(property.key) + '" min="' + property.min + '" max="' + property.max +
          '" step="' + property.step + '" value="' + value + '">' +
          '<b class="props-value" data-prop-value="' + esc(property.key) + '">' + value + "</b></label>";
      }
      if (property.type === "number") {
        return '<label class="props-row">' + label +
          '<input type="number" class="props-num" data-prop="' + esc(property.key) + '" min="' + property.min +
          '" max="' + property.max + '" step="' + property.step + '" value="' + esc(value) + '"></label>';
      }
      return '<label class="props-row">' + label +
        '<input type="text" data-prop="' + esc(property.key) + '" value="' + esc(value) + '"></label>';
    }).join("");

    box.querySelectorAll("[data-prop]").forEach(function (input) {
      var key = input.dataset.prop;
      var property = null;
      for (var i = 0; i < items.length; i++) if (items[i].key === key) property = items[i];
      if (!property) return;

      var commit = function () {
        var value;
        if (property.type === "toggle") value = input.checked;
        else if (property.type === "slider" || property.type === "number") {
          value = parseFloat(input.value);
          if (!isFinite(value)) return;
        }
        else value = input.value;
        S.properties.values[key] = value;
        var shown = box.querySelector('[data-prop-value="' + key + '"]');
        if (shown) shown.textContent = value;
        log("ui: property " + key + " = " + value);
        send({ cmd: "setProperty", key: key, value: value });
      };

      // 拖动时别每帧都发，停下来再发一次（页面本来就跟手）。
      var debounced = function () {
        clearTimeout(ui.propTimer);
        ui.propTimer = setTimeout(commit, 90);
      };
      input.oninput = property.type === "slider" || property.type === "number" || property.type === "text" ? debounced : commit;
      input.onchange = property.type === "toggle" || property.type === "select" || property.type === "number" || property.type === "text" ? commit : null;
    });
  }

  /** 值被内核接受（或别的入口改的）：只更新数字与滑块，不重画整页。 */
  function applyPropertyState(message) {
    if (!S.properties || typeof message.values !== "object" || !message.values) return;
    S.properties.values = message.values;
    if (ui.view !== "library") return;
    var key = message.key;
    var input = document.querySelector('[data-prop="' + key + '"]');
    if (input && document.activeElement !== input) {
      if (input.type === "checkbox") input.checked = !!message.values[key];
      else input.value = message.values[key];
    }
    var shown = document.querySelector('[data-prop-value="' + key + '"]');
    if (shown) shown.textContent = message.values[key];
  }

  PW.SPEED_PRESETS = SPEED_PRESETS;
  PW.applyPropertyState = applyPropertyState;
  PW.cardHtml = cardHtml;
  PW.durationLabel = durationLabel;
  PW.ensureProbe = ensureProbe;
  PW.playlistRows = playlistRows;
  PW.probeOf = probeOf;
  PW.propsOf = propsOf;
  PW.pushPlaylist = pushPlaylist;
  PW.renderLibrary = renderLibrary;
  PW.renderMediaControls = renderMediaControls;
  PW.renderPlaylist = renderPlaylist;
  PW.renderProperties = renderProperties;
  PW.renderSide = renderSide;
  PW.updateStage = updateStage;
  PW.urlOf = urlOf;
  PW.wallpaperAudioNoteText = wallpaperAudioNoteText;
  PW.watchVideoPreview = watchVideoPreview;
})();
