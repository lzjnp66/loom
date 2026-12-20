/* Loom（织境）控制面板模块：core */
(function () {
  "use strict";

  var PW = window.PW = window.PW || {};

  // ------------------------------------------------------------------ bridge

  var host = window.chrome && window.chrome.webview ? window.chrome.webview : null;
  var mock = !host;

  function send(message) {
    if (host) host.postMessage(JSON.stringify(message));
  }

  function log(text) {
    send({ cmd: "log", text: String(text) });
  }

  window.addEventListener("error", function (event) {
    log("js error: " + event.message + " @ " + event.filename + ":" + event.lineno);
  });
  window.addEventListener("unhandledrejection", function (event) {
    log("js rejection: " + (event.reason && event.reason.message ? event.reason.message : event.reason));
  });

  // ------------------------------------------------------------------ state

  var S = {
    items: [],
    current: null,
    paused: false,
    playlist: { enabled: false, shuffle: false, interval: 600, ids: [] },
    settings: { fps: 30, clockHz: 30, musicTickMs: 250, pauseFullscreen: true, pauseMaximized: false, autostart: false, mediaKeys: true, lyrics: true, lyricTopmost: false, uiMotion: true,
                uiWallAccent: true,
                panelBgMode: "none", panelBgPath: "", panelBgUrl: "", panelBgMissing: false, panelBgOpacity: 65, panelBgVideo: false,
                taskbarMode: "off", taskbarDynamic: true, taskbarMaxMode: "acrylic", taskbarTint: "off",
                desktopDblClick: false, desktopIconsHotkey: "off", desktopIconsVisible: true, desktopIconsAvailable: false,
                iconLayoutAutoRestore: false, iconSnapshots: [],
                desktopShelf: { enabled: false, locked: false, moodAccent: true, opacity: 72, hidIcons: false, activeGroupId: "", groups: [] },
                dynamicIsland: { enabled: false, moodAccent: true, opacity: 78, autoSliver: true, hoverExpand: true, notifyEnabled: false, notifyPrivacy: true, notifyScope: "chat", notifyInFullscreen: true, quickAppsCustomized: false, quickAppsCount: 0, quickApps: [], mode: "hidden", stashCount: 0, stash: [] },
                desktopWidgets: { enabled: false, locked: false, moodAccent: true, opacity: 78, widgetsDir: "", activeCount: 0, totalCount: 0, widgets: [] },
                pet: { enabled: false, running: false, skin: "default-penguin", skins: [], scale: 100, clickThrough: false, aiChatEnabled: true, gazeTracking: true, lipSync: true, voiceMode: "off", hotkey: "off", affection: 0, rhythmWatching: false },
                musicAccount: { enabled: true, priority: "account_first", quality: "exhigh", wy: { loggedIn: false, verified: false, state: "logged_out", needsReentry: false, uid: "", nickname: "", avatarUrl: "", vipType: 0, vipLabel: "", updatedAt: 0 }, tx: { loggedIn: false, verified: false, state: "logged_out", needsReentry: false, uid: "", nickname: "", avatarUrl: "", vipType: 0, vipLabel: "", updatedAt: 0 } },
                videoEnabled: true, videoSniff: true, videoAdFilter: true, videoPauseMusic: true, videoTrayPause: true,
                videoCastEnabled: true, videoExternalPlayer: "", videoDanmakuApi: "", videoAiAssist: true, readerEnabled: true, readerCacheChapters: 3, readerTtsEngine: "sapi", readerTtsHttp: "", readerMusicMode: "pause", readerDuckVolume: 25, readerTtsVoice: "", readerTtsRate: 0, readerFloatOpacity: 78, readerFloatLeaveDim: true, readerFloatLeaveOpacity: 28, readerFloatPureText: false, readerIslandLine: true, readerBossHotkey: "off", readerFloatHotkey: "off", readerIslandHotkey: "off", readerFloatVisible: false, readerBossHidden: false,
                navOrder: ["library", "music", "video", "reader", "desktop", "ai"],
                navHidden: [],
                lyric: { layer: "", custom: false, exists: true, commandLine: null, template: false,
                         ai: { base: "", model: "", keySet: false, hint: "", busy: false, status: "" } } },
    status: { attached: false, surfaces: 0, render: "未知", error: "", title: null },
    folders: [],
    properties: { id: null, items: [], values: {} },
    lx: { folder: "", parked: "", scripts: [], core: false },
    core: { ready: false, baseUrl: "", token: "", videoSourcesFolder: "", bookSourcesFolder: "" },
    music: { playing: false, paused: false, open: false, positionMs: 0, durationMs: 0,
             volume: 80, track: null, queue: [], index: -1, core: false, queueLabel: "" }
  };

  var ui = PW.ui = {
    view: "library",
    aiSubTab: "lyric",
    filter: "all",
    query: "",
    selectedId: null,
    lyricSelected: "",
    lyricRename: null,
    lyricMoodEdit: null,
    lyricThumbs: {},
    iconSnapName: "",
    iconSnapSelected: "",
    desktopHotkeyDraft: null,
    desktopSubTab: "taskbar",
    shelfNewName: "",
    shelfRenamingId: null,
    shelfRenamingText: "",
    lxUrlDraft: "",
    lastStageId: null,
    toastTimer: null,
    wallSampleCache: {},
    wallSamplingUrl: "",
    lastAccentLog: "",
    miniGeomLogged: false,
    panelFocused: true,
    frameBgKind: "none",
    frameBgSrc: "",
    frameBgSampleUrl: "",
    lxLoaded: [],
    lxNote: "",
    lxPollTimer: null,
    lxPollTries: 0,
    llmDraft: null,
    llmEpoch: -1,
    probes: {},
    probeAsked: {},
    videoMeta: {},
    propTimer: null,
    musicQuery: "",
    musicResults: [],
    musicSearching: false,
    musicNote: "",
    musicDragging: false,
    tickBase: { pos: 0, at: 0, playing: false, seen: false },
    seekHold: null,
    rafId: 0,
    barWidth: 0,
    lastTimeBucket: -1,
    volumeTimer: null,
    musicSource: "wy",
    musicPlatforms: [],
    platformsAsked: false,
    musicDiscoverTab: "charts",
    musicListTab: "",
    playlistUrl: "",
    playlistNote: "",
    playlistBusy: false,
    openPlaylist: null,
    savedPlaylists: [],
    favorites: [],
    listsAsked: false,
    charts: [],
    chartsAsked: false,
    chartBusy: null,
    chartNote: "",
    lyricDoc: null,
    lyricShown: -2,
    lyricFollow: true,
    lyricTrackKey: "",
    renamingId: null,
    renamingText: "",
    dlQuality: "320k",
    downloadState: {
      active: false, trackKey: "", name: "", quality: "320k",
      bytes: 0, total: 0, percent: -1, status: "", lastPath: "", lastName: ""
    },
    lyricSrcPick: null,
    wy: { lazyAsked: false, dialogPlatform: "wy", qrLoginType: "qq", qrKey: "", qrSvg: "", qrImg: "", qrStatus: "", qrStatusCode: 0, qrNick: "", qrTimer: null, playlists: [], playlistsAsked: false, playlistsBusy: false, dailyTracks: [], dailyBusy: false, activeKind: "", activePlaylistId: "", activePlaylistMeta: null, tracks: [], note: "" },
    tx: { lazyAsked: false, qrKey: "", qrSvg: "", qrImg: "", qrStatus: "", qrStatusCode: 0, qrNick: "", qrTimer: null, playlists: [], playlistsAsked: false, playlistsBusy: false, dailyTracks: [], dailyBusy: false, activeKind: "", activePlaylistId: "", activePlaylistMeta: null, tracks: [], note: "" },
    video: { initialized: false, subTab: "discover", sources: [], subscriptions: [], sourceGroup: "all", exploreSourceId: "", exploreCategories: [], exploreCategoryId: "", explorePage: 1, exploreItems: [], exploreLoading: false, exploreError: "", exploreBlockedHost: "", searchQuery: "", searchResults: [], searchStatus: [], searchLoading: false, detail: null, lineIndex: 0, epIndex: 0, history: [], favorites: [], playing: false, paused: true, currentTime: 0, duration: 0, rate: 1, aspect: "contain", autoNext: true, volume: 80, muted: false, sessionId: "", proxyUrl: "", isHls: false, playerError: "", blockedHost: "", pendingSeekSec: 0, lastProgressSaveAt: 0, importText: "", subUrl: "", subName: "", switchResults: [], switchBusy: false, dialogMode: "", detachedMode: "none", castScreen: "", screens: [] },
    reader: { initialized: false, subTab: "shelf", shelfGroup: "all", shelf: [], sources: [], subscriptions: [], replaceRules: [], exploreSourceId: "", exploreCategories: [], exploreCategoryId: "", explorePage: 1, exploreItems: [], exploreLoading: false, exploreError: "", exploreBlockedHost: "", searchQuery: "", searchResults: [], searchStatus: [], searchLoading: false, detail: null, book: null, chapters: [], chapterIndex: 0, chapterData: null, loading: false, error: "", blockedHost: "", tocOpen: false, tocQuery: "", typoOpen: false, immersive: false, pageIdx: 0, pageCount: 1, pageMode: "scroll", scrollRatio: 0, comicUserScrolled: false, theme: "paper", fontFamily: "system", fontSize: 18, lineHeight: 1.75, paraGap: 14, paddingH: 48, cols: 1, indent: true, applyReplace: true, importText: "", importPreview: null, subUrl: "", subName: "", switchHits: [], switchBusy: false, switchResult: null, replaceDraft: { name: "", pattern: "", replacement: "", isRegex: true, scope: "global" }, dialogMode: "" },
    tbDragStart: null,
    dragDepth: 0
  };
  // ------------------------------------------------------------------ motion (M34)
  var motionMql = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  function uiMotionOn() { return S.settings.uiMotion !== false; }
  function motionAllowed() { return uiMotionOn() && !(motionMql && motionMql.matches); }

  function applyMotion() {
    document.documentElement.classList.toggle("motion-off", !motionAllowed());
    var btn = $("btnMotion");
    if (btn) {
      var on = uiMotionOn();
      var label = on ? "暂停动画" : "播放动画";
      btn.textContent = label;
      btn.setAttribute("aria-label", label);
      btn.title = on
        ? "暂停装饰动效（桌面歌词动画与面板动画；音乐播放不受影响）"
        : "恢复装饰动效（系统「减弱动态效果」开着时仍然保持静止）";
    }
    if (!motionAllowed() && ui.rafId) {
      cancelAnimationFrame(ui.rafId);
      ui.rafId = 0;
      if (!ui.musicDragging && PW.paintPosition && PW.interpPos) PW.paintPosition(PW.interpPos());
    } else if (motionAllowed()) {
      if (PW.ensureProgressLoop) PW.ensureProgressLoop();
    }
    if (PW.syncFrameBgVideo) PW.syncFrameBgVideo();
  }

  // ------------------------------------------------------------------ mood accent (M35/M38)
  var ACCENT_INK1 = { r: 20, g: 24, b: 29 };
  var ACCENT_DARK = { r: 13, g: 16, b: 20 };
  var ACCENT_LIGHT = { r: 240, g: 244, b: 247 };

  function parseHexColor(hex) {
    var m = /^#([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return null;
    var n = parseInt(m[1], 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  function luminanceOf(rgb) {
    var chan = function (v) {
      var s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * chan(rgb.r) + 0.7152 * chan(rgb.g) + 0.0722 * chan(rgb.b);
  }

  function contrastOf(a, b) {
    var la = luminanceOf(a);
    var lb = luminanceOf(b);
    var hi = Math.max(la, lb);
    var lo = Math.min(la, lb);
    return (hi + 0.05) / (lo + 0.05);
  }

  function mixWhiteApprox(rgb, pct) {
    var t = pct / 100;
    return {
      r: Math.round(rgb.r + (255 - rgb.r) * t),
      g: Math.round(rgb.g + (255 - rgb.g) * t),
      b: Math.round(rgb.b + (255 - rgb.b) * t)
    };
  }

  function clamp01(v) {
    return v < 0 ? 0 : (v > 1 ? 1 : v);
  }

  function rgbToHsl(rgb) {
    var r = rgb.r / 255;
    var g = rgb.g / 255;
    var b = rgb.b / 255;
    var max = Math.max(r, g, b);
    var min = Math.min(r, g, b);
    var l = (max + min) / 2;
    var d = max - min;
    var h = 0;
    var s = 0;
    if (d > 1e-6) {
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
    }
    return { h: (h % 360 + 360) % 360, s: s, l: l };
  }

  function hue2rgb(p, q, t) {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  }

  function hslToRgb(h, s, l) {
    var hn = ((h % 360) + 360) % 360 / 360;
    var sn = clamp01(s);
    var ln = clamp01(l);
    if (sn <= 1e-6) {
      var v = Math.round(ln * 255);
      return { r: v, g: v, b: v };
    }
    var q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
    var p = 2 * ln - q;
    return {
      r: Math.round(hue2rgb(p, q, hn + 1 / 3) * 255),
      g: Math.round(hue2rgb(p, q, hn) * 255),
      b: Math.round(hue2rgb(p, q, hn - 1 / 3) * 255)
    };
  }

  function hslToHex(h, s, l) {
    var c = hslToRgb(h, s, l);
    var hex = function (n) { return ("0" + Math.max(0, Math.min(255, n)).toString(16)).slice(-2); };
    return "#" + hex(c.r) + hex(c.g) + hex(c.b);
  }

  function fitNeonHex(h, s, baseL, inkRgb) {
    var l = clamp01(baseL);
    for (var step = 0; step < 12; step++) {
      var cand = hslToRgb(h, s, l);
      if (contrastOf(cand, inkRgb) >= 4.5 || l >= 0.88) {
        return hslToHex(h, s, l);
      }
      l = Math.min(0.88, l + 0.04);
    }
    return hslToHex(h, s, l);
  }

  var STYLE_MOOD_PALETTES = {
    "燃": { hex: "#ff7a1a", arousal: 0.80 },
    "躁": { hex: "#ff3a6a", arousal: 0.86 },
    "甜": { hex: "#f5a8c0", arousal: 0.58 },
    "怅": { hex: "#8a9ab0", arousal: 0.42 },
    "悲": { hex: "#6fa8b8", arousal: 0.30 },
    "静": { hex: "#a8b0b8", arousal: 0.28 }
  };

  function styleMoodFallback(entry) {
    var style = entry && entry.style ? String(entry.style).trim() : "";
    if (!style) return null;
    var lead = style.split(/[·\/\s(（]/)[0];
    if (!lead) return null;
    for (var k in STYLE_MOOD_PALETTES) {
      if (Object.prototype.hasOwnProperty.call(STYLE_MOOD_PALETTES, k) && lead.indexOf(k) >= 0) {
        return STYLE_MOOD_PALETTES[k];
      }
    }
    return null;
  }

  function accentEntry() {
    var library = PW.lyricLibrary();
    return PW.lyricEntry(library.currentId) || PW.aiEntryNow();
  }

  function analyzeSamplePixels(data) {
    var px = data ? Math.floor(data.length / 4) : 0;
    if (px <= 0) return { lum: 0.25, hex: "" };
    var lumSum = 0;
    var bins = [];
    for (var b = 0; b < 12; b++) bins.push({ w: 0, r: 0, g: 0, b: 0 });
    for (var i = 0; i < px * 4; i += 4) {
      var r = data[i], g = data[i + 1], bch = data[i + 2];
      lumSum += (0.2126 * r + 0.7152 * g + 0.0722 * bch) / 255;
      var hsl = rgbToHsl({ r: r, g: g, b: bch });
      if (hsl.l < 0.08 || hsl.l > 0.94 || hsl.s < 0.14) continue;
      var w = hsl.s * hsl.s * (0.35 + 0.65 * Math.max(0, 1 - Math.abs(hsl.l - 0.5) * 1.6));
      var idx = Math.floor(hsl.h / 30) % 12;
      bins[idx].w += w;
      bins[idx].r += r * w;
      bins[idx].g += g * w;
      bins[idx].b += bch * w;
    }
    var best = null;
    for (var k = 0; k < 12; k++) {
      if (!best || bins[k].w > best.w) best = bins[k];
    }
    var hex = "";
    if (best && best.w >= 0.8) {
      var toHex = function (n) {
        return ("0" + Math.max(0, Math.min(255, Math.round(n))).toString(16)).slice(-2);
      };
      hex = "#" + toHex(best.r / best.w) + toHex(best.g / best.w) + toHex(best.b / best.w);
    }
    return { lum: lumSum / px, hex: hex };
  }

  function sampleWallpaperThumb(url) {
    if (!url || ui.wallSampleCache[url] || ui.wallSamplingUrl === url || typeof Image !== "function") return;
    ui.wallSamplingUrl = url;
    try {
      var img = new Image();
      img.onload = function () {
        ui.wallSamplingUrl = "";
        try {
          var canvas = document.createElement("canvas");
          if (!canvas || !canvas.getContext) return;
          canvas.width = 16;
          canvas.height = 16;
          var ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, 16, 16);
          ui.wallSampleCache[url] = analyzeSamplePixels(ctx.getImageData(0, 0, 16, 16).data);
          applyMoodAccent();
          if (document.documentElement.classList.contains("win-transparent")) applyPanelTextShadow();
        } catch (e) { }
      };
      img.onerror = function () { ui.wallSamplingUrl = ""; };
      img.src = url;
    } catch (e) { ui.wallSamplingUrl = ""; }
  }

  function applyMoodAccent() {
    var root = document.documentElement;
    var entry = accentEntry();
    var songRaw = (entry && entry.mood && entry.mood.palette && entry.mood.palette[1])
      ? String(entry.mood.palette[1]).trim().toLowerCase() : "";
    var songRgb = parseHexColor(songRaw);
    var songSource = songRgb ? "mood" : "";
    var songArousal = (entry && entry.mood && isFinite(Number(entry.mood.arousal)))
      ? clamp01(Number(entry.mood.arousal)) : 0.55;
    if (!songRgb) {
      var styleFb = styleMoodFallback(entry);
      if (styleFb) {
        songRaw = styleFb.hex;
        songRgb = parseHexColor(songRaw);
        if (songRgb) {
          songSource = "mood-style";
          songArousal = styleFb.arousal;
        }
      }
    }
    var musicPlaying = !!(S.music && S.music.playing);
    var preferSongMood = musicPlaying || ui.view === "lyrics" || ui.view === "player";
    var wallAccentOn = !S.settings || S.settings.uiWallAccent !== false;

    var source = "fallback";
    var raw = "";
    var rgb = null;
    var arousal = 0.45;

    if (preferSongMood && songRgb) {
      source = songSource;
      raw = songRaw;
      rgb = songRgb;
      arousal = songArousal;
    } else if (wallAccentOn) {
      var cur = itemById(S.current);
      var url = cur && cur.thumb ? String(cur.thumb) : "";
      if (url) {
        var sample = ui.wallSampleCache[url];
        if (sample) {
          if (sample.hex) {
            var wallRgb = parseHexColor(sample.hex);
            if (wallRgb) {
              source = "wallpaper";
              raw = sample.hex;
              rgb = wallRgb;
            }
          }
        } else {
          sampleWallpaperThumb(url);
        }
      }
    } else if (songRgb) {
      source = songSource;
      raw = songRaw;
      rgb = songRgb;
      arousal = songArousal;
    }

    if (!rgb) {
      root.style.removeProperty("--accent");
      root.style.removeProperty("--accent-raw");
      root.style.removeProperty("--accent-ink");
      root.style.removeProperty("--neon-a");
      root.style.removeProperty("--neon-b");
      root.style.removeProperty("--neon-c");
      if (source + "|" !== ui.lastAccentLog) {
        ui.lastAccentLog = source + "|";
        log("ui: accent source=" + source);
      }
      if (root.classList.contains("win-transparent")) applyPanelTextShadow();
      return;
    }
    var effectiveCss = raw;
    var effectiveRgb = rgb;
    if (contrastOf(rgb, ACCENT_INK1) < 4.5) {
      for (var pct = 10; pct <= 80; pct += 10) {
        var mixed = mixWhiteApprox(rgb, pct);
        effectiveRgb = mixed;
        effectiveCss = "color-mix(in oklab, " + raw + ", white " + pct + "%)";
        if (contrastOf(mixed, ACCENT_INK1) >= 4.5) break;
      }
    }
    var ink = contrastOf(effectiveRgb, ACCENT_DARK) >= contrastOf(effectiveRgb, ACCENT_LIGHT)
      ? "#0d1014" : "#f0f4f7";

    var hsl = rgbToHsl(rgb);
    var baseH = hsl.s < 0.08 ? 206 : hsl.h;
    var satA = Math.max(0.84, Math.min(0.98, Math.max(hsl.s, 0.84 + arousal * 0.14)));
    var satB = Math.max(0.80, Math.min(0.96, satA - 0.04));
    var baseL = Math.max(0.58, Math.min(0.68, hsl.l || 0.62));
    var hB = (baseH + 36) % 360;
    var hC = (baseH + 324) % 360;
    var neonA = fitNeonHex(baseH, satA, baseL, ACCENT_INK1);
    var neonB = fitNeonHex(hB, satB, Math.max(0.58, baseL - 0.02), ACCENT_INK1);
    var neonC = fitNeonHex(hC, satB, Math.min(0.70, baseL + 0.02), ACCENT_INK1);

    root.style.setProperty("--accent-raw", raw);
    root.style.setProperty("--accent", effectiveCss);
    root.style.setProperty("--accent-ink", ink);
    root.style.setProperty("--neon-a", neonA);
    root.style.setProperty("--neon-b", neonB);
    root.style.setProperty("--neon-c", neonC);
    var accentKey = source + "|" + raw + "|" + neonA;
    if (accentKey !== ui.lastAccentLog) {
      ui.lastAccentLog = accentKey;
      log("ui: accent source=" + source + " hex=" + raw + " neon=" + neonA);
    }
    if (root.classList.contains("win-transparent")) applyPanelTextShadow();
  }

  function updateAmbientBackdrop() {
    var wall = $("ambientWall");
    if (!wall) return;
    var pic = (ui.view === "music" || ui.view === "player" || ui.view === "lyrics") &&
      S.music && S.music.track && S.music.track.pic ? String(S.music.track.pic) : "";
    var cur = itemById(S.current);
    var url = pic || (cur && cur.thumb ? String(cur.thumb) : "");
    if (url) {
      wall.style.backgroundImage = 'url("' + url.replace(/"/g, '\\"') + '")';
      wall.classList.add("has-wall");
    } else {
      wall.style.backgroundImage = "none";
      wall.classList.remove("has-wall");
    }
  }

  function fallbackBgLum() {
    var entry = accentEntry();
    var p0 = entry && entry.mood && entry.mood.palette && entry.mood.palette[0];
    var rgb = parseHexColor(p0);
    if (rgb) return (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b) / 255;
    return 0.25;
  }

  function paintShadowLum(bgLum) {
    var root = document.documentElement;
    var brightBg = bgLum > 0.55;
    root.classList.toggle("win-bg-bright", brightBg);
    root.style.setProperty("--txt-shadow", brightBg
      ? "0 1px 6px rgba(0, 0, 0, 0.92), 0 0 14px rgba(0, 0, 0, 0.72)"
      : "0 1px 4px rgba(0, 0, 0, 0.78), 0 0 8px rgba(0, 0, 0, 0.48)");
    var inkVal = root.style.getPropertyValue("--accent-ink") || "#0d1014";
    var inkRgb = parseHexColor(inkVal);
    var inkLum = inkRgb ? (0.2126 * inkRgb.r + 0.7152 * inkRgb.g + 0.0722 * inkRgb.b) / 255 : 0.05;
    // 复用 shadow.js:53 按文字亮度切黑白影（亮字配深影，暗字配浅影）
    root.style.setProperty("--txt-shadow-ink", inkLum > 0.55
      ? "0 1px 3px rgba(0, 0, 0, 0.72)"
      : "0 1px 2px rgba(255, 255, 255, 0.35)");
  }

  function applyPanelTextShadow() {
    var root = document.documentElement;
    if (!root.classList.contains("win-transparent")) {
      root.classList.remove("win-bg-bright");
      root.style.removeProperty("--txt-shadow");
      root.style.removeProperty("--txt-shadow-ink");
      return;
    }
    var url = "";
    if (root.classList.contains("win-frame-has-bg") && ui.frameBgSampleUrl) {
      url = ui.frameBgSampleUrl;
    } else {
      var cur = itemById(S.current);
      url = cur && cur.thumb ? String(cur.thumb) : "";
    }
    if (!url) {
      paintShadowLum(fallbackBgLum());
      return;
    }
    var sample = ui.wallSampleCache[url];
    if (sample && typeof sample.lum === "number") {
      paintShadowLum(sample.lum);
      return;
    }
    paintShadowLum(fallbackBgLum());
    sampleWallpaperThumb(url);
  }

  function applyWindowTransparency() {
    var root = document.documentElement;
    var trans = !!(S.settings && S.settings.windowTransparent);
    var acrylic = trans ? String((S.settings && S.settings.windowAcrylic) || "off") : "off";
    var round = !!(S.settings && S.settings.windowRound);
    var inset = !!(S.settings && S.settings.windowInset);
    var layered = !!(S.settings && S.settings.windowLayered);
    var isFrame = trans && acrylic === "off";
    root.classList.toggle("win-transparent", trans);
    root.classList.toggle("win-acrylic", trans && acrylic !== "off");
    root.classList.toggle("win-frame", isFrame);
    root.classList.toggle("win-round", round);
    root.classList.toggle("win-inset", inset);
    root.classList.toggle("win-layered", layered);
    if (PW.updateFrameBackdrop) PW.updateFrameBackdrop();
    applyPanelTextShadow();
  }

  function reportMiniGeometry() {
    if (!host || ui.miniGeomLogged) return;
    ui.miniGeomLogged = true;
    var m = $("miniPlayer");
    if (!m) return;
    var r = m.getBoundingClientRect();
    var innerH = typeof window.innerHeight === "number" ? window.innerHeight : 0;
    var inView = !m.hidden && r.height >= 60 && r.bottom <= innerH + 1 && r.top >= 0;
    log("ui: mini rect t=" + Math.round(r.top) + " b=" + Math.round(r.bottom) +
      " w=" + Math.round(r.width) + " h=" + Math.round(r.height) +
      " innerH=" + innerH + " inView=" + inView);
  }

  // ------------------------------------------------------------------ helpers

  function $(id) { return document.getElementById(id); }

  function esc(text) {
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  /** 长路径中间省略（CSS 只会尾省略），完整值留在 title 里。 */
  function midEllipsis(text, max) {
    var value = String(text == null ? "" : text);
    if (value.length <= max) return value;
    var keep = Math.floor((max - 1) / 2);
    return value.slice(0, max - 1 - keep) + "…" + value.slice(value.length - keep);
  }

  function itemById(id) {
    for (var i = 0; i < S.items.length; i++) if (S.items[i].id === id) return S.items[i];
    return null;
  }

  function selectedItem() {
    return itemById(ui.selectedId) || itemById(S.current);
  }

  function hue(text) {
    var h = 0;
    for (var i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 360;
    return h;
  }

  function placeholderStyle(text) {
    var h = hue(text || "penguin");
    return "--ph-h:" + h + ";background:radial-gradient(circle at 78% 24%,hsla(" + h + ",38%,42%,0.18),transparent 58%),linear-gradient(155deg,#171c22 0%,#0d1014 100%)";
  }

  function placeholderGlyph(kind) {
    if (kind === "video") {
      return '<polygon points="10,7 18,12 10,17" fill="none" stroke="currentColor" stroke-width="1.5"/>';
    }
    if (kind === "web") {
      return '<circle cx="12" cy="12" r="6" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
        '<path d="M6.5 12h11M12 6a8 8 0 010 12M12 6a8 8 0 000 12" fill="none" stroke="currentColor" stroke-width="1.2"/>';
    }
    return '<rect x="5.5" y="7" width="13" height="10" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
      '<path d="M7.5 15l3-3 2.5 2.5 2-2 1.5 2.5" fill="none" stroke="currentColor" stroke-width="1.3"/>';
  }

  function placeholder(text, kind) {
    return '<div class="placeholder ph-vec" style="' + placeholderStyle(text) + '">' +
      '<svg class="ph-bg" viewBox="0 0 160 90" preserveAspectRatio="none" aria-hidden="true">' +
        '<path d="M0 72Q40 52 80 68T160 60" fill="none" stroke="currentColor" stroke-opacity="0.16" stroke-width="1.2"/>' +
        '<path d="M0 82Q50 62 100 76T160 70" fill="none" stroke="currentColor" stroke-opacity="0.10" stroke-width="1"/>' +
        '<circle cx="126" cy="24" r="22" fill="none" stroke="currentColor" stroke-opacity="0.11" stroke-width="1"/>' +
        '<circle cx="126" cy="24" r="12" fill="none" stroke="currentColor" stroke-opacity="0.14" stroke-width="1"/>' +
      "</svg>" +
      '<svg class="ph-ic" viewBox="0 0 24 24" aria-hidden="true">' + placeholderGlyph(kind) + "</svg>" +
      "</div>";
  }

  function sizeLabel(mb) {
    if (!mb) return "—";
    if (mb < 1) return Math.max(1, Math.round(mb * 1024)) + " KB";
    return mb >= 1024 ? (mb / 1024).toFixed(2) + " GB" : mb.toFixed(1) + " MB";
  }

  function renderWindowState(maximized) {
    document.documentElement.classList.toggle("win-maximized", !!maximized);
    var button = $("winMax");
    if (!button) return;
    button.innerHTML = maximized
      ? '<svg viewBox="0 0 12 12"><rect x="2.4" y="4.2" width="5.4" height="5.4" rx="1"/><path d="M4.6 4.2V2.4h5v5H7.9"/></svg>'
      : '<svg viewBox="0 0 12 12"><rect x="2.4" y="2.4" width="7.2" height="7.2" rx="1.2"/></svg>';
    button.title = maximized ? "还原" : "最大化";
  }

  function resLabel(item) {
    var probe = PW.probeOf(item);
    var meta = item && ui.videoMeta[item.id];
    var w = (probe && probe.w) || item.w || (meta && meta.w);
    var h = (probe && probe.h) || item.h || (meta && meta.h);
    if (!w || !h) return "—";
    return w + " × " + h;
  }

  function kindsOf(items) {
    var map = { all: 0, video: 0, web: 0, image: 0 };
    items.forEach(function (item) { map.all++; map[item.kind] = (map[item.kind] || 0) + 1; });
    return map;
  }

  function visibleItems() {
    return S.items.filter(function (item) {
      if (ui.filter !== "all" && item.kind !== ui.filter) return false;
      if (ui.query && item.title.toLowerCase().indexOf(ui.query) < 0) return false;
      return true;
    });
  }

  function toast(text, level) {
    var el = $("toast");
    el.textContent = text;
    el.className = "toast show" + (level === "warn" ? " warn" : "");
    clearTimeout(ui.toastTimer);
    ui.toastTimer = setTimeout(function () { el.className = "toast"; }, 3200);
  }

  // ------------------------------------------------------------------ header

  // 页头只留标题：那几行说明占地方、也不解决任何操作问题，讲清楚它们在 docs/使用说明.md 里。
  var VIEW_META = {
    library: ["库", ""],
    playlist: ["播放列表", ""],
    music: ["音乐", ""],
    video: ["影视", ""],
    reader: ["阅读", ""],
    lyrics: ["动画库", ""],
    player: ["正在播放", ""],
    desktop: ["桌面美化与整理", ""],
    ai: ["AI 工作台", ""],
    settings: ["设置", ""]
  };

  function wallpaperSubTabsHtml(active) {
    var listCnt = (S.playlist && Array.isArray(S.playlist.ids)) ? S.playlist.ids.length : 0;
    return '<div class="sub-tabs" role="tablist" aria-label="壁纸分区">' +
      '<button class="sub-tab' + (active === "library" ? " active" : "") + '" data-view="library">壁纸库 <span class="sub-cnt">' + S.items.length + "</span></button>" +
      '<button class="sub-tab' + (active === "playlist" ? " active" : "") + '" data-view="playlist">播放列表 <span class="sub-cnt">' + listCnt + "</span></button>" +
      "</div>";
  }

  function musicSubTabsHtml(active) {
    var entryCnt = PW.lyricEntries ? PW.lyricEntries().length : 0;
    return '<div class="sub-tabs" role="tablist" aria-label="音乐分区">' +
      '<button class="sub-tab' + (active === "music" ? " active" : "") + '" data-view="music">音乐库</button>' +
      '<button class="sub-tab' + (active === "player" ? " active" : "") + '" data-view="player">正在播放</button>' +
      '<button class="sub-tab' + (active === "lyrics" ? " active" : "") + '" data-view="lyrics">歌词动画库 <span class="sub-cnt">' + entryCnt + "</span></button>" +
      "</div>";
  }

  function renderHeader() {
    var view = ui.view;
    var meta = VIEW_META[view] || VIEW_META.library;
    $("viewTitle").textContent = meta[0];
    // 没有副标题就不占那一行（空 <p> 仍会撑出行高）。
    var sub = $("viewSub");
    sub.textContent = meta[1] || "";
    sub.style.display = meta[1] ? "" : "none";
    var searchBox = document.querySelector(".search");
    if (searchBox) searchBox.style.display = (view === "library" || view === "lyrics") ? "" : "none";
    // 同一个搜索框两个视图共用，提示语得跟着换，不然动画库页写着「搜索壁纸」。
    var searchInput = $("search");
    if (searchInput) searchInput.placeholder = view === "lyrics" ? "搜索动画（文件名/歌名/绑定）…" : "搜索壁纸…";
    // 只在「库」与「播放列表」显示右栏壁纸预览；其余视图全宽展示。
    var app = $("app");
    if (app) app.classList.toggle("no-side", view !== "library" && view !== "playlist");

    // #btnPause 仅在壁纸「库」页可见，避免在音乐/播放列表/桌面/AI/设置误关桌面渲染或混淆播放键。
    var btnPause = $("btnPause");
    var btnNext = $("btnNext");
    if (btnPause) btnPause.hidden = (view !== "library");
    if (btnNext) btnNext.hidden = (view !== "library" && view !== "playlist");

    var icon = $("pauseIcon");
    if (icon) icon.innerHTML = S.paused ? '<path d="M8 5l11 7-11 7z"/>' : '<path d="M9 5v14M15 5v14"/>';
    if (btnPause) {
      var stopMusic = !!(S.settings && S.settings.pauseStopsMusic);
      btnPause.title = S.paused
        ? (stopMusic ? "继续壁纸渲染（并恢复音乐）" : "继续壁纸渲染")
        : (stopMusic ? "暂停壁纸渲染（同时暂停音乐）" : "暂停壁纸渲染（不影响音乐）");
      btnPause.classList.toggle("primary", S.paused);
    }
  }

  var DEFAULT_NAV_ORDER = ["library", "music", "video", "reader", "desktop", "ai"];

  function normalizedNavOrder() {
    var raw = (S.settings && Array.isArray(S.settings.navOrder)) ? S.settings.navOrder : DEFAULT_NAV_ORDER;
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var id = String(raw[i] || "");
      if (DEFAULT_NAV_ORDER.indexOf(id) >= 0 && out.indexOf(id) < 0) out.push(id);
    }
    for (var j = 0; j < DEFAULT_NAV_ORDER.length; j++) {
      if (out.indexOf(DEFAULT_NAV_ORDER[j]) < 0) out.push(DEFAULT_NAV_ORDER[j]);
    }
    return out;
  }

  function normalizedNavHidden() {
    var raw = (S.settings && Array.isArray(S.settings.navHidden)) ? S.settings.navHidden : [];
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var id = String(raw[i] || "");
      if (DEFAULT_NAV_ORDER.indexOf(id) >= 0 && out.indexOf(id) < 0) out.push(id);
    }
    while (out.length >= DEFAULT_NAV_ORDER.length) out.pop();
    return out;
  }

  function renderRail() {
    var order = normalizedNavOrder();
    var hidden = normalizedNavHidden();
    var navView = (ui.view === "playlist") ? "library"
      : (ui.view === "player" || ui.view === "lyrics") ? "music"
      : ui.view;
    if (navView !== "settings" && hidden.indexOf(navView) >= 0) {
      for (var k = 0; k < order.length; k++) {
        if (hidden.indexOf(order[k]) < 0) { ui.view = order[k]; navView = order[k]; break; }
      }
    }
    document.querySelectorAll(".nav").forEach(function (button) {
      var viewId = button.dataset.view || "";
      var ordIdx = order.indexOf(viewId);
      button.style.order = String(ordIdx >= 0 ? ordIdx : 99);
      button.hidden = hidden.indexOf(viewId) >= 0;
      button.classList.toggle("active", viewId === navView);
    });
    var setBtn = document.querySelector(".rail-settings");
    if (setBtn) setBtn.classList.toggle("active", ui.view === "settings");

    var dot = $("statusDot");
    var text = $("statusText");
    var status = S.status || {};
    if (status.attached) {
      dot.className = "dot on";
      text.textContent = S.paused ? "已暂停" : "桌面运行中";
    } else {
      dot.className = "dot warn";
      text.textContent = "未挂载";
    }
    $("railStatus").title = status.attached
      ? "已挂到桌面 · " + (status.surfaces || 0) + " 块屏幕 · " + (status.render || "")
      : (status.error || "还没有挂到桌面");
  }

  function switchHtml(id, checked, asSwitch, extraAttrs) {
    return '<label class="switch"><input type="checkbox" id="' + id + '"' +
      (asSwitch ? ' role="switch"' : "") +
      (extraAttrs ? " " + extraAttrs : "") +
      (checked ? " checked" : "") + "><span></span></label>";
  }


  function moreHtml(text) {
    return '<details class="more"><summary title="更多说明">?</summary><p>' + text + "</p></details>";
  }
  /** 分区头：一行标题 + 一句说明 + 想深究才点开的「?」。 */
  function sectionHead(title, sub, more) {
    return '<div class="section-head"><h3>' + title + "</h3>" +
      (sub ? '<span class="section-sub">' + sub + "</span>" : "") +
      (more ? moreHtml(more) : "") +
      "</div>";
  }

  PW.$ = $;
  PW.ACCENT_DARK = ACCENT_DARK;
  PW.ACCENT_INK1 = ACCENT_INK1;
  PW.ACCENT_LIGHT = ACCENT_LIGHT;
  PW.S = S;
  PW.VIEW_META = VIEW_META;
  PW.accentEntry = accentEntry; PW.analyzeSamplePixels = analyzeSamplePixels; PW.applyMoodAccent = applyMoodAccent;
  PW.applyMotion = applyMotion; PW.applyPanelTextShadow = applyPanelTextShadow; PW.applyWindowTransparency = applyWindowTransparency;
  PW.clamp01 = clamp01; PW.contrastOf = contrastOf; PW.esc = esc; PW.fallbackBgLum = fallbackBgLum;
  PW.fitNeonHex = fitNeonHex; PW.host = host; PW.hslToHex = hslToHex; PW.hslToRgb = hslToRgb;
  PW.hue = hue; PW.hue2rgb = hue2rgb; PW.itemById = itemById; PW.kindsOf = kindsOf;
  PW.log = log; PW.luminanceOf = luminanceOf; PW.midEllipsis = midEllipsis; PW.mixWhiteApprox = mixWhiteApprox;
  PW.mock = mock; PW.moreHtml = moreHtml; PW.motionAllowed = motionAllowed; PW.motionMql = motionMql;
  PW.musicSubTabsHtml = musicSubTabsHtml; PW.normalizedNavHidden = normalizedNavHidden; PW.normalizedNavOrder = normalizedNavOrder;
  PW.paintShadowLum = paintShadowLum; PW.parseHexColor = parseHexColor; PW.placeholder = placeholder;
  PW.placeholderGlyph = placeholderGlyph; PW.placeholderStyle = placeholderStyle; PW.renderHeader = renderHeader;
  PW.renderRail = renderRail; PW.renderWindowState = renderWindowState; PW.reportMiniGeometry = reportMiniGeometry;
  PW.resLabel = resLabel; PW.rgbToHsl = rgbToHsl; PW.sampleWallpaperThumb = sampleWallpaperThumb;
  PW.sectionHead = sectionHead; PW.selectedItem = selectedItem; PW.send = send;
  PW.sizeLabel = sizeLabel; PW.switchHtml = switchHtml; PW.toast = toast;
  PW.uiMotionOn = uiMotionOn; PW.updateAmbientBackdrop = updateAmbientBackdrop; PW.visibleItems = visibleItems;
  PW.wallpaperSubTabsHtml = wallpaperSubTabsHtml;
})();
