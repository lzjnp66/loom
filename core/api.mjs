/* The sidecar's HTTP surface.
 *
 * Loopback only, one token per run (the kernel generates it and passes it on the command line,
 * the connection file hands it back), JSON in and out, CORS open so the panel - which lives on
 * file:// - can call it with plain fetch().
 *
 * M4 only needs to prove the channel works: /v1/health and /v1/now. Sources, the proxy and the
 * lyric pipeline arrive in M5 and M6 as more routes on this same router.
 */

import { parseLyric, mergeTranslation, detectFormat, exportLyric, normalizeManualDoc, normalizeTitleKey, parseLocalLyric } from './lyric.mjs';
import { chartList, loadChart } from './charts.mjs';

const IDLE = {
  state: 'idle',        // idle | loading | playing | paused
  positionMs: 0,
  durationMs: 0,
  volume: 80,
  track: null,
  updatedAt: 0,
};

export function createApi({ store, token, startedAt, version, proxy, fallback, lx, resolver, lyricApi, qsLyric, qsAuto, search, llm, mood, moodTemplate, playlists, audio, wyAccount, txAccount, lyricManualIo = true, lyricKgKrc = true, video = null, videoProxy = null, videoEnabled = true, videoAiAssist = true, reader = null, readerEnabled = true, rhythm = null }) {
  return async function handle(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, x-penguin-token');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');

    // The kernel polls this to know whether we are alive; it says nothing about the library.
    if (url.pathname === '/v1/health') {
      send(res, 200, {
        ok: true,
        version,
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
        db: store.file,
        dns: resolver ? resolver.stats() : null,
      });
      return;
    }

    if (!authorized(req, url, token)) {
      send(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    try {
      switch (url.pathname) {
        // The audio path. MediaPlayer only ever sees loopback; these two hand the bytes over.
        case '/proxy':
          await proxy(req, res, url);
          return;

        case '/fallback':
          await fallback(req, res, url);
          return;

        case '/v1/now':
          send(res, 200, {
            ok: true,
            now: Date.now(),
            playback: store.getState('playback', IDLE),
          });
          return;

        case '/v1/tracks': {
          const limit = clamp(Number(url.searchParams.get('limit')) || 100, 1, 500);
          send(res, 200, {
            ok: true,
            total: store.countTracks(),
            tracks: store.tracks(limit),
          });
          return;
        }

        // ---- LX 音源：直连用户装好的 LX 脚本 ------------------------------------
        case '/v1/lx/sources':
          send(res, 200, { ok: true, scripts: lx ? lx.sources() : [] });
          return;

        case '/v1/lx/url':
        case '/v1/lx/lyric':
        case '/v1/lx/pic': {
          const action = url.pathname === '/v1/lx/url' ? 'musicUrl'
            : (url.pathname === '/v1/lx/lyric' ? 'lyric' : 'pic');
          const source = url.searchParams.get('source') || '';
          const musicInfo = musicInfoOf(url.searchParams);
          // LX 的约定：musicUrl 带 type（音质），lyric/pic 只带 musicInfo。
          const info = action === 'musicUrl'
            ? { type: url.searchParams.get('quality') || '320k', musicInfo }
            : { musicInfo };
          if (!lx && !lyricApi) { send(res, 503, { ok: false, error: 'lx 音源未启用' }); return; }
          try {
            const value = await lx.ask(source, action, info);
            send(res, 200, { ok: true, result: value === undefined ? null : value });
          } catch (error) {
            // pending: the script has not announced this source yet - the kernel may just retry.
            send(res, error && error.pending ? 404 : 502, {
              ok: false,
              pending: !!(error && error.pending),
              error: String((error && error.message) || error),
            });
          }
          return;
        }

        // ---- 搜索：音源脚本不做搜索，这一层直接问平台（返回的 id 就是 --music-lx 用的） ----
        case '/v1/search': {
          if (!search) { send(res, 503, { ok: false, error: '搜索未启用' }); return; }
          const platforms = search.platforms();
          // 平台列表单独要（面板的下拉框），和搜索分开：一个请求里只有一件事。
          if (url.searchParams.get('platforms')) {
            send(res, 200, { ok: true, platforms });
            return;
          }
          const source = url.searchParams.get('source') || 'wy';
          const query = url.searchParams.get('q') || '';
          try {
            const found = await search.search(source, query, url.searchParams.get('limit'));
            send(res, 200, { ok: true, source, q: query, platforms, tracks: found.tracks, cached: found.cached });
          } catch (error) {
            send(res, 400, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        // ---- 歌词：问音源要一份，解析成页面认识的文档，然后缓存 --------------------
        // /v1/lx/lyric 给的是脚本原样返回的字符串，这个路由给的是能直接画的文档。
        case '/v1/lyric': {
          const source = url.searchParams.get('source') || '';
          const musicInfo = musicInfoOf(url.searchParams);
          const id = musicInfo.id || musicInfo.songmid || musicInfo.hash || '';
          if (!source || !id) {
            send(res, 400, { ok: false, error: 'source= 和 id= 都要给' });
            return;
          }

          const key = lyricKeyOf(source, id);
          const origSource = url.searchParams.get('origSource') || '';
          const origId = url.searchParams.get('origId') || '';
          // qs= 是「换源」：不管是关掉汽水、换一首汽水，还是强制重新匹配，都必须重取，
          // 否则用户点了没反应（缓存里那份还是上次的结果）。
          const qsParam = url.searchParams.get('qs');   // null | 'auto' | 'off' | 'manual' | id/链接
          const fromDefault = url.searchParams.get('fromDefault') === '1';

          // 独立表 lyric_manual 优先：普通播放、refresh=1、全局默认覆盖(fromDefault=1)、
          // 或显式选 manual 时均直接返回手工版，且绝不触发远端抓取或覆盖。
          const manualDoc = lyricManualIo ? readManual(store, key) : null;
          if (manualDoc && (qsParam === null || qsParam === 'manual' || fromDefault)) {
            if (manualDoc.source) {
              manualDoc.source.wordSync = 'manual';
              manualDoc.source.wordByWord = true;
            }
            send(res, 200, { ok: true, doc: manualDoc, cached: true, manual: true, from: 'manual' });
            return;
          }
          if (qsParam === 'manual') {
            send(res, 404, { ok: false, error: '这首歌还没有手工歌词' });
            return;
          }
          if (source === 'file') {
            send(res, 200, { ok: true, doc: null, reason: '本地文件暂无手工歌词' });
            return;
          }
          if (!lx && !lyricApi) { send(res, 503, { ok: false, error: 'lx 音源未启用' }); return; }

          let cached = null;
          if (!url.searchParams.get('refresh') && qsParam === null) {
            cached = store.getLyric(key);
            // 同表兜底守卫：若既有 lyric 表里直接存着 wordSync='manual'，免疫一切过期判旧。
            const isManualCached = !!(cached && cached.source && cached.source.wordSync === 'manual');
            if (isManualCached) {
              if (cached.source.wordByWord !== true) {
                cached.source.wordByWord = true;
                store.putLyric(key, cached);
              }
              send(res, 200, { ok: true, doc: cached, cached: true, manual: true, from: 'manual' });
              return;
            }
            // 老缓存是按行级 LRC 生成的（`source.wordSync` 缺失）。这一次重新问平台，拿到逐字就
            // 换掉；问完打上 wordSync 标记，之后不再重复问——不再问是重点，否则每首歌每次播放
            // 都去多打一次接口，而那 11/14 没有逐字的歌永远问不到，就成了无限重试。
            // 汽水那条是可选增强：没有逐字的歌过一段时间再问一次，问不到就记住 7 天别再烦。
            const qsRetry = qsLyric && cached && cached.source && cached.source.wordSync === 'lrc-only'
              && !(cached.source.qsMiss && Date.now() - cached.source.qsMiss < 7 * 24 * 3600 * 1000);
            // 优先级规则改过（2026-11-26）。旧文档里可能混着按错误规则生成的汽水分布
            // （《私奔》就是：13/27 行用汽水、其余 yrc），打上版本号再重取一次，
            // 之后不再重复问。
            const staleVersion = cached && cached.source && cached.source.qsVersion !== 3;
            const kgRetry = source === 'kg' && lyricKgKrc && cached && cached.source
              && cached.source.wordSync === 'lrc-only' && !cached.source.kgKrcChecked;
            const stale = cached && (!(cached.source && cached.source.wordSync) || qsRetry || staleVersion || kgRetry);
            if (cached && !stale) {
              if (cached.source && cached.source.wordSync === 'qs' && cached.source.wordByWord !== true) {
                cached.source.wordByWord = true;
                store.putLyric(key, cached);
              }
              send(res, 200, { ok: true, doc: cached, cached: true });
              return;
            }
          }

          let raw = null;
          let askError = null;
          const hasLxScripts = !!(lx && (typeof lx.sources !== 'function' || lx.sources().length > 0));
          if (hasLxScripts) {
            try {
              raw = await lx.ask(source, 'lyric', { musicInfo });
            } catch (error) {
              // 为了逐字去重问一次，问失败不该把已经有的词弄丢 —— 有旧的就用旧的。
              if (cached) { send(res, 200, { ok: true, doc: cached, cached: true, stale: true }); return; }
              if (error && error.pending) {
                send(res, 404, {
                  ok: false,
                  pending: true,
                  error: String(error.message || error),
                });
                return;
              }
              if (!lyricApi) {
                send(res, 502, {
                  ok: false,
                  pending: false,
                  error: String((error && error.message) || error),
                });
                return;
              }
              askError = error;
            }
          }

          // Scripts answer with { lyric, tlyric, rlyric, lxlyric } - or, rarely, a bare string.
          // lxlyric is the one carrying word timings when the source has them.
          let text = typeof raw === 'string' ? raw : (raw && (raw.lxlyric || raw.lyric)) || '';
          let tlyric = (raw && typeof raw === 'object' && raw.tlyric) || '';
          let from = 'script';
          let fallbackLrc = '';
          let fallbackFrom = 'script';

          // 星海 把歌词塞在取流响应里一起给，而它的后端不给 - 有地址、没有词，所以我们再问一次平台。
          if (!hasPlayableLines(text) && lyricApi) {
            let picked = await tryPlatformLyric(lyricApi, source, musicInfo);
            if (!picked && origSource && origId && (origSource !== source || origId !== id)) {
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
                // 酷狗 KRC 升格失败时静默保留脚本给的 LRC
              }
            }
          }

          if (!text) {
            if (cached) { send(res, 200, { ok: true, doc: cached, cached: true, stale: true }); return; }
            if (askError) {
              send(res, 502, {
                ok: false,
                pending: false,
                error: String((askError && askError.message) || askError),
              });
              return;
            }
            send(res, 200, { ok: true, doc: null, reason: '音源没给歌词' }); return;
          }

          // 文本自称 yrc/krc 就按 yrc/krc 解析：调用方传 format=lrc 意思是「不知道还有更精确的写法」，
          // 不是「请降级成行级」。没传就按文本自己判断。
          const hinted = url.searchParams.get('format') || undefined;
          const detected = detectFormat(text);
          const format = hinted && hinted !== 'yrc' && hinted !== 'krc' && (detected === 'yrc' || detected === 'krc')
            ? detected
            : hinted;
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
          // 标记「这份缓存已经是逐字优先问过的」，避免下次播放又重问一遍。
          if (doc.source) {
            doc.source.wordSync = doc.source.format === 'yrc'
              ? 'yrc'
              : (doc.source.format === 'krc' ? 'krc' : 'lrc-only');
            doc.source.qsVersion = 3;      // 见上面 staleVersion：改规则就 +1
            if (source === 'kg' && lyricKgKrc && doc.source.wordSync === 'lrc-only') {
              doc.source.kgKrcChecked = true;
            }
          }
          // 汽水逐字：只在「没有 yrc/krc 且有歌词」时才试，开关关着 qsLyric 是 null，这一段整体跳过。
          // 行的起止仍用平台那份 LRC，汽水只贡献行内分布；失败就记一笔 qsMiss，原样返回。
          // 汽水这一档的四种情况：
          //   qs=off        不用汽水（用户明确选了「只平台」）
          //   qs=<id/链接>  用指定的那一首，不再搜索
          //   qs=auto       显式要求试一次（不受 ini lyric_qs 影响）
          //   没传          按 ini lyric_qs 的默认（qsAuto）
          const qsMode = qsParam === null ? (qsAuto ? 'auto' : 'off') : (qsParam === 'auto' || qsParam === 'off' ? qsParam : 'forced');
          // 优先级（2026-11-26 校准过两次，最后一次是用户实测的结论）：
          //   · 有 yrc / krc 就用 yrc / krc —— 它是**跟这首歌绑定的**逐字，行分割、时间轴都对得上；
          //   · 没有 yrc / krc 才用汽水 —— 汽水是**另一版**的逐字，行分割可能不一样
          //     （《私奔》实测只对上 13/27 行，混着用反而更糟）；
          //   · 但用户**显式**选了汽水（点芯片 / 指定 id）时压过 yrc / krc —— 那是他明确的要求。
          const qsExplicit = qsParam !== null;
          const qsUse = !!qsLyric && !!doc.source && doc.lines.length && qsMode !== 'off'
            && ((doc.source.wordSync !== 'yrc' && doc.source.wordSync !== 'krc') || qsExplicit);
          if (doc.source && qsMode === 'off') doc.source.wordSync = doc.source.wordSync || 'lrc-only';
          if (qsUse) {
            const added = await qsLyric.enhance(doc, {
              name: musicInfo.name, singer: musicInfo.singer, interval: musicInfo.interval,
            }, qsMode === 'forced' ? qsParam : null);
            if (added && added.ok) {
              doc.source.wordSync = 'qs';
              doc.source.wordByWord = true;
              doc.source.qsTrackId = added.id;
              doc.source.qsMatched = added.matched;
              doc.source.qsForced = qsMode === 'forced';
            } else {
              doc.source.qsMiss = Date.now();
              if (qsMode === 'forced') doc.source.qsForcedMiss = String(qsParam).slice(0, 120);
            }
          }
          if (doc.lines.length) {
            const existing = store.getLyric(key);
            if (!(existing && existing.source && existing.source.wordSync === 'manual')) {
              store.putLyric(key, doc);
            }
          }
          send(res, 200, {
            ok: true,
            doc,
            cached: false,
            from,
            translated: doc.lines.filter((line) => line.translation).length,
          });
          return;
        }

        // ---- 歌词导出：只生成并返回文本，落盘由 C# SaveFileDialog 完成 --------------
        case '/v1/lyric/export': {
          if (!lyricManualIo) {
            send(res, 503, { ok: false, error: '歌词导入导出功能已关闭（lyric_manual_io=0）' });
            return;
          }
          let source = '';
          let id = '';
          let format = 'lrc';
          let meta = {};
          let fallbackDoc = null;
          if (req.method === 'POST') {
            const body = await readJson(req, 8 * 1024 * 1024);
            if (!body) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
            source = String(body.source || '');
            id = String(body.id || '');
            format = String(body.format || 'lrc');
            meta = (body.meta && typeof body.meta === 'object') ? body.meta : {};
            fallbackDoc = (body.doc && typeof body.doc === 'object') ? body.doc : null;
          } else {
            source = url.searchParams.get('source') || '';
            id = url.searchParams.get('id') || '';
            format = url.searchParams.get('format') || 'lrc';
            meta = {
              name: url.searchParams.get('name') || url.searchParams.get('title') || '',
              singer: url.searchParams.get('singer') || url.searchParams.get('artist') || '',
              album: url.searchParams.get('album') || '',
            };
          }

          let doc = null;
          if (source && id) {
            const key = lyricKeyOf(source, id);
            doc = readManual(store, key) || store.getLyric(key);
          }
          if (!doc || !Array.isArray(doc.lines) || doc.lines.length === 0) doc = fallbackDoc;
          if (!doc || !Array.isArray(doc.lines) || doc.lines.length === 0) {
            send(res, 404, { ok: false, error: '当前歌曲没有可导出的歌词' });
            return;
          }

          try {
            const exported = exportLyric(doc, format, meta);
            send(res, 200, {
              ok: true,
              format: exported.format,
              ext: exported.ext,
              mime: exported.mime,
              content: exported.content,
              lines: doc.lines.length,
              wordSync: (doc.source && doc.source.wordSync) || '',
            });
          } catch (error) {
            send(res, 400, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        // ---- 手工逐字歌词导入/保存：独立写进 lyric_manual，与自动缓存物理隔离 -----
        case '/v1/lyric/manual': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '这个路由只收 POST' }); return; }
          if (!lyricManualIo) {
            send(res, 503, { ok: false, error: '歌词导入导出功能已关闭（lyric_manual_io=0）' });
            return;
          }
          const body = await readJson(req, 4 * 1024 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
          const source = String(body.source || '').trim();
          const id = String(body.id || '').trim();
          if (!source || !id) {
            send(res, 400, { ok: false, error: 'source 和 id 都要给' });
            return;
          }
          const rawInput = body.doc !== undefined ? body.doc : body.content;
          if (rawInput === undefined || rawInput === null || rawInput === '') {
            send(res, 400, { ok: false, error: '要提供歌词文本 content 或结构化 doc' });
            return;
          }
          let normalized;
          try {
            normalized = normalizeManualDoc(rawInput, {
              providerId: 'manual:' + source,
              format: body.format ? String(body.format) : undefined,
            });
          } catch (error) {
            send(res, 400, { ok: false, error: String((error && error.message) || error) });
            return;
          }
          const key = lyricKeyOf(source, id);
          const titleKey = normalizeTitleKey(body.title || body.name || '');
          writeManual(store, key, normalized, titleKey);
          if (body.clearDraft === true) removeDraft(store, key);
          send(res, 200, {
            ok: true,
            key,
            doc: normalized,
            manual: true,
            lines: normalized.lines.length,
          });
          return;
        }

        case '/v1/lyric/manual/reset': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '这个路由只收 POST' }); return; }
          if (!lyricManualIo) {
            send(res, 503, { ok: false, error: '歌词导入导出功能已关闭（lyric_manual_io=0）' });
            return;
          }
          const body = await readJson(req, 64 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
          const source = String(body.source || '').trim();
          const id = String(body.id || '').trim();
          if (!source || !id) {
            send(res, 400, { ok: false, error: 'source 和 id 都要给' });
            return;
          }
          const key = lyricKeyOf(source, id);
          const removed = removeManual(store, key);
          send(res, 200, { ok: true, key, removed });
          return;
        }

        // ---- 打歌台草稿：懒建表 lyric_draft，与正式歌词物理隔离 -----------------
        case '/v1/lyric/draft': {
          if (!lyricManualIo) {
            send(res, 503, { ok: false, error: '歌词导入导出功能已关闭（lyric_manual_io=0）' });
            return;
          }
          if (req.method === 'GET') {
            const source = String(url.searchParams.get('source') || '').trim();
            const id = String(url.searchParams.get('id') || '').trim();
            if (!source || !id) {
              send(res, 400, { ok: false, error: 'source 和 id 都要给' });
              return;
            }
            const key = lyricKeyOf(source, id);
            const row = readDraft(store, key);
            send(res, 200, {
              ok: true,
              key,
              draft: row ? row.draft : null,
              updatedAt: row ? row.updatedAt : 0,
            });
            return;
          }
          if (req.method === 'POST') {
            const body = await readJson(req, 4 * 1024 * 1024);
            if (!body) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
            const source = String(body.source || '').trim();
            const id = String(body.id || '').trim();
            if (!source || !id) {
              send(res, 400, { ok: false, error: 'source 和 id 都要给' });
              return;
            }
            if (!body.draft || typeof body.draft !== 'object' || !Array.isArray(body.draft.lines)) {
              send(res, 400, { ok: false, error: 'draft 必须是包含 lines 数组的对象' });
              return;
            }
            const key = lyricKeyOf(source, id);
            const titleKey = normalizeTitleKey(body.title || body.name || '');
            const updatedAt = writeDraft(store, key, body.draft, titleKey);
            send(res, 200, { ok: true, key, updatedAt });
            return;
          }
          send(res, 405, { ok: false, error: '这个路由只收 GET 或 POST' });
          return;
        }

        case '/v1/lyric/draft/delete': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '这个路由只收 POST' }); return; }
          if (!lyricManualIo) {
            send(res, 503, { ok: false, error: '歌词导入导出功能已关闭（lyric_manual_io=0）' });
            return;
          }
          const body = await readJson(req, 64 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
          const source = String(body.source || '').trim();
          const id = String(body.id || '').trim();
          if (!source || !id) {
            send(res, 400, { ok: false, error: 'source 和 id 都要给' });
            return;
          }
          const key = lyricKeyOf(source, id);
          const removed = removeDraft(store, key);
          send(res, 200, { ok: true, key, removed });
          return;
        }

        // ---- 本地播放同目录歌词纯内存解析：不碰 SQLite、不写盘、不受 lyric_manual_io 限制 ----
        case '/v1/lyric/parse': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '这个路由只收 POST' }); return; }
          const body = await readJson(req, 4 * 1024 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
          if (typeof body.content !== 'string' || !body.content.trim()) {
            send(res, 400, { ok: false, error: '要提供歌词文本 content' });
            return;
          }
          try {
            const doc = parseLocalLyric(body.content, {
              format: body.format ? String(body.format) : undefined,
              fileName: body.fileName ? String(body.fileName) : '',
            });
            send(res, 200, {
              ok: true,
              doc,
              lines: doc.lines.length,
              wordByWord: !!(doc.source && doc.source.wordByWord),
              format: (doc.source && doc.source.localFormat) || '',
            });
          } catch (error) {
            send(res, 400, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        // ---- 大模型：当前歌词 + 现在这份渲染器 -> 一版新脚本 --------------------
        // 非流式、单次：面板按下去，等它写完一整份。key 只在这次回环请求里出现，不落日志。
        case '/v1/llm/animation': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '这个路由只收 POST' }); return; }
          if (!llm) { send(res, 503, { ok: false, error: '大模型接口未启用' }); return; }
          const request = await readJson(req, 16 * 1024 * 1024);
          if (!request) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
          const started = Date.now();
          try {
            const result = await llm.generate(request);
            send(res, 200, { ok: true, ...result, ms: Date.now() - started });
          } catch (error) {
            console.error('llm: failed: ' + ((error && error.message) || error));
            // 换过模型的话，两次各自的失败原因也带回去（M16.5）：面板只显示一句话，
            // 但落盘/排障时「哪个模型说了什么」比「总之失败了」有用。
            const failed = { ok: false, error: String((error && error.message) || error) };
            if (error && Array.isArray(error.attempts)) failed.attempts = error.attempts;
            send(res, 502, failed);
          }
          return;
        }

        // ---- M29 C1 · Pass 1 情绪画像：歌词（+ M22 真音频摘要）-> 一份 JSON 画像 ----
        // 坏 JSON / 上游错误不重试不烧 token：边车直接退启发式（日志 mood: fallback heuristic），
        // 所以这个路由几乎总是 200；只有「没填地址/模型/密钥」这类前置错误才 502。
        case '/v1/llm/mood': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '这个路由只收 POST' }); return; }
          if (!mood) { send(res, 503, { ok: false, error: '情绪画像未启用' }); return; }
          const request = await readJson(req, 16 * 1024 * 1024);
          if (!request) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
          try {
            const result = await mood.analyse(request);
            send(res, 200, result);
          } catch (error) {
            console.error('mood: failed: ' + ((error && error.message) || error));
            send(res, 502, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        // ---- §13.10 零 token 情绪参数化模板生成 -------------------------------
        case '/v1/llm/mood-template': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '这个路由只收 POST' }); return; }
          if (!moodTemplate) { send(res, 503, { ok: false, error: '情绪参数化模板未启用' }); return; }
          const request = await readJson(req, 16 * 1024 * 1024);
          if (!request) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
          try {
            const result = await moodTemplate.generate(request);
            send(res, 200, { ok: true, ...result });
          } catch (error) {
            console.error('mood-template: failed: ' + ((error && error.message) || error));
            send(res, 502, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        // ---- 模型列表 / 测试连接（M16）：换模型前先看看这个接口有哪些 --------------
        case '/v1/llm/models': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '这个路由只收 POST' }); return; }
          if (!llm) { send(res, 503, { ok: false, error: '大模型接口未启用' }); return; }
          const request = await readJson(req, 256 * 1024);
          if (!request) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
          const started = Date.now();
          // 拿不到列表不算错误：预设模型名照常可用，warning 里写原因。
          const found = await llm.listModels(request);
          send(res, 200, {
            ok: true,
            models: found.models,
            warning: found.warning || null,
            url: found.url || null,
            ms: Date.now() - started,
          });
          return;
        }

        case '/v1/llm/test': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '这个路由只收 POST' }); return; }
          if (!llm) { send(res, 503, { ok: false, error: '大模型接口未启用' }); return; }
          const request = await readJson(req, 256 * 1024);
          if (!request) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
          const started = Date.now();
          try {
            const result = await llm.test(request);
            send(res, 200, { ok: true, ...result, ms: result.latencyMs || (Date.now() - started) });
          } catch (error) {
            console.error('llm: test failed: ' + ((error && error.message) || error));
            send(res, 502, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        // ---- 音频分析（M22 C1）：异步 + 轮询，形状照 docs/M25-plan.md §4.4 ----------
        // fps = 内核请求时的 clock_hz；缓存行 fps 不符即作废重析（audio.mjs 内部处理）。
        case '/v1/audio/analyse': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '这个路由只收 POST' }); return; }
          if (!audio) { send(res, 503, { ok: false, error: '音频分析未启用' }); return; }
          const body = await readJson(req, 64 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
          const result = await audio.analyse({
            trackKey: String(body.trackKey || ''),
            url: String(body.url || ''),
            durationMs: Number(body.durationMs) || 0,
            fps: Number(body.fps) || 0,
            force: !!body.force,
          });
          send(res, 200, result);
          return;
        }

        case '/v1/audio/analysis': {
          if (!audio) { send(res, 503, { ok: false, error: '音频分析未启用' }); return; }
          const track = url.searchParams.get('track') || '';
          if (!track) { send(res, 400, { ok: false, error: '要给 track=source:id' }); return; }
          send(res, 200, audio.analysis(track));
          return;
        }

        // ---- 歌单：链接 / .lxmc / 存过的 / 我的喜欢 ------------------------------
        case '/v1/playlist/resolve': {
          if (!playlists) { send(res, 503, { ok: false, error: '歌单未启用' }); return; }
          const link = url.searchParams.get('url') || '';
          try {
            const playlist = await playlists.resolveLink(link);
            send(res, 200, { ok: true, playlist });
          } catch (error) {
            send(res, 400, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        case '/v1/playlist/import': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '这个路由只收 POST' }); return; }
          if (!playlists) { send(res, 503, { ok: false, error: '歌单未启用' }); return; }
          const body = await readJson(req, 32 * 1024 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
          try {
            const playlist = playlists.importFile(body.name, body.data);
            send(res, 200, { ok: true, playlist });
          } catch (error) {
            send(res, 400, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        case '/v1/charts': {
          send(res, 200, { ok: true, charts: chartList() });
          return;
        }

        case '/v1/chart': {
          const source = url.searchParams.get('source') || 'wy';
          const id = url.searchParams.get('id') || '';
          const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 500);
          try {
            const chart = await loadChart({ source, id, lookup: resolver ? resolver.lookup : null, limit });
            if (!chart) { send(res, 400, { ok: false, error: '要指定一个榜单' }); return; }
            send(res, 200, { ok: true, chart });
          } catch (error) {
            send(res, 400, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        case '/v1/playlists': {
          if (!playlists) { send(res, 503, { ok: false, error: '歌单未启用' }); return; }
          if (req.method === 'POST') {
            const body = await readJson(req, 1024 * 1024);
            if (!body) { send(res, 400, { ok: false, error: '请求体不是 JSON' }); return; }
            if (body.action === 'remove') {
              const removed = playlists.remove(String(body.id || ''));
              send(res, 200, { ok: true, removed, playlists: playlists.saved() });
              return;
            }
            if (body.action === 'rename') {
              const name = String(body.name || '').trim().slice(0, 80);
              if (!name) { send(res, 400, { ok: false, error: '歌单名不能是空的' }); return; }
              const renamed = playlists.rename(String(body.id || ''), name);
              if (!renamed) { send(res, 404, { ok: false, error: '这个歌单不在了' }); return; }
              send(res, 200, { ok: true, renamed, name, playlists: playlists.saved() });
              return;
            }
            send(res, 400, { ok: false, error: '不认识的 action' });
            return;
          }
          if (url.searchParams.get('id')) {
            const one = playlists.tracks(url.searchParams.get('id'));
            if (!one) { send(res, 404, { ok: false, error: '这个歌单不在了' }); return; }
            send(res, 200, { ok: true, playlist: one });
            return;
          }
          send(res, 200, { ok: true, playlists: playlists.saved() });
          return;
        }

        case '/v1/favorites': {
          if (req.method === 'POST') {
            const body = await readJson(req, 2 * 1024 * 1024);
            if (!body || !body.track) { send(res, 400, { ok: false, error: '要给一首歌' }); return; }
            const track = body.track;
            const id = String(track.source || '') + ':' + String(track.id || '');
            if (body.action === 'remove') store.removeFavorite(id);
            else store.putFavorite({ ...track, id, sourceId: track.id });
            send(res, 200, { ok: true, favorites: store.favorites() });
            return;
          }
          send(res, 200, { ok: true, favorites: store.favorites() });
          return;
        }

        // ---- 官方账号接入：阶段 1 · 网易云音乐扫码登录、歌单（最多 1000 首）、日推与直链 ----
        case '/v1/account/wy/session': {
          if (!wyAccount) { send(res, 503, { ok: false, error: '网易云账号服务未启用' }); return; }
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          const body = await readJson(req, 128 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          if (body.clear) {
            send(res, 200, wyAccount.clearSession());
            return;
          }
          send(res, 200, wyAccount.setSession({ cookie: body.cookie || '', profile: body.profile || null }));
          return;
        }

        case '/v1/account/wy/status': {
          if (!wyAccount) { send(res, 503, { ok: false, error: '网易云账号服务未启用' }); return; }
          if (url.searchParams.get('verify') === '1') {
            const verified = await wyAccount.verifyAccount();
            send(res, verified.ok ? 200 : (verified.expired ? 401 : 400), Object.assign({}, verified, wyAccount.getPublicStatus()));
            return;
          }
          send(res, 200, Object.assign({ ok: true }, wyAccount.getPublicStatus()));
          return;
        }

        case '/v1/account/wy/qr/create': {
          if (!wyAccount) { send(res, 503, { ok: false, error: '网易云账号服务未启用' }); return; }
          const created = await wyAccount.createQr();
          send(res, created.ok ? 200 : 502, created);
          return;
        }

        case '/v1/account/wy/qr/check': {
          if (!wyAccount) { send(res, 503, { ok: false, error: '网易云账号服务未启用' }); return; }
          const key = url.searchParams.get('key') || '';
          const checked = await wyAccount.checkQr(key);
          send(res, checked.ok ? 200 : 400, checked);
          return;
        }

        case '/v1/account/wy/playlists': {
          if (!wyAccount) { send(res, 503, { ok: false, error: '网易云账号服务未启用' }); return; }
          const refresh = url.searchParams.get('refresh') === '1';
          const listed = await wyAccount.getUserPlaylists({ refresh });
          send(res, listed.ok ? 200 : (listed.expired ? 401 : 400), listed);
          return;
        }

        case '/v1/account/wy/playlist': {
          if (!wyAccount) { send(res, 503, { ok: false, error: '网易云账号服务未启用' }); return; }
          const id = url.searchParams.get('id') || '';
          const limit = url.searchParams.get('limit') || 1000;
          const refresh = url.searchParams.get('refresh') === '1';
          const detail = await wyAccount.getPlaylistTracks(id, { limit, refresh });
          send(res, detail.ok ? 200 : (detail.expired ? 401 : 400), detail);
          return;
        }

        case '/v1/account/wy/daily': {
          if (!wyAccount) { send(res, 503, { ok: false, error: '网易云账号服务未启用' }); return; }
          const refresh = url.searchParams.get('refresh') === '1';
          const daily = await wyAccount.getDailyRecommend({ refresh });
          send(res, daily.ok ? 200 : (daily.expired ? 401 : 400), daily);
          return;
        }

        case '/v1/account/wy/url': {
          if (!wyAccount) { send(res, 503, { ok: false, error: '网易云账号服务未启用' }); return; }
          const id = url.searchParams.get('id') || '';
          const level = url.searchParams.get('level') || 'exhigh';
          const resolved = await wyAccount.getSongUrl(id, level);
          send(res, resolved.ok ? 200 : (resolved.expired ? 401 : 404), resolved);
          return;
        }

        // ---- 官方账号接入：阶段 2 · QQ 音乐扫码登录（QQ/微信）、歌单（最多 1000 首）、日推与直链 ----
        case '/v1/account/tx/session': {
          if (!txAccount) { send(res, 503, { ok: false, error: 'QQ 音乐账号服务未启用' }); return; }
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          const body = await readJson(req, 128 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          if (body.clear) {
            send(res, 200, txAccount.clearSession());
            return;
          }
          send(res, 200, txAccount.setSession({ cookie: body.cookie || '', profile: body.profile || null }));
          return;
        }

        case '/v1/account/tx/status': {
          if (!txAccount) { send(res, 503, { ok: false, error: 'QQ 音乐账号服务未启用' }); return; }
          if (url.searchParams.get('verify') === '1') {
            const verified = await txAccount.verifyAccount();
            send(res, verified.ok ? 200 : (verified.expired ? 401 : 400), Object.assign({}, verified, txAccount.getPublicStatus()));
            return;
          }
          send(res, 200, Object.assign({ ok: true }, txAccount.getPublicStatus()));
          return;
        }

        case '/v1/account/tx/qr/create': {
          if (!txAccount) { send(res, 503, { ok: false, error: 'QQ 音乐账号服务未启用' }); return; }
          let loginType = url.searchParams.get('type') || '';
          if (req.method === 'POST') {
            const body = await readJson(req, 16 * 1024);
            if (body && body.type) loginType = String(body.type);
          }
          const created = await txAccount.createQr({ type: loginType || 'qq' });
          send(res, created.ok ? 200 : 502, created);
          return;
        }

        case '/v1/account/tx/qr/check': {
          if (!txAccount) { send(res, 503, { ok: false, error: 'QQ 音乐账号服务未启用' }); return; }
          const key = url.searchParams.get('key') || '';
          const checked = await txAccount.checkQr(key);
          send(res, checked.ok ? 200 : 400, checked);
          return;
        }

        case '/v1/account/tx/playlists': {
          if (!txAccount) { send(res, 503, { ok: false, error: 'QQ 音乐账号服务未启用' }); return; }
          const refresh = url.searchParams.get('refresh') === '1';
          const listed = await txAccount.getUserPlaylists({ refresh });
          send(res, listed.ok ? 200 : (listed.expired ? 401 : 400), listed);
          return;
        }

        case '/v1/account/tx/playlist': {
          if (!txAccount) { send(res, 503, { ok: false, error: 'QQ 音乐账号服务未启用' }); return; }
          const id = url.searchParams.get('id') || '';
          const limit = url.searchParams.get('limit') || 1000;
          const refresh = url.searchParams.get('refresh') === '1';
          const detail = await txAccount.getPlaylistTracks(id, { limit, refresh });
          send(res, detail.ok ? 200 : (detail.expired ? 401 : 400), detail);
          return;
        }

        case '/v1/account/tx/daily': {
          if (!txAccount) { send(res, 503, { ok: false, error: 'QQ 音乐账号服务未启用' }); return; }
          const refresh = url.searchParams.get('refresh') === '1';
          const daily = await txAccount.getDailyRecommend({ refresh });
          send(res, daily.ok ? 200 : (daily.expired ? 401 : 400), daily);
          return;
        }

        case '/v1/account/tx/url': {
          if (!txAccount) { send(res, 503, { ok: false, error: 'QQ 音乐账号服务未启用' }); return; }
          const id = url.searchParams.get('id') || '';
          const level = url.searchParams.get('level') || 'exhigh';
          const mediaMid = url.searchParams.get('mediaMid') || '';
          const resolved = await txAccount.getSongUrl(id, level, mediaMid);
          send(res, resolved.ok ? 200 : (resolved.expired ? 401 : 404), resolved);
          return;
        }

        // ---- 影视播放器栏目（§3.5 V1）：源管理、发现、聚合搜索、详情、代理播放、历史/收藏 ----
        case '/v1/video/status': {
          const on = !!(videoEnabled && video && (!video.isEnabled || video.isEnabled()));
          send(res, 200, { ok: true, enabled: on });
          return;
        }

        case '/v1/video/sources': {
          if (!checkVideoReady(res, videoEnabled, video)) return;
          try {
            send(res, 200, {
              ok: true,
              sources: video.listSources(),
              subscriptions: video.listSubscriptions(),
            });
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/sources/export': {
          if (!checkVideoReady(res, videoEnabled, video)) return;
          try {
            const rawIds = url.searchParams.get('ids') || '';
            const ids = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : null;
            send(res, 200, { ok: true, sources: video.exportSources(ids) });
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/sources/import': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 4 * 1024 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const payload = body.content !== undefined ? body.content : (body.sources !== undefined ? body.sources : body.source);
            const result = video.importSources(payload !== undefined ? payload : body);
            send(res, result.ok ? 200 : 400, result);
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/sources/subscribe': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.url) { send(res, 400, { ok: false, error: '缺少订阅 url' }); return; }
          try {
            const result = await video.subscribeUrl(body.url, body.name || '');
            send(res, 200, result);
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/sources/sub-refresh': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.id) { send(res, 400, { ok: false, error: '缺少订阅 id' }); return; }
          try {
            const result = await video.refreshSubscription(body.id);
            send(res, 200, result);
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/sources/sub-remove': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.id) { send(res, 400, { ok: false, error: '缺少订阅 id' }); return; }
          try {
            send(res, 200, video.removeSubscription(body.id));
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/sources/toggle': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.id) { send(res, 400, { ok: false, error: '缺少源 id' }); return; }
          try {
            send(res, 200, video.toggleSource(body.id, body.enabled));
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/sources/delete': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.id) { send(res, 400, { ok: false, error: '缺少源 id' }); return; }
          try {
            send(res, 200, video.deleteSource(body.id));
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/sources/ping': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.id) { send(res, 400, { ok: false, error: '缺少源 id' }); return; }
          try {
            send(res, 200, await video.pingSource(body.id));
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/sources/allow-host': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.sourceId || !body.host) { send(res, 400, { ok: false, error: '缺少 sourceId 或 host' }); return; }
          try {
            send(res, 200, video.allowSourceHost(body.sourceId, body.host));
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/explore': {
          if (!checkVideoReady(res, videoEnabled, video)) return;
          try {
            const result = await video.explore({
              sourceId: url.searchParams.get('sourceId') || '',
              categoryId: url.searchParams.get('categoryId') || '',
              page: Number(url.searchParams.get('page')) || 1,
            });
            send(res, 200, result);
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/search': {
          if (!checkVideoReady(res, videoEnabled, video)) return;
          try {
            const rawIds = url.searchParams.get('sourceIds') || '';
            const sourceIds = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : null;
            const rawTimeout = Number(url.searchParams.get('timeoutMs'));
            const result = await video.search({
              query: url.searchParams.get('q') || '',
              sourceIds,
              page: Number(url.searchParams.get('page')) || 1,
              timeoutMs: Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : undefined,
            });
            send(res, 200, result);
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/detail': {
          if (!checkVideoReady(res, videoEnabled, video)) return;
          try {
            const result = await video.detail({
              sourceId: url.searchParams.get('sourceId') || '',
              detailId: url.searchParams.get('detailId') || '',
            });
            send(res, 200, result);
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/play': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 128 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const result = await video.play({
              sourceId: body.sourceId || '',
              detailId: body.detailId || '',
              lineIndex: body.lineIndex || 0,
              epIndex: body.epIndex || 0,
              episodeUrl: body.episodeUrl || '',
            });
            send(res, 200, result);
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/session': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          const vp = videoProxy || (video && video.proxy);
          if (!checkVideoReady(res, videoEnabled, vp)) return;
          const body = await readJson(req, 128 * 1024);
          if (!body || !body.url) { send(res, 400, { ok: false, error: '缺少 url' }); return; }
          try {
            let allowedHosts = body.allowedHosts;
            let headers = body.headers || {};
            let adFilter = body.adFilter || null;
            if ((!allowedHosts || !allowedHosts.length) && body.sourceId && video) {
              const found = video.listSources().find((s) => s.id === body.sourceId);
              if (found) {
                allowedHosts = found.allowedHosts;
                if (!body.headers) headers = found.headers;
                if (!body.adFilter) adFilter = found.adFilter;
              }
            }
            const sessPayload = {
              sourceId: body.sourceId || '',
              url: body.url,
              headers,
              allowedHosts: allowedHosts || [],
              adFilter,
              contentType: body.contentType || '',
            };
            if (typeof body.isHls === 'boolean') sessPayload.isHls = body.isHls;
            const sess = vp.createSession(sessPayload);
            send(res, 200, { ok: true, ...sess });
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/hls': {
          const vp = videoProxy || (video && video.proxy);
          if (!checkVideoReady(res, videoEnabled, vp)) return;
          await vp.handle(req, res, url, token);
          return;
        }

        case '/v1/video/history': {
          if (!checkVideoReady(res, videoEnabled, video)) return;
          try {
            if (req.method === 'POST') {
              const body = await readJson(req, 256 * 1024);
              if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
              if (body.action === 'remove') {
                send(res, 200, video.removeHistory(body.key || ''));
                return;
              }
              if (body.action === 'clear') {
                send(res, 200, video.clearHistory());
                return;
              }
              send(res, 200, video.saveHistory(body));
              return;
            }
            send(res, 200, { ok: true, history: video.listHistory() });
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/favorites': {
          if (!checkVideoReady(res, videoEnabled, video)) return;
          try {
            if (req.method === 'POST') {
              const body = await readJson(req, 256 * 1024);
              if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
              const item = body.item || body;
              const remove = body.action === 'remove' || body.remove === true;
              send(res, 200, video.toggleFavorite(item, remove));
              return;
            }
            send(res, 200, { ok: true, favorites: video.listFavorites() });
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/subtitle': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.sourceId || !body.url) {
            send(res, 400, { ok: false, error: '缺少 sourceId 或字幕 url' });
            return;
          }
          try {
            send(res, 200, await video.fetchSubtitle({ sourceId: body.sourceId, url: body.url }));
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/danmaku': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 128 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            send(res, 200, await video.fetchDanmaku({
              sourceId: body.sourceId || '',
              detailId: body.detailId || '',
              episodeUrl: body.episodeUrl || '',
              title: body.title || '',
              episodeName: body.episodeName || '',
              epIndex: body.epIndex || 0,
              danmakuApiOverride: body.danmakuApi,
            }));
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/skip': {
          if (!checkVideoReady(res, videoEnabled, video)) return;
          try {
            if (req.method === 'POST') {
              const body = await readJson(req, 64 * 1024);
              if (!body || !body.key) { send(res, 400, { ok: false, error: '缺少剧集标识 key' }); return; }
              send(res, 200, video.setSkip(body.key, body.introSec, body.outroSec));
              return;
            }
            const key = url.searchParams.get('key') || '';
            if (!key) { send(res, 400, { ok: false, error: '缺少剧集标识 key' }); return; }
            send(res, 200, video.getSkip(key));
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/external-info': {
          if (!checkVideoReady(res, videoEnabled, video)) return;
          try {
            const sid = url.searchParams.get('sid') || '';
            if (!sid) { send(res, 400, { ok: false, error: '缺少代理会话 sid' }); return; }
            send(res, 200, video.getExternalInfo(sid));
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/debug': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 2 * 1024 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const result = await video.debugSource(body);
            send(res, 200, result);
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        case '/v1/video/shield': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkVideoReady(res, videoEnabled, video)) return;
          const body = await readJson(req, 1024 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const result = await video.openShield(body);
            send(res, 200, result);
          } catch (err) {
            sendVideoError(res, err);
          }
          return;
        }

        // ---- 阅读栏目（§3.6 R1/R2）：书源/Legado转换、发现/搜索/正文/漫画与PDF代理/HTTP TTS ----
        case '/v1/reader/status': {
          const on = !!(readerEnabled && reader && (!reader.isEnabled || reader.isEnabled()));
          const ttsHttpConfigured = !!(on && reader.getTtsHttpTemplate && reader.getTtsHttpTemplate());
          send(res, 200, { ok: true, enabled: on, ttsHttpConfigured });
          return;
        }

        case '/v1/reader/sources': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          try {
            send(res, 200, {
              ok: true,
              sources: reader.listSources(),
              subscriptions: reader.listSubscriptions(),
            });
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/sources/export': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          try {
            const rawIds = url.searchParams.get('ids') || '';
            const ids = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : null;
            send(res, 200, { ok: true, sources: reader.exportSources(ids) });
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/sources/preview': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 4 * 1024 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const payload = body.content !== undefined ? body.content : (body.sources !== undefined ? body.sources : body.source);
            send(res, 200, reader.previewImport(payload !== undefined ? payload : body));
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/sources/import': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 4 * 1024 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const payload = body.content !== undefined ? body.content : (body.sources !== undefined ? body.sources : body.source);
            const result = reader.importSources(payload !== undefined ? payload : body, {
              allowedHostsOverride: Array.isArray(body.allowedHosts) ? body.allowedHosts : null,
            });
            send(res, result.ok ? 200 : 400, result);
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/sources/subscribe': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.url) { send(res, 400, { ok: false, error: '缺少订阅 url' }); return; }
          try {
            send(res, 200, await reader.subscribeUrl(body.url, body.name || ''));
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/sources/sub-refresh': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.id) { send(res, 400, { ok: false, error: '缺少订阅 id' }); return; }
          try {
            send(res, 200, await reader.refreshSubscription(body.id));
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/sources/sub-remove': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.id) { send(res, 400, { ok: false, error: '缺少订阅 id' }); return; }
          try {
            send(res, 200, reader.removeSubscription(body.id));
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/sources/toggle': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.id) { send(res, 400, { ok: false, error: '缺少书源 id' }); return; }
          try {
            send(res, 200, reader.toggleSource(body.id, body.enabled));
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/sources/delete': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.id) { send(res, 400, { ok: false, error: '缺少书源 id' }); return; }
          try {
            send(res, 200, reader.deleteSource(body.id));
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/sources/ping': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.id) { send(res, 400, { ok: false, error: '缺少书源 id' }); return; }
          try {
            send(res, 200, await reader.pingSource(body.id));
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/explore': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          try {
            const result = await reader.explore({
              sourceId: url.searchParams.get('sourceId') || '',
              categoryId: url.searchParams.get('categoryId') || '',
              page: Number(url.searchParams.get('page')) || 1,
            });
            send(res, 200, result);
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/search': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          try {
            const rawIds = url.searchParams.get('sourceIds') || '';
            const sourceIds = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : null;
            const rawTimeout = Number(url.searchParams.get('timeoutMs'));
            const result = await reader.search({
              query: url.searchParams.get('q') || '',
              sourceIds,
              page: Number(url.searchParams.get('page')) || 1,
              bookType: url.searchParams.get('bookType') || '',
              timeoutMs: Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : undefined,
            });
            send(res, 200, result);
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/detail': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          try {
            const result = await reader.detail({
              sourceId: url.searchParams.get('sourceId') || '',
              detailUrl: url.searchParams.get('detailUrl') || '',
              initialTocPages: Number(url.searchParams.get('initialTocPages')) || 0,
            });
            send(res, 200, result);
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/toc': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          try {
            const result = await reader.toc({
              bookId: url.searchParams.get('bookId') || '',
              sourceId: url.searchParams.get('sourceId') || '',
              tocUrl: url.searchParams.get('tocUrl') || '',
              detailUrl: url.searchParams.get('detailUrl') || '',
              refresh: url.searchParams.get('refresh') === '1',
              cachedOnly: url.searchParams.get('cachedOnly') === '1',
              interactive: url.searchParams.get('interactive') !== '0',
            });
            send(res, 200, result);
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/chapter': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          try {
            let params;
            if (req.method === 'POST') {
              params = (await readJson(req, 128 * 1024)) || {};
            } else {
              params = {
                bookId: url.searchParams.get('bookId') || '',
                sourceId: url.searchParams.get('sourceId') || '',
                chapterIndex: Number(url.searchParams.get('chapterIndex')) || 0,
                chapterUrl: url.searchParams.get('chapterUrl') || '',
                chapterTitle: url.searchParams.get('chapterTitle') || '',
                applyReplace: url.searchParams.get('applyReplace') !== '0',
                useCache: url.searchParams.get('useCache') !== '0',
              };
            }
            send(res, 200, await reader.chapter(params));
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/cache': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 64 * 1024);
          if (!body || !body.bookId) { send(res, 400, { ok: false, error: '缺少 bookId' }); return; }
          try {
            if (body.action === 'clear') {
              send(res, 200, reader.clearCache(body.bookId));
            } else {
              send(res, 200, await reader.cacheChapters({
                bookId: body.bookId,
                startIndex: body.startIndex || 0,
                count: body.count,
              }));
            }
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/shelf': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          try {
            if (req.method === 'POST') {
              const body = await readJson(req, 512 * 1024);
              if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
              if (body.action === 'importLocal') {
                send(res, 200, reader.importLocalBook(body.path || '', body.groupName || '本地书'));
                return;
              }
              if (body.action === 'remove') {
                send(res, 200, reader.removeFromShelf(body.id || ''));
                return;
              }
              if (body.action === 'group') {
                send(res, 200, reader.updateShelfGroup(body.id || '', body.groupName || '默认'));
                return;
              }
              send(res, 200, reader.addToShelf(body.book || body));
              return;
            }
            send(res, 200, { ok: true, shelf: reader.listShelf() });
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/progress': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          try {
            if (req.method === 'POST') {
              const body = await readJson(req, 64 * 1024);
              if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
              send(res, 200, reader.saveProgress(body));
              return;
            }
            const bookId = url.searchParams.get('bookId') || '';
            if (!bookId) { send(res, 400, { ok: false, error: '缺少 bookId' }); return; }
            send(res, 200, reader.getProgress(bookId));
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/switch/search': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          try {
            const result = await reader.switchSearch({
              name: url.searchParams.get('name') || '',
              author: url.searchParams.get('author') || '',
              excludeSourceId: url.searchParams.get('excludeSourceId') || '',
              bookType: url.searchParams.get('bookType') || 'text',
            });
            send(res, 200, result);
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/switch/apply': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 128 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            send(res, 200, await reader.switchApply(body));
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/replace-rules': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          try {
            if (req.method === 'POST') {
              const body = await readJson(req, 512 * 1024);
              if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
              if (body.action === 'import') {
                send(res, 200, reader.importReplaceRules(body.content !== undefined ? body.content : body.rules));
                return;
              }
              if (body.action === 'toggle') {
                send(res, 200, reader.toggleReplaceRule(body.id || '', body.enabled));
                return;
              }
              if (body.action === 'remove') {
                send(res, 200, reader.deleteReplaceRule(body.id || ''));
                return;
              }
              send(res, 200, reader.saveReplaceRule(body.rule || body));
              return;
            }
            const scope = url.searchParams.get('scope') || null;
            send(res, 200, { ok: true, rules: reader.listReplaceRules(scope) });
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/image': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          if (!reader.proxy || typeof reader.proxy.handleImageProxy !== 'function') {
            send(res, 503, { ok: false, error: '阅读图片代理未就绪' });
            return;
          }
          try {
            await reader.proxy.handleImageProxy(req, res, url);
          } catch (err) {
            if (!res.headersSent) sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/local-pdf': {
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          if (!reader.proxy || typeof reader.proxy.handleLocalPdf !== 'function') {
            send(res, 503, { ok: false, error: '本地 PDF 流服务未就绪' });
            return;
          }
          try {
            await reader.proxy.handleLocalPdf(req, res, url);
          } catch (err) {
            if (!res.headersSent) sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/tts/speak': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          if (!reader.proxy || typeof reader.proxy.handleTtsSpeak !== 'function') {
            send(res, 503, { ok: false, error: 'HTTP TTS 代理未就绪' });
            return;
          }
          const body = await readJson(req, 64 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            await reader.proxy.handleTtsSpeak(req, res, body);
          } catch (err) {
            if (!res.headersSent) sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/debug': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 2 * 1024 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const result = await reader.debugSource(body);
            send(res, 200, result);
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/reader/shield': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!checkReaderReady(res, readerEnabled, reader)) return;
          const body = await readJson(req, 1024 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const result = await reader.openShield(body);
            send(res, 200, result);
          } catch (err) {
            sendReaderError(res, err);
          }
          return;
        }

        case '/v1/llm/video-source': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!videoEnabled || (video && typeof video.isEnabled === 'function' && !video.isEnabled())) {
            send(res, 503, { ok: false, disabled: true, error: '影视功能已关闭（video_enabled=0）' });
            return;
          }
          if (!videoAiAssist) {
            send(res, 503, { ok: false, aiAssistDisabled: true, error: 'AI 辅助写源已关闭（video_ai_assist=0）' });
            return;
          }
          if (!llm || typeof llm.generateVideoSource !== 'function') {
            send(res, 503, { ok: false, error: '大模型写源接口未启用' });
            return;
          }
          const request = await readJson(req, 4 * 1024 * 1024);
          if (!request) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          const started = Date.now();
          try {
            const result = await llm.generateVideoSource(request);
            send(res, 200, { ok: true, ...result, ms: Date.now() - started });
          } catch (error) {
            console.error('video-ai: failed: ' + ((error && error.message) || error));
            const failed = { ok: false, error: String((error && error.message) || error) };
            if (error && Array.isArray(error.attempts)) failed.attempts = error.attempts;
            send(res, 502, failed);
          }
          return;
        }

        case '/v1/llm/book-source': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!readerEnabled || (reader && typeof reader.isEnabled === 'function' && !reader.isEnabled())) {
            send(res, 503, { ok: false, disabled: true, error: '阅读功能已关闭（reader_enabled=0）' });
            return;
          }
          if (!videoAiAssist) {
            send(res, 503, { ok: false, aiAssistDisabled: true, error: 'AI 辅助写源已关闭（video_ai_assist=0）' });
            return;
          }
          if (!llm || typeof llm.generateBookSource !== 'function') {
            send(res, 503, { ok: false, error: '大模型写/改写书源接口未启用' });
            return;
          }
          const request = await readJson(req, 4 * 1024 * 1024);
          if (!request) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          const started = Date.now();
          try {
            const result = await llm.generateBookSource(request);
            send(res, 200, { ok: true, ...result, ms: Date.now() - started });
          } catch (error) {
            console.error('book-ai: failed: ' + ((error && error.message) || error));
            const failed = { ok: false, error: String((error && error.message) || error) };
            if (error && Array.isArray(error.attempts)) failed.attempts = error.attempts;
            send(res, 502, failed);
          }
          return;
        }

        case '/v1/llm/pet-chat': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          const request = await readJson(req, 256 * 1024);
          if (!request) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          if (request.aiChatEnabled === false) {
            send(res, 503, { ok: false, disabled: true, error: '桌宠 AI 对话已关闭（pet_ai_chat_enabled=0）' });
            return;
          }
          if (!String(request.message || '').trim()) {
            send(res, 400, { ok: false, error: '对话消息不能为空' });
            return;
          }
          if (!llm || typeof llm.petChat !== 'function') {
            send(res, 503, { ok: false, error: '大模型桌宠对话接口未启用' });
            return;
          }
          const started = Date.now();
          try {
            const result = await llm.petChat(request);
            send(res, 200, { ok: true, ...result, ms: Date.now() - started });
          } catch (error) {
            let safeErr = String((error && error.message) || error);
            const secret = String(request.key || request.apiKey || '').trim();
            if (secret) safeErr = safeErr.split(secret).join('[redacted]');
            console.error('pet-chat: failed: ' + safeErr);
            const failed = { ok: false, error: safeErr };
            if (error && Array.isArray(error.attempts)) {
              failed.attempts = error.attempts.map((a) => ({
                ...a,
                message: secret ? String(a.message || '').split(secret).join('[redacted]') : a.message,
              }));
            }
            send(res, 502, failed);
          }
          return;
        }

        // ---- §3.7 音游引擎：谱面生成与成绩存档 ----------------------------------
        case '/v1/rhythm/status': {
          send(res, 200, { ok: true, enabled: !!(rhythm && rhythm.isEnabled()) });
          return;
        }

        case '/v1/rhythm/enable': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!rhythm) { send(res, 503, { ok: false, disabled: true, error: '音游引擎未挂载' }); return; }
          const body = await readJson(req, 64 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          const enabled = rhythm.setEnabled(!!body.enabled);
          send(res, 200, { ok: true, enabled });
          return;
        }

        case '/v1/rhythm/chart': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!rhythm || !rhythm.isEnabled()) {
            send(res, 503, { ok: false, disabled: true, error: '音游引擎未启用（rhythm_enabled=0）' });
            return;
          }
          const body = await readJson(req, 512 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          const chart = rhythm.getOrGenerateChart(body);
          send(res, 200, { ok: true, chart });
          return;
        }

        case '/v1/rhythm/chart/save': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!rhythm || !rhythm.isEnabled()) {
            send(res, 503, { ok: false, disabled: true, error: '音游引擎未启用（rhythm_enabled=0）' });
            return;
          }
          const body = await readJson(req, 2 * 1024 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const result = rhythm.saveCustomChart(body);
            send(res, 200, result);
          } catch (error) {
            send(res, 400, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        case '/v1/rhythm/chart/export': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!rhythm || !rhythm.isEnabled()) {
            send(res, 503, { ok: false, disabled: true, error: '音游引擎未启用（rhythm_enabled=0）' });
            return;
          }
          const body = await readJson(req, 512 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const result = rhythm.exportChart(body);
            send(res, 200, result);
          } catch (error) {
            send(res, 400, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        case '/v1/rhythm/charts': {
          if (!rhythm || !rhythm.isEnabled()) {
            send(res, 503, { ok: false, disabled: true, error: '音游引擎未启用（rhythm_enabled=0）' });
            return;
          }
          const charts = rhythm.listCustomCharts({
            trackKey: url.searchParams.get('trackKey') || '',
            modeId: url.searchParams.get('modeId') || '',
            limit: Number(url.searchParams.get('limit')) || 50,
          });
          send(res, 200, { ok: true, charts });
          return;
        }

        case '/v1/rhythm/chart/delete': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!rhythm || !rhythm.isEnabled()) {
            send(res, 503, { ok: false, disabled: true, error: '音游引擎未启用（rhythm_enabled=0）' });
            return;
          }
          const body = await readJson(req, 64 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const result = rhythm.deleteCustomChart(body.chartId);
            send(res, 200, result);
          } catch (error) {
            send(res, 400, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        case '/v1/rhythm/score': {
          if (req.method !== 'POST') { send(res, 405, { ok: false, error: '需要 POST' }); return; }
          if (!rhythm || !rhythm.isEnabled()) {
            send(res, 503, { ok: false, disabled: true, error: '音游引擎未启用（rhythm_enabled=0）' });
            return;
          }
          const body = await readJson(req, 64 * 1024);
          if (!body) { send(res, 400, { ok: false, error: '请求体必须是 JSON' }); return; }
          try {
            const result = rhythm.saveScore(body);
            send(res, 200, { ok: true, ...result });
          } catch (error) {
            send(res, 400, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        case '/v1/rhythm/scores': {
          if (!rhythm || !rhythm.isEnabled()) {
            send(res, 503, { ok: false, disabled: true, error: '音游引擎未启用（rhythm_enabled=0）' });
            return;
          }
          const scores = rhythm.listScores({
            trackKey: url.searchParams.get('trackKey') || '',
            modeId: url.searchParams.get('modeId') || '',
            limit: Number(url.searchParams.get('limit')) || 50,
          });
          send(res, 200, { ok: true, scores });
          return;
        }

        default:
          send(res, 404, { ok: false, error: 'not found', path: url.pathname });
      }
    } catch (error) {
      send(res, 500, { ok: false, error: String((error && error.message) || error) });
    }
  };
}

function authorized(req, url, token) {
  if (!token) return false;
  const given = req.headers['x-penguin-token'] || url.searchParams.get('token') || '';
  if (given.length !== token.length) return false;
  // Length-checked, byte-by-byte: no early exit on the first mismatch.
  let diff = 0;
  for (let i = 0; i < token.length; i++) diff |= given.charCodeAt(i) ^ token.charCodeAt(i);
  return diff === 0;
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/** Request body -> object. Null when it is not JSON or it is larger than `limit` bytes. */
function readJson(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (value) => { if (!done) { done = true; resolve(value); } };

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { finish(null); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { finish(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (error) { finish(null); }
    });
    req.on('error', () => finish(null));
    req.on('close', () => finish(null));
  });
}

/** Query params -> the musicInfo object LX hands to a script. Only what the caller sent. */
function musicInfoOf(params) {
  const info = {};
  for (const key of ['id', 'songmid', 'hash', 'name', 'singer', 'album', 'albumName', 'albumId', 'interval']) {
    const value = params.get(key);
    if (value !== null && value !== '') info[key] = value;
  }
  return info;
}

function lyricKeyOf(source, id) {
  return source === 'file' ? ('file:' + id) : ('lx:' + source + ':' + id);
}

function readManual(store, key) {
  if (!store || typeof store.getManualLyric !== 'function') return null;
  return store.getManualLyric(key);
}

function writeManual(store, key, doc, titleKey) {
  if (!store || typeof store.putManualLyric !== 'function') {
    throw new Error('当前存储不支持手工歌词');
  }
  store.putManualLyric(key, doc, titleKey);
}

function removeManual(store, key) {
  if (!store || typeof store.deleteManualLyric !== 'function') return false;
  return store.deleteManualLyric(key);
}

function readDraft(store, key) {
  if (!store || typeof store.getLyricDraft !== 'function') return null;
  return store.getLyricDraft(key);
}

function writeDraft(store, key, draftObj, titleKey) {
  if (!store || typeof store.putLyricDraft !== 'function') {
    throw new Error('当前存储不支持歌词草稿');
  }
  return store.putLyricDraft(key, draftObj, titleKey);
}

function removeDraft(store, key) {
  if (!store || typeof store.deleteLyricDraft !== 'function') return false;
  return store.deleteLyricDraft(key);
}

function hasPlayableLines(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  try {
    const parsed = parseLyric(text);
    return !!(parsed && Array.isArray(parsed.lines) && parsed.lines.length > 0);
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

function checkVideoReady(res, videoEnabled, service) {
  if (!videoEnabled || !service || (typeof service.isEnabled === 'function' && !service.isEnabled())) {
    send(res, 503, { ok: false, disabled: true, error: '影视功能已关闭（video_enabled=0）' });
    return false;
  }
  return true;
}

function sendVideoError(res, err) {
  if (err && err.code === 'CF_CHALLENGE') {
    send(res, 403, {
      ok: false,
      cfChallenge: true,
      shieldCancelled: !!err.shieldCancelled,
      sourceId: err.sourceId || '',
      host: err.host || '',
      challengeUrl: err.challengeUrl || '',
      error: err.message,
    });
    return;
  }
  if (err && err.code === 'HOST_BLOCKED') {
    send(res, 403, {
      ok: false,
      error: err.message,
      blockedHost: err.blockedHost || '',
      sourceId: err.sourceId || '',
    });
    return;
  }
  if (err && err.code === 'VIDEO_DISABLED') {
    send(res, 503, { ok: false, disabled: true, error: err.message });
    return;
  }
  if (err && err.code === 'SNIFF_DISABLED') {
    send(res, 403, { ok: false, sniffDisabled: true, error: err.message });
    return;
  }
  if (err && (err.code === 'SOURCE_NOT_FOUND' || err.status === 404)) {
    send(res, 404, { ok: false, error: err.message });
    return;
  }
  send(res, 400, { ok: false, error: String((err && err.message) || err) });
}

function checkReaderReady(res, readerEnabled, service) {
  if (!readerEnabled || !service || (typeof service.isEnabled === 'function' && !service.isEnabled())) {
    send(res, 503, { ok: false, disabled: true, error: '阅读功能已关闭（reader_enabled=0）' });
    return false;
  }
  return true;
}

function sendReaderError(res, err) {
  if (err && err.code === 'CF_CHALLENGE') {
    send(res, 403, {
      ok: false,
      cfChallenge: true,
      shieldCancelled: !!err.shieldCancelled,
      sourceId: err.sourceId || '',
      host: err.host || '',
      challengeUrl: err.challengeUrl || '',
      error: err.message,
    });
    return;
  }
  if (err && err.code === 'HOST_BLOCKED') {
    send(res, 403, {
      ok: false,
      error: err.message,
      blockedHost: err.blockedHost || '',
      sourceId: err.sourceId || '',
    });
    return;
  }
  if (err && err.code === 'READER_DISABLED') {
    send(res, 503, { ok: false, disabled: true, error: err.message });
    return;
  }
  if (err && (err.code === 'SOURCE_NOT_FOUND' || err.status === 404)) {
    send(res, 404, { ok: false, error: err.message });
    return;
  }
  send(res, 400, { ok: false, error: String((err && err.message) || err) });
}
