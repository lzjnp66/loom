/* Unified Music URL Resolver:
 * - Coordinates official account direct links (wy/tx), multi-script LX resolution & health reporting,
 *   lightweight audio URL probing with 60s positive cache & 120s dead-URL circuit breaker,
 *   and parallel cross-platform fallback switching with explicit failure attribution.
 */

import { probeAudioUrl as defaultProbeAudioUrl } from './proxy.mjs';
import { normalizeTitleKey } from './lyric.mjs';

const PROBE_POSITIVE_TTL_MS = 60 * 1000;
const PROBE_POSITIVE_MAX = 200;
const DEAD_URL_TTL_MS = 120 * 1000;
const DEAD_URL_MAX = 300;
const DEAD_HOST_TTL_MS = 60 * 1000;
const DEAD_HOST_MAX = 100;
const STEP_B_PLATFORMS = ['wy', 'tx', 'kw', 'kg'];
const STEP_B_SEARCH_TIMEOUT_MS = 5000;

const ACCOUNT_QUALITY_MAP = {
  '128k': 'standard',
  standard: 'standard',
  '320k': 'exhigh',
  exhigh: 'exhigh',
  flac: 'lossless',
  lossless: 'lossless',
  flac24bit: 'hires',
  hires: 'hires',
};

const LX_QUALITY_MAP = {
  standard: '128k',
  '128k': '128k',
  exhigh: '320k',
  '320k': '320k',
  lossless: 'flac',
  flac: 'flac',
  hires: 'flac24bit',
  flac24bit: 'flac24bit',
};

export function normalizeAccountQuality(quality) {
  const key = String(quality || '').trim().toLowerCase();
  return ACCOUNT_QUALITY_MAP[key] || 'exhigh';
}

export function normalizeLxQuality(quality) {
  const key = String(quality || '').trim().toLowerCase();
  return LX_QUALITY_MAP[key] || '320k';
}

function normalizeSource(source) {
  const s = String(source || '').trim().toLowerCase();
  if (s === 'qq') return 'tx';
  return s;
}

function refererFor(source) {
  switch (normalizeSource(source)) {
    case 'wy': return 'https://music.163.com/';
    case 'tx': return 'https://y.qq.com/';
    case 'kw': return 'https://www.kuwo.cn/';
    case 'kg': return 'https://www.kugou.com/';
    case 'mg': return 'https://music.migu.cn/';
    default: return null;
  }
}

function makeAbortError(message = 'The operation was aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function isAbortError(err) {
  return !!(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

function checkAborted(signal) {
  if (signal && signal.aborted) throw makeAbortError();
}

function setBoundedCache(map, key, val, maxEntries) {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxEntries) {
    map.delete(map.keys().next().value);
  }
  map.set(key, val);
}

function extractStatusCode(err) {
  if (!err) return 0;
  if (Number.isInteger(err.statusCode) && err.statusCode > 0) return err.statusCode;
  if (Number.isInteger(err.upstreamStatus) && err.upstreamStatus > 0) return err.upstreamStatus;
  const msg = String(err.message || err || '');
  const m = /\b(?:HTTP|status|code)\s*[:=]?\s*(\d{3})\b/i.exec(msg) || /\b(522|502|503|504|500|403|404)\b/.exec(msg);
  return m ? Number(m[1]) : 0;
}

function normalizeTrackObject(rawTrack, fallbackSource = '') {
  const t = rawTrack && typeof rawTrack === 'object' ? rawTrack : {};
  const source = normalizeSource(t.source || fallbackSource);
  const id = String(t.id || t.songmid || t.hash || '').trim();
  const mediaMid = String(t.mediaMid || t.strMediaMid || '').trim();
  const out = {
    source,
    id,
    name: String(t.name || '').trim(),
    singer: String(t.singer || '').trim(),
    album: String(t.album || '').trim(),
    durationMs: Number(t.durationMs) > 0 ? Number(t.durationMs) : 0,
  };
  if (mediaMid) out.mediaMid = mediaMid;
  return out;
}

function splitArtistTokens(singer) {
  return String(singer || '')
    .split(/[/,、&;]+/)
    .map((part) => normalizeTitleKey(part))
    .filter(Boolean);
}

function singerMatches(wantedSingerRaw, hitSingerRaw) {
  const wantedFull = normalizeTitleKey(wantedSingerRaw);
  if (!wantedFull) return true;
  const hitFull = normalizeTitleKey(hitSingerRaw);
  if (!hitFull) return false;
  if (hitFull.includes(wantedFull) || wantedFull.includes(hitFull)) return true;

  const wantedTokens = splitArtistTokens(wantedSingerRaw);
  const hitTokens = splitArtistTokens(hitSingerRaw);
  for (const w of wantedTokens) {
    for (const h of hitTokens) {
      if (w === h || h.includes(w) || w.includes(h)) return true;
    }
  }
  return false;
}

function pickMatchedHits(hits, wantedName, wantedSinger) {
  if (!Array.isArray(hits) || hits.length === 0) return [];
  const wantedTitle = normalizeTitleKey(wantedName);
  if (!wantedTitle) return [];

  const titleMatched = hits.filter((hit) => hit && hit.id && normalizeTitleKey(hit.name) === wantedTitle);
  if (titleMatched.length === 0) return [];

  const wantedSingerKey = normalizeTitleKey(wantedSinger);
  if (!wantedSingerKey) return titleMatched;

  return titleMatched.filter((hit) => singerMatches(wantedSinger, hit.singer));
}

function withTimeoutAndAbort(promiseFactory, timeoutMs, signal) {
  checkAborted(signal);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
      }
    };

    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => finishReject(makeAbortError());
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      finishReject(new Error('search timeout (' + timeoutMs + 'ms)'));
    }, timeoutMs);

    Promise.resolve()
      .then(promiseFactory)
      .then(finishResolve, finishReject);
  });
}

function isTransportFailure(probeResult) {
  if (!probeResult) return false;
  if (probeResult.reason === 'timeout' || probeResult.reason === 'network_error') return true;
  const code = Number(probeResult.statusCode || 0);
  return code === 522 || code === 502 || code === 503 || code === 504;
}

function buildFailureMessage(attempts) {
  if (!Array.isArray(attempts) || attempts.length === 0) {
    return '没有可用的音源或账号';
  }
  for (const a of attempts) {
    if (!a || a.ok) continue;
    const name = String(a.scriptName || a.provider || '');
    const status = Number(a.statusCode || 0);
    const errText = String(a.error || '');
    if (name.includes('长青') && (status === 522 || /\b522\b/.test(errText))) {
      return '长青SVIP音源上游不可达（HTTP 522）';
    }
  }
  const withTimeout = attempts.find((a) => a && !a.ok && (a.reason === 'timeout' || /probe timed out/i.test(String(a.error || ''))));
  if (withTimeout) {
    const label = withTimeout.scriptName || withTimeout.provider || withTimeout.source || '音源';
    return label + '上游连接超时（可能已失效或网络不可达）';
  }
  const withStatus = attempts.find((a) => a && !a.ok && Number(a.statusCode) > 0);
  if (withStatus) {
    const label = withStatus.scriptName || withStatus.provider || withStatus.source || '';
    const errText = withStatus.error || ('HTTP ' + withStatus.statusCode);
    return label ? (label + '：' + errText) : errText;
  }
  const firstStepA = attempts.find((a) => a && !a.ok && a.step === 'A' && a.error && a.reason !== 'excluded');
  if (firstStepA) return firstStepA.error;
  const anyErr = attempts.find((a) => a && !a.ok && a.error && a.reason !== 'excluded');
  if (anyErr) return anyErr.error;
  return '所有音源均未返回可播放地址';
}

export function createMusicResolver({
  lx = null,
  wyAccount = null,
  txAccount = null,
  search = null,
  probeAudioUrl = defaultProbeAudioUrl,
  lookup = null,
  log = () => {},
} = {}) {
  const probePositiveCache = new Map(); // url -> { at, res }
  const deadUrlCache = new Map();       // url -> { at, reason, statusCode, error }
  const deadHostCache = new Map();      // `${providerKey}|${host}` -> { at, reason, statusCode, error }

  function pruneCaches(now = Date.now()) {
    for (const [k, v] of probePositiveCache.entries()) {
      if (!v || now - v.at >= PROBE_POSITIVE_TTL_MS) probePositiveCache.delete(k);
    }
    for (const [k, v] of deadUrlCache.entries()) {
      if (!v || now - v.at >= DEAD_URL_TTL_MS) deadUrlCache.delete(k);
    }
    for (const [k, v] of deadHostCache.entries()) {
      if (!v || now - v.at >= DEAD_HOST_TTL_MS) deadHostCache.delete(k);
    }
  }

  function clearCaches() {
    probePositiveCache.clear();
    deadUrlCache.clear();
    deadHostCache.clear();
  }

  function stats() {
    pruneCaches();
    return {
      probePositiveCached: probePositiveCache.size,
      deadUrlsCached: deadUrlCache.size,
      deadHostsCached: deadHostCache.size,
    };
  }

  function isAccountLoggedIn(source) {
    const acct = source === 'wy' ? wyAccount : (source === 'tx' ? txAccount : null);
    if (!acct) return false;
    if (typeof acct.getPublicStatus === 'function') {
      const st = acct.getPublicStatus();
      return !!(st && st.loggedIn);
    }
    return true;
  }

  async function probeWithCache(url, referer, excludeUrls, signal, providerKey = '') {
    checkAborted(signal);
    if (excludeUrls && excludeUrls.has(url)) {
      return { ok: false, skipped: true, statusCode: 0, reason: 'excluded', error: 'url excluded' };
    }

    let host = '';
    try { host = new URL(url).host.toLowerCase(); } catch { host = ''; }
    const hostKey = (providerKey && host) ? (providerKey + '|' + host) : '';

    const now = Date.now();
    if (hostKey) {
      const deadHostHit = deadHostCache.get(hostKey);
      if (deadHostHit) {
        if (now - deadHostHit.at < DEAD_HOST_TTL_MS) {
          return {
            ok: false,
            cached: true,
            statusCode: deadHostHit.statusCode || 0,
            reason: deadHostHit.reason || 'dead_host_cached',
            error: deadHostHit.error || deadHostHit.reason || 'dead host',
          };
        }
        deadHostCache.delete(hostKey);
      }
    }

    const deadHit = deadUrlCache.get(url);
    if (deadHit) {
      if (now - deadHit.at < DEAD_URL_TTL_MS) {
        return {
          ok: false,
          cached: true,
          statusCode: deadHit.statusCode || 0,
          reason: deadHit.reason || 'dead_url_cached',
          error: deadHit.error || deadHit.reason || 'dead url',
        };
      }
      deadUrlCache.delete(url);
    }

    const posHit = probePositiveCache.get(url);
    if (posHit) {
      if (now - posHit.at < PROBE_POSITIVE_TTL_MS) {
        return { ...posHit.res, cached: true };
      }
      probePositiveCache.delete(url);
    }

    const res = await probeAudioUrl(url, { referer, lookup, timeoutMs: 4000, signal });
    if ((signal && signal.aborted) || (res && res.aborted)) {
      throw makeAbortError();
    }

    if (res && res.ok) {
      if (hostKey) deadHostCache.delete(hostKey);
      setBoundedCache(probePositiveCache, url, { at: Date.now(), res }, PROBE_POSITIVE_MAX);
      return res;
    }

    const failed = {
      ok: false,
      statusCode: (res && Number(res.statusCode)) || 0,
      reason: (res && res.reason) || 'probe_failed',
      error: (res && res.error) || 'probe failed',
    };
    const failedAt = Date.now();
    setBoundedCache(deadUrlCache, url, {
      at: failedAt,
      reason: failed.reason,
      statusCode: failed.statusCode,
      error: failed.error,
    }, DEAD_URL_MAX);
    if (hostKey && isTransportFailure(failed)) {
      setBoundedCache(deadHostCache, hostKey, {
        at: failedAt,
        reason: failed.reason,
        statusCode: failed.statusCode,
        error: failed.error,
      }, DEAD_HOST_MAX);
    }
    return failed;
  }

  async function resolveViaAccount(source, trackObj, ctx, stepName) {
    checkAborted(ctx.signal);
    if (!ctx.accountEnabled) return null;
    if (source !== 'wy' && source !== 'tx') return null;
    const acct = source === 'wy' ? wyAccount : txAccount;
    if (!acct || typeof acct.getSongUrl !== 'function') return null;
    if (!isAccountLoggedIn(source)) return null;

    const provider = source + '_account';
    let res = null;
    try {
      res = source === 'wy'
        ? await acct.getSongUrl(trackObj.id, ctx.accountQuality, { signal: ctx.signal })
        : await acct.getSongUrl(trackObj.id, ctx.accountQuality, trackObj.mediaMid || '', { signal: ctx.signal });
    } catch (err) {
      if (isAbortError(err) || (ctx.signal && ctx.signal.aborted)) throw err;
      ctx.attempts.push({
        step: stepName,
        source,
        provider,
        ok: false,
        statusCode: extractStatusCode(err),
        error: String((err && err.message) || err),
      });
      return null;
    }

    checkAborted(ctx.signal);
    if (res && res.expired) {
      ctx.expiredAccounts.add(source);
      ctx.attempts.push({
        step: stepName,
        source,
        provider,
        ok: false,
        expired: true,
        error: res.error || 'account expired',
      });
      return null;
    }
    if (!res || !res.ok || !res.url) {
      ctx.attempts.push({
        step: stepName,
        source,
        provider,
        ok: false,
        error: (res && res.error) || 'account miss',
      });
      return null;
    }

    const candidateUrl = String(res.url).trim();
    if (ctx.excludeUrls.has(candidateUrl)) {
      ctx.attempts.push({
        step: stepName,
        source,
        provider,
        ok: false,
        url: candidateUrl,
        reason: 'excluded',
        error: 'excluded url',
      });
      return null;
    }

    const probe = await probeWithCache(candidateUrl, refererFor(source), ctx.excludeUrls, ctx.signal, provider);
    if (!probe.ok) {
      ctx.attempts.push({
        step: stepName,
        source,
        provider,
        ok: false,
        url: candidateUrl,
        statusCode: probe.statusCode || 0,
        reason: probe.reason,
        error: probe.error,
      });
      return null;
    }

    const isTrial = !!res.isTrial;
    const resolvedBy = isTrial ? (source + '_account_trial') : provider;
    ctx.attempts.push({
      step: stepName,
      source,
      provider,
      ok: true,
      url: candidateUrl,
      isTrial,
      statusCode: probe.statusCode || 200,
    });
    return {
      url: candidateUrl,
      track: trackObj,
      resolvedBy,
      isTrial,
    };
  }

  async function resolveViaLx(source, trackObj, ctx, stepName) {
    checkAborted(ctx.signal);
    if (!lx || ctx.accountPriority === 'account_only') return null;

    if (typeof lx.waitReady === 'function') {
      const ready = typeof lx.supports === 'function' ? lx.supports(source, 'musicUrl') : false;
      if (!ready) {
        await lx.waitReady(5000, { signal: ctx.signal });
        checkAborted(ctx.signal);
      }
    }

    let scriptNames = [];
    if (typeof lx.candidates === 'function') {
      scriptNames = lx.candidates(source, 'musicUrl') || [];
    } else if (typeof lx.ask === 'function') {
      scriptNames = [null];
    }

    if (!scriptNames.length) return null;

    const musicInfo = {
      id: trackObj.id,
      songmid: trackObj.id,
      hash: trackObj.id,
      name: trackObj.name || '',
      singer: trackObj.singer || '',
      album: trackObj.album || '',
    };
    if (trackObj.mediaMid) {
      musicInfo.mediaMid = trackObj.mediaMid;
      musicInfo.strMediaMid = trackObj.mediaMid;
      musicInfo.meta = { songmid: trackObj.id, strMediaMid: trackObj.mediaMid };
    }
    if (trackObj.durationMs > 0) {
      musicInfo.interval = Math.round(trackObj.durationMs / 1000);
    }

    for (const scriptName of scriptNames) {
      checkAborted(ctx.signal);
      const provider = scriptName ? ('lx:' + scriptName) : 'lx';
      let raw = null;
      try {
        raw = scriptName
          ? await lx.askScript(scriptName, source, 'musicUrl', { type: ctx.lxQuality, musicInfo }, { signal: ctx.signal })
          : await lx.ask(source, 'musicUrl', { type: ctx.lxQuality, musicInfo }, { signal: ctx.signal });
      } catch (err) {
        if (isAbortError(err) || (ctx.signal && ctx.signal.aborted)) throw err;
        const statusCode = extractStatusCode(err);
        const msg = String((err && err.message) || err || 'script error');
        if (scriptName && typeof lx.reportOutcome === 'function' && !(err && err.pending)) {
          lx.reportOutcome(scriptName, false, { error: msg, statusCode });
        }
        ctx.attempts.push({
          step: stepName,
          source,
          provider,
          scriptName: scriptName || '',
          ok: false,
          statusCode,
          error: msg,
        });
        continue;
      }

      checkAborted(ctx.signal);
      const candidateUrl = typeof raw === 'string'
        ? raw.trim()
        : (raw && typeof raw.url === 'string' ? raw.url.trim() : '');

      if (!candidateUrl || !/^https?:\/\//i.test(candidateUrl)) {
        if (scriptName && typeof lx.reportOutcome === 'function') {
          lx.reportOutcome(scriptName, false, { error: '脚本未返回有效音频地址', statusCode: 0 });
        }
        ctx.attempts.push({
          step: stepName,
          source,
          provider,
          scriptName: scriptName || '',
          ok: false,
          statusCode: 0,
          error: '脚本未返回有效音频地址',
        });
        continue;
      }

      if (ctx.excludeUrls.has(candidateUrl)) {
        ctx.attempts.push({
          step: stepName,
          source,
          provider,
          scriptName: scriptName || '',
          ok: false,
          url: candidateUrl,
          reason: 'excluded',
          error: 'excluded url',
        });
        continue;
      }

      const probe = await probeWithCache(candidateUrl, refererFor(source), ctx.excludeUrls, ctx.signal, provider);
      if (!probe.ok) {
        if (scriptName && typeof lx.reportOutcome === 'function') {
          lx.reportOutcome(scriptName, false, {
            error: probe.error || probe.reason,
            statusCode: probe.statusCode || 0,
          });
        }
        ctx.attempts.push({
          step: stepName,
          source,
          provider,
          scriptName: scriptName || '',
          ok: false,
          url: candidateUrl,
          statusCode: probe.statusCode || 0,
          reason: probe.reason,
          error: probe.error,
        });
        continue;
      }

      if (scriptName && typeof lx.reportOutcome === 'function') {
        lx.reportOutcome(scriptName, true, { statusCode: probe.statusCode || 200 });
      }
      ctx.attempts.push({
        step: stepName,
        source,
        provider,
        scriptName: scriptName || '',
        ok: true,
        url: candidateUrl,
        statusCode: probe.statusCode || 200,
      });
      return {
        url: candidateUrl,
        track: trackObj,
        resolvedBy: provider,
        isTrial: false,
      };
    }

    return null;
  }

  async function trySource(source, trackObj, ctx, stepName, switchFrom = '') {
    const order = ctx.accountPriority === 'account_only'
      ? ['account']
      : (ctx.accountPriority === 'lx_first' ? ['lx', 'account'] : ['account', 'lx']);

    for (const mode of order) {
      checkAborted(ctx.signal);
      const hit = mode === 'account'
        ? await resolveViaAccount(source, trackObj, ctx, stepName)
        : await resolveViaLx(source, trackObj, ctx, stepName);
      if (!hit) continue;
      if (!hit.isTrial) return hit;
      if (!ctx.bestTrial) {
        ctx.bestTrial = {
          ...hit,
          switched: !!switchFrom,
          switchFrom,
        };
      }
    }
    return null;
  }

  async function resolve(params = {}, { signal = null } = {}) {
    checkAborted(signal);
    const startedAt = Date.now();
    const rawTrack = (params && params.track) || {};
    const mainTrack = normalizeTrackObject(rawTrack);
    const mainSource = mainTrack.source;

    if (!mainSource || !mainTrack.id) {
      return {
        ok: false,
        status: 400,
        badRequest: true,
        url: null,
        resolvedTrack: null,
        resolvedBy: '',
        switched: false,
        switchFrom: '',
        trial: false,
        elapsedMs: Date.now() - startedAt,
        attempts: [],
        expiredAccounts: [],
        error: '缺少曲目 source 或 id',
      };
    }

    if (mainSource === 'file') {
      return {
        ok: true,
        url: mainTrack.id,
        resolvedTrack: mainTrack,
        resolvedBy: 'file',
        switched: false,
        switchFrom: '',
        trial: false,
        elapsedMs: Date.now() - startedAt,
        attempts: [],
        expiredAccounts: [],
        error: '',
      };
    }

    const quality = (params && params.quality) || 'exhigh';
    const accountPriority = String((params && params.accountPriority) || 'account_first').trim().toLowerCase();
    const accountEnabled = params && params.accountEnabled !== undefined ? !!params.accountEnabled : true;
    const autoSwitch = params && params.autoSwitch !== undefined ? !!params.autoSwitch : true;
    const excludeSources = new Set(
      (Array.isArray(params && params.excludeSources) ? params.excludeSources : [])
        .map((s) => normalizeSource(s))
        .filter(Boolean)
    );
    const excludeUrls = new Set(
      (Array.isArray(params && params.excludeUrls) ? params.excludeUrls : [])
        .map((u) => String(u || '').trim())
        .filter(Boolean)
    );

    const ctx = {
      signal,
      accountQuality: normalizeAccountQuality(quality),
      lxQuality: normalizeLxQuality(quality),
      accountPriority,
      accountEnabled,
      excludeSources,
      excludeUrls,
      attempts: [],
      expiredAccounts: new Set(),
      bestTrial: null,
    };

    // Step A: main source
    if (!excludeSources.has(mainSource)) {
      const hitA = await trySource(mainSource, mainTrack, ctx, 'A', '');
      if (hitA) {
        log('resolver: hit ' + mainSource + ':' + mainTrack.id + ' via ' + hitA.resolvedBy + ' (' + (Date.now() - startedAt) + 'ms)');
        return {
          ok: true,
          url: hitA.url,
          resolvedTrack: hitA.track,
          resolvedBy: hitA.resolvedBy,
          switched: false,
          switchFrom: '',
          trial: false,
          elapsedMs: Date.now() - startedAt,
          attempts: ctx.attempts,
          expiredAccounts: Array.from(ctx.expiredAccounts),
          error: '',
        };
      }
    }

    // Step B: parallel cross-platform search & sequential probe/resolve
    if (autoSwitch && mainTrack.name && search && typeof search.search === 'function') {
      const remaining = STEP_B_PLATFORMS.filter((p) => p !== mainSource && !excludeSources.has(p));
      if (remaining.length > 0) {
        const loggedInPlats = [];
        const otherPlats = [];
        for (const p of remaining) {
          if (accountEnabled && isAccountLoggedIn(p)) loggedInPlats.push(p);
          else otherPlats.push(p);
        }
        const orderedPlatforms = loggedInPlats.concat(otherPlats);
        const query = (mainTrack.name + ' ' + (mainTrack.singer || '')).trim();

        const settled = await Promise.allSettled(
          orderedPlatforms.map((plat) => withTimeoutAndAbort(
            () => search.search(plat, query, 5),
            STEP_B_SEARCH_TIMEOUT_MS,
            signal
          ))
        );
        checkAborted(signal);

        for (let i = 0; i < orderedPlatforms.length; i++) {
          const plat = orderedPlatforms[i];
          const item = settled[i];
          if (!item || item.status !== 'fulfilled') {
            if (item && item.status === 'rejected' && isAbortError(item.reason)) {
              throw item.reason;
            }
            continue;
          }
          const rows = item.value && Array.isArray(item.value.tracks) ? item.value.tracks : [];
          const matchedHits = pickMatchedHits(rows, mainTrack.name, mainTrack.singer);
          for (const rawHit of matchedHits) {
            checkAborted(signal);
            const hitTrack = normalizeTrackObject(rawHit, plat);
            if (!hitTrack.id) continue;
            const hitB = await trySource(plat, hitTrack, ctx, 'B', mainSource);
            if (hitB) {
              log('resolver: switched ' + mainSource + ' -> ' + plat + ':' + hitTrack.id
                + ' via ' + hitB.resolvedBy + ' (' + (Date.now() - startedAt) + 'ms)');
              return {
                ok: true,
                url: hitB.url,
                resolvedTrack: hitB.track,
                resolvedBy: hitB.resolvedBy,
                switched: true,
                switchFrom: mainSource,
                trial: false,
                elapsedMs: Date.now() - startedAt,
                attempts: ctx.attempts,
                expiredAccounts: Array.from(ctx.expiredAccounts),
                error: '',
              };
            }
          }
        }
      }
    }

    // Step C: trial fallback or explicit attribution
    if (ctx.bestTrial) {
      const t = ctx.bestTrial;
      log('resolver: trial fallback ' + t.track.source + ':' + t.track.id + ' via ' + t.resolvedBy + ' (' + (Date.now() - startedAt) + 'ms)');
      return {
        ok: true,
        url: t.url,
        resolvedTrack: t.track,
        resolvedBy: t.resolvedBy,
        switched: !!t.switched,
        switchFrom: t.switchFrom || '',
        trial: true,
        elapsedMs: Date.now() - startedAt,
        attempts: ctx.attempts,
        expiredAccounts: Array.from(ctx.expiredAccounts),
        error: '',
      };
    }

    const errorMsg = buildFailureMessage(ctx.attempts);
    log('resolver: failed ' + mainSource + ':' + mainTrack.id + ' -> ' + errorMsg + ' (' + (Date.now() - startedAt) + 'ms)');
    return {
      ok: false,
      status: 404,
      badRequest: false,
      url: null,
      resolvedTrack: null,
      resolvedBy: '',
      switched: false,
      switchFrom: '',
      trial: false,
      elapsedMs: Date.now() - startedAt,
      attempts: ctx.attempts,
      expiredAccounts: Array.from(ctx.expiredAccounts),
      error: errorMsg,
    };
  }

  return {
    resolve,
    stats,
    clearCaches,
  };
}
