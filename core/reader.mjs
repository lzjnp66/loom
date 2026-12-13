/* 阅读业务编排（§3.6 R1）：书源管理、Legado 转换、发现、聚合搜索、详情/目录/正文、缓存、净化与一键换源。
 *
 * 严格约束：
 *   - reader_enabled=0（enabled=false）时拒绝一切操作，零扫描、零子进程、零建表；
 *   - 不内置任何第三方书源或漫画源；
 *   - 全链路 HTTP 与代理统一校验所属源 allowedHosts；
 *   - 仅缓存文字小说章节文本至 book_chapter_cache，严禁缓存漫画大图；
 *   - 本地电子书仅存原路径引用，绝不复制原文件。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getText } from './http.mjs';
import {
  MAX_HTTP_TIMEOUT_MS,
  MIN_HTTP_TIMEOUT_MS,
  assertUrlAllowed,
  createRuleRunner,
  evalRule,
  fetchAllowed,
  normalizeAllowedHosts,
  normalizeHttpTimeoutMs,
  renderUrlTemplate,
  resolveUrl,
} from './rule-engine.mjs';
import { createReaderProxy } from './reader-proxy.mjs';
import { createReaderDebugger } from './reader-studio.mjs';
import { createCloudflareChallengeError, isCloudflareChallenge } from './webview-fetch.mjs';
import {
  BOOK_SOURCE_SCHEMA,
  convertLegadoBatch,
  convertLegadoReplaceRules,
  convertLegadoSource,
  isLegadoSource,
} from './legado-convert.mjs';
import {
  detectBookFormat,
  inspectLocalBook,
  readLocalChapter,
} from './reader-local.mjs';

export { BOOK_SOURCE_SCHEMA };
const SEARCH_CONCURRENCY = 6;
const MAX_TOC_PAGES = 200;
const MAX_TOC_PAGES_CAP = 500;
const TOC_CONCURRENCY = 6;
const TOC_CACHE_TTL_MS = 5 * 60 * 1000;
const TOC_CACHE_MAX_ENTRIES = 32;
const MAX_CONTENT_PAGES = 5;

export function createReader({
  store,
  sourcesDir,
  enabled = true,
  cacheChapters = 3,
  ttsHttpUrl = '',
  lookup = null,
  log = null,
  transport = null,
  ruleRunner = null,
  webviewBridge = null,
} = {}) {
  const dir = sourcesDir || path.join(process.env.LOCALAPPDATA || process.cwd(), 'penguin-wall', 'books', 'sources');
  const runner = ruleRunner || createRuleRunner({ log, lookup, transport, webviewBridge });
  const defaultCacheCount = clampInt(cacheChapters, 0, 20, 3);
  const ttsHttpTemplate = normalizeHttpTemplate(ttsHttpUrl);

  const readerProxy = createReaderProxy({
    getSource: (sourceId) => getSource(sourceId),
    getBookShelf: (bookId) => (store && typeof store.getBookShelf === 'function' ? store.getBookShelf(bookId) : null),
    getTtsHttpTemplate: () => ttsHttpTemplate,
    log,
    lookup,
    transport,
    webviewBridge,
  });

  const readerDebugger = createReaderDebugger({
    reader: { isEnabled: () => !!enabled, listSources },
    runner,
    lookup,
    transport,
    webviewBridge,
    log,
  });

  function assertEnabled() {
    if (!enabled) {
      const err = new Error('阅读功能已关闭（reader_enabled=0）');
      err.code = 'READER_DISABLED';
      throw err;
    }
  }

  function logMsg(msg) {
    if (typeof log === 'function') log(msg);
  }

  const tocCache = new Map();

  function tocCacheKey(sourceId, absTocUrl) {
    const norm = normalizeTocPageUrl(absTocUrl, '') || String(absTocUrl || '').trim();
    return `${sanitizeId(sourceId)}|${norm}`;
  }

  function getCachedToc(sourceId, absTocUrl) {
    const key = tocCacheKey(sourceId, absTocUrl);
    const entry = tocCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.at > TOC_CACHE_TTL_MS) {
      tocCache.delete(key);
      return null;
    }
    return {
      chapters: entry.chapters.map((c) => ({ ...c })),
      pagesFetched: entry.pagesFetched,
      truncated: false,
      hasMore: false,
    };
  }

  function setCachedToc(sourceId, absTocUrl, tocRes) {
    if (!tocRes || !Array.isArray(tocRes.chapters) || tocRes.chapters.length === 0 || tocRes.truncated) return;
    const key = tocCacheKey(sourceId, absTocUrl);
    if (tocCache.has(key)) tocCache.delete(key);
    tocCache.set(key, {
      at: Date.now(),
      pagesFetched: Number(tocRes.pagesFetched) || 1,
      chapters: tocRes.chapters.map((c) => ({ ...c })),
    });
    while (tocCache.size > TOC_CACHE_MAX_ENTRIES) {
      const oldestKey = tocCache.keys().next().value;
      tocCache.delete(oldestKey);
    }
  }

  function clearTocCache(sourceId = '') {
    if (!sourceId) {
      tocCache.clear();
      return;
    }
    const prefix = `${sanitizeId(sourceId)}|`;
    for (const key of Array.from(tocCache.keys())) {
      if (key.startsWith(prefix)) tocCache.delete(key);
    }
  }

  // ---------------------------------------------------------------- 书源校验与磁盘读写

  function validateSource(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('书源必须是 JSON 对象');
    }
    let normalized = raw;
    if (isLegadoSource(raw)) {
      const conv = convertLegadoSource(raw);
      if (!conv.ok) throw new Error(conv.error || 'Legado 书源转换失败');
      normalized = conv.source;
    }
    if (normalized.schema !== BOOK_SOURCE_SCHEMA) {
      throw new Error(`不支持的书源 schema：${normalized.schema || '(空)'}，应为 ${BOOK_SOURCE_SCHEMA}`);
    }
    const id = sanitizeId(normalized.id);
    if (!id) throw new Error('书源缺少有效的 id');
    const name = String(normalized.name || '').trim();
    if (!name) throw new Error(`书源 ${id} 缺少 name`);
    const baseUrl = String(normalized.baseUrl || '').trim();
    let parsedBase;
    try {
      parsedBase = new URL(baseUrl);
    } catch {
      throw new Error(`书源 ${id} 的 baseUrl 无效：${baseUrl}`);
    }
    if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
      throw new Error(`书源 ${id} 的 baseUrl 仅支持 http/https`);
    }

    const type = normalized.type === 'comic' ? 'comic' : 'text';
    const allowedHosts = normalizeAllowedHosts(normalized);
    let timeoutMs;
    if (normalized.timeoutMs !== undefined && normalized.timeoutMs !== null && normalized.timeoutMs !== '') {
      const rawTimeout = Number(normalized.timeoutMs);
      if (!Number.isFinite(rawTimeout) || rawTimeout <= 0) {
        throw new Error(`书源 ${id} 的 timeoutMs 无效，须为 ${MIN_HTTP_TIMEOUT_MS}～${MAX_HTTP_TIMEOUT_MS} 毫秒`);
      }
      timeoutMs = normalizeHttpTimeoutMs(rawTimeout);
    }
    const clean = {
      ...normalized,
      schema: BOOK_SOURCE_SCHEMA,
      id,
      name,
      group: String(normalized.group || '小说').trim() || '小说',
      type,
      enabled: normalized.enabled !== false,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      allowedHosts,
      headers: normalizeHeaders(normalized.headers),
      replaceRules: Array.isArray(normalized.replaceRules) ? normalized.replaceRules : [],
      needsRewrite: Array.isArray(normalized.needsRewrite) ? normalized.needsRewrite : [],
    };
    if (timeoutMs !== undefined) clean.timeoutMs = timeoutMs;
    else delete clean.timeoutMs;
    return clean;
  }

  function scanSourceFiles() {
    if (!fs.existsSync(dir)) return [];
    const files = fs.readdirSync(dir).filter((f) => /\.json$/i.test(f) && !f.startsWith('.')).sort();
    const loaded = [];
    const seenIds = new Set();

    for (const fileName of files) {
      const fullPath = path.join(dir, fileName);
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      } catch (err) {
        logMsg(`reader: 跳过无效书源文件 ${fileName}: ${(err && err.message) || err}`);
        continue;
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list) {
        try {
          const src = validateSource(item);
          if (seenIds.has(src.id)) continue;
          seenIds.add(src.id);
          loaded.push({ source: src, filePath: fullPath, isArray: Array.isArray(parsed) });
        } catch (err) {
          logMsg(`reader: 跳过书源条目 (${fileName}): ${(err && err.message) || err}`);
        }
      }
    }
    return loaded;
  }

  function listSources() {
    assertEnabled();
    return scanSourceFiles().map((e) => e.source);
  }

  function getSource(sourceId) {
    const id = sanitizeId(sourceId);
    const found = scanSourceFiles().find((e) => e.source.id === id);
    if (!found) {
      const err = new Error('找不到书源：' + sourceId);
      err.code = 'SOURCE_NOT_FOUND';
      throw err;
    }
    return found;
  }

  function previewImport(input) {
    assertEnabled();
    let raw = input;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw.trim());
      } catch (err) {
        throw new Error('JSON 解析失败：' + ((err && err.message) || err));
      }
    }
    const report = convertLegadoBatch(raw);
    return { ok: true, ...report };
  }

  function importSources(input, { allowedHostsOverride = null } = {}) {
    assertEnabled();
    let raw = input;
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw.trim());
      } catch (err) {
        throw new Error('JSON 解析失败：' + ((err && err.message) || err));
      }
    }
    const batch = convertLegadoBatch(raw);
    const items = Array.isArray(raw) ? raw : [raw];
    if (!items.length) throw new Error('没有可导入的书源');

    fs.mkdirSync(dir, { recursive: true });
    const imported = [];
    const errors = [];

    for (let i = 0; i < batch.items.length; i++) {
      const item = batch.items[i];
      if (!item.ok) {
        errors.push({ index: i, name: item.name || '', error: item.error || '转换失败' });
        continue;
      }
      try {
        const cand = { ...item.source };
        if (Array.isArray(allowedHostsOverride) && allowedHostsOverride.length) {
          cand.allowedHosts = normalizeAllowedHosts({
            baseUrl: cand.baseUrl,
            allowedHosts: [...(cand.allowedHosts || []), ...allowedHostsOverride],
          });
        }
        const src = validateSource(cand);
        const targetFile = path.join(dir, src.id + '.json');
        fs.writeFileSync(targetFile, JSON.stringify(src, null, 2) + '\n', 'utf8');
        clearTocCache(src.id);
        imported.push(src);
      } catch (err) {
        errors.push({ index: i, error: String((err && err.message) || err) });
      }
    }

    return {
      ok: imported.length > 0,
      importedCount: imported.length,
      errorCount: errors.length,
      imported,
      errors,
      report: batch,
      sources: listSources(),
    };
  }

  function toggleSource(sourceId, on) {
    assertEnabled();
    const entry = getSource(sourceId);
    const nextEnabled = !!on;
    updateSourceOnDisk(entry, (item) => ({ ...item, enabled: nextEnabled }));
    clearTocCache(entry.source.id);
    return { ok: true, id: entry.source.id, enabled: nextEnabled, sources: listSources() };
  }

  function deleteSource(sourceId) {
    assertEnabled();
    const entry = getSource(sourceId);
    if (!entry.isArray) {
      try { fs.unlinkSync(entry.filePath); } catch { /* gone */ }
    } else {
      const raw = JSON.parse(fs.readFileSync(entry.filePath, 'utf8'));
      const filtered = raw.filter((item) => sanitizeId(item && item.id) !== entry.source.id);
      if (filtered.length) fs.writeFileSync(entry.filePath, JSON.stringify(filtered, null, 2) + '\n', 'utf8');
      else fs.unlinkSync(entry.filePath);
    }
    clearTocCache(entry.source.id);
    return { ok: true, removedId: entry.source.id, sources: listSources() };
  }

  function updateSourceOnDisk(entry, updater) {
    const raw = JSON.parse(fs.readFileSync(entry.filePath, 'utf8'));
    if (Array.isArray(raw)) {
      const updated = raw.map((item) => (sanitizeId(item && item.id) === entry.source.id ? updater(item) : item));
      fs.writeFileSync(entry.filePath, JSON.stringify(updated, null, 2) + '\n', 'utf8');
    } else {
      fs.writeFileSync(entry.filePath, JSON.stringify(updater(raw), null, 2) + '\n', 'utf8');
    }
  }

  function exportSources(sourceIds = null) {
    assertEnabled();
    const all = listSources();
    if (Array.isArray(sourceIds) && sourceIds.length) {
      const want = new Set(sourceIds.map(sanitizeId));
      return all.filter((s) => want.has(s.id));
    }
    return all;
  }

  // ---------------------------------------------------------------- 订阅管理

  async function fetchSubscriptionPayload(subUrl) {
    let parsed;
    try {
      parsed = new URL(String(subUrl || '').trim());
    } catch {
      throw new Error('订阅地址不是有效的 URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('订阅地址仅支持 http/https');
    }
    if (transport) {
      const res = await transport(parsed.toString(), { method: 'GET', headers: {}, lookup });
      if (Number(res.statusCode) >= 400) throw new Error('订阅请求返回 HTTP ' + res.statusCode);
      return Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body || '');
    }
    return getText(parsed.toString(), { lookup, timeout: 15000 });
  }

  async function subscribeUrl(subUrl, name = '') {
    assertEnabled();
    const cleanUrl = String(subUrl || '').trim();
    const id = 'sub_' + crypto.createHash('sha1').update(cleanUrl).digest('hex').slice(0, 12);
    const displayName = String(name || '').trim() || hostLabel(cleanUrl);
    try {
      const text = await fetchSubscriptionPayload(cleanUrl);
      const res = importSources(text);
      const sourceIds = res.imported.map((s) => s.id);
      if (store && typeof store.putBookSubscription === 'function') {
        store.putBookSubscription({
          id,
          url: cleanUrl,
          name: displayName,
          sourceIds,
          updatedAt: Date.now(),
          lastError: res.errors.length ? `${res.errors.length} 条源校验未通过` : '',
        });
      }
      return {
        ok: true,
        subscription: { id, url: cleanUrl, name: displayName, sourceIds },
        importedCount: res.importedCount,
        errors: res.errors,
        report: res.report,
        sources: res.sources,
        subscriptions: listSubscriptions(),
      };
    } catch (err) {
      const message = String((err && err.message) || err);
      if (store && typeof store.putBookSubscription === 'function') {
        store.putBookSubscription({
          id,
          url: cleanUrl,
          name: displayName,
          sourceIds: [],
          updatedAt: Date.now(),
          lastError: message,
        });
      }
      throw err;
    }
  }

  async function refreshSubscription(id) {
    assertEnabled();
    const subs = listSubscriptions();
    const hit = subs.find((s) => s.id === id);
    if (!hit) throw new Error('找不到订阅：' + id);
    return subscribeUrl(hit.url, hit.name);
  }

  function listSubscriptions() {
    assertEnabled();
    if (!store || typeof store.listBookSubscriptions !== 'function') return [];
    return store.listBookSubscriptions();
  }

  function removeSubscription(id) {
    assertEnabled();
    const removed = store && typeof store.removeBookSubscription === 'function'
      ? store.removeBookSubscription(id)
      : false;
    return { ok: true, removed, subscriptions: listSubscriptions() };
  }

  // ---------------------------------------------------------------- 网络请求与规则求值

  function makeCtx(source, extra = {}) {
    const ctx = {
      sourceId: source.id,
      baseUrl: source.baseUrl,
      allowedHosts: source.allowedHosts,
      headers: source.headers,
      ...extra,
    };
    if (source.timeoutMs !== undefined) ctx.timeoutMs = source.timeoutMs;
    return ctx;
  }

  async function requestSource(source, targetUrl, { interactive = true, throwOnChallenge = true, timeoutMs = undefined } = {}) {
    const absUrl = resolveUrl(targetUrl, source.baseUrl);
    const started = Date.now();
    let effectiveTimeout = source.timeoutMs;
    if (timeoutMs !== undefined && timeoutMs !== null && Number(timeoutMs) > 0) {
      const normReqTimeout = normalizeHttpTimeoutMs(timeoutMs);
      effectiveTimeout = effectiveTimeout !== undefined
        ? Math.min(effectiveTimeout, normReqTimeout)
        : normReqTimeout;
    }
    const reqOpts = {
      url: absUrl,
      headers: source.headers,
      allowedHosts: source.allowedHosts,
      sourceId: source.id,
      sourceName: source.name,
      timeoutMs: effectiveTimeout,
      log,
      lookup,
      transport,
    };
    const res = webviewBridge && typeof webviewBridge.fetchWithShield === 'function'
      ? await webviewBridge.fetchWithShield({ ...reqOpts, interactive, fetchAllowedFn: fetchAllowed })
      : await fetchAllowed(reqOpts);
    const cfChallenge = !!res.cfChallenge || isCloudflareChallenge(res);
    if (cfChallenge && throwOnChallenge) {
      throw createCloudflareChallengeError({
        url: res.url || absUrl,
        sourceId: source.id,
        host: safeHost(res.url || absUrl),
        shieldCancelled: !!res.shieldCancelled,
        message: res.error || '',
      });
    }
    return {
      ...res,
      cfChallenge,
      ms: Date.now() - started,
      data: tryParseJsonOrText(res.body),
    };
  }

  async function runRule(rule, ctx, opts = {}) {
    return evalRule(rule, ctx, { ...opts, ruleRunner: runner });
  }

  async function extractBookCards(source, ruleSet, bodyData, ctxVars = {}) {
    if (!ruleSet || !ruleSet.list) return [];
    const rawList = await runRule(ruleSet.list, makeCtx(source, { ...ctxVars, result: bodyData }), { list: true });
    const rows = Array.isArray(rawList) ? rawList : (rawList ? [rawList] : []);
    const out = [];
    for (const row of rows) {
      const rowCtx = makeCtx(source, { ...ctxVars, result: row });
      const name = toStr(await runRule(ruleSet.name, rowCtx));
      const detailRaw = toStr(await runRule(ruleSet.detailUrl, rowCtx));
      if (!name && !detailRaw) continue;
      const author = toStr(await runRule(ruleSet.author, rowCtx));
      const coverRaw = toStr(await runRule(ruleSet.cover, rowCtx));
      const intro = ruleSet.intro ? toStr(await runRule(ruleSet.intro, rowCtx)) : '';
      const latestChapter = ruleSet.latestChapter ? toStr(await runRule(ruleSet.latestChapter, rowCtx)) : '';
      out.push({
        sourceId: source.id,
        sourceName: source.name,
        bookType: source.type || 'text',
        name: name || detailRaw,
        author,
        cover: coverRaw ? resolveUrl(coverRaw, source.baseUrl) : '',
        intro,
        latestChapter,
        detailUrl: detailRaw ? resolveUrl(detailRaw, source.baseUrl) : '',
      });
    }
    return out;
  }

  // ---------------------------------------------------------------- 测速 / 发现 / 聚合搜索

  async function pingSource(sourceId) {
    assertEnabled();
    const { source } = getSource(sourceId);
    const target = source.explore && source.explore.url
      ? renderUrlTemplate(source.explore.url, { baseUrl: source.baseUrl, categoryId: '', page: 1 })
      : source.baseUrl;
    const started = Date.now();
    try {
      const res = await requestSource(source, target, { interactive: true, throwOnChallenge: false });
      const host = safeHost(res.url || target);
      if (res.cfChallenge) {
        return {
          ok: false,
          sourceId: source.id,
          statusCode: res.statusCode,
          ms: res.ms,
          error: res.shieldCancelled ? `已取消 ${host} 人机验证` : '需 Cloudflare 人机验证，请点击「过盾」',
          blockedHost: '',
          cfChallenge: true,
          shieldCancelled: !!res.shieldCancelled,
          viaWebView: !!res.viaWebView,
          host,
        };
      }
      return {
        ok: res.statusCode >= 200 && res.statusCode < 400,
        sourceId: source.id,
        statusCode: res.statusCode,
        ms: res.ms,
        error: res.statusCode >= 400 ? `HTTP ${res.statusCode}` : '',
        blockedHost: '',
        cfChallenge: false,
        viaWebView: !!res.viaWebView,
        host,
      };
    } catch (err) {
      return {
        ok: false,
        sourceId: source.id,
        statusCode: 0,
        ms: Date.now() - started,
        error: String((err && err.message) || err),
        blockedHost: (err && err.blockedHost) || '',
        cfChallenge: !!(err && err.cfChallenge),
        viaWebView: false,
        host: (err && err.host) || safeHost(target),
      };
    }
  }

  async function explore({ sourceId = '', categoryId = '', page = 1 } = {}) {
    assertEnabled();
    const sources = listSources().filter((s) => s.enabled);
    const source = sourceId ? getSource(sourceId).source : sources[0];
    if (!source) throw new Error('暂无已启用的书源');
    const rule = source.explore;
    if (!rule || (!rule.url && !(Array.isArray(rule.categories) && rule.categories.length))) {
      throw new Error(`书源 ${source.name} 未配置发现规则`);
    }

    const pg = Math.max(1, Number(page) || 1);
    const categories = Array.isArray(rule.categories)
      ? rule.categories.map((c) => ({ id: String(c.id || c.name || ''), name: String(c.name || c.id || '') }))
      : [];
    const activeCat = categoryId !== undefined && categoryId !== null && String(categoryId) !== ''
      ? String(categoryId)
      : (categories[0] ? categories[0].id : '');

    let tpl = rule.url || '';
    if ((!tpl || tpl === '{{categoryId}}') && activeCat && /^https?:\/\//i.test(activeCat)) {
      tpl = activeCat;
    }
    const targetUrl = renderUrlTemplate(tpl, {
      baseUrl: source.baseUrl,
      categoryId: activeCat,
      page: pg,
    });
    const resp = await requestSource(source, targetUrl, { interactive: true });
    const items = await extractBookCards(source, rule, resp.data, { categoryId: activeCat, page: pg });

    return {
      ok: true,
      sourceId: source.id,
      sourceName: source.name,
      bookType: source.type || 'text',
      categoryId: activeCat,
      page: pg,
      categories,
      items,
    };
  }

  async function search({ query = '', sourceIds = null, page = 1, bookType = '', interactive = undefined, timeoutMs = undefined } = {}) {
    assertEnabled();
    const key = String(query || '').trim();
    if (!key) throw new Error('请输入搜索关键词');
    const pg = Math.max(1, Number(page) || 1);

    let targets = listSources().filter((s) => s.enabled && s.search && s.search.url);
    if (bookType) targets = targets.filter((s) => s.type === bookType);
    if (Array.isArray(sourceIds) && sourceIds.length) {
      const wanted = new Set(sourceIds.map(sanitizeId));
      targets = targets.filter((s) => wanted.has(s.id));
    }
    if (!targets.length) {
      return { ok: true, query: key, page: pg, results: [], sourceStatus: [] };
    }

    const allowInteractive = interactive !== undefined ? !!interactive : (targets.length === 1);
    const perSource = new Array(targets.length);
    let cursor = 0;

    async function worker() {
      while (cursor < targets.length) {
        const idx = cursor++;
        const source = targets[idx];
        const started = Date.now();
        try {
          const searchUrl = renderUrlTemplate(source.search.url, {
            baseUrl: source.baseUrl,
            key,
            page: pg,
          });
          const resp = await requestSource(source, searchUrl, { interactive: allowInteractive, timeoutMs });
          const items = await extractBookCards(source, source.search, resp.data, { key, page: pg });
          perSource[idx] = {
            items,
            status: {
              sourceId: source.id,
              sourceName: source.name,
              ok: true,
              ms: Date.now() - started,
              count: items.length,
              error: '',
              blockedHost: '',
              cfChallenge: false,
              host: safeHost(resp.url || searchUrl),
            },
          };
        } catch (err) {
          perSource[idx] = {
            items: [],
            status: {
              sourceId: source.id,
              sourceName: source.name,
              ok: false,
              ms: Date.now() - started,
              count: 0,
              error: String((err && err.message) || err),
              blockedHost: (err && err.blockedHost) || '',
              cfChallenge: !!(err && err.cfChallenge),
              host: (err && err.host) || safeHost(source.baseUrl),
            },
          };
        }
      }
    }

    const workers = [];
    const poolSize = Math.min(SEARCH_CONCURRENCY, targets.length);
    for (let i = 0; i < poolSize; i++) workers.push(worker());
    await Promise.all(workers);

    const results = [];
    const sourceStatus = [];
    for (const entry of perSource) {
      if (!entry) continue;
      sourceStatus.push(entry.status);
      for (const item of entry.items) results.push(item);
    }

    return { ok: true, query: key, page: pg, results, sourceStatus };
  }

  // ---------------------------------------------------------------- 详情与目录

  async function detail({ sourceId, detailUrl, initialTocPages = 0 } = {}) {
    assertEnabled();
    const { source } = getSource(sourceId);
    const absDetail = resolveUrl(String(detailUrl || '').trim(), source.baseUrl);
    if (!absDetail) throw new Error('缺少 detailUrl');

    const resp = await requestSource(source, absDetail, { interactive: true });
    const rule = source.detail || {};
    const ctx = makeCtx(source, { result: resp.data, detailUrl: absDetail });

    const name = rule.name ? toStr(await runRule(rule.name, ctx)) : '';
    const author = rule.author ? toStr(await runRule(rule.author, ctx)) : '';
    const coverRaw = rule.cover ? toStr(await runRule(rule.cover, ctx)) : '';
    const intro = rule.intro ? toStr(await runRule(rule.intro, ctx)) : '';
    let tocUrl = rule.tocUrl ? toStr(await runRule(rule.tocUrl, ctx)) : absDetail;
    tocUrl = tocUrl ? resolveUrl(tocUrl, absDetail) : absDetail;

    const limitPages = Number(initialTocPages) > 0
      ? clampInt(initialTocPages, 1, MAX_TOC_PAGES_CAP, 1)
      : 0;
    let tocRes = getCachedToc(source.id, tocUrl);
    if (!tocRes) {
      tocRes = tocUrl === absDetail
        ? await extractTocPagesWithMeta(source, tocUrl, resp.data, { interactive: true, maxPagesOverride: limitPages })
        : await fetchTocResult(source, tocUrl, { interactive: true, maxPagesOverride: limitPages });
      if (!tocRes.hasMore) setCachedToc(source.id, tocUrl, tocRes);
    }
    const chapters = tocRes.chapters;

    return {
      ok: true,
      sourceId: source.id,
      sourceName: source.name,
      bookType: source.type || 'text',
      detailUrl: absDetail,
      tocUrl,
      name,
      author,
      cover: coverRaw ? resolveUrl(coverRaw, source.baseUrl) : '',
      intro,
      chapterCount: chapters.length,
      latestChapter: chapters.length ? chapters[chapters.length - 1].title : '',
      tocPagesFetched: tocRes.pagesFetched,
      tocTruncated: tocRes.truncated,
      tocPartial: !!(limitPages > 0 && tocRes.hasMore),
      chapters,
    };
  }

  async function extractTocItems(source, bodyData, pageUrl) {
    const rule = source.toc || {};
    if (!rule.list) return [];
    const rawList = await runRule(rule.list, makeCtx(source, { result: bodyData }), { list: true });
    const rows = Array.isArray(rawList) ? rawList : (rawList ? [rawList] : []);
    const out = [];
    for (const row of rows) {
      const rCtx = makeCtx(source, { result: row });
      const title = toStr(await runRule(rule.name, rCtx));
      const chUrl = toStr(await runRule(rule.url, rCtx));
      if (!title && !chUrl) continue;
      out.push({
        title: title || `第 ${out.length + 1} 章`,
        url: chUrl ? resolveUrl(chUrl, pageUrl) : '',
      });
    }
    return out;
  }

  async function extractTocPagesWithMeta(source, firstUrl, firstData, { interactive = true, maxPagesOverride = 0 } = {}) {
    const chapters = [];
    const seenUrls = new Set();
    const seenChapterUrls = new Set();
    const queuedSet = new Set();
    const queue = [];
    const rule = source.toc || {};
    const baseMaxPages = clampInt(rule.maxPages, 1, MAX_TOC_PAGES_CAP, MAX_TOC_PAGES);
    const hasOverride = Number(maxPagesOverride) > 0;
    const maxPages = hasOverride
      ? Math.min(baseMaxPages, clampInt(maxPagesOverride, 1, MAX_TOC_PAGES_CAP, baseMaxPages))
      : baseMaxPages;
    let pagesFetched = 0;
    let truncated = false;

    const appendPageItems = (items) => {
      let added = 0;
      for (const item of items) {
        if (item.url) {
          if (seenChapterUrls.has(item.url)) continue;
          seenChapterUrls.add(item.url);
        }
        chapters.push({ index: chapters.length, title: item.title, url: item.url });
        added++;
      }
      return added;
    };

    const enqueueUrls = (urls) => {
      for (const u of urls) {
        if (!u || seenUrls.has(u) || queuedSet.has(u)) continue;
        queuedSet.add(u);
        queue.push(u);
      }
    };

    const extractPageNextUrls = async (pageData, pageUrl) => {
      if (!rule.nextPage) return [];
      const rawNext = await runRule(rule.nextPage, makeCtx(source, { result: pageData }), { list: true });
      return extractNextTocUrls(rawNext, pageUrl);
    };

    const fetchFollowupPage = async (pageUrl) => {
      const attempt = async () => {
        const res = await requestSource(source, pageUrl, { interactive });
        if (res && Number(res.statusCode) >= 400) {
          const httpErr = new Error(`HTTP ${res.statusCode}`);
          httpErr.statusCode = Number(res.statusCode);
          throw httpErr;
        }
        return res;
      };
      try {
        return await attempt();
      } catch (err) {
        if (err && (err.code === 'CF_CHALLENGE' || err.code === 'HOST_NOT_ALLOWED')) throw err;
        if (err && err.statusCode && err.statusCode < 500 && err.statusCode !== 429) throw err;
        await new Promise((r) => setTimeout(r, 250));
        return await attempt();
      }
    };

    const firstNorm = normalizeTocPageUrl(firstUrl, source.baseUrl) || String(firstUrl || '').trim();
    if (!firstNorm) return { chapters, pagesFetched: 0, truncated: false };

    seenUrls.add(firstNorm);
    pagesFetched = 1;
    appendPageItems(await extractTocItems(source, firstData, firstNorm));
    enqueueUrls(await extractPageNextUrls(firstData, firstNorm));

    while (queue.length > 0 && pagesFetched < maxPages) {
      if (queue.length === 1) {
        const pageUrl = queue.shift();
        queuedSet.delete(pageUrl);
        if (!pageUrl || seenUrls.has(pageUrl)) continue;
        seenUrls.add(pageUrl);
        let resp;
        try {
          resp = await fetchFollowupPage(pageUrl);
        } catch (err) {
          if (err && err.code === 'CF_CHALLENGE') throw err;
          logMsg(`reader: 目录翻页中断 (${pageUrl}): ${(err && err.message) || err}`);
          truncated = true;
          break;
        }
        pagesFetched++;
        const items = await extractTocItems(source, resp.data, pageUrl);
        const added = appendPageItems(items);
        if (items.length === 0 || added === 0) break;
        enqueueUrls(await extractPageNextUrls(resp.data, pageUrl));
      } else {
        const batch = [];
        const budget = maxPages - pagesFetched;
        while (queue.length > 0 && batch.length < Math.min(TOC_CONCURRENCY, budget)) {
          const u = queue.shift();
          queuedSet.delete(u);
          if (!u || seenUrls.has(u)) continue;
          seenUrls.add(u);
          batch.push(u);
        }
        if (batch.length === 0) continue;
        const settled = await Promise.allSettled(batch.map((u) => fetchFollowupPage(u)));
        let stop = false;
        for (let i = 0; i < settled.length; i++) {
          const r = settled[i];
          const pageUrl = batch[i];
          if (r.status === 'rejected') {
            const err = r.reason;
            if (err && err.code === 'CF_CHALLENGE') throw err;
            logMsg(`reader: 目录并发翻页中断 (${pageUrl}): ${(err && err.message) || err}`);
            truncated = true;
            stop = true;
            break;
          }
          pagesFetched++;
          const items = await extractTocItems(source, r.value.data, pageUrl);
          const added = appendPageItems(items);
          if (items.length > 0 && added > 0) {
            enqueueUrls(await extractPageNextUrls(r.value.data, pageUrl));
          }
        }
        if (stop) break;
      }
    }

    if (queue.length > 0 && pagesFetched >= maxPages && !hasOverride) truncated = true;
    return { chapters, pagesFetched, truncated, hasMore: queue.length > 0 };
  }

  async function extractTocPages(source, firstUrl, firstData, { interactive = true } = {}) {
    const res = await extractTocPagesWithMeta(source, firstUrl, firstData, { interactive });
    return res.chapters;
  }

  async function fetchTocResult(source, tocUrl, { interactive = true, maxPagesOverride = 0 } = {}) {
    const absToc = normalizeTocPageUrl(tocUrl, source.baseUrl) || resolveUrl(tocUrl, source.baseUrl);
    if (!absToc) return { chapters: [], pagesFetched: 0, truncated: false, hasMore: false };
    const resp = await requestSource(source, absToc, { interactive });
    return extractTocPagesWithMeta(source, absToc, resp.data, { interactive, maxPagesOverride });
  }

  async function fetchTocChapters(source, tocUrl, { interactive = true } = {}) {
    const res = await fetchTocResult(source, tocUrl, { interactive });
    return res.chapters;
  }

  async function toc({
    bookId = '',
    sourceId = '',
    tocUrl = '',
    detailUrl = '',
    refresh = false,
    cachedOnly = false,
    interactive = true,
  } = {}) {
    assertEnabled();
    let book = null;
    if (bookId && store && typeof store.getBookShelf === 'function') {
      book = store.getBookShelf(bookId);
    }

    if (book && book.kind === 'local') {
      const info = inspectLocalBook(book.localPath, book.format);
      return {
        ok: true,
        bookId: book.id,
        kind: 'local',
        format: info.format,
        chapters: info.chapters,
      };
    }

    const sid = sourceId || (book && book.sourceId) || '';
    if (book && book.kind === 'online' && cachedOnly) {
      let memToc = null;
      let resolvedSourceId = sid;
      if (sid) {
        try {
          const { source } = getSource(sid);
          resolvedSourceId = source.id;
          const targetToc = tocUrl || book.tocUrl || detailUrl || book.detailUrl || '';
          const absToc = normalizeTocPageUrl(targetToc, source.baseUrl) || resolveUrl(targetToc, source.baseUrl);
          if (!refresh && absToc) memToc = getCachedToc(source.id, absToc);
        } catch { /* offline or source removed */ }
      }
      const cachedSet = new Set(
        store && typeof store.listBookChapterCacheIndices === 'function'
          ? store.listBookChapterCacheIndices(book.id)
          : []
      );
      if (memToc) {
        return {
          ok: true,
          bookId: book.id,
          kind: 'online',
          sourceId: resolvedSourceId,
          fromCacheOnly: false,
          tocPagesFetched: memToc.pagesFetched,
          tocTruncated: memToc.truncated,
          chapters: memToc.chapters.map((c) => ({ ...c, cached: cachedSet.has(c.index) })),
        };
      }
      const meta = store && typeof store.listBookChapterCacheMeta === 'function'
        ? store.listBookChapterCacheMeta(book.id)
        : [];
      const prog = store && typeof store.getBookProgress === 'function'
        ? store.getBookProgress(book.id)
        : null;
      if (meta.length === 0 && !(prog && prog.chapterUrl)) {
        return {
          ok: true,
          bookId: book.id,
          kind: 'online',
          sourceId: resolvedSourceId,
          fromCacheOnly: true,
          cachedCount: 0,
          chapters: [],
        };
      }
      const metaMap = new Map();
      let maxCachedIdx = 0;
      for (const m of meta) {
        metaMap.set(m.index, m);
        if (m.index > maxCachedIdx) maxCachedIdx = m.index;
      }
      const progIdx = prog ? Math.max(0, Number(prog.chapterIndex) || 0) : 0;
      const total = Math.min(20000, Math.max(Number(book.chapterCount) || 0, maxCachedIdx + 1, progIdx + 1));
      const chapters = new Array(total);
      for (let i = 0; i < total; i++) {
        const hit = metaMap.get(i);
        if (hit) {
          chapters[i] = hit;
        } else if (prog && progIdx === i && (prog.chapterTitle || prog.chapterUrl)) {
          chapters[i] = {
            index: i,
            title: prog.chapterTitle || ('第' + (i + 1) + '章'),
            url: prog.chapterUrl || '',
            cached: false,
          };
        } else {
          chapters[i] = {
            index: i,
            title: '第' + (i + 1) + '章',
            url: '',
            cached: false,
          };
        }
      }
      return {
        ok: true,
        bookId: book.id,
        kind: 'online',
        sourceId: resolvedSourceId,
        fromCacheOnly: true,
        cachedCount: meta.length,
        chapters,
      };
    }

    const { source } = getSource(sid);
    const targetToc = tocUrl || (book && book.tocUrl) || detailUrl || (book && book.detailUrl) || '';
    const absToc = normalizeTocPageUrl(targetToc, source.baseUrl) || resolveUrl(targetToc, source.baseUrl);
    let tocRes = (!refresh && absToc) ? getCachedToc(source.id, absToc) : null;
    if (!tocRes) {
      tocRes = absToc ? await fetchTocResult(source, absToc, { interactive }) : { chapters: [], pagesFetched: 0, truncated: false };
      if (absToc) setCachedToc(source.id, absToc, tocRes);
    }
    const chapters = tocRes.chapters;
    const cachedSet = new Set(
      bookId && store && typeof store.listBookChapterCacheIndices === 'function'
        ? store.listBookChapterCacheIndices(bookId)
        : []
    );

    if (book && store && typeof store.updateBookShelf === 'function' && chapters.length > 0) {
      store.updateBookShelf(book.id, {
        chapterCount: chapters.length,
        latestChapter: chapters[chapters.length - 1].title,
      });
    }

    return {
      ok: true,
      bookId: bookId || '',
      kind: 'online',
      sourceId: source.id,
      tocPagesFetched: tocRes.pagesFetched,
      tocTruncated: tocRes.truncated,
      chapters: chapters.map((c) => ({ ...c, cached: cachedSet.has(c.index) })),
    };
  }

  // ---------------------------------------------------------------- 正文获取、缓存与净化

  function compileReplaceRules(source, bookId) {
    const rules = [];
    if (source && Array.isArray(source.replaceRules)) {
      for (const r of source.replaceRules) {
        if (r && r.pattern && r.enabled !== false) rules.push(r);
      }
    }
    if (store && typeof store.listBookReplaceRules === 'function') {
      const dbRules = store.listBookReplaceRules(bookId || '');
      for (const r of dbRules) {
        if (r && r.enabled && r.pattern) rules.push(r);
      }
    }
    return rules;
  }

  function applyContentReplace(text, rules) {
    let out = String(text || '');
    for (const rule of rules) {
      if (!rule || !rule.pattern) continue;
      const rep = String(rule.replacement == null ? '' : rule.replacement)
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t');
      if (rule.isRegex === false) {
        out = out.split(String(rule.pattern)).join(rep);
      } else {
        try {
          const re = new RegExp(String(rule.pattern), 'g');
          out = out.replace(re, rep);
        } catch (err) {
          logMsg(`reader: 忽略无效净化正则 (${rule.name || rule.pattern}): ${(err && err.message) || err}`);
        }
      }
    }
    return out;
  }

  async function fetchOnlineChapterRaw(source, chapterUrl, { interactive = true } = {}) {
    const contentRule = source.content || {};
    const absUrl = resolveUrl(chapterUrl, source.baseUrl);
    if (!absUrl) throw new Error('缺少章节 URL');

    const visited = new Set();
    let curUrl = absUrl;

    if (source.type === 'comic') {
      const images = [];
      for (let page = 0; page < MAX_CONTENT_PAGES; page++) {
        if (!curUrl || visited.has(curUrl)) break;
        visited.add(curUrl);
        const resp = await requestSource(source, curUrl, { interactive });
        const rawImgs = await runRule(contentRule.images, makeCtx(source, { result: resp.data }), { list: true });
        const arr = Array.isArray(rawImgs) ? rawImgs : (rawImgs ? [rawImgs] : []);
        for (const img of arr) {
          const u = toStr(img);
          if (u) images.push(resolveUrl(u, curUrl));
        }
        if (!contentRule.nextPage) break;
        const nextRaw = toStr(await runRule(contentRule.nextPage, makeCtx(source, { result: resp.data })));
        const nextAbs = nextRaw ? resolveUrl(nextRaw, curUrl) : '';
        if (!nextAbs || visited.has(nextAbs)) break;
        curUrl = nextAbs;
      }
      return { bookType: 'comic', content: '', images };
    }

    const parts = [];
    for (let page = 0; page < MAX_CONTENT_PAGES; page++) {
      if (!curUrl || visited.has(curUrl)) break;
      visited.add(curUrl);
      const resp = await requestSource(source, curUrl, { interactive });
      const txt = toStr(await runRule(contentRule.text, makeCtx(source, { result: resp.data })));
      if (txt) parts.push(txt.trim());
      if (!contentRule.nextPage) break;
      const nextRaw = toStr(await runRule(contentRule.nextPage, makeCtx(source, { result: resp.data })));
      const nextAbs = nextRaw ? resolveUrl(nextRaw, curUrl) : '';
      if (!nextAbs || visited.has(nextAbs)) break;
      curUrl = nextAbs;
    }
    const rawText = parts.join('\n').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { bookType: 'text', content: rawText, images: [] };
  }

  async function chapter({
    bookId = '',
    sourceId = '',
    chapterIndex = 0,
    chapterUrl = '',
    chapterTitle = '',
    applyReplace = true,
    useCache = true,
  } = {}) {
    assertEnabled();
    const idx = Math.max(0, Number(chapterIndex) || 0);
    const book = bookId && store && typeof store.getBookShelf === 'function'
      ? store.getBookShelf(bookId)
      : null;

    // 1. 本地书
    if (book && book.kind === 'local') {
      const localRes = readLocalChapter(book.localPath, idx, book.format);
      if (localRes.format === 'pdf') {
        return {
          ok: true,
          bookId: book.id,
          kind: 'local',
          bookType: 'pdf',
          format: 'pdf',
          chapterIndex: 0,
          title: book.name,
          content: '',
          html: '',
          images: [],
          pdfUrl: '/v1/reader/local-pdf?bookId=' + encodeURIComponent(book.id),
          sizeBytes: localRes.sizeBytes || 0,
          cached: false,
        };
      }
      const rules = applyReplace ? compileReplaceRules(null, book.id) : [];
      const cleaned = localRes.format === 'md'
        ? localRes.content
        : (rules.length ? applyContentReplace(localRes.content, rules) : localRes.content);
      return {
        ok: true,
        bookId: book.id,
        kind: 'local',
        bookType: 'text',
        format: localRes.format,
        chapterIndex: localRes.index,
        title: localRes.title,
        content: cleaned,
        html: localRes.html || '',
        images: [],
        cached: false,
      };
    }

    // 2. 网文 / 漫画
    const sid = sourceId || (book && book.sourceId) || '';
    if ((!book || book.bookType !== 'comic') && useCache && bookId && store && typeof store.getBookChapterCache === 'function') {
      const cached = store.getBookChapterCache(bookId, idx);
      if (cached && cached.content) {
        let optSource = null;
        if (sid) {
          try { optSource = getSource(sid).source; } catch { /* allow offline cached read */ }
        }
        if (!optSource || optSource.type !== 'comic') {
          const cachedRules = applyReplace ? compileReplaceRules(optSource, bookId) : [];
          const cleaned = cachedRules.length ? applyContentReplace(cached.content, cachedRules) : cached.content;
          return {
            ok: true,
            bookId,
            kind: 'online',
            sourceId: (optSource && optSource.id) || sid,
            bookType: 'text',
            chapterIndex: idx,
            title: chapterTitle || cached.title || '',
            chapterUrl: cached.chapterUrl || chapterUrl,
            content: cleaned,
            html: '',
            images: [],
            cached: true,
          };
        }
      }
    }

    const { source } = getSource(sid);
    const rules = applyReplace ? compileReplaceRules(source, bookId) : [];

    let resolvedChapterUrl = chapterUrl;
    let resolvedChapterTitle = chapterTitle;
    if (!resolvedChapterUrl && book && book.kind === 'online') {
      const tocInfo = await toc({ bookId: book.id, sourceId: source.id, refresh: false, interactive: true });
      const tocItem = Array.isArray(tocInfo.chapters) ? tocInfo.chapters[idx] : null;
      if (tocItem && tocItem.url) {
        resolvedChapterUrl = tocItem.url;
        if (!resolvedChapterTitle) resolvedChapterTitle = tocItem.title || '';
      }
    }

    const fetched = await fetchOnlineChapterRaw(source, resolvedChapterUrl);
    if (fetched.bookType === 'comic') {
      const blockedSet = new Set();
      const comicPages = (fetched.images || []).map((imgUrl, pageIdx) => {
        let blockedHost = '';
        let blockedReason = '';
        try {
          assertUrlAllowed(imgUrl, source.allowedHosts, source.id, log);
        } catch (err) {
          blockedHost = (err && err.blockedHost) || safeHost(imgUrl);
          blockedReason = String((err && err.message) || err);
          if (blockedHost) blockedSet.add(blockedHost);
        }
        return {
          index: pageIdx,
          url: imgUrl,
          proxyPath: blockedHost
            ? ''
            : ('/v1/reader/image?sourceId=' + encodeURIComponent(source.id) + '&url=' + encodeURIComponent(imgUrl)),
          blockedHost,
          blockedReason,
        };
      });
      return {
        ok: true,
        bookId,
        kind: 'online',
        sourceId: source.id,
        bookType: 'comic',
        chapterIndex: idx,
        title: resolvedChapterTitle || '',
        chapterUrl: resolvedChapterUrl,
        content: '',
        html: '',
        images: fetched.images,
        comicPages,
        blockedHosts: Array.from(blockedSet),
        cached: false,
      };
    }

    // 仅缓存文字小说原始正文（便于后续增改净化规则动态生效）；严禁缓存漫画大图
    if (bookId && store && typeof store.putBookChapterCache === 'function') {
      store.putBookChapterCache({
        bookId,
        chapterIndex: idx,
        chapterUrl: resolvedChapterUrl,
        title: resolvedChapterTitle || '',
        content: fetched.content,
      });
    }

    const cleaned = rules.length ? applyContentReplace(fetched.content, rules) : fetched.content;
    return {
      ok: true,
      bookId,
      kind: 'online',
      sourceId: source.id,
      bookType: 'text',
      chapterIndex: idx,
      title: resolvedChapterTitle || '',
      chapterUrl: resolvedChapterUrl,
      content: cleaned,
      html: '',
      images: [],
      cached: false,
    };
  }

  async function cacheChaptersBatch({ bookId, startIndex = 0, count = defaultCacheCount } = {}) {
    assertEnabled();
    if (!bookId) throw new Error('缺少 bookId');
    const book = store && typeof store.getBookShelf === 'function' ? store.getBookShelf(bookId) : null;
    if (!book) throw new Error('书架上找不到这本书');
    if (book.bookType === 'comic') {
      const err = new Error('漫画源严禁缓存章节大图');
      err.code = 'COMIC_CACHE_FORBIDDEN';
      throw err;
    }
    if (book.kind === 'local') {
      return { ok: true, bookId, cachedIndices: [], newlyCached: 0, note: '本地书无需缓存' };
    }

    const n = clampInt(count, 1, 50, defaultCacheCount);
    const existing = new Set(store.listBookChapterCacheIndices(bookId));
    const start = Math.max(0, Number(startIndex) || 0);
    const knownCount = Number(book.chapterCount) || 0;
    if (knownCount > 0) {
      const probeEnd = Math.min(knownCount, start + n);
      let allCached = true;
      for (let i = start; i < probeEnd; i++) {
        if (!existing.has(i)) { allCached = false; break; }
      }
      if (allCached) {
        return {
          ok: true,
          bookId,
          newlyCached: 0,
          cachedIndices: Array.from(existing),
        };
      }
    }

    const { source } = getSource(book.sourceId);
    const targetToc = book.tocUrl || book.detailUrl || '';
    const absToc = normalizeTocPageUrl(targetToc, source.baseUrl) || resolveUrl(targetToc, source.baseUrl);
    let tocRes = absToc ? getCachedToc(source.id, absToc) : null;
    if (!tocRes) {
      tocRes = absToc ? await fetchTocResult(source, absToc, { interactive: false }) : { chapters: [], pagesFetched: 0, truncated: false };
      if (absToc) setCachedToc(source.id, absToc, tocRes);
    }
    const chapters = tocRes.chapters || [];
    const end = Math.min(chapters.length, start + n);
    let newlyCached = 0;

    for (let i = start; i < end; i++) {
      if (existing.has(i)) continue;
      const ch = chapters[i];
      if (!ch || !ch.url) continue;
      const fetched = await fetchOnlineChapterRaw(source, ch.url, { interactive: false });
      store.putBookChapterCache({
        bookId,
        chapterIndex: i,
        chapterUrl: ch.url,
        title: ch.title,
        content: fetched.content,
      });
      newlyCached++;
    }

    return {
      ok: true,
      bookId,
      newlyCached,
      cachedIndices: store.listBookChapterCacheIndices(bookId),
    };
  }

  function clearCache(bookId) {
    assertEnabled();
    const removed = store && typeof store.clearBookChapterCache === 'function'
      ? store.clearBookChapterCache(bookId)
      : 0;
    return { ok: true, bookId, removed };
  }

  // ---------------------------------------------------------------- 书架与阅读进度

  function listShelf() {
    assertEnabled();
    if (!store || typeof store.listBookShelf !== 'function') return [];
    const books = store.listBookShelf();
    const progressMap = new Map((store.listBookProgress() || []).map((p) => [p.bookId, p]));
    return books.map((b) => {
      const cachedIndices = store.listBookChapterCacheIndices(b.id);
      return {
        ...b,
        progress: progressMap.get(b.id) || null,
        cachedCount: cachedIndices.length,
        cachedIndices,
      };
    });
  }

  function addToShelf(item) {
    assertEnabled();
    if (!item || !item.name) throw new Error('缺少书名');
    const sourceId = String(item.sourceId || '');
    const detailUrl = String(item.detailUrl || '');
    const id = String(item.id || '') || makeOnlineBookId(sourceId, detailUrl || item.name);
    const now = Date.now();
    store.putBookShelf({
      id,
      kind: 'online',
      bookType: item.bookType === 'comic' ? 'comic' : 'text',
      format: item.bookType === 'comic' ? 'comic' : 'web',
      sourceId,
      detailUrl,
      tocUrl: String(item.tocUrl || detailUrl),
      localPath: '',
      name: String(item.name || ''),
      author: String(item.author || ''),
      cover: String(item.cover || ''),
      intro: String(item.intro || ''),
      groupName: String(item.groupName || '网文') || '网文',
      chapterCount: Number(item.chapterCount) || 0,
      latestChapter: String(item.latestChapter || ''),
      addedAt: now,
      updatedAt: now,
    });
    const saved = store.getBookShelf(id);
    const prog = typeof store.getBookProgress === 'function' ? (store.getBookProgress(id) || null) : null;
    return { ok: true, id, book: saved ? { ...saved, progress: prog } : null, shelf: listShelf() };
  }

  function importLocalBook(filePath, groupName = '本地书') {
    assertEnabled();
    const fullPath = path.resolve(String(filePath || '').trim());
    const fmt = detectBookFormat(fullPath);
    if (!fmt) throw new Error('仅支持导入 TXT / EPUB / Markdown / PDF 本地书籍');
    const info = inspectLocalBook(fullPath, fmt);
    const id = 'local:' + crypto.createHash('sha1').update(fullPath.toLowerCase()).digest('hex').slice(0, 16);
    const now = Date.now();
    store.putBookShelf({
      id,
      kind: 'local',
      bookType: info.format === 'pdf' ? 'pdf' : 'text',
      format: info.format,
      sourceId: '',
      detailUrl: '',
      tocUrl: '',
      localPath: fullPath,
      name: info.name,
      author: info.author || '',
      cover: '',
      intro: '',
      groupName: String(groupName || '本地书') || '本地书',
      chapterCount: info.chapterCount,
      latestChapter: info.latestChapter,
      addedAt: now,
      updatedAt: now,
    });
    const saved = store.getBookShelf(id);
    const prog = typeof store.getBookProgress === 'function' ? (store.getBookProgress(id) || null) : null;
    return { ok: true, id, book: saved ? { ...saved, progress: prog } : null, chapters: info.chapters, shelf: listShelf() };
  }

  function updateShelfGroup(bookId, groupName) {
    assertEnabled();
    const updated = store.updateBookShelf(bookId, { groupName: String(groupName || '默认') || '默认' });
    return { ok: updated, shelf: listShelf() };
  }

  function removeFromShelf(bookId) {
    assertEnabled();
    const removed = store.removeBookShelf(bookId);
    return { ok: true, removed, shelf: listShelf() };
  }

  function getProgress(bookId) {
    assertEnabled();
    return { ok: true, progress: store.getBookProgress(bookId) };
  }

  function saveProgress(prog) {
    assertEnabled();
    if (!prog || !prog.bookId) throw new Error('缺少 bookId');
    store.putBookProgress(prog);
    return { ok: true, progress: store.getBookProgress(prog.bookId) };
  }

  // ---------------------------------------------------------------- 一键换源 & 同章节智能匹配

  async function switchSearch({ name, author = '', excludeSourceId = '', bookType = 'text' } = {}) {
    assertEnabled();
    const cleanName = String(name || '').trim();
    if (!cleanName) throw new Error('换源搜索缺少书名');
    const allSources = listSources().filter((s) =>
      s.enabled && s.id !== excludeSourceId && (!bookType || s.type === bookType) && s.search && s.search.url
    );
    if (!allSources.length) return { ok: true, hits: [], sourceStatus: [] };

    const res = await search({
      query: cleanName,
      sourceIds: allSources.map((s) => s.id),
      page: 1,
      bookType,
      interactive: false,
    });

    const targetKey = normalizeBookKey(cleanName);
    const authorKey = normalizeBookKey(author);
    const hits = res.results
      .filter((r) => {
        const rk = normalizeBookKey(r.name);
        return rk === targetKey || rk.includes(targetKey) || targetKey.includes(rk);
      })
      .sort((a, b) => {
        const aExact = normalizeBookKey(a.name) === targetKey ? 2 : 0;
        const bExact = normalizeBookKey(b.name) === targetKey ? 2 : 0;
        const aAuth = authorKey && normalizeBookKey(a.author) === authorKey ? 1 : 0;
        const bAuth = authorKey && normalizeBookKey(b.author) === authorKey ? 1 : 0;
        return (bExact + bAuth) - (aExact + aAuth);
      });

    return { ok: true, hits, sourceStatus: res.sourceStatus };
  }

  async function switchApply({
    bookId,
    targetSourceId,
    targetDetailUrl,
    currentChapterTitle = '',
    currentChapterIndex = 0,
    manualChapterIndex = null,
  } = {}) {
    assertEnabled();
    if (!bookId) throw new Error('缺少 bookId');
    const book = store.getBookShelf(bookId);
    if (!book) throw new Error('书架上找不到这本书');
    if (book.kind === 'local') throw new Error('本地书籍不支持换源');

    const det = await detail({ sourceId: targetSourceId, detailUrl: targetDetailUrl });
    const chapters = det.chapters || [];

    store.updateBookShelf(bookId, {
      sourceId: det.sourceId,
      detailUrl: det.detailUrl,
      tocUrl: det.tocUrl,
      name: det.name || book.name,
      author: det.author || book.author,
      cover: det.cover || book.cover,
      intro: det.intro || book.intro,
      chapterCount: chapters.length,
      latestChapter: det.latestChapter || '',
    });
    store.clearBookChapterCache(bookId);

    const match = matchTargetChapter(chapters, currentChapterTitle, currentChapterIndex, manualChapterIndex);
    if (match.matched && match.chapter) {
      store.putBookProgress({
        bookId,
        chapterIndex: match.chapter.index,
        chapterTitle: match.chapter.title,
        chapterUrl: match.chapter.url,
        charOffset: 0,
        scrollRatio: 0,
      });
    }

    return {
      ok: true,
      matched: match.matched,
      matchMethod: match.method,
      targetIndex: match.chapter ? match.chapter.index : -1,
      targetChapter: match.chapter || null,
      book: store.getBookShelf(bookId),
      chapters,
    };
  }

  // ---------------------------------------------------------------- 正文净化规则

  function listReplaceRules(scope = null) {
    assertEnabled();
    return store.listBookReplaceRules(scope);
  }

  function saveReplaceRule(rule) {
    assertEnabled();
    if (!rule || !String(rule.pattern || '').trim()) throw new Error('净化规则 pattern 不能为空');
    const id = String(rule.id || '') || ('rep_' + crypto.randomBytes(6).toString('hex'));
    store.putBookReplaceRule({
      id,
      name: String(rule.name || rule.pattern.slice(0, 24)).trim(),
      pattern: String(rule.pattern),
      replacement: String(rule.replacement == null ? '' : rule.replacement),
      isRegex: rule.isRegex !== false,
      scope: String(rule.scope || 'global') || 'global',
      enabled: rule.enabled !== false,
      orderNum: Number(rule.orderNum) || 0,
    });
    return { ok: true, id, rules: listReplaceRules() };
  }

  function toggleReplaceRule(id, enabled) {
    assertEnabled();
    const ok = store.toggleBookReplaceRule(id, enabled);
    return { ok, rules: listReplaceRules() };
  }

  function deleteReplaceRule(id) {
    assertEnabled();
    const removed = store.removeBookReplaceRule(id);
    return { ok: true, removed, rules: listReplaceRules() };
  }

  function importReplaceRules(input) {
    assertEnabled();
    const converted = convertLegadoReplaceRules(input);
    for (const r of converted) {
      store.putBookReplaceRule(r);
    }
    return { ok: true, importedCount: converted.length, rules: listReplaceRules() };
  }

  async function openShield({ sourceId = '', url = '', source = null } = {}) {
    assertEnabled();
    let src;
    if (source && typeof source === 'object') {
      src = validateSource(source);
    } else if (sourceId) {
      src = getSource(sourceId).source;
    } else {
      throw new Error('缺少 sourceId 或书源草稿');
    }

    if (!webviewBridge || typeof webviewBridge.isAvailable !== 'function' || !webviewBridge.isAvailable()) {
      throw new Error('桌面端 WebView2 过盾服务未就绪（请在企鹅壁纸桌面客户端内使用）');
    }

    let targetUrl = String(url || '').trim();
    if (!targetUrl) {
      if (src.explore && src.explore.url) {
        const firstCat = Array.isArray(src.explore.categories) && src.explore.categories[0]
          ? String(src.explore.categories[0].id || src.explore.categories[0].name || '')
          : '';
        targetUrl = renderUrlTemplate(src.explore.url, {
          baseUrl: src.baseUrl,
          categoryId: firstCat,
          page: 1,
        });
      }
      if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
        targetUrl = src.baseUrl;
      }
    }
    targetUrl = resolveUrl(targetUrl, src.baseUrl);

    const res = await webviewBridge.fetchViaBridge({
      url: targetUrl,
      method: 'GET',
      headers: src.headers,
      allowedHosts: src.allowedHosts,
      sourceId: src.id,
      sourceName: src.name,
      timeoutMs: src.timeoutMs,
      interactive: true,
      forceInteractive: true,
    });

    const host = safeHost(res.url || targetUrl);
    const ok = !res.cfChallenge && res.statusCode >= 200 && res.statusCode < 400;
    return {
      ok,
      sourceId: src.id,
      host,
      url: res.url || targetUrl,
      statusCode: res.statusCode,
      cfChallenge: !!res.cfChallenge,
      shieldCancelled: !!res.shieldCancelled,
      viaWebView: true,
      error: res.error || (ok ? '' : (res.cfChallenge ? `尚未通过 ${host} 的人机验证，请重试` : `HTTP ${res.statusCode}`)),
    };
  }

  return {
    isEnabled: () => !!enabled,
    defaultCacheCount,
    proxy: readerProxy,
    getTtsHttpTemplate: () => ttsHttpTemplate,
    listSources,
    previewImport,
    importSources,
    exportSources,
    toggleSource,
    deleteSource,
    pingSource,
    openShield,
    listShieldedHosts: () => (webviewBridge && typeof webviewBridge.listShieldedHosts === 'function' ? webviewBridge.listShieldedHosts() : []),
    subscribeUrl,
    refreshSubscription,
    listSubscriptions,
    removeSubscription,
    explore,
    search,
    detail,
    toc,
    chapter,
    cacheChapters: cacheChaptersBatch,
    clearCache,
    listShelf,
    addToShelf,
    importLocalBook,
    updateShelfGroup,
    removeFromShelf,
    getProgress,
    saveProgress,
    switchSearch,
    switchApply,
    listReplaceRules,
    saveReplaceRule,
    toggleReplaceRule,
    deleteReplaceRule,
    importReplaceRules,
    debugSource: (opts) => readerDebugger.debugSource(opts),
    close: () => {
      try { runner.close(); } catch { /* already closed */ }
    },
  };
}

// ---------------------------------------------------------------- 纯辅助函数（导出供单测直接覆盖）

export function normalizeChapterTitle(title) {
  let s = String(title || '').trim().toLowerCase();
  s = s.replace(/[\s\p{P}\p{S}]+/gu, '');
  return s;
}

export function extractChapterNumber(title) {
  const s = String(title || '').trim();
  if (!s) return null;
  let m = /第\s*([0-9]+)\s*[章节回卷篇]/.exec(s);
  if (m) return Number(m[1]);
  m = /第\s*([零〇一二两三四五六七八九十百千万]+)\s*[章节回卷篇]/.exec(s);
  if (m) return chineseNumeralToInt(m[1]);
  m = /\bchapter\s*0*([0-9]+)\b/i.exec(s);
  if (m) return Number(m[1]);
  m = /^0*([0-9]{1,5})(?:[\s.:、\-—]|$)/.exec(s);
  if (m) return Number(m[1]);
  return null;
}

export function chineseNumeralToInt(str) {
  const map = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const units = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  let total = 0;
  let section = 0;
  let num = 0;
  for (const ch of String(str || '')) {
    if (ch in map) {
      num = map[ch];
    } else if (ch in units) {
      const unit = units[ch];
      if (unit === 10000) {
        section = (section + num) * 10000;
        total += section;
        section = 0;
      } else {
        if (num === 0 && unit === 10) num = 1;
        section += num * unit;
      }
      num = 0;
    }
  }
  return total + section + num;
}

export function matchTargetChapter(chapters, currentTitle, currentIndex = 0, manualIndex = null) {
  if (!Array.isArray(chapters) || chapters.length === 0) {
    return { matched: false, method: 'none', chapter: null };
  }
  if (manualIndex !== null && manualIndex !== undefined && Number.isFinite(Number(manualIndex))) {
    const idx = Math.max(0, Math.min(chapters.length - 1, Number(manualIndex)));
    return { matched: true, method: 'manual', chapter: chapters[idx] };
  }

  const normCur = normalizeChapterTitle(currentTitle);
  if (normCur) {
    const exact = chapters.find((c) => normalizeChapterTitle(c.title) === normCur);
    if (exact) return { matched: true, method: 'exact_title', chapter: exact };
  }

  const curNum = extractChapterNumber(currentTitle);
  if (curNum !== null && curNum > 0) {
    const byNum = chapters.find((c) => extractChapterNumber(c.title) === curNum);
    if (byNum) return { matched: true, method: 'chapter_number', chapter: byNum };
  }

  const idx = Number(currentIndex);
  if (Number.isInteger(idx) && idx >= 0 && idx < chapters.length) {
    const cand = chapters[idx];
    const candNum = extractChapterNumber(cand.title);
    if (curNum === null && (candNum === null || !normCur)) {
      return { matched: true, method: 'same_index', chapter: cand };
    }
  }

  return { matched: false, method: 'none', chapter: null };
}

function normalizeBookKey(name) {
  return String(name || '').trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function makeOnlineBookId(sourceId, seed) {
  return 'online:' + sanitizeId(sourceId) + ':' + crypto.createHash('sha1').update(String(seed || '')).digest('hex').slice(0, 12);
}

function sanitizeId(raw) {
  return String(raw || '').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

function normalizeHeaders(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') out[String(k)] = String(v);
  }
  return out;
}

function hostLabel(urlStr) {
  try { return new URL(urlStr).hostname; } catch { return '订阅'; }
}

function tryParseJsonOrText(text) {
  const s = String(text || '');
  const trimmed = s.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed); } catch { /* return text */ }
  }
  return s;
}

function normalizeTocPageUrl(raw, baseUrl) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.startsWith('#')) return '';
  const resolved = resolveUrl(s, baseUrl);
  if (!resolved) return '';
  try {
    const u = new URL(resolved);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    u.hash = '';
    return u.toString();
  } catch {
    return '';
  }
}

function extractNextTocUrls(nextVal, curUrl) {
  const rawItems = [];
  if (Array.isArray(nextVal)) {
    for (const v of nextVal) {
      if (v !== undefined && v !== null) rawItems.push(String(v));
    }
  } else if (typeof nextVal === 'string') {
    for (const part of nextVal.split(/\r?\n/)) rawItems.push(part);
  } else if (nextVal !== undefined && nextVal !== null) {
    rawItems.push(String(nextVal));
  }
  const out = [];
  const seen = new Set();
  for (const raw of rawItems) {
    const norm = normalizeTocPageUrl(raw, curUrl);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function toStr(val) {
  if (val === undefined || val === null) return '';
  if (Array.isArray(val)) return val.map(toStr).filter(Boolean).join('\n');
  if (typeof val === 'object') return '';
  return String(val).trim();
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeHttpTemplate(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return s;
  } catch {
    return '';
  }
}

function safeHost(rawUrl) {
  try { return new URL(rawUrl).hostname.toLowerCase(); } catch { return ''; }
}
