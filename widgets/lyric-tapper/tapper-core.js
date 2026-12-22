/* Loom · 逐字歌词打歌台纯逻辑核心（UMD：浏览器挂载 window.TapperCore，Node 单测可直接 require） */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.TapperCore = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  var SCHEMA = 'lyra.lyric.v1';
  var MIN_SPAN = 0.02;
  var HOLD_THRESHOLD_MS = 80;
  var MAX_UNDO = 60;
  var DEFAULT_LATENCY_MS = -60;
  var MIN_LATENCY_MS = -250;
  var MAX_LATENCY_MS = 150;

  function round3(n) {
    var v = Number(n);
    if (!isFinite(v) || v < 0) return 0;
    return Math.round(v * 1000) / 1000;
  }

  function clampLatencyMs(ms) {
    var v = Math.round(Number(ms));
    if (!isFinite(v)) return DEFAULT_LATENCY_MS;
    if (v < MIN_LATENCY_MS) return MIN_LATENCY_MS;
    if (v > MAX_LATENCY_MS) return MAX_LATENCY_MS;
    return v;
  }

  function cloneState(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  /**
   * 中英日韩混排分词器（与 core/lyric.mjs tokenizeLyricText 保持一致）。
   * 严格不变式：tokens.join('') === String(text ?? '')。
   */
  function tokenizeLine(text) {
    var str = String(text == null ? '' : text);
    if (!str) return [];

    var isCjk = function (ch) { return /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]/.test(ch); };
    var isWordChar = function (ch) { return /[A-Za-z0-9]/.test(ch); };
    var isJoiner = function (ch) { return ch === "'" || ch === '\u2019' || ch === '-'; };
    var isSpace = function (ch) { return ch === ' ' || ch === '\t'; };
    var isOpenPunct = function (ch) { return '([{（【《「『“‘'.indexOf(ch) >= 0; };
    var isClosePunct = function (ch) { return ',.!?;:~…，。！？、；：）】》」』”’)]}'.indexOf(ch) >= 0; };

    var tokens = [];
    var pendingPrefix = '';
    var i = 0;

    while (i < str.length) {
      var ch = str[i];

      if (isSpace(ch)) {
        var sp = '';
        while (i < str.length && isSpace(str[i])) { sp += str[i]; i++; }
        if (tokens.length > 0 && !pendingPrefix) tokens[tokens.length - 1] += sp;
        else pendingPrefix += sp;
        continue;
      }

      if (isOpenPunct(ch)) {
        pendingPrefix += ch;
        i++;
        continue;
      }

      if (isClosePunct(ch)) {
        var punct = '';
        while (i < str.length && (isClosePunct(str[i]) || isSpace(str[i]))) {
          punct += str[i];
          i++;
        }
        if (tokens.length > 0 && !pendingPrefix) tokens[tokens.length - 1] += punct;
        else pendingPrefix += punct;
        continue;
      }

      var core = '';
      if (isCjk(ch)) {
        core = ch;
        i++;
      } else if (isWordChar(ch)) {
        while (i < str.length) {
          var c = str[i];
          if (isWordChar(c)) {
            core += c;
            i++;
          } else if (isJoiner(c) && i + 1 < str.length && isWordChar(str[i + 1])) {
            core += c;
            i++;
          } else {
            break;
          }
        }
      } else {
        core = ch;
        i++;
      }

      var trail = '';
      while (i < str.length && isSpace(str[i])) {
        trail += str[i];
        i++;
      }

      tokens.push(pendingPrefix + core + trail);
      pendingPrefix = '';
    }

    if (pendingPrefix) {
      if (tokens.length > 0) tokens[tokens.length - 1] += pendingPrefix;
      else tokens.push(pendingPrefix);
    }

    return tokens;
  }

  function distributeTokens(tokens, startSec, endSec, tapped) {
    var safeStart = round3(Math.max(0, startSec));
    var minSpanTotal = Math.max(MIN_SPAN, tokens.length * MIN_SPAN);
    var safeEnd = round3(Math.max(safeStart + minSpanTotal, endSec));
    var span = safeEnd - safeStart;
    var weights = tokens.map(function (tok) { return Math.max(1, tok.trim().length || tok.length); });
    var totalW = weights.reduce(function (a, b) { return a + b; }, 0) || tokens.length || 1;
    var acc = safeStart;
    var words = [];
    for (var i = 0; i < tokens.length; i++) {
      var ws = round3(acc);
      var share = span * (weights[i] / totalW);
      var remainMin = (tokens.length - 1 - i) * MIN_SPAN;
      var we = i === tokens.length - 1
        ? safeEnd
        : round3(Math.min(safeEnd - remainMin, Math.max(ws + MIN_SPAN, acc + share)));
      if (we <= ws) we = round3(ws + MIN_SPAN);
      words.push({
        text: tokens[i],
        start: ws,
        end: we,
        tapped: !!tapped,
        endLocked: !!tapped
      });
      acc = we;
    }
    return words;
  }

  function makeModel(lines, offsetMs) {
    return {
      offsetMs: Math.round(Number(offsetMs) || 0),
      lines: lines,
      cursor: { line: 0, word: 0 },
      selected: { line: 0, word: 0 },
      activeHold: null
    };
  }

  function fromLyricDoc(doc, durationSec) {
    if (!doc || !Array.isArray(doc.lines) || !doc.lines.length) {
      return makeModel([], (doc && doc.offsetMs) || 0);
    }
    var src = doc.source && typeof doc.source === 'object' ? doc.source : {};
    var isRealWord = src.wordByWord === true || src.wordSync === 'manual' || src.wordSync === 'yrc' || src.wordSync === 'krc' || src.wordSync === 'qs';
    var dur = Number(durationSec) > 0 ? Number(durationSec) : 0;

    var outLines = [];
    for (var i = 0; i < doc.lines.length; i++) {
      var raw = doc.lines[i];
      if (!raw || typeof raw !== 'object') continue;
      var text = String(raw.text || '');
      if (!text.length) continue;
      var refStart = Number(raw.start);
      if (!isFinite(refStart) || refStart < 0) refStart = i > 0 ? outLines[outLines.length - 1].refEnd + 0.2 : 0;
      var nextRaw = doc.lines[i + 1];
      var refEnd = Number(raw.end);
      if (!isFinite(refEnd) || refEnd <= refStart) {
        if (nextRaw && isFinite(Number(nextRaw.start)) && Number(nextRaw.start) > refStart) {
          refEnd = Number(nextRaw.start);
        } else if (dur > refStart) {
          refEnd = Math.min(dur, refStart + 4);
        } else {
          refEnd = refStart + 4;
        }
      }

      var words = [];
      if (isRealWord && Array.isArray(raw.words) && raw.words.length > 0 && raw.words.map(function (w) { return String(w.text || ''); }).join('') === text) {
        for (var k = 0; k < raw.words.length; k++) {
          var rw = raw.words[k];
          var ws = round3(Math.max(0, Number(rw.start) || refStart));
          var we = round3(Math.max(ws + MIN_SPAN, Number(rw.end) || (ws + 0.2)));
          words.push({
            text: String(rw.text || ''),
            start: ws,
            end: we,
            tapped: true,
            endLocked: true
          });
        }
      } else {
        var tokens = tokenizeLine(text);
        if (!tokens.length) continue;
        words = distributeTokens(tokens, refStart, refEnd, false);
      }

      outLines.push({
        text: text,
        translation: typeof raw.translation === 'string' ? raw.translation : '',
        refStart: round3(refStart),
        refEnd: round3(Math.max(refStart + MIN_SPAN, refEnd)),
        words: words
      });
    }

    return makeModel(outLines, doc.offsetMs || 0);
  }

  function fromPlainText(rawText, durationSec) {
    var srcLines = String(rawText == null ? '' : rawText).replace(/\r\n?/g, '\n').split('\n');
    var entries = [];
    for (var i = 0; i < srcLines.length; i++) {
      var ln = srcLines[i].trim();
      if (!ln) continue;
      var text = ln;
      var translation = '';
      var sep = ln.indexOf('||');
      if (sep > 0) {
        text = ln.slice(0, sep).trim();
        translation = ln.slice(sep + 2).trim();
      }
      if (!text) continue;
      entries.push({ text: text, translation: translation });
    }
    if (!entries.length) return makeModel([], 0);

    var totalDur = Number(durationSec) > 5 ? Number(durationSec) : entries.length * 4;
    var step = Math.max(1.5, Math.min(6, (totalDur - 2) / entries.length));
    var lines = [];
    for (var j = 0; j < entries.length; j++) {
      var tokens = tokenizeLine(entries[j].text);
      if (!tokens.length) continue;
      var rs = round3(j * step);
      var re = round3(rs + Math.max(1.2, step - 0.15));
      lines.push({
        text: entries[j].text,
        translation: entries[j].translation,
        refStart: rs,
        refEnd: re,
        words: distributeTokens(tokens, rs, re, false)
      });
    }
    return makeModel(lines, 0);
  }

  function parseLrcTime(str) {
    var m = /^(\d+):(\d{1,2})(?:\.(\d{1,3}))?$/.exec(str);
    if (!m) return null;
    var min = Number(m[1]);
    var sec = Number(m[2]);
    var fracStr = m[3] || '0';
    var frac = Number(fracStr) / Math.pow(10, fracStr.length);
    return min * 60 + sec + frac;
  }

  /**
   * 轻量导入解析器：兼容 JSON（lyra.lyric.v1）、网易云 YRC、标准/增强 LRC 与纯文本。
   */
  function parseImportedText(rawText, durationSec) {
    var trimmed = String(rawText == null ? '' : rawText).replace(/^\uFEFF/, '').trim();
    if (!trimmed) return makeModel([], 0);

    if (trimmed[0] === '{') {
      try {
        var parsed = JSON.parse(trimmed);
        if (parsed && Array.isArray(parsed.lines)) {
          return fromLyricDoc(parsed, durationSec);
        }
      } catch (e) { /* fall through */ }
    }

    var rawLines = trimmed.replace(/\r\n?/g, '\n').split('\n');
    var yrcRows = [];
    var yrcHit = 0;
    for (var yi = 0; yi < rawLines.length; yi++) {
      var yl = rawLines[yi].trim();
      var ym = /^\[(\d+),(\d+)\](.*)$/.exec(yl);
      if (ym && /\(\d+,\d+,\d+\)/.test(ym[3])) {
        yrcHit++;
        var lStart = Number(ym[1]) / 1000;
        var lEnd = (Number(ym[1]) + Number(ym[2])) / 1000;
        var words = [];
        var wr = /\((\d+),(\d+),\d+\)([^(]*)/g;
        var wm;
        var fullText = '';
        while ((wm = wr.exec(ym[3])) !== null) {
          if (!wm[3].length) continue;
          var ws = round3(Number(wm[1]) / 1000);
          var we = round3(Math.max(ws + MIN_SPAN, (Number(wm[1]) + Number(wm[2])) / 1000));
          fullText += wm[3];
          words.push({ text: wm[3], start: ws, end: we });
        }
        if (fullText.length) {
          yrcRows.push({ text: fullText, start: round3(lStart), end: round3(Math.max(lStart + MIN_SPAN, lEnd)), words: words, translation: '' });
        }
      }
    }
    if (yrcHit > 0 && yrcRows.length > 0) {
      return fromLyricDoc({ schema: SCHEMA, offsetMs: 0, lines: yrcRows, source: { wordByWord: true, wordSync: 'yrc' } }, durationSec);
    }

    var offsetMs = 0;
    var lrcEntries = [];
    var hasWordTags = false;
    for (var li = 0; li < rawLines.length; li++) {
      var line = rawLines[li].trim();
      if (!line) continue;
      var om = /^\[offset:([+-]?\d+)\]$/i.exec(line);
      if (om) { offsetMs = Number(om[1]) || 0; continue; }
      if (/^\[(ti|ar|al|by|re|ve):/i.test(line)) continue;
      var tsMatches = [];
      var rest = line;
      var tm;
      while ((tm = /^\[(\d+:\d{1,2}(?:\.\d{1,3})?)\]/.exec(rest)) !== null) {
        var sec = parseLrcTime(tm[1]);
        if (sec !== null) tsMatches.push(sec);
        rest = rest.slice(tm[0].length);
      }
      if (!tsMatches.length) continue;
      rest = rest.trim();
      if (!rest) continue;

      var parsedWords = null;
      if (/<\d+:\d{1,2}(?:\.\d{1,3})?>/.test(rest)) {
        hasWordTags = true;
        var parts = rest.split(/(<\d+:\d{1,2}(?:\.\d{1,3})?>)/);
        var wArr = [];
        var curT = tsMatches[0];
        var plain = '';
        for (var pi = 0; pi < parts.length; pi++) {
          var part = parts[pi];
          var wt = /^<(\d+:\d{1,2}(?:\.\d{1,3})?)>$/.exec(part);
          if (wt) {
            var nextT = parseLrcTime(wt[1]);
            if (nextT !== null) curT = nextT;
          } else if (part.length) {
            plain += part;
            wArr.push({ text: part, start: round3(curT), end: round3(curT + 0.25) });
          }
        }
        for (var wk = 0; wk < wArr.length - 1; wk++) {
          wArr[wk].end = round3(Math.max(wArr[wk].start + MIN_SPAN, wArr[wk + 1].start));
        }
        if (wArr.length) {
          parsedWords = wArr;
          rest = plain;
        }
      }
      for (var ti = 0; ti < tsMatches.length; ti++) {
        lrcEntries.push({ start: round3(tsMatches[ti]), text: rest, words: parsedWords ? cloneState(parsedWords) : null });
      }
    }

    if (lrcEntries.length > 0) {
      lrcEntries.sort(function (a, b) { return a.start - b.start; });
      var merged = [];
      for (var mi = 0; mi < lrcEntries.length; mi++) {
        var ent = lrcEntries[mi];
        if (merged.length > 0 && Math.abs(ent.start - merged[merged.length - 1].start) < 0.01 && !ent.words && !merged[merged.length - 1].translation) {
          merged[merged.length - 1].translation = ent.text;
        } else {
          merged.push({ start: ent.start, end: ent.start + 3, text: ent.text, words: ent.words, translation: '' });
        }
      }
      for (var mj = 0; mj < merged.length; mj++) {
        var nxt = merged[mj + 1];
        merged[mj].end = nxt ? round3(Math.max(merged[mj].start + MIN_SPAN, nxt.start)) : round3(merged[mj].start + 4);
        if (merged[mj].words && merged[mj].words.length) {
          var lastW = merged[mj].words[merged[mj].words.length - 1];
          lastW.end = round3(Math.max(lastW.start + MIN_SPAN, merged[mj].end));
        }
      }
      return fromLyricDoc({
        schema: SCHEMA,
        offsetMs: offsetMs,
        lines: merged,
        source: { wordByWord: hasWordTags, wordSync: hasWordTags ? 'elrc' : '' }
      }, durationSec);
    }

    return fromPlainText(trimmed, durationSec);
  }

  function isLineComplete(line) {
    if (!line || !Array.isArray(line.words) || !line.words.length) return false;
    for (var i = 0; i < line.words.length; i++) {
      if (!line.words[i].tapped) return false;
    }
    return true;
  }

  function TapperEngine(initialModel) {
    this.state = initialModel ? cloneState(initialModel) : makeModel([], 0);
    this._undo = [];
    this._redo = [];
  }

  TapperEngine.prototype._pushUndo = function () {
    var snap = cloneState(this.state);
    snap.activeHold = null;
    this._undo.push(snap);
    if (this._undo.length > MAX_UNDO) this._undo.shift();
    this._redo = [];
  };

  TapperEngine.prototype.canUndo = function () { return this._undo.length > 0; };
  TapperEngine.prototype.canRedo = function () { return this._redo.length > 0; };

  TapperEngine.prototype.undo = function () {
    if (!this._undo.length) return false;
    var cur = cloneState(this.state);
    cur.activeHold = null;
    this._redo.push(cur);
    if (this._redo.length > MAX_UNDO) this._redo.shift();
    this.state = this._undo.pop();
    this.state.activeHold = null;
    return true;
  };

  TapperEngine.prototype.redo = function () {
    if (!this._redo.length) return false;
    var cur = cloneState(this.state);
    cur.activeHold = null;
    this._undo.push(cur);
    if (this._undo.length > MAX_UNDO) this._undo.shift();
    this.state = this._redo.pop();
    this.state.activeHold = null;
    return true;
  };

  TapperEngine.prototype.loadModel = function (model, recordUndo) {
    if (recordUndo) this._pushUndo();
    else { this._undo = []; this._redo = []; }
    this.state = model ? cloneState(model) : makeModel([], 0);
    this.state.activeHold = null;
  };

  TapperEngine.prototype.getProgress = function () {
    var totalLines = this.state.lines.length;
    var doneLines = 0;
    var totalWords = 0;
    var doneWords = 0;
    for (var i = 0; i < totalLines; i++) {
      var words = this.state.lines[i].words || [];
      totalWords += words.length;
      var lineDone = words.length > 0;
      for (var k = 0; k < words.length; k++) {
        if (words[k].tapped) doneWords++;
        else lineDone = false;
      }
      if (lineDone) doneLines++;
    }
    return { doneLines: doneLines, totalLines: totalLines, doneWords: doneWords, totalWords: totalWords };
  };

  TapperEngine.prototype.setCursor = function (lineIdx, wordIdx) {
    if (!this.state.lines.length) {
      this.state.cursor = { line: 0, word: 0 };
      this.state.selected = { line: 0, word: 0 };
      return;
    }
    var li = Math.max(0, Math.min(this.state.lines.length - 1, lineIdx | 0));
    var wLen = this.state.lines[li].words.length;
    var wi = wLen > 0 ? Math.max(0, Math.min(wLen - 1, wordIdx | 0)) : 0;
    this.state.activeHold = null;
    this.state.cursor = { line: li, word: wi };
    this.state.selected = { line: li, word: wi };
  };

  TapperEngine.prototype._advanceCursor = function () {
    var li = this.state.cursor.line;
    var wi = this.state.cursor.word;
    var line = this.state.lines[li];
    if (!line) return false;
    if (wi + 1 < line.words.length) {
      this.state.cursor = { line: li, word: wi + 1 };
      this.state.selected = { line: li, word: wi + 1 };
      return true;
    }
    if (li + 1 < this.state.lines.length) {
      this.state.cursor = { line: li + 1, word: 0 };
      this.state.selected = { line: li + 1, word: 0 };
      return true;
    }
    return false;
  };

  TapperEngine.prototype.tapDown = function (rawPosMs, latencyMs, mode) {
    var effMode = mode === 'split' ? 'split' : 'hold';
    if (!this.state.lines.length) return { ok: false, reason: 'empty' };

    // 若上一次按住尚未松手（快节奏交替连击 F/J），先按短点自动收口并推进光标。
    if (this.state.activeHold) {
      this.state.activeHold = null;
      this._advanceCursor();
    }

    var li = this.state.cursor.line;
    var wi = this.state.cursor.word;
    var line = this.state.lines[li];
    if (!line || !line.words[wi]) return { ok: false, done: true };
    if (line.words[wi].tapped && li === this.state.lines.length - 1 && wi === line.words.length - 1) {
      return { ok: false, done: true };
    }

    this._pushUndo();

    var lat = clampLatencyMs(latencyMs);
    var tSec = round3(Math.max(0, (Number(rawPosMs) + lat) / 1000));

    // 自动收口上一字未锁定尾音
    if (wi > 0) {
      var prev = line.words[wi - 1];
      if (prev.tapped) {
        if (tSec < prev.start + MIN_SPAN) tSec = round3(prev.start + MIN_SPAN);
        if (!prev.endLocked) {
          prev.end = round3(Math.max(prev.start + MIN_SPAN, tSec));
        }
      }
    }

    var word = line.words[wi];
    word.start = tSec;
    word.end = round3(tSec + 0.25);
    word.tapped = true;
    word.endLocked = false;
    this.state.selected = { line: li, word: wi };

    if (effMode === 'hold') {
      this.state.activeHold = {
        line: li,
        word: wi,
        rawDownMs: Number(rawPosMs) || 0,
        startSec: tSec
      };
      return { ok: true, mode: 'hold', line: li, word: wi, start: tSec, holding: true };
    }

    var advanced = this._advanceCursor();
    return { ok: true, mode: 'split', line: li, word: wi, start: tSec, holding: false, advanced: advanced };
  };

  TapperEngine.prototype.tapUp = function (rawPosMs, latencyMs, mode) {
    var effMode = mode === 'split' ? 'split' : 'hold';
    var hold = this.state.activeHold;
    if (!hold) return { ok: false };
    this.state.activeHold = null;

    var line = this.state.lines[hold.line];
    var word = line && line.words[hold.word];
    if (!word) return { ok: false };

    var heldMs = (Number(rawPosMs) || 0) - hold.rawDownMs;
    var locked = false;
    if (effMode === 'hold' && heldMs >= HOLD_THRESHOLD_MS) {
      var lat = clampLatencyMs(latencyMs);
      var tSec = round3(Math.max(word.start + MIN_SPAN, (Number(rawPosMs) + lat) / 1000));
      word.end = tSec;
      word.endLocked = true;
      locked = true;
    }

    var advanced = this._advanceCursor();
    return { ok: true, line: hold.line, word: hold.word, heldMs: heldMs, locked: locked, end: word.end, advanced: advanced };
  };

  TapperEngine.prototype.markEnd = function (rawPosMs, latencyMs) {
    if (!this.state.lines.length) return { ok: false };
    var lat = clampLatencyMs(latencyMs);
    var tSec = round3(Math.max(0, (Number(rawPosMs) + lat) / 1000));

    var targetLine = -1;
    var targetWord = -1;
    var advanceAfter = false;

    if (this.state.activeHold) {
      targetLine = this.state.activeHold.line;
      targetWord = this.state.activeHold.word;
      advanceAfter = true;
    } else {
      var li = this.state.cursor.line;
      var wi = this.state.cursor.word;
      var curLine = this.state.lines[li];
      if (curLine && curLine.words[wi] && curLine.words[wi].tapped) {
        targetLine = li; targetWord = wi;
      } else if (wi > 0 && curLine && curLine.words[wi - 1] && curLine.words[wi - 1].tapped) {
        targetLine = li; targetWord = wi - 1;
      } else if (li > 0) {
        var prevLine = this.state.lines[li - 1];
        if (prevLine && prevLine.words.length) {
          var lastIdx = prevLine.words.length - 1;
          if (prevLine.words[lastIdx].tapped) {
            targetLine = li - 1; targetWord = lastIdx;
          }
        }
      }
    }

    if (targetLine < 0) return { ok: false };
    this._pushUndo();
    var w = this.state.lines[targetLine].words[targetWord];
    w.end = round3(Math.max(w.start + MIN_SPAN, tSec));
    w.endLocked = true;
    this.state.activeHold = null;
    if (advanceAfter) this._advanceCursor();
    return { ok: true, line: targetLine, word: targetWord, end: w.end };
  };

  TapperEngine.prototype.undoLastTap = function () {
    if (!this.state.lines.length) return false;
    var target = null;
    if (this.state.activeHold) {
      target = { line: this.state.activeHold.line, word: this.state.activeHold.word };
    } else {
      var li = this.state.cursor.line;
      var wi = this.state.cursor.word;
      var curLine = this.state.lines[li];
      if (curLine && curLine.words[wi] && curLine.words[wi].tapped) {
        target = { line: li, word: wi };
      } else {
        for (var i = li; i >= 0; i--) {
          var words = this.state.lines[i].words || [];
          var startK = (i === li) ? wi - 1 : words.length - 1;
          for (var k = startK; k >= 0; k--) {
            if (words[k].tapped) {
              target = { line: i, word: k };
              break;
            }
          }
          if (target) break;
        }
      }
    }
    if (!target) return false;
    this._pushUndo();
    var w = this.state.lines[target.line].words[target.word];
    w.tapped = false;
    w.endLocked = false;
    this.state.activeHold = null;
    this.state.cursor = { line: target.line, word: target.word };
    this.state.selected = { line: target.line, word: target.word };
    return true;
  };

  TapperEngine.prototype.resetLine = function (lineIdx) {
    var li = (typeof lineIdx === 'number') ? (lineIdx | 0) : this.state.cursor.line;
    var line = this.state.lines[li];
    if (!line) return false;
    this._pushUndo();
    for (var i = 0; i < line.words.length; i++) {
      line.words[i].tapped = false;
      line.words[i].endLocked = false;
    }
    this.state.activeHold = null;
    this.state.cursor = { line: li, word: 0 };
    this.state.selected = { line: li, word: 0 };
    return true;
  };

  TapperEngine.prototype.recordUndoSnapshot = function () {
    this._pushUndo();
  };

  TapperEngine.prototype.shiftWordEdge = function (lineIdx, wordIdx, edge, deltaSec, skipUndo) {
    var line = this.state.lines[lineIdx];
    if (!line || !line.words[wordIdx]) return false;
    if (!skipUndo) this._pushUndo();

    var words = line.words;
    var w = words[wordIdx];
    var prev = wordIdx > 0 ? words[wordIdx - 1] : null;
    var next = wordIdx < words.length - 1 ? words[wordIdx + 1] : null;
    var delta = Number(deltaSec) || 0;

    if (edge === 'start') {
      var minStart = prev ? prev.start + MIN_SPAN : 0;
      var maxStart = w.end - MIN_SPAN;
      var ns = round3(Math.max(minStart, Math.min(maxStart, w.start + delta)));
      w.start = ns;
      w.tapped = true;
      if (prev && prev.end > ns) prev.end = ns;
    } else if (edge === 'end') {
      var minEnd = w.start + MIN_SPAN;
      var maxEnd = next ? next.end - MIN_SPAN : Infinity;
      var ne = round3(Math.max(minEnd, Math.min(maxEnd, w.end + delta)));
      w.end = ne;
      w.tapped = true;
      w.endLocked = true;
      if (next && next.start < ne) next.start = ne;
    } else {
      return false;
    }

    line.refStart = words[0].start;
    line.refEnd = Math.max(words[0].start + MIN_SPAN, words[words.length - 1].end);
    return true;
  };

  TapperEngine.prototype.splitWord = function (lineIdx, wordIdx, charPos) {
    var line = this.state.lines[lineIdx];
    if (!line || !line.words[wordIdx]) return false;
    var w = line.words[wordIdx];
    if (!w.text || w.text.length < 2) return false;

    var pos = typeof charPos === 'number' && charPos > 0
      ? Math.min(w.text.length - 1, Math.max(1, Math.floor(charPos)))
      : Math.floor(w.text.length / 2);

    this._pushUndo();
    var leftText = w.text.slice(0, pos);
    var rightText = w.text.slice(pos);
    var ratio = pos / w.text.length;
    var start = round3(w.start);
    var end = round3(Math.max(start + MIN_SPAN * 2, w.end));
    var mid = round3(Math.min(end - MIN_SPAN, Math.max(start + MIN_SPAN, start + (end - start) * ratio)));

    var leftWord = { text: leftText, start: start, end: mid, tapped: w.tapped, endLocked: true };
    var rightWord = { text: rightText, start: mid, end: end, tapped: w.tapped, endLocked: w.endLocked };

    line.words.splice(wordIdx, 1, leftWord, rightWord);
    // 确保后续字不重叠
    for (var i = wordIdx + 2; i < line.words.length; i++) {
      if (line.words[i].start < line.words[i - 1].end) {
        line.words[i].start = line.words[i - 1].end;
        if (line.words[i].end < line.words[i].start + MIN_SPAN) {
          line.words[i].end = round3(line.words[i].start + MIN_SPAN);
        }
      }
    }
    line.text = line.words.map(function (x) { return x.text; }).join('');
    this.state.selected = { line: lineIdx, word: wordIdx };
    return true;
  };

  TapperEngine.prototype.mergeWordWithNext = function (lineIdx, wordIdx) {
    var line = this.state.lines[lineIdx];
    if (!line || wordIdx < 0 || wordIdx >= line.words.length - 1) return false;
    this._pushUndo();
    var w1 = line.words[wordIdx];
    var w2 = line.words[wordIdx + 1];
    var merged = {
      text: w1.text + w2.text,
      start: round3(w1.start),
      end: round3(Math.max(w1.end, w2.end, w1.start + MIN_SPAN)),
      tapped: !!(w1.tapped || w2.tapped),
      endLocked: !!w2.endLocked
    };
    line.words.splice(wordIdx, 2, merged);
    line.text = line.words.map(function (x) { return x.text; }).join('');
    this.state.selected = { line: lineIdx, word: wordIdx };
    if (this.state.cursor.line === lineIdx && this.state.cursor.word > line.words.length - 1) {
      this.state.cursor.word = line.words.length - 1;
    }
    return true;
  };

  TapperEngine.prototype.shiftLine = function (lineIdx, deltaSec) {
    var line = this.state.lines[lineIdx];
    if (!line || !line.words.length) return false;
    var delta = Number(deltaSec) || 0;
    if (Math.abs(delta) < 1e-6) return false;
    this._pushUndo();
    var minShift = -line.words[0].start;
    var eff = Math.max(minShift, delta);
    for (var i = 0; i < line.words.length; i++) {
      line.words[i].start = round3(line.words[i].start + eff);
      line.words[i].end = round3(Math.max(line.words[i].start + MIN_SPAN, line.words[i].end + eff));
    }
    line.refStart = line.words[0].start;
    line.refEnd = Math.max(line.refStart + MIN_SPAN, line.words[line.words.length - 1].end);
    return true;
  };

  TapperEngine.prototype.shiftAll = function (deltaSec) {
    if (!this.state.lines.length) return false;
    var delta = Number(deltaSec) || 0;
    if (Math.abs(delta) < 1e-6) return false;
    this._pushUndo();
    var earliest = Infinity;
    for (var a = 0; a < this.state.lines.length; a++) {
      var ws = this.state.lines[a].words;
      if (ws && ws.length && ws[0].start < earliest) earliest = ws[0].start;
    }
    var eff = isFinite(earliest) ? Math.max(-earliest, delta) : delta;
    for (var i = 0; i < this.state.lines.length; i++) {
      var line = this.state.lines[i];
      for (var k = 0; k < line.words.length; k++) {
        line.words[k].start = round3(line.words[k].start + eff);
        line.words[k].end = round3(Math.max(line.words[k].start + MIN_SPAN, line.words[k].end + eff));
      }
      if (line.words.length) {
        line.refStart = line.words[0].start;
        line.refEnd = Math.max(line.refStart + MIN_SPAN, line.words[line.words.length - 1].end);
      }
    }
    return true;
  };

  TapperEngine.prototype.updateLineText = function (lineIdx, newText, newTranslation) {
    var line = this.state.lines[lineIdx];
    if (!line) return false;
    this._pushUndo();
    if (typeof newTranslation === 'string') line.translation = newTranslation;
    if (typeof newText === 'string' && newText !== line.text) {
      var clean = newText;
      var tokens = tokenizeLine(clean);
      if (!tokens.length) return false;
      var start = line.words.length ? line.words[0].start : line.refStart;
      var end = line.words.length ? line.words[line.words.length - 1].end : line.refEnd;
      var allTapped = isLineComplete(line);
      line.text = clean;
      line.words = distributeTokens(tokens, start, Math.max(start + tokens.length * MIN_SPAN, end), allTapped);
      if (this.state.cursor.line === lineIdx && this.state.cursor.word >= line.words.length) {
        this.state.cursor.word = Math.max(0, line.words.length - 1);
      }
      if (this.state.selected.line === lineIdx && this.state.selected.word >= line.words.length) {
        this.state.selected.word = Math.max(0, line.words.length - 1);
      }
    }
    return true;
  };

  /**
   * 导出严格规范化 lyra.lyric.v1 文档，保证 100% 通过 core/lyric.mjs normalizeManualDoc。
   * 已打行保留精确逐字，未打完的行平滑补齐单调时间戳，支持分批保存不阻断。
   */
  TapperEngine.prototype.toCanonicalLyricDoc = function (meta) {
    var outLines = [];
    var prevLineStart = 0;
    var prevLineEnd = 0;

    for (var i = 0; i < this.state.lines.length; i++) {
      var line = this.state.lines[i];
      if (!line || !Array.isArray(line.words) || !line.words.length) continue;
      var text = line.words.map(function (w) { return String(w.text || ''); }).join('');
      if (!text.length) continue;

      var allTapped = true;
      var anyTapped = false;
      for (var t = 0; t < line.words.length; t++) {
        if (line.words[t].tapped) anyTapped = true;
        else allTapped = false;
      }

      var rawWords = [];
      if (allTapped) {
        for (var k = 0; k < line.words.length; k++) {
          var lw = line.words[k];
          rawWords.push({ text: String(lw.text || ''), start: Number(lw.start) || 0, end: Number(lw.end) || 0 });
        }
      } else if (anyTapped) {
        // 部分已打：已打字保留绝对时间，未打尾字或前导字平滑衔接
        var anchorStart = prevLineStart;
        for (var f = 0; f < line.words.length; f++) {
          if (line.words[f].tapped) { anchorStart = Math.max(prevLineStart, Number(line.words[f].start) || 0); break; }
        }
        var cursorT = Math.max(prevLineStart, line.refStart || anchorStart);
        for (var p = 0; p < line.words.length; p++) {
          var pw = line.words[p];
          if (pw.tapped) {
            var ps = Math.max(cursorT, Number(pw.start) || cursorT);
            var pe = Math.max(ps + MIN_SPAN, Number(pw.end) || (ps + 0.25));
            rawWords.push({ text: String(pw.text || ''), start: ps, end: pe });
            cursorT = ps;
          } else {
            var estEnd = Math.max(cursorT + MIN_SPAN, Number(pw.end) || (cursorT + 0.2));
            rawWords.push({ text: String(pw.text || ''), start: cursorT, end: estEnd });
            cursorT = Math.max(cursorT, estEnd);
          }
        }
      } else {
        var rs = Math.max(prevLineStart, isFinite(Number(line.refStart)) ? Number(line.refStart) : prevLineEnd);
        var re = isFinite(Number(line.refEnd)) && Number(line.refEnd) > rs + line.words.length * MIN_SPAN
          ? Number(line.refEnd)
          : rs + Math.max(1.2, line.words.length * 0.25);
        var filled = distributeTokens(line.words.map(function (x) { return String(x.text || ''); }), rs, re, false);
        for (var d = 0; d < filled.length; d++) {
          rawWords.push({ text: filled[d].text, start: filled[d].start, end: filled[d].end });
        }
      }

      // 二次单调 + 四舍五入校验（彻底消除浮点误差导致 normalizeManualDoc 报错）
      var normWords = [];
      for (var n = 0; n < rawWords.length; n++) {
        var ws = round3(Math.max(n === 0 ? prevLineStart : normWords[n - 1].start, rawWords[n].start));
        var we = round3(Math.max(ws + MIN_SPAN, rawWords[n].end));
        normWords.push({ text: rawWords[n].text, start: ws, end: we });
      }
      var lineStart = normWords[0].start;
      var lineEnd = normWords[normWords.length - 1].end;
      if (lineEnd <= lineStart) lineEnd = round3(lineStart + MIN_SPAN);

      outLines.push({
        text: text,
        start: lineStart,
        end: lineEnd,
        words: normWords,
        translation: typeof line.translation === 'string' ? line.translation : ''
      });

      prevLineStart = lineStart;
      prevLineEnd = lineEnd;
    }

    return {
      schema: SCHEMA,
      offsetMs: Math.round(Number(this.state.offsetMs) || 0),
      lines: outLines,
      source: {
        providerId: (meta && meta.providerId) || 'manual',
        format: 'yrc',
        wordByWord: true,
        wordSync: 'manual'
      }
    };
  };

  return {
    SCHEMA: SCHEMA,
    MIN_SPAN: MIN_SPAN,
    HOLD_THRESHOLD_MS: HOLD_THRESHOLD_MS,
    MAX_UNDO: MAX_UNDO,
    DEFAULT_LATENCY_MS: DEFAULT_LATENCY_MS,
    MIN_LATENCY_MS: MIN_LATENCY_MS,
    MAX_LATENCY_MS: MAX_LATENCY_MS,
    round3: round3,
    clampLatencyMs: clampLatencyMs,
    tokenizeLine: tokenizeLine,
    fromLyricDoc: fromLyricDoc,
    fromPlainText: fromPlainText,
    parseImportedText: parseImportedText,
    isLineComplete: isLineComplete,
    TapperEngine: TapperEngine
  };
});
