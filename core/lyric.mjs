/* Lyric documents.
 *
 * Every source hands lyrics over in its own dialect - LRC, enhanced LRC (word tags), WebVTT, or
 * QQ-style "[lineStart,lineDuration](charStart,charDuration,0)字" - and the page only understands
 * one shape:
 *
 *   { schema: 'lyra.lyric.v1', offsetMs,
 *     lines: [{ text, start, end, words: [{ text, start, end }], translation }],
 *     source: { providerId, format, wordByWord } }
 *
 * Times are seconds. words[] is never empty: a line-level source gets its characters spread over
 * the line with a little extra room after punctuation, which is also what the page falls back on.
 */

export const SCHEMA = 'lyra.lyric.v1';
const MIN_SPAN = 0.2;
const MAX_LINE = 20;       // a timestamp with nothing after it must not swallow the next minute

const LRC_TIME = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/;
const LRC_META = /^\[([a-zA-Z]+):(.*)\]$/;
const INLINE_TIME = /<([0-9:.]+)>/;
const YRC_LINE = /^\[(\d+),(\d+)\](.*)$/;
const YRC_WORD = /\((\d+),(\d+),(\d*)\)([^(]*)/g;
const KRC_LINE_TAG = /^\s*\[\d+,\d+\]\s*<\d+,\d+,/m;
const KRC_GROUP = /<(\d+),(\d+),(-?\d+)>([^<]*)/g;

/** Picks the dialect from the text itself; `format` in the options wins when given. */
export function detectFormat(text) {
  const body = String(text || '');
  if (/^\s*WEBVTT/.test(body)) return 'vtt';
  if (KRC_LINE_TAG.test(body)) return 'krc';
  if (/^\s*\[\d+,\d+\]/m.test(body)) return 'yrc';
  return 'lrc';
}

export function parseLyric(text, options = {}) {
  const raw = typeof text === 'string' ? text : '';
  const requested = options.format === 'elrc' ? 'lrc' : options.format;
  const format = requested || detectFormat(raw);
  let lines = [];
  let offsetMs = 0;

  if (format === 'vtt') {
    lines = parseVtt(raw);
  } else if (format === 'krc') {
    const result = parseKrc(raw);
    lines = result.lines;
    offsetMs = result.offsetMs;
  } else if (format === 'yrc') {
    const result = parseYrc(raw);
    lines = result.lines;
    offsetMs = result.offsetMs;
  } else {
    const result = parseLrc(raw);
    lines = result.lines;
    offsetMs = result.offsetMs;
  }

  const wordByWord = lines.some((line) => line.timed);
  const doc = {
    schema: SCHEMA,
    offsetMs,
    lines: lines.map((line) => ({
      text: line.text,
      start: round(line.start),
      end: round(line.end),
      words: line.words.map((word) => ({
        text: word.text,
        start: round(word.start),
        end: round(word.end),
      })),
      translation: line.translation || '',
    })),
    source: {
      providerId: options.providerId || 'unknown',
      format,
      wordByWord,
    },
  };
  return doc;
}

/** Adds a translation track (LRC or one line per lyric line) onto an existing document. */
export function mergeTranslation(doc, translationText) {
  if (!doc || !doc.lines.length || typeof translationText !== 'string') return 0;
  const translated = parseLrc(translationText).lines;
  let hits = 0;

  if (translated.length) {
    for (const line of doc.lines) {
      let best = null;
      let bestDelta = Infinity;
      for (const candidate of translated) {
        const delta = Math.abs(candidate.start - line.start);
        if (delta < bestDelta) { bestDelta = delta; best = candidate; }
      }
      if (best && bestDelta <= 0.4) { line.translation = best.text; hits++; }
    }
  }

  // No usable timestamps (or a completely different clock): fall back to line order.
  if (hits === 0) {
    const plain = String(translationText).split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
    if (plain.length === doc.lines.length) {
      doc.lines.forEach((line, index) => { line.translation = plain[index]; hits++; });
    }
  }
  return hits;
}

// ---------------------------------------------------------------- LRC

function parseLrc(text) {
  let offsetMs = 0;
  const collected = [];

  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const meta = LRC_META.exec(line);
    if (meta) {
      if (/^offset$/i.test(meta[1])) offsetMs = Number(meta[2].trim()) || 0;
      continue;
    }

    const stamps = [];
    const cursor = new RegExp(LRC_TIME.source, 'g');
    let match;
    let restAt = 0;
    while ((match = cursor.exec(line))) {
      stamps.push(clock(match[1] + ':' + match[2]
        + (match[3] === undefined ? '' : '.' + match[3])));
      // Kept by hand: a failed exec resets lastIndex to 0, which would hand back the whole line.
      restAt = cursor.lastIndex;
    }
    if (!stamps.length) continue;

    const rest = line.slice(restAt);
    const split = splitInline(rest, clock);
    // Word tags carry absolute times; the text in front of the first one does not.
    const timed = stamps.length === 1 && split.parts.some((part) => Number.isFinite(part.time));
    const words = timed
      ? split.parts.map((part) => ({
        text: part.text,
        start: Number.isFinite(part.time) ? part.time : null,
        end: null,
      }))
      : [];

    for (const start of stamps) {
      collected.push({
        text: trimText(split.text),
        start,
        end: null,
        timed,
        words: words.length ? words.map((word) => ({ text: word.text, start: word.start, end: null })) : [],
      });
    }
  }

  return { offsetMs, lines: finish(collected) };
}

// ---------------------------------------------------------------- WebVTT

function parseVtt(text) {
  const collected = [];
  const blocks = String(text).replace(/\r/g, '').split(/\n{2,}/);

  for (const block of blocks) {
    const body = block.split('\n').filter((line) => line.trim().length > 0);
    if (body.length === 0) continue;
    if (/^WEBVTT/.test(body[0])) body.shift();          // header block, possibly with metadata
    if (/^(NOTE|STYLE|REGION)\b/.test(body[0] || '')) continue;

    const timing = body.findIndex((line) => line.indexOf('-->') >= 0);
    if (timing < 0) continue;

    const parts = body[timing].split('-->');
    const start = clock(parts[0].trim().split(/\s+/)[0]);
    const end = clock((parts[1] || '').trim().split(/\s+/)[0]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;

    const rawText = cleanMarkup(body.slice(timing + 1).join(' '));
    const split = splitInline(rawText, clock);
    const timed = split.parts.some((part) => Number.isFinite(part.time));
    const words = timed
      ? split.parts.map((part) => ({
        text: part.text,
        start: Number.isFinite(part.time) ? part.time : null,
        end: null,
      }))
      : [];

    collected.push({
      text: trimText(split.text),
      start,
      end: Number.isFinite(end) && end > start ? end : null,
      timed,
      words,
    });
  }

  return finish(collected);
}

// ---------------------------------------------------------------- QRC / YRC

function parseYrc(text) {
  let offsetMs = 0;
  const collected = [];

  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const meta = LRC_META.exec(line);
    if (meta && !YRC_LINE.test(line)) {
      if (/^offset$/i.test(meta[1])) offsetMs = Number(meta[2].trim()) || 0;
      continue;
    }

    const head = YRC_LINE.exec(line);
    if (!head) continue;
    const start = Number(head[1]) / 1000;
    const duration = Number(head[2]) / 1000;
    const body = head[3];
    if (!body.trim()) continue;

    const words = [];
    YRC_WORD.lastIndex = 0;
    let match;
    while ((match = YRC_WORD.exec(body))) {
      const text = match[4];
      if (!text.trim()) continue;
      words.push({ text, at: Number(match[1]) / 1000, len: Number(match[2]) / 1000 });
    }

    // Some sources count from the line, some from the song: whichever puts the first word at or
    // after the line start is the one in use.
    const relative = words.length > 0 && words[0].at < start;
    const placed = words.map((word) => ({
      text: word.text,
      start: relative ? start + word.at : word.at,
      end: relative ? start + word.at + word.len : word.at + word.len,
    }));

    collected.push({
      text: trimText(words.map((word) => word.text).join('') || body),
      start,
      end: Number.isFinite(duration) && duration > 0 ? start + duration : null,
      timed: placed.length > 0,
      words: placed,
    });
  }

  return { offsetMs, lines: finish(collected) };
}

// ---------------------------------------------------------------- plain KRC

const KRC_LANGUAGE = /^\[language:([^\]]+)\]$/i;

function extractKrcTranslations(raw) {
  if (typeof Buffer !== 'function') return null;
  try {
    for (const rawLine of String(raw || '').split(/\r?\n/)) {
      const match = KRC_LANGUAGE.exec(rawLine.trim());
      if (!match) continue;
      const decoded = Buffer.from(match[1].trim(), 'base64').toString('utf8');
      const parsed = JSON.parse(decoded);
      const list = parsed && Array.isArray(parsed.content) ? parsed.content : [];
      for (const item of list) {
        if (item && item.type === 1 && Array.isArray(item.lyricContent)) {
          return item.lyricContent;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function parseKrc(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const krcTranslations = extractKrcTranslations(clean);
  let offsetMs = 0;
  let timedLineIdx = 0;
  const collected = [];

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const meta = LRC_META.exec(line);
    if (meta && !YRC_LINE.test(line)) {
      if (/^offset$/i.test(meta[1])) offsetMs = Number(meta[2].trim()) || 0;
      continue;
    }

    const head = YRC_LINE.exec(line);
    if (!head) continue;
    const lineIdx = timedLineIdx++;
    const lineStartMs = Number(head[1]) || 0;
    const lineDurMs = Number(head[2]) || 0;
    const body = (head[3] || '').trimStart();
    if (!body.trim()) continue;

    const words = [];
    let cursor = 0;
    let bad = false;
    let prevStartMs = lineStartMs;
    let maxEndMs = lineDurMs > 0 ? lineStartMs + lineDurMs : lineStartMs;
    KRC_GROUP.lastIndex = 0;
    let group;
    while ((group = KRC_GROUP.exec(body))) {
      if (group.index !== cursor) { bad = true; break; }
      cursor = group.index + group[0].length;
      const chars = Array.from(group[4] || '');
      if (!chars.length) continue;
      const at = lineStartMs + Math.max(0, Number(group[1]) || 0);
      const span = Math.max(10, Number(group[2]) || 0);
      for (let i = 0; i < chars.length; i++) {
        const rawStartMs = at + span * i / chars.length;
        const rawEndMs = at + span * (i + 1) / chars.length;
        const wsMs = Math.max(prevStartMs, rawStartMs);
        const weMs = Math.max(wsMs + 1, rawEndMs);
        prevStartMs = wsMs;
        if (weMs > maxEndMs) maxEndMs = weMs;
        words.push({
          text: chars[i],
          start: wsMs / 1000,
          end: weMs / 1000,
        });
      }
    }
    if (bad || !words.length) continue;

    let translation = '';
    if (krcTranslations && Array.isArray(krcTranslations[lineIdx])) {
      translation = trimText(krcTranslations[lineIdx].filter((part) => typeof part === 'string' && part).join(''));
    }

    const start = lineStartMs / 1000;
    collected.push({
      text: words.map((word) => word.text).join(''),
      start,
      end: maxEndMs > lineStartMs ? maxEndMs / 1000 : null,
      timed: true,
      words,
      translation,
    });
  }

  return { offsetMs, lines: finish(collected) };
}

// ---------------------------------------------------------------- shared pieces

/** Splits "<00:12.30>字<00:12.90>符" into plain text plus timed parts. */
function splitInline(text, parse) {
  const parts = [];
  let plain = '';
  let last = 0;
  let pending = null;
  const cursor = new RegExp(INLINE_TIME.source, 'g');
  let match;

  while ((match = cursor.exec(text))) {
    const chunk = text.slice(last, match.index);
    plain += chunk;
    if (chunk.trim()) parts.push({ time: pending, text: chunk });
    const time = parse(match[1]);
    pending = Number.isFinite(time) ? time : pending;
    last = cursor.lastIndex;
  }
  const tail = text.slice(last);
  plain += tail;
  if (tail.trim()) parts.push({ time: pending, text: tail });

  return { text: plain, parts };
}

/** Sorts, fills in ends, and gives every line a word timeline. */
function finish(collected) {
  const lines = collected.filter((line) => line.text.length > 0);
  lines.sort((a, b) => a.start - b.start);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = lines[i + 1];
    let end = line.end;
    if (!(end > line.start)) {
      end = next ? Math.min(next.start, line.start + MAX_LINE) : line.start + 3;
    }
    if (!(end > line.start)) end = line.start + MIN_SPAN;
    line.end = end;

    if (line.words.length === 0) {
      line.words = synthesize(line.text, line.start, line.end);
      line.timed = false;
    } else {
      for (let w = 0; w < line.words.length; w++) {
        const word = line.words[w];
        const following = line.words[w + 1];
        if (!Number.isFinite(word.start)) word.start = line.start;
        word.start = Math.max(line.start, Math.min(word.start, line.end));
        const stop = following && Number.isFinite(following.start) ? following.start : line.end;
        word.end = Number.isFinite(word.end) && word.end > word.start ? word.end : Math.max(word.start + 0.01, stop);
      }
    }
  }
  return lines;
}

/** Line-level source: spread the characters out, giving punctuation a little more room. */
function synthesize(text, start, end) {
  const chars = Array.from(text);
  if (chars.length === 0) return [{ text: '', start, end }];
  const weights = chars.map((c) => (/[,，、;；:]/.test(c) ? 2 : (/[.。!！?？]/.test(c) ? 3 : 1)));
  const total = weights.reduce((a, b) => a + b, 0);
  const span = Math.max(MIN_SPAN, end - start);
  const words = [];
  let at = start;
  for (let i = 0; i < chars.length; i++) {
    const length = span * weights[i] / total;
    words.push({ text: chars[i], start: at, end: at + length });
    at += length;
  }
  return words;
}

function trimText(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

/** Drops markup that is not an inline timestamp (<i>, <c.yellow>, …) and decodes entities. */
function cleanMarkup(text) {
  return String(text)
    .replace(/<[^0-9:>][^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (whole, name) => ({
      amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ',
    })[name]);
}

/** "mm:ss.mmm", "mm:ss.xx", "hh:mm:ss.mmm" - all of them are the same repeated base-60 sum. */
function clock(value) {
  const parts = String(value).trim().split(':');
  if (parts.length === 0 || parts.some((part) => part === '' || !/^\d+(\.\d+)?$/.test(part))) return NaN;
  let total = 0;
  for (const part of parts) total = total * 60 + Number(part);
  return total;
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

// ---------------------------------------------------------------- export & manual validation

/** Formats seconds as `mm:ss.xx` using total centiseconds to avoid `00:60.00` carryovers. */
export function formatLrcClock(seconds) {
  const num = Number(seconds);
  const cs = Number.isFinite(num) ? Math.max(0, Math.round(num * 100)) : 0;
  const min = Math.floor(cs / 6000);
  const sec = Math.floor((cs % 6000) / 100);
  const frac = cs % 100;
  return String(min).padStart(2, '0') + ':' + String(sec).padStart(2, '0') + '.' + String(frac).padStart(2, '0');
}

function cleanMetaValue(value) {
  return String(value || '').replace(/[\r\n\]]+/g, ' ').trim();
}

function metaHeaderLines(doc, meta = {}) {
  const lines = [];
  const title = cleanMetaValue(meta.title || meta.name);
  const artist = cleanMetaValue(meta.artist || meta.singer);
  const album = cleanMetaValue(meta.album || meta.albumName);
  if (title) lines.push('[ti:' + title + ']');
  if (artist) lines.push('[ar:' + artist + ']');
  if (album) lines.push('[al:' + album + ']');
  const offsetMs = Math.round(Number(doc && doc.offsetMs) || 0);
  if (offsetMs !== 0) {
    lines.push('[offset:' + (offsetMs > 0 ? '+' + offsetMs : String(offsetMs)) + ']');
  }
  return lines;
}

function assertExportable(doc) {
  if (!doc || !Array.isArray(doc.lines) || doc.lines.length === 0) {
    throw new Error('没有可导出的歌词内容');
  }
}

function wordsForExport(line) {
  const start = Number(line.start) || 0;
  const end = Number(line.end) > start ? Number(line.end) : start + MIN_SPAN;
  if (Array.isArray(line.words) && line.words.length > 0) {
    return line.words.map((word) => {
      const ws = Number.isFinite(Number(word.start)) ? Number(word.start) : start;
      const we = Number.isFinite(Number(word.end)) && Number(word.end) > ws ? Number(word.end) : ws + 0.01;
      return { text: String(word.text || ''), start: ws, end: we };
    });
  }
  return synthesize(String(line.text || ''), start, end);
}

/** Standard line-level LRC (with metadata header and optional translation lines). */
export function serializeLrc(doc, meta = {}) {
  assertExportable(doc);
  const out = metaHeaderLines(doc, meta);
  for (const line of doc.lines) {
    const stamp = '[' + formatLrcClock(line.start) + ']';
    out.push(stamp + String(line.text || ''));
    const trans = String(line.translation || '').replace(/[\r\n]+/g, ' ').trim();
    if (trans) out.push(stamp + trans);
  }
  return out.join('\n') + '\n';
}

/** Enhanced word-level LRC (`[mm:ss.xx]<mm:ss.xx>word...`). */
export function serializeEnhancedLrc(doc, meta = {}) {
  assertExportable(doc);
  const out = metaHeaderLines(doc, meta);
  for (const line of doc.lines) {
    const lineStamp = '[' + formatLrcClock(line.start) + ']';
    const words = wordsForExport(line);
    const body = words.map((word) => '<' + formatLrcClock(word.start) + '>' + word.text).join('');
    out.push(lineStamp + body);
    const trans = String(line.translation || '').replace(/[\r\n]+/g, ' ').trim();
    if (trans) out.push(lineStamp + trans);
  }
  return out.join('\n') + '\n';
}

/** NetEase YRC (`[lineStartMs,lineDurMs](wordStartMs,wordDurMs,0)word...`). */
export function serializeYrc(doc, meta = {}) {
  assertExportable(doc);
  const out = metaHeaderLines(doc, meta);
  for (const line of doc.lines) {
    const startMs = Math.max(0, Math.round((Number(line.start) || 0) * 1000));
    const endMs = Math.max(startMs + 1, Math.round((Number(line.end) || 0) * 1000));
    const durMs = Math.max(1, endMs - startMs);
    const words = wordsForExport(line);
    const body = words.map((word) => {
      const ws = Math.max(0, Math.round(word.start * 1000));
      const we = Math.max(ws + 1, Math.round(word.end * 1000));
      return '(' + ws + ',' + (we - ws) + ',0)' + word.text;
    }).join('');
    out.push('[' + startMs + ',' + durMs + ']' + body);
  }
  return out.join('\n') + '\n';
}

/** Lossless lyra.lyric.v1 JSON export (safe for re-importing). */
export function serializeJson(doc, meta = {}) {
  assertExportable(doc);
  const payload = {
    schema: SCHEMA,
    offsetMs: Math.round(Number(doc.offsetMs) || 0),
    lines: doc.lines,
    source: doc.source || { providerId: 'unknown', format: 'lrc', wordByWord: false },
  };
  const title = cleanMetaValue(meta.title || meta.name);
  const artist = cleanMetaValue(meta.artist || meta.singer);
  const album = cleanMetaValue(meta.album || meta.albumName);
  if (title || artist || album) {
    payload.meta = {};
    if (title) payload.meta.title = title;
    if (artist) payload.meta.artist = artist;
    if (album) payload.meta.album = album;
  }
  return JSON.stringify(payload, null, 2) + '\n';
}

/** Exports a LyricDoc in one of: lrc | elrc | yrc | json. */
export function exportLyric(doc, format = 'lrc', meta = {}) {
  assertExportable(doc);
  const kind = String(format || 'lrc').trim().toLowerCase();
  if (kind === 'lrc') {
    return { format: 'lrc', ext: '.lrc', mime: 'text/plain; charset=utf-8', content: serializeLrc(doc, meta) };
  }
  if (kind === 'elrc') {
    return { format: 'elrc', ext: '.lrc', mime: 'text/plain; charset=utf-8', content: serializeEnhancedLrc(doc, meta) };
  }
  if (kind === 'yrc') {
    return { format: 'yrc', ext: '.yrc', mime: 'text/plain; charset=utf-8', content: serializeYrc(doc, meta) };
  }
  if (kind === 'json') {
    return { format: 'json', ext: '.json', mime: 'application/json; charset=utf-8', content: serializeJson(doc, meta) };
  }
  throw new Error('不支持的导出格式：' + format);
}

/** Matches SongKey.TitleKey in src/SongKey.cs (strips bracketed suffixes, keeps letters/digits). */
export function normalizeTitleKey(title) {
  if (!title) return '';
  let out = '';
  let depth = 0;
  for (const ch of String(title).toLowerCase()) {
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【') { depth++; continue; }
    if (ch === ')' || ch === '）' || ch === ']' || ch === '】') { if (depth > 0) depth--; continue; }
    if (depth > 0) continue;
    if (/[\p{L}\p{N}]/u.test(ch)) out += ch;
  }
  return out;
}

/**
 * Validates and normalizes a manual lyric document (from JSON object/string or external .lrc/.yrc/.krc/.vtt).
 * Enforces monotonic timestamps, `line.text === words.map(w => w.text).join('')`,
 * and sets both `wordSync: 'manual'` and `wordByWord: true`.
 */
export function normalizeManualDoc(input, options = {}) {
  let doc;
  let manualFormat = '';
  let fromText = false;

  if (input && typeof input === 'object' && !Array.isArray(input)) {
    doc = input;
    manualFormat = 'json';
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) throw new Error('导入的歌词内容是空的');
    if (trimmed.startsWith('{')) {
      try { doc = JSON.parse(trimmed); }
      catch (err) { throw new Error('JSON 歌词解析失败：' + ((err && err.message) || err)); }
      manualFormat = 'json';
    } else {
      fromText = true;
      const hint = options.format ? String(options.format).trim().toLowerCase() : '';
      const detected = detectFormat(trimmed);
      const effectiveFormat = hint && hint !== 'elrc'
        ? (hint !== 'yrc' && detected === 'yrc' ? 'yrc'
          : (hint !== 'krc' && detected === 'krc' ? 'krc' : hint))
        : (hint === 'elrc' ? 'elrc' : detected);
      doc = parseLyric(trimmed, { providerId: options.providerId || 'manual', format: effectiveFormat });
      if (effectiveFormat === 'lrc' && doc.source && doc.source.wordByWord) {
        manualFormat = 'elrc';
      } else {
        manualFormat = effectiveFormat || detected;
      }
    }
  } else {
    throw new Error('手工歌词必须是文本或 JSON 文档');
  }

  if (!doc || !Array.isArray(doc.lines) || doc.lines.length === 0) {
    throw new Error('没有解析出有效的歌词行（需要带时间戳的 .lrc / .yrc / .json）');
  }

  const rawOffset = doc.offsetMs === undefined ? 0 : Number(doc.offsetMs);
  if (!Number.isFinite(rawOffset)) throw new Error('offsetMs 必须是有效数字');
  const offsetMs = Math.round(rawOffset);

  const normalizedLines = [];
  for (let i = 0; i < doc.lines.length; i++) {
    const line = doc.lines[i];
    if (!line || typeof line !== 'object') throw new Error('第 ' + (i + 1) + ' 行格式无效');

    const start = Number(line.start);
    const end = Number(line.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || !(end > start)) {
      throw new Error('第 ' + (i + 1) + ' 行起止时间无效（要求 0 <= start < end）');
    }
    if (i > 0 && start < normalizedLines[i - 1].start - 1e-6) {
      throw new Error('第 ' + (i + 1) + ' 行时间早于上一行，不是单调递增');
    }

    if (!Array.isArray(line.words) || line.words.length === 0) {
      throw new Error('第 ' + (i + 1) + ' 行缺少 words 字时间数组');
    }

    const words = [];
    for (let k = 0; k < line.words.length; k++) {
      const w = line.words[k];
      if (!w || typeof w !== 'object' || typeof w.text !== 'string') {
        throw new Error('第 ' + (i + 1) + ' 行第 ' + (k + 1) + ' 个字缺少 text');
      }
      const ws = Number(w.start);
      const we = Number(w.end);
      if (!Number.isFinite(ws) || !Number.isFinite(we) || !(we > ws)) {
        throw new Error('第 ' + (i + 1) + ' 行第 ' + (k + 1) + ' 个字起止时间无效（要求 start < end）');
      }
      if (ws < start - 1e-3) {
        throw new Error('第 ' + (i + 1) + ' 行第 ' + (k + 1) + ' 个字早于行起点');
      }
      if (k > 0 && ws < words[k - 1].start - 1e-6) {
        throw new Error('第 ' + (i + 1) + ' 行第 ' + (k + 1) + ' 个字时间早于上一字，不是单调递增');
      }
      words.push({ text: w.text, start: round(ws), end: round(we) });
    }

    const joined = words.map((w) => w.text).join('');
    const text = fromText ? joined : String(line.text || '');
    if (text !== joined) {
      throw new Error('第 ' + (i + 1) + ' 行文本与逐字拼接不一致（line.text !== words.join）');
    }

    normalizedLines.push({
      text,
      start: round(start),
      end: round(end),
      words,
      translation: typeof line.translation === 'string' ? line.translation : '',
    });
  }

  const prevSource = doc.source && typeof doc.source === 'object' ? doc.source : {};
  return {
    schema: SCHEMA,
    offsetMs,
    lines: normalizedLines,
    source: {
      providerId: options.providerId || prevSource.providerId || 'manual',
      format: prevSource.format || manualFormat || 'lrc',
      wordByWord: true,
      wordSync: 'manual',
      qsVersion: 3,
      manualAt: Date.now(),
      manualFormat: manualFormat || prevSource.manualFormat || prevSource.format || 'lrc',
    },
  };
}

/**
 * Pure CJK/kana/hangul/Latin-word tokenizer shared conceptually with widgets/lyric-tapper/tapper-core.js.
 * Guarantee: for any input string, tokenizeLyricText(text).join('') === String(text ?? '').
 */
export function tokenizeLyricText(text) {
  const str = String(text == null ? '' : text);
  if (!str) return [];

  const isCjk = (ch) => /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]/.test(ch);
  const isWordChar = (ch) => /[A-Za-z0-9]/.test(ch);
  const isJoiner = (ch) => ch === "'" || ch === '\u2019' || ch === '-';
  const isSpace = (ch) => ch === ' ' || ch === '\t';
  const isOpenPunct = (ch) => '([{（【《「『“‘'.indexOf(ch) >= 0;
  const isClosePunct = (ch) => ',.!?;:~…，。！？、；：）】》」』”’)]}'.indexOf(ch) >= 0;

  const tokens = [];
  let pendingPrefix = '';
  let i = 0;

  while (i < str.length) {
    const ch = str[i];

    if (isSpace(ch)) {
      let sp = '';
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
      let punct = '';
      while (i < str.length && (isClosePunct(str[i]) || isSpace(str[i]))) {
        punct += str[i];
        i++;
      }
      if (tokens.length > 0 && !pendingPrefix) tokens[tokens.length - 1] += punct;
      else pendingPrefix += punct;
      continue;
    }

    let core = '';
    if (isCjk(ch)) {
      core = ch;
      i++;
    } else if (isWordChar(ch)) {
      while (i < str.length) {
        const c = str[i];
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

    let trail = '';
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

/**
 * Pure-memory parser for local sibling lyric files (.yrc / .lrc / .krc / .vtt / lyra.lyric.v1 .json).
 * Unlike normalizeManualDoc, this preserves authentic `wordByWord` (plain LRC stays false so it
 * lights the whole line honestly rather than faking word-level sweep) and never writes to SQLite.
 */
export function parseLocalLyric(content, options = {}) {
  if (typeof content !== 'string') throw new Error('本地歌词必须是文本');
  const trimmed = content.trim();
  if (!trimmed) throw new Error('本地歌词文件是空的');

  const fileName = String(options.fileName || '');
  if (trimmed.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error('JSON 歌词解析失败：' + ((err && err.message) || err));
    }
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== SCHEMA
        || !Array.isArray(parsed.lines) || parsed.lines.length === 0) {
      throw new Error('不是有效的 lyra.lyric.v1 歌词文档');
    }
    const rawOffset = parsed.offsetMs === undefined ? 0 : Number(parsed.offsetMs);
    if (!Number.isFinite(rawOffset)) throw new Error('offsetMs 必须是有效数字');

    const lines = [];
    for (let i = 0; i < parsed.lines.length; i++) {
      const line = parsed.lines[i];
      if (!line || typeof line !== 'object') throw new Error('第 ' + (i + 1) + ' 行格式无效');
      const start = Number(line.start);
      const end = Number(line.end);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || !(end > start)) {
        throw new Error('第 ' + (i + 1) + ' 行起止时间无效');
      }
      if (i > 0 && start < lines[i - 1].start - 1e-6) {
        throw new Error('第 ' + (i + 1) + ' 行时间不是单调递增');
      }
      const lineText = String(line.text || '');
      let words;
      if (Array.isArray(line.words) && line.words.length > 0) {
        words = [];
        for (let k = 0; k < line.words.length; k++) {
          const w = line.words[k];
          if (!w || typeof w !== 'object' || typeof w.text !== 'string') {
            throw new Error('第 ' + (i + 1) + ' 行字词格式无效');
          }
          const ws = Number(w.start);
          const we = Number(w.end);
          if (!Number.isFinite(ws) || !Number.isFinite(we) || !(we > ws)) {
            throw new Error('第 ' + (i + 1) + ' 行字词起止时间无效');
          }
          words.push({ text: w.text, start: round(ws), end: round(we) });
        }
      } else {
        const synth = parseLyric('[00:00.00]' + lineText, { format: 'lrc' });
        const rawWords = synth.lines[0] ? synth.lines[0].words : [{ text: lineText, start: 0, end: end - start }];
        const span = Math.max(MIN_SPAN, end - start);
        const step = span / Math.max(1, rawWords.length);
        words = rawWords.map((w, idx) => ({
          text: w.text,
          start: round(start + idx * step),
          end: round(idx === rawWords.length - 1 ? end : start + (idx + 1) * step),
        }));
      }
      lines.push({
        text: lineText,
        start: round(start),
        end: round(end),
        words,
        translation: typeof line.translation === 'string' ? line.translation : '',
      });
    }

    const prevSource = parsed.source && typeof parsed.source === 'object' ? parsed.source : {};
    const wordByWord = typeof prevSource.wordByWord === 'boolean' ? prevSource.wordByWord : false;
    return {
      schema: SCHEMA,
      offsetMs: Math.round(rawOffset),
      lines,
      source: {
        providerId: 'local-file',
        format: prevSource.format || 'json',
        wordByWord,
        wordSync: 'local',
        localFormat: 'json',
        localFile: fileName,
      },
    };
  }

  const hint = options.format ? String(options.format).trim().toLowerCase() : '';
  const detected = detectFormat(trimmed);
  const effectiveFormat = hint && hint !== 'elrc'
    ? (hint !== 'yrc' && detected === 'yrc' ? 'yrc'
      : (hint !== 'krc' && detected === 'krc' ? 'krc' : hint))
    : (hint === 'elrc' ? 'lrc' : detected);

  const doc = parseLyric(trimmed, { providerId: 'local-file', format: effectiveFormat });
  if (!doc || !Array.isArray(doc.lines) || doc.lines.length === 0) {
    throw new Error('没有解析出有效的歌词行');
  }
  const wordByWord = !!(doc.source && doc.source.wordByWord);
  doc.source = {
    providerId: 'local-file',
    format: (doc.source && doc.source.format) || effectiveFormat || detected,
    wordByWord,
    wordSync: 'local',
    localFormat: (effectiveFormat === 'lrc' && wordByWord) ? 'elrc' : (effectiveFormat || detected),
    localFile: fileName,
  };
  return doc;
}
