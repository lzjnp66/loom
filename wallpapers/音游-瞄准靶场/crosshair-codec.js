/* 音游 · 瞄准靶场：Valorant 原版准星代码 / CS2 Base57 分享码 / cl_crosshair* 指令编解码与 2D 绘制器。
 * UMD 导出：浏览器挂载 window.CrosshairCodec，Node.js 可直接 require / import 测试。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.CrosshairCodec = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this), function () {
  "use strict";

  var CS_DICTIONARY = "ABCDEFGHJKLMNOPQRSTUVWXYZabcdefhijkmnopqrstuvwxyz23456789"; // 57 chars
  var CS_BASE = BigInt(CS_DICTIONARY.length);

  var VAL_COLORS = [
    "#FFFFFF", // 0 White
    "#00FF00", // 1 Green
    "#7FFF00", // 2 Yellow Green
    "#DFFF00", // 3 Green Yellow
    "#FFFF00", // 4 Yellow
    "#00FFFF", // 5 Cyan
    "#FF00FF", // 6 Pink
    "#FF0000"  // 7 Red
  ];

  var CS_COLORS = [
    "#FF3232", // 0 Red
    "#00FF00", // 1 Green
    "#FFFF00", // 2 Yellow
    "#3264FF", // 3 Blue
    "#00FFFF"  // 4 Cyan
  ];

  var PRESETS = [
    {
      id: "val-cyan",
      label: "瓦经典青十字",
      code: "0;P;c;5;h;0;0l;4;0o;2;0a;1;0f;0;1b;0"
    },
    {
      id: "val-dot",
      label: "瓦精准白点",
      code: "0;P;c;0;h;1;t;1;o;0.9;d;1;z;3;0b;0;1b;0"
    },
    {
      id: "cs-green",
      label: "CS2 绿十字",
      code: "cl_crosshaircolor 1; cl_crosshairsize 2.5; cl_crosshairthickness 0.8; cl_crosshairgap -2; cl_crosshair_drawoutline 1; cl_crosshair_outlinethickness 1; cl_crosshairdot 0; cl_crosshair_t 0; cl_crosshairalpha 255"
    },
    {
      id: "cs-tstyle",
      label: "CS2 经典 T 型",
      code: "cl_crosshaircolor 4; cl_crosshairsize 3; cl_crosshairthickness 1; cl_crosshairgap -1.5; cl_crosshair_drawoutline 1; cl_crosshair_outlinethickness 1; cl_crosshairdot 0; cl_crosshair_t 1; cl_crosshairalpha 240"
    }
  ];

  function clamp(v, min, max) {
    if (v < min) return min;
    if (v > max) return max;
    return v;
  }

  function toHex2(n) {
    var v = clamp(Math.round(Number(n) || 0), 0, 255);
    var s = v.toString(16).toUpperCase();
    return s.length < 2 ? ("0" + s) : s;
  }

  function rgbToHex(r, g, b) {
    return "#" + toHex2(r) + toHex2(g) + toHex2(b);
  }

  function hexToRgb(hex) {
    var s = String(hex || "").trim().replace(/^#/, "");
    if (s.length === 8) s = s.slice(0, 6);
    if (!/^[0-9a-fA-F]{6}$/.test(s)) return [0, 255, 255];
    return [
      parseInt(s.slice(0, 2), 16),
      parseInt(s.slice(2, 4), 16),
      parseInt(s.slice(4, 6), 16)
    ];
  }

  function normalizeHex(raw, fallback) {
    var s = String(raw || "").trim().replace(/^#/, "");
    if (s.length === 8 && /^[0-9a-fA-F]{8}$/.test(s)) s = s.slice(0, 6);
    if (/^[0-9a-fA-F]{6}$/.test(s)) return "#" + s.toUpperCase();
    return fallback || "#00FFFF";
  }

  function defaultSpec() {
    return {
      source: "valorant",
      colorHex: "#00FFFF",
      alpha: 1,
      outline: true,
      outlineThickness: 1,
      outlineAlpha: 0.5,
      dot: false,
      dotSize: 2,
      dotAlpha: 1,
      innerShow: true,
      innerLength: 6,
      innerVertLength: 6,
      innerThickness: 2,
      innerOffset: 3,
      innerAlpha: 0.8,
      outerShow: true,
      outerLength: 2,
      outerThickness: 2,
      outerOffset: 10,
      outerAlpha: 0.35,
      tStyle: false
    };
  }

  function parseBoolFlag(v, fallback) {
    if (typeof v === "undefined" || v === null || v === "") return fallback;
    return String(v).trim() !== "0";
  }

  function parseNum(v, fallback) {
    var n = parseFloat(v);
    return isFinite(n) ? n : fallback;
  }

  function parseValorantCode(raw) {
    var text = String(raw || "").trim();
    if (!text) return { ok: false, error: "准星代码为空", spec: defaultSpec() };
    var parts = text.split(";").map(function (s) { return s.trim(); });
    if (parts.length < 3 || parts[0] !== "0") {
      return { ok: false, error: "不是有效的 Valorant 准星代码", spec: defaultSpec() };
    }

    // 定位主准星段 P（跳过 s;1 等头部选项；遇 A / S 段结束主段解析）
    var pIdx = -1;
    for (var i = 1; i < parts.length; i++) {
      if (parts[i] === "P") {
        pIdx = i;
        break;
      }
    }
    if (pIdx < 0) {
      return { ok: false, error: "Valorant 代码缺少 P 主准星段", spec: defaultSpec() };
    }

    var map = {};
    for (var j = pIdx + 1; j < parts.length; j += 2) {
      var k = parts[j];
      if (!k) continue;
      if (k === "A" || k === "S" || k === "P") break;
      if (j + 1 < parts.length) {
        map[k] = parts[j + 1];
      }
    }

    var spec = defaultSpec();
    spec.source = "valorant";

    var cIdx = Math.round(parseNum(map.c, 0));
    if (cIdx === 8 && map.u) {
      spec.colorHex = normalizeHex(map.u, "#00FFFF");
    } else if (cIdx >= 0 && cIdx < VAL_COLORS.length) {
      spec.colorHex = VAL_COLORS[cIdx];
    }

    spec.outline = parseBoolFlag(map.h, true);
    spec.outlineThickness = clamp(parseNum(map.t, 1), 1, 6);
    spec.outlineAlpha = clamp(parseNum(map.o, 0.5), 0, 1);

    spec.dot = parseBoolFlag(map.d, false);
    spec.dotSize = clamp(parseNum(map.z, 2), 1, 6);
    spec.dotAlpha = clamp(parseNum(map.a, 1), 0, 1);

    spec.innerShow = parseBoolFlag(map["0b"], true);
    spec.innerLength = clamp(parseNum(map["0l"], 6), 0, 20);
    spec.innerVertLength = typeof map["0v"] !== "undefined"
      ? clamp(parseNum(map["0v"], spec.innerLength), 0, 20)
      : spec.innerLength;
    spec.innerThickness = clamp(parseNum(map["0t"], 2), 1, 10);
    spec.innerOffset = clamp(parseNum(map["0o"], 3), 0, 20);
    spec.innerAlpha = clamp(parseNum(map["0a"], 0.8), 0, 1);

    spec.outerShow = parseBoolFlag(map["1b"], true);
    spec.outerLength = clamp(parseNum(map["1l"], 2), 0, 10);
    spec.outerThickness = clamp(parseNum(map["1t"], 2), 1, 10);
    spec.outerOffset = clamp(parseNum(map["1o"], 10), 0, 40);
    spec.outerAlpha = clamp(parseNum(map["1a"], 0.35), 0, 1);
    spec.tStyle = false;

    return { ok: true, format: "valorant", error: "", spec: spec };
  }

  function decodeCsShareCodeBytes(code) {
    var text = String(code || "").trim();
    if (!/^CSGO(-[A-Za-z0-9]{5}){5}$/.test(text)) return null;
    var clean = text.replace(/^CSGO-/, "").replace(/-/g, "");
    if (clean.length !== 25) return null;

    var big = BigInt(0);
    for (var i = clean.length - 1; i >= 0; i--) {
      var ch = clean.charAt(i);
      var idx = CS_DICTIONARY.indexOf(ch);
      if (idx < 0) return null;
      big = big * CS_BASE + BigInt(idx);
    }

    var hex = big.toString(16);
    if (hex.length > 36) return null;
    while (hex.length < 36) hex = "0" + hex;

    var bytes = new Uint8Array(18);
    for (var b = 0; b < 18; b++) {
      bytes[b] = parseInt(hex.slice(b * 2, b * 2 + 2), 16);
    }
    return bytes;
  }

  function encodeCsShareCodeBytes(bytes) {
    var hex = "";
    for (var i = 0; i < 18; i++) {
      var h = (bytes[i] & 0xFF).toString(16);
      hex += h.length < 2 ? ("0" + h) : h;
    }
    var big = BigInt("0x" + hex);
    var chars = "";
    for (var c = 0; c < 25; c++) {
      var rem = Number(big % CS_BASE);
      chars += CS_DICTIONARY.charAt(rem);
      big = big / CS_BASE;
    }
    return "CSGO-"
      + chars.slice(0, 5) + "-"
      + chars.slice(5, 10) + "-"
      + chars.slice(10, 15) + "-"
      + chars.slice(15, 20) + "-"
      + chars.slice(20, 25);
  }

  function csGapToOffset(gap) {
    return Math.max(0, Number(gap) + 4);
  }

  function parseCsShareCode(raw) {
    var bytes = decodeCsShareCodeBytes(raw);
    if (!bytes) {
      return { ok: false, error: "CS2 分享码格式无效（应为 CSGO-xxxxx-...）", spec: defaultSpec() };
    }

    var sum = 0;
    for (var i = 1; i < 18; i++) sum = (sum + bytes[i]) & 0xFF;
    if (bytes[0] !== sum) {
      return { ok: false, error: "CS2 分享码校验和无效", spec: defaultSpec() };
    }

    var gapByte = bytes[2];
    var gap = (gapByte > 127 ? gapByte - 256 : gapByte) / 10;
    var outline = bytes[3] / 2;
    var r = bytes[4];
    var g = bytes[5];
    var b = bytes[6];
    var alpha = bytes[7];
    var colorIdx = bytes[10] & 7;
    var drawOutline = (bytes[10] & 8) !== 0;
    var thickness = (bytes[12] & 0x3F) / 10;
    var hasAlpha = (bytes[13] & 1) !== 0;
    var style = (bytes[13] >> 1) & 7;
    var dot = (bytes[13] & 0x10) !== 0;
    var tStyle = (bytes[13] & 0x80) !== 0;
    var size = (((bytes[15] & 0x1F) << 8) | bytes[14]) / 10;

    var colorHex = colorIdx === 5
      ? rgbToHex(r, g, b)
      : (CS_COLORS[colorIdx] || "#00FF00");
    var alpha01 = hasAlpha ? clamp(alpha / 255, 0, 1) : 1;

    var spec = defaultSpec();
    spec.source = "cs2-code";
    spec.colorHex = colorHex;
    spec.alpha = alpha01;
    spec.outline = drawOutline;
    spec.outlineThickness = clamp(Math.max(0.5, outline), 0.5, 4);
    spec.outlineAlpha = drawOutline ? 0.9 : 0;
    spec.dot = dot;
    spec.dotSize = clamp(Math.max(1.5, thickness * 2), 1, 6);
    spec.dotAlpha = alpha01;
    spec.innerShow = size > 0;
    spec.innerLength = clamp(Math.max(0, size * 2), 0, 24);
    spec.innerVertLength = spec.innerLength;
    spec.innerThickness = clamp(Math.max(1, thickness * 2), 1, 10);
    spec.innerOffset = clamp(csGapToOffset(gap), 0, 24);
    spec.innerAlpha = alpha01;
    spec.outerShow = false;
    spec.tStyle = tStyle;

    return {
      ok: true,
      format: "cs2-code",
      error: "",
      spec: spec,
      rawCs: {
        gap: gap,
        outline: outline,
        drawOutline: drawOutline,
        r: r,
        g: g,
        b: b,
        alpha: alpha,
        hasAlpha: hasAlpha,
        colorIdx: colorIdx,
        thickness: thickness,
        style: style,
        dot: dot,
        tStyle: tStyle,
        size: size
      }
    };
  }

  function encodeCsShareCode(params) {
    var p = params || {};
    var bytes = new Uint8Array(18);
    bytes[1] = 1;

    var gapSigned = clamp(Math.round((Number(p.gap) || 0) * 10), -128, 127);
    bytes[2] = gapSigned < 0 ? (gapSigned + 256) : gapSigned;
    bytes[3] = clamp(Math.round((p.outline != null ? Number(p.outline) : 1) * 2), 0, 6);
    bytes[4] = clamp(Math.round(p.r != null ? Number(p.r) : 0), 0, 255);
    bytes[5] = clamp(Math.round(p.g != null ? Number(p.g) : 255), 0, 255);
    bytes[6] = clamp(Math.round(p.b != null ? Number(p.b) : 0), 0, 255);
    bytes[7] = clamp(Math.round(p.alpha != null ? Number(p.alpha) : 255), 0, 255);
    bytes[8] = clamp(Math.round(p.splitDistance != null ? Number(p.splitDistance) : 7), 0, 127);
    bytes[9] = 0;

    var colorIdx = clamp(Math.round(p.colorIdx != null ? Number(p.colorIdx) : 1), 0, 5);
    var drawOutline = p.drawOutline ? 8 : 0;
    bytes[10] = (colorIdx & 7) | drawOutline;
    bytes[11] = 0;

    var thicknessTenths = clamp(Math.round((p.thickness != null ? Number(p.thickness) : 1) * 10), 0, 63);
    bytes[12] = thicknessTenths & 0x3F;

    var hasAlpha = p.hasAlpha === false ? 0 : 1;
    var style = clamp(Math.round(p.style != null ? Number(p.style) : 4), 0, 7);
    var dot = p.dot ? 0x10 : 0;
    var tStyle = p.tStyle ? 0x80 : 0;
    bytes[13] = hasAlpha | ((style & 7) << 1) | dot | tStyle;

    var sizeTenths = clamp(Math.round((p.size != null ? Number(p.size) : 2.5) * 10), 0, 8191);
    bytes[14] = sizeTenths & 0xFF;
    bytes[15] = (sizeTenths >> 8) & 0x1F;
    bytes[16] = 0;
    bytes[17] = 0;

    var sum = 0;
    for (var i = 1; i < 18; i++) sum = (sum + bytes[i]) & 0xFF;
    bytes[0] = sum;

    return encodeCsShareCodeBytes(bytes);
  }

  function parseCsConvars(raw) {
    var text = String(raw || "").trim();
    if (!/cl_crosshair/i.test(text)) {
      return { ok: false, error: "未检测到 cl_crosshair* 指令", spec: defaultSpec() };
    }
    var kv = {};
    var re = /(cl_crosshair[a-z0-9_]*)\s+"?(-?\d+(?:\.\d+)?)"?/gi;
    var m;
    while ((m = re.exec(text)) !== null) {
      kv[m[1].toLowerCase()] = parseFloat(m[2]);
    }

    var spec = defaultSpec();
    spec.source = "cs2-convar";
    var colorIdx = typeof kv.cl_crosshaircolor === "number" ? Math.round(kv.cl_crosshaircolor) : 1;
    if (colorIdx === 5) {
      spec.colorHex = rgbToHex(
        kv.cl_crosshaircolor_r != null ? kv.cl_crosshaircolor_r : 0,
        kv.cl_crosshaircolor_g != null ? kv.cl_crosshaircolor_g : 255,
        kv.cl_crosshaircolor_b != null ? kv.cl_crosshaircolor_b : 0
      );
    } else if (colorIdx >= 0 && colorIdx < CS_COLORS.length) {
      spec.colorHex = CS_COLORS[colorIdx];
    }

    var alpha = kv.cl_crosshairalpha != null ? clamp(kv.cl_crosshairalpha / 255, 0, 1) : 1;
    var size = kv.cl_crosshairsize != null ? kv.cl_crosshairsize : 2.5;
    var gap = kv.cl_crosshairgap != null ? kv.cl_crosshairgap : -1;
    var thickness = kv.cl_crosshairthickness != null ? kv.cl_crosshairthickness : 1;
    var outline = kv.cl_crosshair_drawoutline != null ? kv.cl_crosshair_drawoutline !== 0 : true;
    var outlineThick = kv.cl_crosshair_outlinethickness != null ? kv.cl_crosshair_outlinethickness : 1;
    var dot = kv.cl_crosshairdot != null ? kv.cl_crosshairdot !== 0 : false;
    var tStyle = kv.cl_crosshair_t != null ? kv.cl_crosshair_t !== 0 : false;

    spec.alpha = alpha;
    spec.outline = outline;
    spec.outlineThickness = clamp(Math.max(0.5, outlineThick), 0.5, 4);
    spec.outlineAlpha = outline ? 0.9 : 0;
    spec.dot = dot;
    spec.dotSize = clamp(Math.max(1.5, thickness * 2), 1, 6);
    spec.dotAlpha = alpha;
    spec.innerShow = size > 0;
    spec.innerLength = clamp(Math.max(0, size * 2), 0, 24);
    spec.innerVertLength = spec.innerLength;
    spec.innerThickness = clamp(Math.max(1, thickness * 2), 1, 10);
    spec.innerOffset = clamp(csGapToOffset(gap), 0, 24);
    spec.innerAlpha = alpha;
    spec.outerShow = false;
    spec.tStyle = tStyle;

    return { ok: true, format: "cs2-convar", error: "", spec: spec };
  }

  function parseCrosshairCode(raw) {
    var text = String(raw || "").trim();
    if (!text) return { ok: false, error: "请输入准星代码", spec: defaultSpec() };
    if (/^CSGO-/i.test(text)) return parseCsShareCode(text);
    if (/cl_crosshair/i.test(text)) return parseCsConvars(text);
    if (text.indexOf("0;") === 0) return parseValorantCode(text);
    return { ok: false, error: "未识别的格式（支持 Valorant 0;P;...、CSGO-... 或 cl_crosshair*）", spec: defaultSpec() };
  }

  function findValColorIndex(hex) {
    var norm = normalizeHex(hex, "#00FFFF");
    for (var i = 0; i < VAL_COLORS.length; i++) {
      if (VAL_COLORS[i] === norm) return i;
    }
    return 8;
  }

  function encodeValorantCode(spec) {
    var s = spec || defaultSpec();
    var out = ["0", "P"];
    var cIdx = findValColorIndex(s.colorHex);
    out.push("c", String(cIdx));
    if (cIdx === 8) {
      out.push("u", normalizeHex(s.colorHex, "#00FFFF").slice(1) + "FF");
    }
    out.push("h", s.outline ? "1" : "0");
    out.push("t", String(Math.round(clamp(s.outlineThickness, 1, 6))));
    out.push("o", String(Number(clamp(s.outlineAlpha, 0, 1).toFixed(3))));
    out.push("d", s.dot ? "1" : "0");
    out.push("z", String(Math.round(clamp(s.dotSize, 1, 6))));
    out.push("a", String(Number(clamp(s.dotAlpha, 0, 1).toFixed(3))));
    out.push("0b", s.innerShow ? "1" : "0");
    out.push("0l", String(Math.round(clamp(s.innerLength, 0, 20))));
    if (typeof s.innerVertLength === "number" && Math.round(s.innerVertLength) !== Math.round(s.innerLength)) {
      out.push("0v", String(Math.round(clamp(s.innerVertLength, 0, 20))));
    }
    out.push("0t", String(Math.round(clamp(s.innerThickness, 1, 10))));
    out.push("0o", String(Math.round(clamp(s.innerOffset, 0, 20))));
    out.push("0a", String(Number(clamp(s.innerAlpha, 0, 1).toFixed(3))));
    out.push("1b", s.outerShow ? "1" : "0");
    if (s.outerShow) {
      out.push("1l", String(Math.round(clamp(s.outerLength, 0, 10))));
      out.push("1t", String(Math.round(clamp(s.outerThickness, 1, 10))));
      out.push("1o", String(Math.round(clamp(s.outerOffset, 0, 40))));
      out.push("1a", String(Number(clamp(s.outerAlpha, 0, 1).toFixed(3))));
    }
    return out.join(";");
  }

  function rgbaStr(hex, alpha) {
    var rgb = hexToRgb(hex);
    return "rgba(" + rgb[0] + "," + rgb[1] + "," + rgb[2] + "," + clamp(alpha, 0, 1).toFixed(3) + ")";
  }

  function drawArmRect(ctx, x, y, w, h, fill, outline, outlineT, outlineA) {
    if (w <= 0 || h <= 0) return;
    if (outline && outlineA > 0.01 && outlineT > 0) {
      ctx.fillStyle = "rgba(0,0,0," + clamp(outlineA, 0, 1).toFixed(3) + ")";
      ctx.fillRect(x - outlineT, y - outlineT, w + outlineT * 2, h + outlineT * 2);
    }
    ctx.fillStyle = fill;
    ctx.fillRect(x, y, w, h);
  }

  function drawCrosshair(ctx, cx, cy, spec, hitFlash) {
    var s = spec || defaultSpec();
    var c = Math.round(cx);
    var m = Math.round(cy);
    var ot = s.outline ? Math.max(1, s.outlineThickness) : 0;
    var oa = s.outline ? s.outlineAlpha : 0;
    var baseAlpha = s.alpha != null ? s.alpha : 1;

    ctx.save();

    if (s.outerShow && s.outerLength > 0 && s.outerAlpha > 0.01) {
      var oFill = rgbaStr(s.colorHex, s.outerAlpha * baseAlpha);
      var ol = s.outerLength;
      var oh = s.outerThickness;
      var oo = s.outerOffset;
      var oHalf = Math.round(oh * 0.5);
      // Left, Right
      drawArmRect(ctx, c - oo - ol, m - oHalf, ol, oh, oFill, s.outline, ot, oa);
      drawArmRect(ctx, c + oo, m - oHalf, ol, oh, oFill, s.outline, ot, oa);
      // Top (unless T-style), Bottom
      if (!s.tStyle) {
        drawArmRect(ctx, c - oHalf, m - oo - ol, oh, ol, oFill, s.outline, ot, oa);
      }
      drawArmRect(ctx, c - oHalf, m + oo, oh, ol, oFill, s.outline, ot, oa);
    }

    if (s.innerShow && s.innerAlpha > 0.01) {
      var iFill = rgbaStr(s.colorHex, s.innerAlpha * baseAlpha);
      var il = s.innerLength;
      var ivl = typeof s.innerVertLength === "number" ? s.innerVertLength : il;
      var ih = s.innerThickness;
      var io = s.innerOffset;
      var iHalf = Math.round(ih * 0.5);
      if (il > 0) {
        drawArmRect(ctx, c - io - il, m - iHalf, il, ih, iFill, s.outline, ot, oa);
        drawArmRect(ctx, c + io, m - iHalf, il, ih, iFill, s.outline, ot, oa);
      }
      if (ivl > 0) {
        if (!s.tStyle) {
          drawArmRect(ctx, c - iHalf, m - io - ivl, ih, ivl, iFill, s.outline, ot, oa);
        }
        drawArmRect(ctx, c - iHalf, m + io, ih, ivl, iFill, s.outline, ot, oa);
      }
    }

    if (s.dot && s.dotSize > 0 && s.dotAlpha > 0.01) {
      var dFill = rgbaStr(s.colorHex, s.dotAlpha * baseAlpha);
      var ds = s.dotSize;
      var dHalf = Math.round(ds * 0.5);
      drawArmRect(ctx, c - dHalf, m - dHalf, ds, ds, dFill, s.outline, ot, oa);
    }

    // 极轻命中斜向星标闪光（不挡视野、零晃动）
    if (hitFlash && hitFlash > 0.02) {
      ctx.strokeStyle = "rgba(255,255,255," + Math.min(0.95, hitFlash).toFixed(3) + ")";
      ctx.lineWidth = 1.6;
      var d0 = 7;
      var d1 = 13 + (1 - hitFlash) * 4;
      ctx.beginPath();
      ctx.moveTo(c - d0, m - d0); ctx.lineTo(c - d1, m - d1);
      ctx.moveTo(c + d0, m - d0); ctx.lineTo(c + d1, m - d1);
      ctx.moveTo(c - d0, m + d0); ctx.lineTo(c - d1, m + d1);
      ctx.moveTo(c + d0, m + d0); ctx.lineTo(c + d1, m + d1);
      ctx.stroke();
    }

    ctx.restore();
  }

  return {
    CS_DICTIONARY: CS_DICTIONARY,
    VAL_COLORS: VAL_COLORS,
    CS_COLORS: CS_COLORS,
    PRESETS: PRESETS,
    defaultSpec: defaultSpec,
    parseValorantCode: parseValorantCode,
    parseCsShareCode: parseCsShareCode,
    encodeCsShareCode: encodeCsShareCode,
    parseCsConvars: parseCsConvars,
    parseCrosshairCode: parseCrosshairCode,
    encodeValorantCode: encodeValorantCode,
    drawCrosshair: drawCrosshair
  };
});
