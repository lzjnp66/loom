/* Loom（织境）控制面板模块：music-account（§3.4.5 网易云音乐 + QQ 音乐官方账号扫码登录与只读曲库） */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};
  var S = PW.S, ui = PW.ui, send = PW.send, log = PW.log, $ = PW.$, esc = PW.esc, toast = PW.toast;

  function normPlat(plat) {
    return plat === "tx" ? "tx" : "wy";
  }

  function platName(plat) {
    return normPlat(plat) === "tx" ? "QQ 音乐" : "网易云";
  }

  function emptyAcc() {
    return { loggedIn: false, verified: false, state: "logged_out", nickname: "", uid: "", avatarUrl: "", vipType: 0, vipLabel: "" };
  }

  function cfg() {
    var ma = (S.settings && S.settings.musicAccount) || {};
    return {
      enabled: ma.enabled !== false,
      priority: ma.priority || "account_first",
      quality: ma.quality || "exhigh",
      wy: ma.wy || emptyAcc(),
      tx: ma.tx || emptyAcc()
    };
  }

  function accOf(c, plat) {
    return normPlat(plat) === "tx" ? (c.tx || emptyAcc()) : (c.wy || emptyAcc());
  }

  function stateOf(plat) {
    return normPlat(plat) === "tx" ? ui.tx : ui.wy;
  }

  function activeDlgPlat() {
    return normPlat(ui.wy.dialogPlatform);
  }

  function safeSvg(svg) {
    var s = String(svg || "").trim();
    if (!s || s.indexOf("<svg") !== 0 || /<script|on\w+\s*=/i.test(s)) return "";
    return s;
  }

  function safeQrImage(url) {
    var s = String(url || "").trim();
    return /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(s) ? s : "";
  }

  function stopQrPoll() {
    [ui.wy, ui.tx].forEach(function (st) {
      if (st.qrTimer) {
        clearTimeout(st.qrTimer);
        st.qrTimer = null;
      }
      st.qrInFlight = false;
      st.qrSeq = (st.qrSeq || 0) + 1;
    });
  }

  function pollDelayFor(plat) {
    return (plat === "tx" && ui.wy.qrLoginType === "wx") ? 400 : 1800;
  }

  function scheduleQrPoll(plat, delayMs) {
    plat = normPlat(plat);
    var st = stateOf(plat);
    if (st.qrTimer) {
      clearTimeout(st.qrTimer);
      st.qrTimer = null;
    }
    var dlg = $("musicAccountDialog");
    if (!dlg || !dlg.open || !st.qrKey || activeDlgPlat() !== plat || st.qrInFlight) {
      return;
    }
    var seq = st.qrSeq || 0;
    var wait = typeof delayMs === "number" ? delayMs : pollDelayFor(plat);
    st.qrTimer = setTimeout(function () {
      st.qrTimer = null;
      var curDlg = $("musicAccountDialog");
      if (!curDlg || !curDlg.open || !st.qrKey || activeDlgPlat() !== plat || (st.qrSeq || 0) !== seq || st.qrInFlight) {
        return;
      }
      st.qrInFlight = true;
      send({ cmd: "musicAccount", platform: plat, action: "qrCheck", key: st.qrKey });
    }, wait);
  }

  function startQrPoll(plat) {
    stopQrPoll();
    scheduleQrPoll(plat, pollDelayFor(normPlat(plat)));
  }

  function ensureWyLazyInit() {
    if (ui.wy.lazyAsked) return;
    if (!cfg().enabled) return;
    ui.wy.lazyAsked = true;
    ui.tx.lazyAsked = true;
    send({ cmd: "musicAccount", action: "lazyVerify" });
  }

  function singleCapsuleHtml(c, plat) {
    plat = normPlat(plat);
    var label = platName(plat);
    var acc = accOf(c, plat);
    if (!acc.loggedIn) {
      return '<button class="ma-capsule" data-ma-action="open" data-ma-platform="' + plat +
        '" title="扫码登录' + label + '，支持账号直链播放与只读歌单/日推">' +
        '<span class="ma-dot"></span>' +
        "<span>" + label + "登录</span>" +
        "</button>";
    }
    var name = acc.nickname || acc.uid || (label + "用户");
    var initial = name ? name.charAt(0).toUpperCase() : label.charAt(0);
    var avatar = acc.avatarUrl
      ? '<img class="ma-av" src="' + esc(acc.avatarUrl) + '" alt="">'
      : '<span class="ma-av ph">' + esc(initial) + "</span>";
    var vip = acc.vipType > 0 && acc.vipLabel
      ? '<span class="ma-vip">' + esc(acc.vipLabel) + "</span>"
      : "";
    return '<button class="ma-capsule on" data-ma-action="open" data-ma-platform="' + plat +
      '" title="管理' + label + '账号、音质与直链优先级">' +
      '<span class="ma-dot on"></span>' +
      avatar +
      '<span class="ma-name">' + esc(label) + " · " + esc(name) + "</span>" +
      vip +
      "</button>";
  }

  function musicAccountCapsuleHtml() {
    var c = cfg();
    if (!c.enabled) return "";
    return '<div class="ma-capsules">' +
      singleCapsuleHtml(c, "wy") +
      singleCapsuleHtml(c, "tx") +
      "</div>";
  }

  function renderCloudLibraryDiscoverHtml(plat) {
    plat = normPlat(plat);
    var c = cfg();
    if (!c.enabled) return "";
    var label = platName(plat);
    var acc = accOf(c, plat);
    var st = stateOf(plat);
    if (!acc.loggedIn) {
      return '<div class="discover-empty ma-wy-prompt">' +
        "<span>登录后可浏览「我喜欢」、自建/收藏歌单（每单最多 1000 首）与每日推荐，并用" + label + "账号权限直接播放。</span>" +
        '<button class="btn tiny primary" data-ma-action="open" data-ma-platform="' + plat + '">扫码登录' + label + "</button>" +
        "</div>";
    }

    var playlists = st.playlists || [];
    var chips = playlists.length
      ? playlists.map(function (pl) {
          var active = st.activeKind === "playlist" && st.activePlaylistId === pl.id;
          var plTotal = pl.trackCount || 0;
          var plTip = plTotal > 1000
            ? (pl.name + "（加载前 1000 首 / 共 " + plTotal + " 首）")
            : (pl.name + "（共 " + plTotal + " 首）");
          return '<button class="chipf ma-pl-chip' + (active ? " active" : "") + '" data-ma-pl="' + esc(pl.id) +
            '" data-ma-platform="' + plat +
            '" title="' + esc(plTip) + '">' +
            (pl.isLiked ? '<span class="ma-like-ic">♥</span>' : "") +
            esc(pl.name) +
            '<em class="n">' + (pl.trackCount || 0) + "</em>" +
            "</button>";
        }).join("")
      : '<span class="mq-note">' + esc(st.playlistsBusy ? "正在读取云端歌单…" : (st.note || "暂无歌单，点右侧刷新试试")) + "</span>";

    return '<div class="ma-wy-discover">' +
      '<div class="ma-wy-bar">' +
        '<button class="chipf' + (st.activeKind === "daily" ? " active" : "") +
          '" data-ma-action="daily" data-ma-platform="' + plat + '"' + (st.dailyBusy ? " disabled" : "") + ">" +
          (st.dailyBusy ? "读取日推中…" : "每日推荐") + "</button>" +
        '<button class="btn tiny ghost" data-ma-action="refreshPlat" data-ma-platform="' + plat +
          '" title="绕过 8 分钟内存缓存，重新拉取歌单与日推">刷新曲库</button>' +
        '<span class="mq-note">' + esc(st.note || "只读同步 · 每个歌单最多拉取 1000 首（仅内存缓存）") + "</span>" +
      "</div>" +
      '<div class="ma-wy-chips">' + chips + "</div>" +
    "</div>";
  }

  function renderWyLibraryDiscoverHtml() {
    return renderCloudLibraryDiscoverHtml("wy");
  }

  function renderTxLibraryDiscoverHtml() {
    return renderCloudLibraryDiscoverHtml("tx");
  }

  function requestQrForActiveDialog() {
    stopQrPoll();
    var plat = activeDlgPlat();
    var st = stateOf(plat);
    st.qrKey = "";
    st.qrSvg = "";
    st.qrImg = "";
    st.qrStatus = "正在生成登录二维码…";
    st.qrStatusCode = 0;
    st.qrNick = "";
    st.qrInFlight = false;
    renderMusicAccountDialog();
    send({
      cmd: "musicAccount",
      platform: plat,
      action: "qrCreate",
      loginType: plat === "tx" ? (ui.wy.qrLoginType === "wx" ? "wx" : "qq") : ""
    });
  }

  function renderMusicAccountDialog() {
    var dlg = $("musicAccountDialog");
    if (!dlg) return;

    var prevAdv = dlg.querySelector(".ma-adv");
    var advOpen = !!(prevAdv && prevAdv.open);
    var cookieInputPrev = $("maCookieInput");
    var draftCookie = cookieInputPrev ? cookieInputPrev.value : "";

    var c = cfg();
    var plat = activeDlgPlat();
    var label = platName(plat);
    var acc = accOf(c, plat);
    var st = stateOf(plat);

    var body = '<div class="ma-dlg-head">' +
      '<div class="ma-dlg-title"><b>官方账号直连</b><span>DPAPI 本机加密保存 · 仅用于在线播放与只读曲库</span></div>' +
      '<button class="btn ghost icon tiny-ctl" data-ma-action="close" title="关闭" aria-label="关闭">×</button>' +
      "</div>" +
      '<div class="ma-dlg-tabs">' +
        '<button class="chipf' + (plat === "wy" ? " active" : "") + '" data-ma-action="switchPlat" data-ma-platform="wy">网易云音乐' +
          (c.wy.loggedIn ? " · 已登录" : "") + "</button>" +
        '<button class="chipf' + (plat === "tx" ? " active" : "") + '" data-ma-action="switchPlat" data-ma-platform="tx">QQ 音乐' +
          (c.tx.loggedIn ? " · 已登录" : "") + "</button>" +
      "</div>";

    if (!acc.loggedIn) {
      var imgHtml = safeQrImage(st.qrImg);
      var svgHtml = safeSvg(st.qrSvg);
      var qrInner = imgHtml
        ? '<img src="' + imgHtml + '" alt="' + esc(label) + '登录二维码">'
        : (svgHtml || "");
      var scanApp = plat === "tx"
        ? (ui.wy.qrLoginType === "wx" ? "微信" : "手机 QQ")
        : "网易云音乐 App";
      var statusText = st.qrStatus || (qrInner ? ("请使用" + scanApp + "扫码") : "正在获取登录二维码…");
      if (st.qrStatusCode === 802 && st.qrNick) {
        statusText = "已扫码（" + st.qrNick + "），请在手机上确认登录";
      }
      var qrBox = qrInner
        ? '<div class="ma-qr-box">' + qrInner + "</div>"
        : '<div class="ma-qr-box loading"><span>' + esc(st.qrStatus || "生成中…") + "</span></div>";
      var qrChannelHtml = plat === "tx"
        ? '<div class="ma-qr-tabs">' +
            '<button class="chipf' + (ui.wy.qrLoginType !== "wx" ? " active" : "") + '" data-ma-action="qrType" data-ma-qr-type="qq">QQ 扫码</button>' +
            '<button class="chipf' + (ui.wy.qrLoginType === "wx" ? " active" : "") + '" data-ma-action="qrType" data-ma-qr-type="wx">微信扫码</button>' +
          "</div>"
        : "";
      var cookiePlaceholder = plat === "tx"
        ? "粘贴包含 uin=...; qm_keyst=... 的 QQ 音乐 Cookie"
        : "粘贴包含 MUSIC_U=... 的网易云 Cookie";

      body += '<div class="ma-dlg-body qr">' +
        qrChannelHtml +
        qrBox +
        '<div class="ma-qr-status' + (st.qrStatusCode === 800 || st.qrStatusCode === -1 ? " warn" : "") + '">' + esc(statusText) + "</div>" +
        '<div class="ma-qr-ops">' +
          '<button class="btn tiny ghost" data-ma-action="qrRefresh">刷新二维码</button>' +
        "</div>" +
        '<details class="ma-adv"' + (advOpen ? " open" : "") + ">" +
          "<summary>高级：手动粘贴 Cookie（应急）</summary>" +
          '<div class="ma-cookie-form">' +
            '<input id="maCookieInput" type="password" autocomplete="off" spellcheck="false" placeholder="' + cookiePlaceholder + '">' +
            '<button class="btn tiny primary" data-ma-action="cookieSubmit">验证并保存</button>' +
          "</div>" +
          '<p class="ma-adv-hint">凭证由当前 Windows 用户 DPAPI 加密存于 data/music-accounts.dat，绝不明文落盘或写入日志。</p>' +
        "</details>" +
      "</div>";
    } else {
      var name = acc.nickname || acc.uid || (label + "用户");
      var initial = name ? name.charAt(0).toUpperCase() : label.charAt(0);
      var avatar = acc.avatarUrl
        ? '<img class="ma-card-av" src="' + esc(acc.avatarUrl) + '" alt="">'
        : '<div class="ma-card-av ph">' + esc(initial) + "</div>";
      var vipBadge = acc.vipType > 0 && acc.vipLabel
        ? '<span class="ma-vip">' + esc(acc.vipLabel) + "</span>"
        : '<span class="ma-vip free">普通账号</span>';
      var verifyLabel = acc.state === "verifying" ? "正在校验…"
        : (acc.verified ? "在线状态正常" : "已保存凭证（点击播放或刷新时验证）");
      var optPrio = function (val, text) {
        return '<option value="' + val + '"' + (c.priority === val ? " selected" : "") + ">" + text + "</option>";
      };
      var optQual = function (val, text) {
        return '<option value="' + val + '"' + (c.quality === val ? " selected" : "") + ">" + text + "</option>";
      };

      body += '<div class="ma-dlg-body account">' +
        '<div class="ma-profile-card">' +
          avatar +
          '<div class="ma-profile-meta">' +
            '<div class="ma-profile-name"><b>' + esc(name) + "</b>" + vipBadge + "</div>" +
            '<div class="ma-profile-sub">' + esc(label) + " · UID " + esc(acc.uid || "—") + " · " + esc(verifyLabel) + "</div>" +
          "</div>" +
        "</div>" +
        '<div class="ma-dlg-grid">' +
          '<label class="ma-field"><span>播放优先策略（全平台通用）</span>' +
            '<select id="maDlgPriority">' +
              optPrio("account_first", "官方账号优先（失败/30s试听自动回退 LX）") +
              optPrio("lx_first", "LX 音源优先（失败回退官方账号）") +
              optPrio("account_only", "仅官方账号直链（严格不走 LX）") +
            "</select>" +
          "</label>" +
          '<label class="ma-field"><span>在线播放音质上限（全平台通用）</span>' +
            '<select id="maDlgQuality">' +
              optQual("standard", "标准 128k") +
              optQual("exhigh", "极高 320k（推荐）") +
              optQual("lossless", "无损 FLAC") +
              optQual("hires", "Hi-Res（需会员与设备支持）") +
            "</select>" +
          "</label>" +
        "</div>" +
        '<div class="ma-dlg-foot">' +
          '<button class="btn ghost" data-ma-action="verify">刷新账号状态</button>' +
          '<button class="btn danger" data-ma-action="logout">退出登录</button>' +
        "</div>" +
      "</div>";
    }

    dlg.innerHTML = body;

    var cookieInput = $("maCookieInput");
    if (cookieInput && draftCookie) cookieInput.value = draftCookie;
    var prioEl = $("maDlgPriority");
    if (prioEl) {
      prioEl.onchange = function () {
        if (S.settings && S.settings.musicAccount) S.settings.musicAccount.priority = prioEl.value;
        send({ cmd: "setting", key: "musicAccountPriority", value: prioEl.value });
      };
    }
    var qualEl = $("maDlgQuality");
    if (qualEl) {
      qualEl.onchange = function () {
        if (S.settings && S.settings.musicAccount) S.settings.musicAccount.quality = qualEl.value;
        send({ cmd: "setting", key: "musicAccountQuality", value: qualEl.value });
      };
    }
  }

  function openMusicAccountDialog(plat) {
    var dlg = $("musicAccountDialog");
    if (!dlg) return;
    if (!dlg.dataset.bound) {
      dlg.dataset.bound = "1";
      dlg.addEventListener("close", function () {
        stopQrPoll();
      });
    }
    if (plat) ui.wy.dialogPlatform = normPlat(plat);
    var activePlat = activeDlgPlat();
    var c = cfg();
    renderMusicAccountDialog();
    if (!dlg.open) {
      try { dlg.showModal(); }
      catch (err) { dlg.setAttribute("open", ""); }
    }
    if (!accOf(c, activePlat).loggedIn) {
      requestQrForActiveDialog();
    }
  }

  function closeMusicAccountDialog() {
    stopQrPoll();
    var dlg = $("musicAccountDialog");
    if (dlg && dlg.open) dlg.close();
  }

  function clearWyList() {
    ui.wy.activeKind = "";
    ui.wy.activePlaylistId = "";
    ui.wy.activePlaylistMeta = null;
    ui.tx.activeKind = "";
    ui.tx.activePlaylistId = "";
    ui.tx.activePlaylistMeta = null;
  }

  function syncLogoutState(c, plat) {
    var st = stateOf(plat);
    if (!accOf(c, plat).loggedIn) {
      st.playlists = [];
      st.playlistsAsked = false;
      st.dailyTracks = [];
      if (st.activeKind) {
        st.activeKind = "";
        st.activePlaylistId = "";
        st.activePlaylistMeta = null;
        st.tracks = [];
      }
    }
  }

  function applyMusicAccountState(message) {
    if (!S.settings) S.settings = {};
    if (message && message.account) S.settings.musicAccount = message.account;
    var c = cfg();
    syncLogoutState(c, "wy");
    syncLogoutState(c, "tx");

    var dlg = $("musicAccountDialog");
    if (dlg && dlg.open) {
      if (accOf(c, activeDlgPlat()).loggedIn) stopQrPoll();
      renderMusicAccountDialog();
    }
    if (ui.view === "music" || ui.view === "settings") PW.renderContent();
  }

  function applyMusicAccountQr(message) {
    if (!message) return;
    var plat = normPlat(message.platform);
    var st = stateOf(plat);
    if (message.action === "created") {
      if (!message.ok) {
        st.qrKey = "";
        st.qrSvg = "";
        st.qrImg = "";
        st.qrStatus = message.error || "生成二维码失败";
        st.qrStatusCode = 0;
        stopQrPoll();
      } else {
        st.qrKey = message.key || "";
        st.qrSvg = message.svg || "";
        st.qrImg = message.imageDataUrl || "";
        st.qrStatus = plat === "tx"
          ? (message.loginType === "wx" ? "请使用微信扫码" : "请使用手机 QQ 扫码")
          : "请使用网易云音乐 App 扫码";
        st.qrStatusCode = 801;
        st.qrNick = "";
        if (activeDlgPlat() === plat) startQrPoll(plat);
      }
      renderMusicAccountDialog();
      return;
    }

    if (message.action === "check") {
      if (message.key && st.qrKey && message.key !== st.qrKey) {
        return;
      }
      st.qrInFlight = false;
      var code = Number(message.code || 0);
      st.qrStatusCode = code;
      if (code === 803 && message.ok) {
        stopQrPoll();
        st.qrKey = "";
        st.qrStatus = "登录成功";
        if (message.account) {
          if (!S.settings) S.settings = {};
          S.settings.musicAccount = message.account;
        }
        renderMusicAccountDialog();
        setTimeout(function () {
          closeMusicAccountDialog();
          if (ui.view === "music" && (ui.musicDiscoverTab === "wy" || ui.musicDiscoverTab === "tx")) {
            var p = ui.musicDiscoverTab;
            var pst = stateOf(p);
            pst.playlistsAsked = true;
            pst.playlistsBusy = true;
            send({ cmd: "musicAccount", platform: p, action: "playlists" });
          }
          if (ui.view === "music" || ui.view === "settings") PW.renderContent();
        }, 400);
        return;
      }
      if (code === 800) {
        stopQrPoll();
        st.qrStatus = message.message || "二维码已过期，请点击下方「刷新二维码」";
      } else if (!message.ok) {
        stopQrPoll();
        st.qrStatusCode = -1;
        st.qrStatus = message.error || message.message || "扫码登录失败，请点击下方「刷新二维码」重试";
      } else if (code === 802) {
        st.qrNick = message.nickname || "";
        st.qrStatus = st.qrNick ? ("已扫码（" + st.qrNick + "），请在手机上确认") : "已扫码，请在手机上确认";
      } else if (code === 801) {
        st.qrStatus = message.message || "等待扫码…";
      }
      var dlg = $("musicAccountDialog");
      if (dlg && dlg.open && activeDlgPlat() === plat) {
        renderMusicAccountDialog();
        if (message.ok && (code === 801 || code === 802)) {
          scheduleQrPoll(plat, pollDelayFor(plat));
        }
      }
    }
  }

  function applyMusicAccountPlaylists(message) {
    var plat = normPlat(message && message.platform);
    var st = stateOf(plat);
    st.playlistsBusy = false;
    if (!message || !message.ok) {
      st.note = (message && message.error) || ("获取" + platName(plat) + "歌单失败");
      if (ui.view === "music") PW.renderMusic();
      return;
    }
    st.playlists = message.playlists || [];
    st.note = "已同步 " + st.playlists.length + " 个歌单" + (message.cached ? "（内存缓存）" : "");
    log("ui: " + plat + " playlists " + st.playlists.length);
    if (ui.view === "music") PW.renderMusic();
  }

  function applyMusicAccountPlaylist(message) {
    var plat = normPlat(message && message.platform);
    var st = stateOf(plat);
    st.playlistsBusy = false;
    if (!message || !message.ok) {
      var err = (message && message.error) || "加载歌单失败";
      st.note = err;
      toast(err, "warn");
      if (ui.view === "music") PW.renderMusic();
      return;
    }
    ui.openPlaylist = null;
    clearWyList();
    st.activeKind = "playlist";
    st.activePlaylistMeta = message.playlist || null;
    st.activePlaylistId = (message.playlist && message.playlist.id) || message.playlistId || "";
    st.tracks = message.tracks || [];
    ui.musicListTab = "results";
    var total = (message.playlist && message.playlist.totalCount) || st.tracks.length;
    st.note = (total > st.tracks.length
      ? ("已加载前 " + st.tracks.length + " / 共 " + total + " 首")
      : ("已加载 " + st.tracks.length + " 首")) + (message.cached ? "（缓存）" : "");
    if (ui.view === "music") PW.renderMusic();
  }

  function applyMusicAccountDaily(message) {
    var plat = normPlat(message && message.platform);
    var st = stateOf(plat);
    st.dailyBusy = false;
    if (!message || !message.ok) {
      var err = (message && message.error) || "获取每日推荐失败";
      st.note = err;
      toast(err, "warn");
      if (ui.view === "music") PW.renderMusic();
      return;
    }
    ui.openPlaylist = null;
    clearWyList();
    st.activeKind = "daily";
    st.activePlaylistId = "";
    st.activePlaylistMeta = null;
    st.dailyTracks = message.tracks || [];
    st.tracks = st.dailyTracks;
    ui.musicListTab = "results";
    st.note = "每日推荐 · " + st.tracks.length + " 首" + (message.cached ? "（缓存）" : "");
    if (ui.view === "music") PW.renderMusic();
  }

  function handleMusicAccountMessage(message) {
    if (!message || !message.type) return false;
    if (message.type === "musicAccountState") { applyMusicAccountState(message); return true; }
    if (message.type === "musicAccountQr") { applyMusicAccountQr(message); return true; }
    if (message.type === "musicAccountPlaylists") { applyMusicAccountPlaylists(message); return true; }
    if (message.type === "musicAccountPlaylist") { applyMusicAccountPlaylist(message); return true; }
    if (message.type === "musicAccountDaily") { applyMusicAccountDaily(message); return true; }
    return false;
  }

  function handleMusicAccountClick(target) {
    if (!target) return false;
    var action = target.dataset.maAction;
    if (action) {
      var plat = normPlat(target.dataset.maPlatform || activeDlgPlat());
      if (action === "open") { openMusicAccountDialog(plat); return true; }
      if (action === "close") { closeMusicAccountDialog(); return true; }
      if (action === "switchPlat") {
        stopQrPoll();
        ui.wy.dialogPlatform = plat;
        renderMusicAccountDialog();
        if (!accOf(cfg(), plat).loggedIn) requestQrForActiveDialog();
        return true;
      }
      if (action === "qrType") {
        ui.wy.qrLoginType = target.dataset.maQrType === "wx" ? "wx" : "qq";
        requestQrForActiveDialog();
        return true;
      }
      if (action === "qrRefresh") {
        requestQrForActiveDialog();
        return true;
      }
      if (action === "cookieSubmit") {
        var input = $("maCookieInput");
        var raw = input ? input.value.trim() : "";
        if (!raw) { toast("请先粘贴" + platName(activeDlgPlat()) + " Cookie", "warn"); return true; }
        if (input) input.value = "";
        send({ cmd: "musicAccount", platform: activeDlgPlat(), action: "cookieLogin", cookie: raw });
        return true;
      }
      if (action === "verify") {
        send({ cmd: "musicAccount", platform: activeDlgPlat(), action: "status", verify: true });
        return true;
      }
      if (action === "logout") {
        stopQrPoll();
        send({ cmd: "musicAccount", platform: activeDlgPlat(), action: "logout" });
        closeMusicAccountDialog();
        return true;
      }
      if (action === "daily") {
        var dst = stateOf(plat);
        dst.dailyBusy = true;
        dst.note = "正在读取每日推荐…";
        PW.renderMusic();
        send({ cmd: "musicAccount", platform: plat, action: "daily" });
        return true;
      }
      if (action === "refreshWy" || action === "refreshPlat") {
        var rst = stateOf(plat);
        rst.playlistsAsked = true;
        rst.playlistsBusy = true;
        rst.note = "正在刷新云端曲库…";
        send({ cmd: "musicAccount", platform: plat, action: "playlists", refresh: true });
        if (rst.activeKind === "daily") {
          rst.dailyBusy = true;
          send({ cmd: "musicAccount", platform: plat, action: "daily", refresh: true });
        } else if (rst.activeKind === "playlist" && rst.activePlaylistId) {
          send({ cmd: "musicAccount", platform: plat, action: "playlist", id: rst.activePlaylistId, refresh: true });
        }
        PW.renderMusic();
        return true;
      }
      if (action === "closeList") {
        clearWyList();
        ui.wy.tracks = [];
        ui.tx.tracks = [];
        PW.renderMusic();
        return true;
      }
    }

    var plId = target.dataset.maPl;
    if (plId) {
      var plPlat = normPlat(target.dataset.maPlatform);
      var pst = stateOf(plPlat);
      pst.activePlaylistId = plId;
      pst.note = "正在加载歌单曲目…";
      PW.renderMusic();
      send({ cmd: "musicAccount", platform: plPlat, action: "playlist", id: plId });
      return true;
    }

    return false;
  }

  PW.musicAccountCfg = cfg;
  PW.musicAccountCapsuleHtml = musicAccountCapsuleHtml;
  PW.renderWyLibraryDiscoverHtml = renderWyLibraryDiscoverHtml;
  PW.renderTxLibraryDiscoverHtml = renderTxLibraryDiscoverHtml;
  PW.openMusicAccountDialog = openMusicAccountDialog;
  PW.closeMusicAccountDialog = closeMusicAccountDialog;
  PW.clearWyList = clearWyList;
  PW.applyMusicAccountState = applyMusicAccountState;
  PW.applyMusicAccountQr = applyMusicAccountQr;
  PW.applyMusicAccountPlaylists = applyMusicAccountPlaylists;
  PW.applyMusicAccountPlaylist = applyMusicAccountPlaylist;
  PW.applyMusicAccountDaily = applyMusicAccountDaily;
  PW.ensureWyLazyInit = ensureWyLazyInit;
  PW.handleMusicAccountClick = handleMusicAccountClick;
  PW.handleMusicAccountMessage = handleMusicAccountMessage;
})();
