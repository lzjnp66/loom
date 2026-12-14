/* §3.7 P1 · 音游引擎底座：四级自动生谱、自定义谱面与成绩存档（零 npm，懒建表）。
 *
 * 默认关闭（rhythm_enabled=0）：不创建 rhythm_score / rhythm_chart 表，所有业务路由返回 503。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { scoreAudioOnsets } from './rhythm-onset.mjs';

export const RHYTHM_CHART_SCHEMA = 'penguin.rhythm.chart/1';

const DIFFICULTY_MIN_GAP_MS = {
  easy: 320,
  normal: 210,
  hard: 145,
};

const GRADE_RANK = {
  S: 5,
  A: 4,
  B: 3,
  C: 2,
  D: 1,
};

const RHYTHM_DDL = `
create table if not exists rhythm_score (
  id          integer primary key autoincrement,
  track_key   text    not null,
  mode_id     text    not null,
  chart_hash  text    not null,
  best_score  integer not null default 0,
  best_combo  integer not null default 0,
  best_acc    real    not null default 0,
  best_grade  text    not null default 'C',
  play_count  integer not null default 0,
  updated_at  integer not null,
  unique(track_key, mode_id, chart_hash)
);

create table if not exists rhythm_chart (
  chart_id    text primary key,
  track_key   text not null,
  mode_id     text not null,
  name        text not null,
  author      text not null default '',
  difficulty  text not null default 'normal',
  chart_json  text not null,
  source_path text not null default '',
  updated_at  integer not null
);
create index if not exists idx_rhythm_chart_track on rhythm_chart(track_key, mode_id);
`;

export function normalizeDifficulty(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'easy' || s === 'hard') return s;
  return 'normal';
}

export function gradeForAcc(acc) {
  const n = Number(acc) || 0;
  if (n >= 95) return 'S';
  if (n >= 88) return 'A';
  if (n >= 75) return 'B';
  if (n >= 60) return 'C';
  return 'D';
}

function normalizeGrade(raw, acc) {
  const s = String(raw || '').trim().toUpperCase();
  if (GRADE_RANK[s]) return s;
  return gradeForAcc(acc);
}

function bestGradeOf(a, b) {
  const ra = GRADE_RANK[a] || 0;
  const rb = GRADE_RANK[b] || 0;
  return ra >= rb ? a : b;
}

function clampInt(val, fallback, min, max) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function computeChartHash(source, modeId, difficulty, notes) {
  const payload = JSON.stringify({
    source: String(source || 'fft'),
    modeId: String(modeId || '4k-fall'),
    difficulty: normalizeDifficulty(difficulty),
    notes: Array.isArray(notes) ? notes : [],
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

export function normalizeCustomChart(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.schema && raw.schema !== RHYTHM_CHART_SCHEMA) return null;
  if (!Array.isArray(raw.notes) || !raw.notes.length) return null;

  const lanes = clampInt(raw.lanes || options.lanes, 4, 1, 8);
  const modeId = String(raw.modeId || options.modeId || '4k-fall').trim() || '4k-fall';
  const difficulty = normalizeDifficulty(raw.difficulty || options.difficulty);
  const bpm = Math.max(40, Math.min(300, Number(raw.bpm) || 120));
  const offsetMs = Math.max(-2000, Math.min(2000, Math.round(Number(raw.offsetMs) || 0)));

  const notes = [];
  for (let i = 0; i < raw.notes.length; i++) {
    const n = raw.notes[i];
    if (!n || typeof n !== 'object') continue;
    const tMs = Math.round(Number(n.tMs));
    if (!Number.isFinite(tMs) || tMs < 0) continue;
    const lane = clampInt(n.lane, i % lanes, 0, lanes - 1);
    let type = String(n.type || 'tap').trim().toLowerCase();
    if (type !== 'hold' && type !== 'word') type = 'tap';
    const item = {
      id: String(n.id || ('n_' + i)),
      tMs,
      lane,
      type,
    };
    if (type === 'hold') {
      const endMs = Math.round(Number(n.endMs));
      if (Number.isFinite(endMs) && endMs > tMs + 120) {
        item.endMs = endMs;
      } else {
        item.type = 'tap';
      }
    }
    if (typeof n.text === 'string' && n.text.length > 0) item.text = n.text;
    if (Number.isFinite(Number(n.weight))) item.weight = Number(n.weight);
    notes.push(item);
  }
  if (!notes.length) return null;

  notes.sort((a, b) => (a.tMs - b.tMs) || (a.lane - b.lane));
  const chartHash = computeChartHash('custom', modeId, difficulty, notes);
  return {
    chartId: String(raw.chartId || ('custom:' + (options.trackKey || 'track') + ':' + chartHash)),
    source: 'custom',
    modeId,
    difficulty,
    lanes,
    bpm,
    offsetMs,
    name: String(raw.name || ''),
    author: String(raw.author || ''),
    chartHash,
    notes,
  };
}

function stableHashInt(text) {
  let h = 2166136261;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Tier 1: lyra.lyric.v1 word-level timeline -> deterministic notes.
 * Requires word-by-word timing (source.wordByWord !== false) and >= 8 timed words.
 */
export function generateChartFromLyric(doc, options = {}) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.lines) || !doc.lines.length) {
    return null;
  }
  if (doc.source && doc.source.wordByWord === false) {
    return null;
  }

  const lanes = clampInt(options.lanes, 4, 1, 8);
  const modeId = String(options.modeId || '4k-fall').trim() || '4k-fall';
  const difficulty = normalizeDifficulty(options.difficulty);
  const docOffsetMs = Number.isFinite(Number(doc.offsetMs)) ? Math.round(Number(doc.offsetMs)) : 0;

  const rawWords = [];
  for (let li = 0; li < doc.lines.length; li++) {
    const line = doc.lines[li];
    if (!line || !Array.isArray(line.words) || !line.words.length) continue;
    for (let wi = 0; wi < line.words.length; wi++) {
      const w = line.words[wi];
      if (!w || typeof w !== 'object') continue;
      const text = String(w.text || '').trim();
      if (!text) continue;
      let startMs = NaN;
      let durMs = 0;
      if (typeof w.t === 'number' && Number.isFinite(w.t)) {
        startMs = Math.round(w.t + docOffsetMs);
        durMs = Math.max(0, Math.round(Number(w.d) || 0));
      } else if (typeof w.start === 'number' && Number.isFinite(w.start)) {
        startMs = Math.round(w.start * 1000 + docOffsetMs);
        const endMs = typeof w.end === 'number' && Number.isFinite(w.end)
          ? Math.round(w.end * 1000 + docOffsetMs)
          : startMs;
        durMs = Math.max(0, endMs - startMs);
      }
      if (!Number.isFinite(startMs) || startMs < 0) continue;
      rawWords.push({ tMs: startMs, durMs, text, lineIndex: li });
    }
  }

  if (rawWords.length < 8) return null;
  rawWords.sort((a, b) => a.tMs - b.tMs);

  // Filter / merge < 110ms notes
  const merged = [];
  for (let i = 0; i < rawWords.length; i++) {
    const cur = rawWords[i];
    if (!merged.length) {
      merged.push({ ...cur });
      continue;
    }
    const prev = merged[merged.length - 1];
    if (cur.tMs - prev.tMs < 110) {
      prev.text = (prev.text + cur.text).trim();
      prev.durMs = Math.max(prev.durMs, (cur.tMs + cur.durMs) - prev.tMs);
    } else {
      merged.push({ ...cur });
    }
  }

  if (merged.length < 8) return null;

  const minGap = DIFFICULTY_MIN_GAP_MS[difficulty] || 210;
  const notes = [];
  let lastAcceptedMs = -10000;
  let lastLine = -1;
  let lane = stableHashInt(options.trackKey || 'lyric') % lanes;

  for (let i = 0; i < merged.length; i++) {
    const item = merged[i];
    if (item.tMs - lastAcceptedMs < minGap && notes.length > 0) {
      continue;
    }
    if (item.lineIndex !== lastLine) {
      lane = (stableHashInt(item.text + ':' + item.lineIndex) % lanes);
      lastLine = item.lineIndex;
    } else {
      const step = (stableHashInt(item.text + ':' + i) % 2 === 0) ? 1 : -1;
      lane = (lane + step + lanes) % lanes;
    }

    const note = {
      id: 'ly_' + notes.length,
      tMs: item.tMs,
      lane,
      type: item.durMs >= 650 ? 'hold' : 'tap',
      text: item.text,
    };
    if (note.type === 'hold') {
      note.endMs = item.tMs + Math.min(4000, item.durMs);
    }
    notes.push(note);
    lastAcceptedMs = item.tMs;
  }

  if (notes.length < 8) return null;
  const chartHash = computeChartHash('lyric', modeId, difficulty, notes);
  return {
    chartId: 'lyric:' + (options.trackKey || 'track') + ':' + chartHash,
    source: 'lyric',
    modeId,
    difficulty,
    lanes,
    bpm: Math.max(60, Math.min(240, Number(options.bpm) || 120)),
    offsetMs: 0,
    chartHash,
    notes,
  };
}

/**
 * Tier 2: M22 audio_analysis 10-byte frames ([8 bands, energy, beat]) -> deterministic notes.
 * Enforces Easy=320ms / Normal=210ms / Hard=145ms min-gap and at most 2-lane simultaneous chords.
 */
export function generateChartFromAudio(row, options = {}) {
  if (!row || !row.frames) return null;
  const buf = Buffer.isBuffer(row.frames)
    ? row.frames
    : Buffer.from(String(row.frames), 'base64');
  const frameCount = Math.floor(buf.length / 10);
  if (frameCount < 4) return null;

  const fps = Math.max(10, Math.min(120, Number(row.fps) || 30));
  const bpm = Math.max(40, Math.min(260, Number(row.bpm) || 120));
  const lanes = clampInt(options.lanes, 4, 1, 8);
  const modeId = String(options.modeId || '4k-fall').trim() || '4k-fall';
  const difficulty = normalizeDifficulty(options.difficulty);
  const minGap = DIFFICULTY_MIN_GAP_MS[difficulty] || 210;

  const onset = scoreAudioOnsets(buf, frameCount);
  const candidates = [];
  for (let f = 0; f < frameCount; f++) {
    const base = f * 10;
    const energy = buf[base + 8];
    const beat = buf[base + 9];
    const prevEnergy = f > 0 ? buf[(f - 1) * 10 + 8] : 0;
    const nextEnergy = f + 1 < frameCount ? buf[(f + 1) * 10 + 8] : 0;
    const flux = onset.scores[f];
    const prevFlux = f > 0 ? onset.scores[f - 1] : 0;
    const nextFlux = f + 1 < frameCount ? onset.scores[f + 1] : 0;
    const isBeat = beat > 0;
    const isStrongPeak = energy >= 145 && energy >= prevEnergy && energy > nextEnergy;
    const isFluxOnset = flux >= 95 && flux >= prevFlux && flux > nextFlux && energy >= 95;
    if (!isBeat && !isStrongPeak && !isFluxOnset) continue;

    let weighted = 0;
    let total = 0;
    for (let b = 0; b < 8; b++) {
      const v = buf[base + b];
      weighted += b * v;
      total += v;
    }
    const centroid = total > 0 ? (weighted / total) : ((f % 8));
    const lane = Math.max(0, Math.min(lanes - 1, Math.floor((centroid / 8) * lanes)));
    const tMs = Math.round((f * 1000) / fps);
    candidates.push({ tMs, lane, energy, isBeat, flux });
  }

  if (candidates.length < 4) return null;

  const notes = [];
  let lastMs = -10000;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (c.tMs - lastMs < minGap) continue;
    notes.push({
      id: 'au_' + notes.length,
      tMs: c.tMs,
      lane: c.lane,
      type: 'tap',
      weight: c.isBeat ? 1 : 0.7,
    });
    // Normal/Hard allow at most 2-lane chord on strong beats (never >2)
    if (lanes >= 2 && difficulty !== 'easy' && c.isBeat && c.energy >= 185) {
      const altLane = (c.lane + 2) % lanes;
      if (altLane !== c.lane) {
        notes.push({
          id: 'au_' + notes.length,
          tMs: c.tMs,
          lane: altLane,
          type: 'tap',
          weight: 0.8,
        });
      }
    }
    lastMs = c.tMs;
  }

  if (notes.length < 4) return null;
  notes.sort((a, b) => (a.tMs - b.tMs) || (a.lane - b.lane));
  const chartHash = computeChartHash('audio', modeId, difficulty, notes);
  return {
    chartId: 'audio:' + (options.trackKey || 'track') + ':' + chartHash,
    source: 'audio',
    modeId,
    difficulty,
    lanes,
    bpm,
    offsetMs: 0,
    onsetEngine: onset.engine,
    chartHash,
    notes,
  };
}

function readSiblingCustomChart(audioPath) {
  const clean = String(audioPath || '').trim();
  if (!clean || /^https?:/i.test(clean)) return null;
  try {
    const parsed = path.parse(clean);
    if (!parsed.dir || !parsed.name) return null;
    const candidate = path.join(parsed.dir, parsed.name + '.pwrhythm.json');
    if (!fs.existsSync(candidate)) return null;
    const raw = fs.readFileSync(candidate, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function createRhythm({ store, enabled = false, log = () => {} }) {
  let activeEnabled = !!enabled;
  let tablesReady = false;
  const db = store && store.db ? store.db : null;

  function hasTable(name) {
    if (!db) return false;
    try {
      const row = db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(String(name));
      return !!row;
    } catch {
      return false;
    }
  }

  function ensureTables() {
    if (!db || tablesReady) return;
    db.exec(RHYTHM_DDL);
    tablesReady = true;
  }

  function assertEnabled() {
    if (!activeEnabled) {
      const err = new Error('音游引擎未启用（rhythm_enabled=0）');
      err.code = 'RHYTHM_DISABLED';
      throw err;
    }
  }

  function getOrGenerateChart(params = {}) {
    assertEnabled();
    const trackKey = String(params.trackKey || '').trim();
    const modeId = String(params.modeId || '4k-fall').trim() || '4k-fall';
    const difficulty = normalizeDifficulty(params.difficulty);
    const lanes = clampInt(params.lanes, 4, 1, 8);
    const audioPath = String(params.audioPath || '').trim();

    // Tier 0: DB custom chart -> sibling <song>.pwrhythm.json
    if (trackKey && hasTable('rhythm_chart')) {
      const row = db.prepare(
        'select chart_id as chartId, name, author, difficulty, chart_json as chartJson from rhythm_chart '
        + 'where track_key = ? and mode_id = ? order by updated_at desc limit 1'
      ).get(trackKey, modeId);
      if (row && row.chartJson) {
        try {
          const parsed = JSON.parse(row.chartJson);
          const custom = normalizeCustomChart(parsed, {
            trackKey,
            modeId,
            difficulty: row.difficulty || difficulty,
            lanes,
          });
          if (custom) {
            custom.chartId = row.chartId || custom.chartId;
            return custom;
          }
        } catch { /* fall through */ }
      }
    }

    if (audioPath) {
      const sibling = readSiblingCustomChart(audioPath);
      const custom = normalizeCustomChart(sibling, { trackKey, modeId, difficulty, lanes });
      if (custom) return custom;
    }

    // Tier 1: lyra.lyric.v1 word timeline (explicit doc -> lyric_manual -> lyric)
    let lyricDoc = params.lyricDoc || null;
    if (!lyricDoc && trackKey && store) {
      if (typeof store.getManualLyric === 'function') {
        lyricDoc = store.getManualLyric(trackKey);
      }
      if (!lyricDoc && typeof store.getLyric === 'function') {
        lyricDoc = store.getLyric(trackKey);
      }
    }
    let audioRow = null;
    if (trackKey && hasTable('audio_analysis')) {
      audioRow = db.prepare('select frames, fps, bpm from audio_analysis where track_key = ?').get(trackKey) || null;
    }

    const fromLyric = generateChartFromLyric(lyricDoc, {
      trackKey,
      modeId,
      difficulty,
      lanes,
      bpm: audioRow ? audioRow.bpm : 120,
    });
    if (fromLyric) return fromLyric;

    // Tier 2: M22 audio_analysis
    const fromAudio = generateChartFromAudio(audioRow, {
      trackKey,
      modeId,
      difficulty,
      lanes,
    });
    if (fromAudio) return fromAudio;

    // Tier 3: live FFT fallback
    return {
      chartId: 'fft:' + (trackKey || 'standby'),
      source: 'fft',
      modeId,
      difficulty,
      lanes,
      bpm: audioRow && audioRow.bpm ? Number(audioRow.bpm) : 120,
      offsetMs: 0,
      chartHash: computeChartHash('fft', modeId, difficulty, []),
      notes: [],
    };
  }

  function saveCustomChart(payload = {}) {
    assertEnabled();
    const trackKey = String(payload.trackKey || '').trim();
    if (!trackKey) throw new Error('缺少 trackKey');
    const normalized = normalizeCustomChart(payload, {
      trackKey,
      modeId: payload.modeId || '4k-fall',
      difficulty: payload.difficulty || 'normal',
      lanes: payload.lanes || 4,
    });
    if (!normalized) {
      throw new Error('谱面格式无效（需 schema=' + RHYTHM_CHART_SCHEMA + ' 且含有效音符）');
    }
    ensureTables();
    const chartId = String(payload.chartId || normalized.chartId);
    const now = Date.now();
    const storedJson = JSON.stringify({
      schema: RHYTHM_CHART_SCHEMA,
      modeId: normalized.modeId,
      difficulty: normalized.difficulty,
      lanes: normalized.lanes,
      bpm: normalized.bpm,
      offsetMs: normalized.offsetMs,
      name: normalized.name || payload.name || trackKey,
      author: normalized.author || payload.author || '',
      notes: normalized.notes,
    });
    db.prepare(
      'insert into rhythm_chart(chart_id, track_key, mode_id, name, author, difficulty, chart_json, source_path, updated_at) '
      + 'values(?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict(chart_id) do update set '
      + 'track_key = excluded.track_key, mode_id = excluded.mode_id, name = excluded.name, '
      + 'author = excluded.author, difficulty = excluded.difficulty, chart_json = excluded.chart_json, '
      + 'source_path = excluded.source_path, updated_at = excluded.updated_at'
    ).run(
      chartId,
      trackKey,
      normalized.modeId,
      String(payload.name || normalized.name || trackKey),
      String(payload.author || normalized.author || ''),
      normalized.difficulty,
      storedJson,
      String(payload.sourcePath || ''),
      now
    );
    log('rhythm: saved chart ' + chartId + ' notes=' + normalized.notes.length);
    return {
      ok: true,
      chartId,
      chartHash: normalized.chartHash,
      notesCount: normalized.notes.length,
    };
  }

  function saveScore(payload = {}) {
    assertEnabled();
    const trackKey = String(payload.trackKey || '').trim();
    const modeId = String(payload.modeId || '4k-fall').trim() || '4k-fall';
    const chartHash = String(payload.chartHash || 'fft').trim() || 'fft';
    if (!trackKey) throw new Error('缺少 trackKey');

    const score = Math.max(0, Math.round(Number(payload.score) || 0));
    const maxCombo = Math.max(0, Math.round(Number(payload.maxCombo) || 0));
    const acc = Math.max(0, Math.min(100, Math.round((Number(payload.acc) || 0) * 100) / 100));
    const grade = normalizeGrade(payload.grade, acc);
    const now = Date.now();

    ensureTables();
    const prev = db.prepare(
      'select id, best_score as bestScore, best_combo as bestCombo, best_acc as bestAcc, best_grade as bestGrade, play_count as playCount '
      + 'from rhythm_score where track_key = ? and mode_id = ? and chart_hash = ?'
    ).get(trackKey, modeId, chartHash);

    let isNewBest = false;
    if (!prev) {
      isNewBest = score > 0;
      db.prepare(
        'insert into rhythm_score(track_key, mode_id, chart_hash, best_score, best_combo, best_acc, best_grade, play_count, updated_at) '
        + 'values(?, ?, ?, ?, ?, ?, ?, 1, ?)'
      ).run(trackKey, modeId, chartHash, score, maxCombo, acc, grade, now);
    } else {
      isNewBest = score > Number(prev.bestScore);
      const nextScore = Math.max(Number(prev.bestScore) || 0, score);
      const nextCombo = Math.max(Number(prev.bestCombo) || 0, maxCombo);
      const nextAcc = Math.max(Number(prev.bestAcc) || 0, acc);
      const nextGrade = bestGradeOf(String(prev.bestGrade || 'C'), grade);
      db.prepare(
        'update rhythm_score set best_score = ?, best_combo = ?, best_acc = ?, best_grade = ?, '
        + 'play_count = play_count + 1, updated_at = ? where id = ?'
      ).run(nextScore, nextCombo, nextAcc, nextGrade, now, prev.id);
    }

    const record = db.prepare(
      'select track_key as trackKey, mode_id as modeId, chart_hash as chartHash, best_score as bestScore, '
      + 'best_combo as bestCombo, best_acc as bestAcc, best_grade as bestGrade, play_count as playCount, updated_at as updatedAt '
      + 'from rhythm_score where track_key = ? and mode_id = ? and chart_hash = ?'
    ).get(trackKey, modeId, chartHash);
    return { record, isNewBest };
  }

  function listScores({ trackKey = '', modeId = '', limit = 50 } = {}) {
    assertEnabled();
    if (!hasTable('rhythm_score')) return [];
    const cap = clampInt(limit, 50, 1, 200);
    const tk = String(trackKey || '').trim();
    const md = String(modeId || '').trim();
    if (tk && md) {
      return db.prepare(
        'select track_key as trackKey, mode_id as modeId, chart_hash as chartHash, best_score as bestScore, '
        + 'best_combo as bestCombo, best_acc as bestAcc, best_grade as bestGrade, play_count as playCount, updated_at as updatedAt '
        + 'from rhythm_score where track_key = ? and mode_id = ? order by updated_at desc limit ?'
      ).all(tk, md, cap);
    }
    if (tk) {
      return db.prepare(
        'select track_key as trackKey, mode_id as modeId, chart_hash as chartHash, best_score as bestScore, '
        + 'best_combo as bestCombo, best_acc as bestAcc, best_grade as bestGrade, play_count as playCount, updated_at as updatedAt '
        + 'from rhythm_score where track_key = ? order by updated_at desc limit ?'
      ).all(tk, cap);
    }
    return db.prepare(
      'select track_key as trackKey, mode_id as modeId, chart_hash as chartHash, best_score as bestScore, '
      + 'best_combo as bestCombo, best_acc as bestAcc, best_grade as bestGrade, play_count as playCount, updated_at as updatedAt '
      + 'from rhythm_score order by updated_at desc limit ?'
    ).all(cap);
  }

  function exportChart(params = {}) {
    assertEnabled();
    const chart = getOrGenerateChart(params);
    const exportObj = {
      schema: RHYTHM_CHART_SCHEMA,
      chartId: chart.chartId,
      trackKey: String(params.trackKey || '').trim(),
      modeId: chart.modeId,
      name: String(chart.name || params.name || params.trackKey || 'Untitled'),
      author: String(chart.author || params.author || 'Penguin Wall'),
      difficulty: chart.difficulty,
      lanes: chart.lanes,
      bpm: chart.bpm,
      offsetMs: Number(chart.offsetMs) || 0,
      source: chart.source,
      notes: Array.isArray(chart.notes) ? chart.notes : [],
    };
    return {
      ok: true,
      source: chart.source,
      notesCount: exportObj.notes.length,
      chart: exportObj,
      json: JSON.stringify(exportObj, null, 2),
    };
  }

  function listCustomCharts({ trackKey = '', modeId = '', limit = 50 } = {}) {
    assertEnabled();
    if (!hasTable('rhythm_chart')) return [];
    const cap = clampInt(limit, 50, 1, 200);
    const tk = String(trackKey || '').trim();
    const md = String(modeId || '').trim();
    if (tk && md) {
      return db.prepare(
        'select chart_id as chartId, track_key as trackKey, mode_id as modeId, name, author, difficulty, source_path as sourcePath, updated_at as updatedAt '
        + 'from rhythm_chart where track_key = ? and mode_id = ? order by updated_at desc limit ?'
      ).all(tk, md, cap);
    }
    if (tk) {
      return db.prepare(
        'select chart_id as chartId, track_key as trackKey, mode_id as modeId, name, author, difficulty, source_path as sourcePath, updated_at as updatedAt '
        + 'from rhythm_chart where track_key = ? order by updated_at desc limit ?'
      ).all(tk, cap);
    }
    return db.prepare(
      'select chart_id as chartId, track_key as trackKey, mode_id as modeId, name, author, difficulty, source_path as sourcePath, updated_at as updatedAt '
      + 'from rhythm_chart order by updated_at desc limit ?'
    ).all(cap);
  }

  function deleteCustomChart(chartId) {
    assertEnabled();
    const id = String(chartId || '').trim();
    if (!id) throw new Error('缺少 chartId');
    if (!hasTable('rhythm_chart')) return { ok: true, deleted: 0 };
    const res = db.prepare('delete from rhythm_chart where chart_id = ?').run(id);
    return { ok: true, deleted: Number(res && res.changes) || 0 };
  }

  return {
    isEnabled() {
      return activeEnabled;
    },
    setEnabled(next) {
      activeEnabled = !!next;
      log('rhythm: sidecar ' + (activeEnabled ? 'enabled' : 'disabled'));
      return activeEnabled;
    },
    getOrGenerateChart,
    saveCustomChart,
    exportChart,
    listCustomCharts,
    deleteCustomChart,
    saveScore,
    listScores,
  };
}
