/* Lyric service pipeline: 4-stage resolution for /v1/lyric.
 *
 * Stage 1: Manual-first (lyric_manual for lx:<source>:<id> & cross-source lx:<origSource>:<origId>,
 *          plus 4 overwrite guardrails).
 * Stage 2: Cache & cross-source yrc/krc reuse (isCacheStale with qsVersion === 3, persist durationMs,
 *          and reuse origSource:origId cached verbatim lyrics within 5000ms duration diff).
 * Stage 3: Waterfall (lx.ask filtered only when supports/sources explicitly excludes 'lyric',
 *          platform fallback source -> origSource -> cross-platform search ['wy','tx','kg'],
 *          KG KRC upgrade, and kw/tx line-LRC -> wy/kg verbatim upgrade).
 * Stage 4: Qishu enhancement policy via resolveQsPolicy({ qsParam, qsAuto }).
 */

import { parseLyric, mergeTranslation, detectFormat, normalizeTitleKey } from './lyric.mjs';

export const QS_VERSION = 3;
const QS_MISS_RETRY_MS = 7 * 24 * 3600 * 1000;
const DURATION_DIFF_MAX_MS = 5000;

export function resolveQsPolicy({ qsParam = null, qsAuto = false } = {}) {
  const raw = qsParam === undefined ? null : qsParam;
  const qsMode = raw === null
    ? (qsAuto ? 'auto' : 'off')
    : (raw === 'auto' || raw === 'off' ? raw : 'forced');
  const qsExplicit = raw !== null;
  return {
    qsMode,
    qsExplicit,
    forcedId: qsMode === 'forced' ? String(raw) : null,
    shouldTry(doc) {
      if (!doc || !doc.source || !Array.isArray(doc.lines) || doc.lines.length === 0) return false;
      if (qsMode === 'off') return false;
      const ws = doc.source.wordSync;
      if (ws === 'yrc' || ws === 'krc') return qsExplicit;
      return true;
    },
  };
}

export function isCacheStale(cached, { source = '', qsLyric = null, lyricKgKrc = true, now = Date.now() } = {}) {
  if (!cached) return true;
  const src = cached.source;
  if (!src) return true;
  if (src.wordSync === 'manual') return false;
  if (!src.wordSync) return true;
  const qsRetry = Boolean(qsLyric)
    && src.wordSync === 'lrc-only'
    && !(src.qsMiss && now - src.qsMiss < QS_MISS_RETRY_MS);
  const staleVersion = src.qsVersion !== QS_VERSION;
  const kgRetry = source === 'kg'
    && Boolean(lyricKgKrc)
    && src.wordSync === 'lrc-only'
    && !src.kgKrcChecked;
  return Boolean(qsRetry || staleVersion || kgRetry);
}

export function createLyricService({
  store,
  lx = null,
  lyricApi = null,
  search = null,
  qsLyric = null,
  qsAuto = false,
  lyricManualIo = true,
  lyricKgKrc = true,
} = {}) {
  return { getLyric };

  async function getLyric({
    source = '',
    id = '',
    musicInfo = {},
    origSource = '',
    origId = '',
    qsParam = null,
    fromDefault = false,
    refresh = false,
    format: hintedFormat = undefined,
  } = {}) {
    const key = lyricKeyOf(source, id);
    const hasOrig = Boolean(origSource && origId && (origSource !== source || origId !== id));
    const origKey = hasOrig ? lyricKeyOf(origSource, origId) : '';
    const reqDurationMs = extractDurationMs(musicInfo);

    // ---- Stage 1: Manual-first ------------------------------------------------
    let manualDoc = null;
    if (lyricManualIo) {
      manualDoc = readManual(store, key);
      if (!manualDoc && origKey) {
        manualDoc = readManual(store, origKey);
      }
    }
    if (manualDoc && (qsParam === null || qsParam === 'manual' || fromDefault)) {
      if (manualDoc.source) {
        manualDoc.source.wordSync = 'manual';
        manualDoc.source.wordByWord = true;
      }
      return {
        status: 200,
        body: { ok: true, doc: manualDoc, cached: true, manual: true, from: 'manual' },
      };
    }
    if (qsParam === 'manual') {
      return { status: 404, body: { ok: false, error: '这首歌还没有手工歌词' } };
    }
    if (source === 'file') {
      return { status: 200, body: { ok: true, doc: null, reason: '本地文件暂无手工歌词' } };
    }
    if (!lx && !lyricApi) {
      return { status: 503, body: { ok: false, error: 'lx 音源未启用' } };
    }

    // ---- Stage 2: Cache & cross-source yrc/krc reuse --------------------------
    let cached = null;
    if (!refresh && qsParam === null) {
      cached = store.getLyric(key);
      // In-table guardrail: wordSync='manual' in lyric table is immune to any staleness check.
      const isManualCached = Boolean(cached && cached.source && cached.source.wordSync === 'manual');
      if (isManualCached) {
        if (cached.source.wordByWord !== true) {
          cached.source.wordByWord = true;
          store.putLyric(key, cached);
        }
        return {
          status: 200,
          body: { ok: true, doc: cached, cached: true, manual: true, from: 'manual' },
        };
      }

      const stale = isCacheStale(cached, { source, qsLyric, lyricKgKrc });
      const cachedSync = cached && cached.source && cached.source.wordSync;

      // Cross-source origSource:origId cached yrc/krc reuse when main source missed or is only lrc-only.
      if (origKey && (!cached || cachedSync === 'lrc-only')) {
        const origCached = store.getLyric(origKey);
        const origSync = origCached && origCached.source && origCached.source.wordSync;
        if (origCached && (origSync === 'yrc' || origSync === 'krc')) {
          const origDurationMs = Number(origCached.source.durationMs) || 0;
          if (durationsCompatible(reqDurationMs, origDurationMs, DURATION_DIFF_MAX_MS)) {
            return {
              status: 200,
              body: { ok: true, doc: origCached, cached: true, from: 'orig-cache' },
            };
          }
        }
      }

      if (cached && !stale) {
        if (cached.source && cached.source.wordSync === 'qs' && cached.source.wordByWord !== true) {
          cached.source.wordByWord = true;
          store.putLyric(key, cached);
        }
        return { status: 200, body: { ok: true, doc: cached, cached: true } };
      }
    }

    // ---- Stage 3: Lyric source waterfall --------------------------------------
    let raw = null;
    let askError = null;
    if (canLxAskLyric(lx, source)) {
      try {
        raw = await lx.ask(source, 'lyric', { musicInfo });
      } catch (error) {
        if (cached) {
          return { status: 200, body: { ok: true, doc: cached, cached: true, stale: true } };
        }
        if (error && error.pending) {
          return {
            status: 404,
            body: { ok: false, pending: true, error: String(error.message || error) },
          };
        }
        if (!lyricApi) {
          return {
            status: 502,
            body: { ok: false, pending: false, error: String((error && error.message) || error) },
          };
        }
        askError = error;
      }
    }

    let text = typeof raw === 'string' ? raw : (raw && (raw.lxlyric || raw.lyric)) || '';
    let tlyric = (raw && typeof raw === 'object' && raw.tlyric) || '';
    let from = 'script';
    let fallbackLrc = '';
    let fallbackFrom = 'script';
    let triedOrigInFallback = false;

    if (!hasPlayableLines(text) && lyricApi) {
      let picked = await tryPlatformLyric(lyricApi, source, musicInfo);
      if (!picked && hasOrig) {
        triedOrigInFallback = true;
        picked = await tryPlatformLyric(lyricApi, origSource, {
          ...musicInfo,
          id: origId,
          songmid: origId,
          hash: origId,
        });
      }
      if (!picked && search && musicInfo.name) {
        const triedPlatforms = new Set([source]);
        if (origSource) triedPlatforms.add(origSource);
        const query = (musicInfo.name + ' ' + (musicInfo.singer || '')).trim();
        for (const plat of ['wy', 'tx', 'kg']) {
          if (triedPlatforms.has(plat)) continue;
          triedPlatforms.add(plat);
          try {
            const foundSearch = await search.search(plat, query, 5);
            const hit = pickSameTitleHit(foundSearch && foundSearch.tracks, musicInfo.name, musicInfo.singer);
            if (hit) {
              picked = await tryPlatformLyric(lyricApi, plat, hit);
              if (picked) break;
            }
          } catch {
            // cross-platform fallback best-effort
          }
        }
      }
      if (picked) {
        fallbackLrc = picked.fallbackLrc;
        fallbackFrom = picked.fallbackFrom;
        text = picked.text;
        tlyric = picked.tlyric || tlyric;
        from = picked.from;
      }
    } else if (text && source === 'kg' && lyricKgKrc && lyricApi && detectFormat(text) === 'lrc') {
      const scriptDoc = parseLyric(text, { format: 'lrc' });
      if (!scriptDoc.source || !scriptDoc.source.wordByWord) {
        fallbackLrc = text;
        fallbackFrom = 'script';
        try {
          const found = await lyricApi.fetchLyric(source, musicInfo);
          if (found && found.krc) {
            text = found.krc;
            tlyric = found.tlyric || tlyric;
            from = 'platform-krc';
          }
        } catch {
          // keep script LRC silently on KG KRC upgrade failure
        }
      }
    }

    // Additional verbatim upgrade when kw/tx yields only line-level LRC.
    if (
      (source === 'kw' || source === 'tx')
      && lyricApi
      && hasPlayableLines(text)
      && detectFormat(text) === 'lrc'
    ) {
      const lrcCheck = parseLyric(text, { format: 'lrc' });
      if (!lrcCheck.source || !lrcCheck.source.wordByWord) {
        const canTryOrig = !triedOrigInFallback && hasOrig && (origSource === 'wy' || (origSource === 'kg' && lyricKgKrc));
        const canTrySearch = Boolean(search && musicInfo.name);
        if (canTryOrig || canTrySearch) {
          const upgraded = await tryUpgradeToVerbatim({
            lyricApi,
            search,
            musicInfo,
            reqDurationMs,
            origSource: canTryOrig ? origSource : '',
            origId: canTryOrig ? origId : '',
            lyricKgKrc,
          });
          if (upgraded) {
            fallbackLrc = text;
            fallbackFrom = from;
            text = upgraded.text;
            tlyric = upgraded.tlyric || tlyric;
            from = upgraded.from;
          }
        }
      }
    }

    if (!text) {
      if (cached) {
        return { status: 200, body: { ok: true, doc: cached, cached: true, stale: true } };
      }
      if (askError) {
        return {
          status: 502,
          body: { ok: false, pending: false, error: String((askError && askError.message) || askError) },
        };
      }
      return { status: 200, body: { ok: true, doc: null, reason: '音源没给歌词' } };
    }

    const detected = detectFormat(text);
    const format = hintedFormat && hintedFormat !== 'yrc' && hintedFormat !== 'krc'
      && (detected === 'yrc' || detected === 'krc')
      ? detected
      : hintedFormat;

    let doc = null;
    try {
      doc = parseLyric(text, { providerId: 'lx:' + source, format });
    } catch {
      doc = null;
    }
    if ((!doc || !doc.lines.length || (from === 'platform-krc' && (!doc.source || !doc.source.wordByWord))) && fallbackLrc) {
      doc = parseLyric(fallbackLrc, { providerId: 'lx:' + source });
      from = fallbackFrom;
    }
    if (!doc) doc = parseLyric('', { providerId: 'lx:' + source });
    if (tlyric) mergeTranslation(doc, tlyric);

    if (doc.source) {
      doc.source.wordSync = doc.source.format === 'yrc'
        ? 'yrc'
        : (doc.source.format === 'krc' ? 'krc' : 'lrc-only');
      doc.source.qsVersion = QS_VERSION;
      if (reqDurationMs > 0) doc.source.durationMs = reqDurationMs;
      if (source === 'kg' && lyricKgKrc && doc.source.wordSync === 'lrc-only') {
        doc.source.kgKrcChecked = true;
      }
    }

    // ---- Stage 4: Qishu enhancement -------------------------------------------
    const qsPolicy = resolveQsPolicy({ qsParam, qsAuto });
    const qsUse = Boolean(qsLyric) && qsPolicy.shouldTry(doc);
    if (doc.source && qsPolicy.qsMode === 'off') doc.source.wordSync = doc.source.wordSync || 'lrc-only';
    if (qsUse) {
      const added = await qsLyric.enhance(doc, {
        name: musicInfo.name,
        singer: musicInfo.singer,
        interval: musicInfo.interval,
      }, qsPolicy.forcedId);
      if (added && added.ok) {
        doc.source.wordSync = 'qs';
        doc.source.wordByWord = true;
        doc.source.qsTrackId = added.id;
        doc.source.qsMatched = added.matched;
        doc.source.qsForced = qsPolicy.qsMode === 'forced';
      } else {
        doc.source.qsMiss = Date.now();
        if (qsPolicy.qsMode === 'forced') doc.source.qsForcedMiss = String(qsParam).slice(0, 120);
      }
    }

    if (doc.lines.length) {
      const existing = store.getLyric(key);
      if (!(existing && existing.source && existing.source.wordSync === 'manual')) {
        store.putLyric(key, doc);
      }
    }

    return {
      status: 200,
      body: {
        ok: true,
        doc,
        cached: false,
        from,
        translated: doc.lines.filter((line) => line.translation).length,
      },
    };
  }
}

async function tryUpgradeToVerbatim({
  lyricApi,
  search,
  musicInfo,
  reqDurationMs,
  origSource,
  origId,
  lyricKgKrc,
}) {
  const tried = new Set();

  if (origSource && origId) {
    tried.add(origSource);
    try {
      const found = await lyricApi.fetchLyric(origSource, {
        ...musicInfo,
        id: origId,
        songmid: origId,
        hash: origId,
      });
      const picked = pickVerbatimOnly(found, origSource, lyricKgKrc);
      if (picked) return picked;
    } catch {
      // ignore, keep LRC fallback
    }
  }

  if (search && musicInfo.name) {
    const query = (musicInfo.name + ' ' + (musicInfo.singer || '')).trim();
    const candidates = lyricKgKrc ? ['wy', 'kg'] : ['wy'];
    for (const plat of candidates) {
      if (tried.has(plat)) continue;
      tried.add(plat);
      try {
        const foundSearch = await search.search(plat, query, 5);
        const hit = pickSameTitleHit(foundSearch && foundSearch.tracks, musicInfo.name, musicInfo.singer);
        if (!hit) continue;
        const hitDurationMs = extractDurationMs(hit);
        if (!durationsCompatible(reqDurationMs, hitDurationMs, DURATION_DIFF_MAX_MS)) continue;
        const found = await lyricApi.fetchLyric(plat, hit);
        const picked = pickVerbatimOnly(found, plat, lyricKgKrc);
        if (picked) return picked;
      } catch {
        // ignore, keep LRC fallback
      }
    }
  }

  return null;
}

function pickVerbatimOnly(found, plat, lyricKgKrc) {
  if (!found) return null;
  if (found.yrc && hasPlayableLines(found.yrc)) {
    return { text: found.yrc, tlyric: found.tlyric || '', from: 'platform-yrc' };
  }
  if ((plat === 'kg' ? lyricKgKrc : true) && found.krc && hasPlayableLines(found.krc)) {
    return { text: found.krc, tlyric: found.tlyric || '', from: 'platform-krc' };
  }
  return null;
}

function canLxAskLyric(lx, source) {
  if (!lx || typeof lx.ask !== 'function') return false;
  if (typeof lx.supports === 'function') {
    return Boolean(lx.supports(source, 'lyric'));
  }
  if (typeof lx.sources === 'function') {
    const srcs = lx.sources();
    if (!Array.isArray(srcs) || srcs.length === 0) return false;
    return srcs.some((s) => {
      if (!s || !s.sources) return false;
      const entry = s.sources[source];
      if (!entry) return false;
      const actions = Array.isArray(entry) ? entry : (Array.isArray(entry.actions) ? entry.actions : null);
      if (!actions) return true;
      return actions.includes('lyric');
    });
  }
  return true;
}

function lyricKeyOf(source, id) {
  return source === 'file' ? ('file:' + id) : ('lx:' + source + ':' + id);
}

function readManual(store, key) {
  if (!store || typeof store.getManualLyric !== 'function') return null;
  return store.getManualLyric(key);
}

function extractDurationMs(info) {
  if (!info || typeof info !== 'object') return 0;
  if (Number(info.durationMs) > 0) return Math.round(Number(info.durationMs));
  const raw = Number(info.duration ?? info.interval) || 0;
  if (!(raw > 0)) return 0;
  return raw < 10000 ? Math.round(raw * 1000) : Math.round(raw);
}

function durationsCompatible(msA, msB, maxDiffMs = DURATION_DIFF_MAX_MS) {
  if (!(msA > 0) || !(msB > 0)) return true;
  return Math.abs(msA - msB) <= maxDiffMs;
}

function hasPlayableLines(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  try {
    const parsed = parseLyric(text);
    return Boolean(parsed && Array.isArray(parsed.lines) && parsed.lines.length > 0);
  } catch {
    return false;
  }
}

function pickFoundLyric(found) {
  if (!found || (!found.yrc && !found.krc && !found.lyric)) return null;
  const lrcOk = found.lyric && hasPlayableLines(found.lyric);
  const fallbackLrc = lrcOk ? found.lyric : '';
  const fallbackFrom = 'platform';
  if (found.yrc && hasPlayableLines(found.yrc)) {
    return { text: found.yrc, tlyric: found.tlyric || '', from: 'platform-yrc', fallbackLrc, fallbackFrom };
  }
  if (found.krc && hasPlayableLines(found.krc)) {
    return { text: found.krc, tlyric: found.tlyric || '', from: 'platform-krc', fallbackLrc, fallbackFrom };
  }
  if (lrcOk) {
    return { text: found.lyric, tlyric: found.tlyric || '', from: 'platform', fallbackLrc, fallbackFrom };
  }
  return null;
}

async function tryPlatformLyric(lyricApi, plat, info) {
  if (!lyricApi || !plat || !info) return null;
  try {
    const found = await lyricApi.fetchLyric(plat, info);
    return pickFoundLyric(found);
  } catch {
    return null;
  }
}

function pickSameTitleHit(hits, name, singer) {
  if (!Array.isArray(hits) || !hits.length || !name) return null;
  const wantedTitle = normalizeTitleKey(name);
  if (!wantedTitle) return null;
  const matched = hits.filter((hit) => hit && normalizeTitleKey(hit.name) === wantedTitle);
  if (!matched.length) return null;
  const wantedSinger = normalizeTitleKey(singer);
  if (wantedSinger) {
    const singerHit = matched.find((hit) => {
      const s = normalizeTitleKey(hit.singer);
      return s && (s.includes(wantedSinger) || wantedSinger.includes(s));
    });
    if (singerHit) return singerHit;
  }
  return matched[0];
}
