/* LX Music 音源：直接读我们自己文件夹里的用户 API 脚本，用起来。
 *
 * 一个脚本 = 一个进程 = 一个 vm 上下文（core/lx-host.mjs）。脚本要的每个请求都回到这里，
 * 执行 SSRF 防护 + 源码显式回环白名单校验，经由 net-transport（Keep-Alive、代理、DoH、解压）发出；
 * 支持多脚本按健康状态排序、顺序回退、60s 冷却熔断与 AbortSignal 单次请求取消。
 */

import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { isLoopbackHost, isPrivateIp, normalizeHostname, requestTransport } from './net-transport.mjs';

const MaxBody = 8 * 1024 * 1024;
const InitTimeoutMs = 12000;
const AskTimeoutMs = 10000;
const CooldownMs = 60000;

export function createLx({
  folder,
  log = () => {},
  lookup = null,
  askTimeoutMs = AskTimeoutMs,
  initTimeoutMs = InitTimeoutMs,
} = {}) {
  const effectiveAskTimeoutMs = Number.isFinite(Number(askTimeoutMs)) && Number(askTimeoutMs) > 0
    ? Number(askTimeoutMs) : AskTimeoutMs;
  const effectiveInitTimeoutMs = Number.isFinite(Number(initTimeoutMs)) && Number(initTimeoutMs) > 0
    ? Number(initTimeoutMs) : InitTimeoutMs;
  const scripts = [];
  const looseFolder = folder || path.join(process.env.LOCALAPPDATA || process.cwd(), 'penguin-wall', 'lx');
  const cacheFolder = path.join(looseFolder, '.cache');
  const readyWaiters = new Set();
  let started = false;
  let stopped = false;

  return { start, stop, sources, supports, waitReady, ask, candidates, askScript, reportOutcome };

  /** Loads every script LX knows about plus loose *.js dropped in `folder`. */
  function start() {
    if (started) return;
    started = true;
    stopped = false;

    log('lx: folder=' + looseFolder);
    const entries = loadScripts(looseFolder, log);
    if (entries.length === 0) {
      log('lx: no scripts in ' + looseFolder + ' - 面板「设置 → 音乐 → 音源脚本」里添加一个');
      notifyReadyWaiters();
      return;
    }

    for (const entry of entries) {
      const state = {
        name: entry.name,
        fileBase: entry.fileBase,
        version: entry.version,
        description: entry.description,
        author: entry.author,
        homepage: entry.homepage,
        text: entry.text,
        sources: null,
        knownSources: null,
        child: null,
        allowed: hostsIn(entry.text),
        restarts: 0,
        pending: new Map(),
        inflightHttp: new Map(),
        respawnTimer: null,
        crashTimes: [],
        permanentlyDead: false,
        consecutiveFails: 0,
        cooldownUntil: 0,
        lastError: '',
        lastStatusCode: 0,
        lastFailAt: 0,
        lastSuccessAt: 0,
      };
      scripts.push(state);
      spawn(state);
    }
  }

  function stop() {
    stopped = true;
    for (const state of scripts) {
      if (state.respawnTimer) {
        clearTimeout(state.respawnTimer);
        state.respawnTimer = null;
      }
      const child = state.child;
      state.child = null;
      abortChildHttp(state, child);
      abortChildHttp(state, null, true);
      if (child) {
        rejectChildPending(state, child, state.name + ' 已停止');
        try { child.kill(); } catch { /* already gone */ }
      }
    }
    notifyReadyWaiters();
  }

  function abortChildHttp(state, targetChild, all = false) {
    if (!state || !state.inflightHttp) return;
    for (const [httpId, entry] of Array.from(state.inflightHttp.entries())) {
      if (!all && entry.child !== targetChild) continue;
      state.inflightHttp.delete(httpId);
      try { entry.controller.abort(); } catch { /* ignore */ }
    }
  }

  function abortAskHttp(state, askId) {
    if (!state || !state.inflightHttp || !askId) return;
    for (const [httpId, entry] of Array.from(state.inflightHttp.entries())) {
      if (entry.askId !== askId) continue;
      state.inflightHttp.delete(httpId);
      try { entry.controller.abort(); } catch { /* ignore */ }
    }
  }

  function rejectChildPending(state, targetChild, errMessage) {
    if (!state || !state.pending) return;
    for (const [reqId, pendingReq] of Array.from(state.pending.entries())) {
      if (pendingReq.child !== targetChild) continue;
      state.pending.delete(reqId);
      clearTimeout(pendingReq.timer);
      pendingReq.reject(new Error(errMessage));
    }
  }

  function notifyReadyWaiters() {
    for (const check of Array.from(readyWaiters)) {
      try { check(); } catch { /* ignore */ }
    }
  }

  function waitReady(timeoutMs = 5000, { signal = null } = {}) {
    if (signal && signal.aborted) return Promise.resolve(false);
    if (!started || stopped || scripts.length === 0) return Promise.resolve(false);
    if (scripts.some((s) => s.sources !== null)) return Promise.resolve(true);
    if (!scripts.some((s) => !s.permanentlyDead && (!!s.child || !!s.respawnTimer))) return Promise.resolve(false);

    const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 5000;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;

      const finish = (ready) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        readyWaiters.delete(check);
        if (signal) {
          try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
        }
        resolve(!!ready);
      };

      const check = () => {
        if (scripts.some((s) => s.sources !== null)) { finish(true); return; }
        if (stopped || !scripts.some((s) => !s.permanentlyDead && (!!s.child || !!s.respawnTimer))) { finish(false); return; }
      };

      const onAbort = () => finish(false);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      readyWaiters.add(check);
      timer = setTimeout(() => finish(scripts.some((s) => s.sources !== null)), ms);
      check();
    });
  }

  function waitScriptReady(state, timeoutMs = 4000, { signal = null } = {}) {
    if (signal && signal.aborted) return Promise.resolve(false);
    if (!state || stopped || state.permanentlyDead) return Promise.resolve(false);
    if (state.sources !== null) return Promise.resolve(true);
    if (!state.child && !state.respawnTimer) return Promise.resolve(false);

    const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 4000;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;

      const finish = (ready) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        readyWaiters.delete(check);
        if (signal) {
          try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
        }
        resolve(!!ready);
      };

      const check = () => {
        if (state.sources !== null) { finish(true); return; }
        if (stopped || state.permanentlyDead || (!state.child && !state.respawnTimer)) { finish(false); return; }
      };

      const onAbort = () => finish(false);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      readyWaiters.add(check);
      timer = setTimeout(() => finish(state.sources !== null), ms);
      check();
    });
  }

  function scriptSupports(state, source, action) {
    if (!state || state.permanentlyDead) return false;
    const caps = state.sources || (!stopped ? state.knownSources : null);
    if (!caps) return false;
    const entry = caps[source];
    if (!entry) return false;
    if (!action) return true;
    const actions = Array.isArray(entry) ? entry : (Array.isArray(entry.actions) ? entry.actions : null);
    if (!actions) return true;
    return actions.includes(action);
  }

  function supports(source, action) {
    if (!source) return false;
    return scripts.some((state) => scriptSupports(state, source, action));
  }

  function candidates(source, action) {
    const now = Date.now();
    const matched = [];
    for (let i = 0; i < scripts.length; i++) {
      const state = scripts[i];
      if (!scriptSupports(state, source, action)) continue;
      matched.push({ state, index: i });
    }
    const healthy = [];
    const cooling = [];
    for (const item of matched) {
      if ((item.state.cooldownUntil || 0) <= now) healthy.push(item);
      else cooling.push(item);
    }
    cooling.sort((a, b) => (a.state.cooldownUntil - b.state.cooldownUntil) || (a.index - b.index));
    return healthy.concat(cooling).map((item) => item.state.name);
  }

  function reportOutcome(scriptName, ok, meta = {}) {
    const state = scripts.find((s) => s.name === scriptName);
    if (!state) return;
    if (ok) {
      state.consecutiveFails = 0;
      state.cooldownUntil = 0;
      state.lastError = '';
      state.lastStatusCode = meta && meta.statusCode ? Number(meta.statusCode) : 0;
      state.lastSuccessAt = Date.now();
    } else {
      state.consecutiveFails = (state.consecutiveFails || 0) + 1;
      state.lastError = String((meta && (meta.error || meta.message)) || '');
      state.lastStatusCode = meta && meta.statusCode ? Number(meta.statusCode) : 0;
      state.lastFailAt = Date.now();
      state.cooldownUntil = Date.now() + CooldownMs;
    }
  }

  /** Flat view for the panel: which platform each loaded script can resolve, plus health status. */
  function sources() {
    const now = Date.now();
    const out = [];
    for (const state of scripts) {
      out.push({
        name: state.name,
        version: state.version,
        description: state.description || '',
        author: state.author || '',
        homepage: state.homepage || '',
        alive: !!state.child,
        sources: state.sources || state.knownSources || {},
        healthy: (state.cooldownUntil || 0) <= now,
        cooldownUntil: state.cooldownUntil || 0,
        consecutiveFails: state.consecutiveFails || 0,
        lastError: state.lastError || '',
        lastStatusCode: state.lastStatusCode || 0,
      });
    }
    return out;
  }

  async function askScript(scriptName, source, action, info, { signal = null } = {}) {
    if (signal && signal.aborted) throw makeAbortError();

    const state = scripts.find((item) => item.name === scriptName);
    if (!state) {
      throw new Error('找不到音源脚本：' + scriptName);
    }
    if (stopped || state.permanentlyDead) {
      throw new Error(state.name + ' 未运行');
    }
    if (!state.child) {
      spawn(state);
    }
    if (!state.sources) {
      const ready = await waitScriptReady(state, Math.min(effectiveInitTimeoutMs, 4000), { signal });
      if (signal && signal.aborted) throw makeAbortError();
      if (!ready || !state.child || !state.sources) {
        throw pending(state.name + ' 正在重启，请稍后再试');
      }
    }

    const activeChild = state.child;
    const id = ++askSeq;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;

      const detachAbort = () => {
        if (signal) {
          try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
        }
      };

      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        detachAbort();
        resolve(val);
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        detachAbort();
        reject(err);
      };

      const onAbort = () => {
        state.pending.delete(id);
        abortAskHttp(state, id);
        try {
          if (activeChild && activeChild.connected) {
            activeChild.send({ type: 'cancel-ask', id });
          }
        } catch { /* child gone */ }
        finishReject(makeAbortError());
      };

      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => {
        state.pending.delete(id);
        const deadChild = state.child;
        log('lx: ' + state.name + ' timed out on ' + action + '/' + source + ', killing and restarting');
        if (deadChild === activeChild) {
          state.child = null;
          state.sources = null;
          abortChildHttp(state, deadChild);
          rejectChildPending(state, deadChild, state.name + ' 超时重启中');
          try { deadChild.kill(); } catch { /* gone */ }
          if (!stopped && !state.permanentlyDead) spawn(state);
        }
        reportOutcome(state.name, false, { error: 'timeout' });
        finishReject(new Error('音源脚本超时（' + Math.round(effectiveAskTimeoutMs / 1000) + ' 秒）'));
      }, effectiveAskTimeoutMs);

      state.pending.set(id, { resolve: finishResolve, reject: finishReject, timer, child: activeChild });
      try {
        activeChild.send({ type: 'ask', id, payload: { source, action, info } });
      } catch (err) {
        state.pending.delete(id);
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Asks scripts providing `source` & `action` with automatic sequential fallback across candidates. */
  async function ask(source, action, info, options = {}) {
    const { signal = null, excludeScripts = null } = options || {};
    if (signal && signal.aborted) throw makeAbortError();

    if (scripts.length === 0) {
      const error = new Error('未安装音源脚本');
      error.pending = false;
      error.noScripts = true;
      throw error;
    }

    let list = candidates(source, action);
    if (excludeScripts) {
      const excluded = excludeScripts instanceof Set
        ? excludeScripts
        : new Set(Array.isArray(excludeScripts) ? excludeScripts : []);
      list = list.filter((name) => !excluded.has(name));
    }

    if (list.length === 0) {
      const starting = scripts.some((item) => !item.sources && item.child);
      if (starting) throw pending('没有能处理 ' + source + ' 的音源脚本');
      throw new Error('没有能处理 ' + source + ' 的音源脚本');
    }

    let lastError = null;
    for (const scriptName of list) {
      if (signal && signal.aborted) throw makeAbortError();
      try {
        const value = await askScript(scriptName, source, action, info, { signal });
        reportOutcome(scriptName, true);
        return value;
      } catch (err) {
        if ((signal && signal.aborted) || (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))) {
          throw err;
        }
        if (!(err && err.pending)) {
          reportOutcome(scriptName, false, { error: err && err.message ? err.message : String(err) });
        }
        lastError = err;
      }
    }
    throw lastError || new Error('没有能处理 ' + source + ' 的音源脚本');
  }

  // ---------------------------------------------------------------- one script

  function scheduleRespawn(state, delayMs) {
    if (stopped || state.permanentlyDead || state.child || state.respawnTimer) return;
    state.respawnTimer = setTimeout(() => {
      state.respawnTimer = null;
      if (!stopped && !state.permanentlyDead && !state.child) {
        spawn(state);
      }
    }, delayMs);
  }

  function spawn(state) {
    if (stopped || state.permanentlyDead || state.child) return;
    if (state.respawnTimer) {
      clearTimeout(state.respawnTimer);
      state.respawnTimer = null;
    }
    if (state.pending === undefined) state.pending = new Map();
    if (state.inflightHttp === undefined) state.inflightHttp = new Map();

    let child;
    try {
      child = fork(path.join(scriptFolder(), 'lx-host.mjs'), [writeCache(state, cacheFolder)], { silent: true });
    } catch (error) {
      log('lx: cannot start ' + state.name + ': ' + ((error && error.message) || error));
      notifyReadyWaiters();
      return;
    }
    state.child = child;

    child.stdout.on('data', (chunk) => log('lx[' + state.name + ']: ' + String(chunk).trim()));
    child.stderr.on('data', (chunk) => log('lx[' + state.name + '] err: ' + String(chunk).trim()));

    child.on('message', (message) => {
      if (state.child !== child) return;
      handleMessage(state, child, message);
    });
    child.on('exit', (code) => {
      abortChildHttp(state, child);
      rejectChildPending(state, child, state.name + ' 已退出');
      if (state.child !== child) return;

      const hadInited = state.knownSources !== null;
      state.child = null;
      state.sources = null;
      if (stopped) {
        notifyReadyWaiters();
        return;
      }

      if (!hadInited) {
        state.permanentlyDead = true;
        log('lx: ' + state.name + ' exited before init (code=' + code + '), not restarting');
        notifyReadyWaiters();
        return;
      }

      const now = Date.now();
      state.crashTimes = (state.crashTimes || []).filter((t) => now - t < 60000);
      state.crashTimes.push(now);
      if (state.crashTimes.length <= 3) {
        const delay = 200 * Math.pow(3, state.crashTimes.length - 1);
        log('lx: ' + state.name + ' exited (code=' + code + '), restarting in ' + delay + 'ms');
        scheduleRespawn(state, delay);
      } else {
        state.permanentlyDead = true;
        log('lx: ' + state.name + ' crashed too many times in 60s (code=' + code + '), giving up');
      }
      notifyReadyWaiters();
    });

    state.ready = (async () => {
      const deadline = Date.now() + effectiveInitTimeoutMs;
      while (Date.now() < deadline) {
        if (state.sources) return;
        if (state.child !== child) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!state.sources && state.child === child) {
        log('lx: ' + state.name + ' did not report any source within '
          + effectiveInitTimeoutMs / 1000 + 's');
      }
    })();
  }

  function handleMessage(state, child, message) {
    if (!message || !message.type) return;

    if (message.type === 'inited') {
      const payload = message.payload || {};
      state.sources = payload.sources || {};
      state.knownSources = state.sources;
      state.permanentlyDead = false;
      const names = Object.keys(state.sources);
      log('lx: ' + state.name + (state.version ? ' ' + state.version : '') + ' ready, sources='
          + (names.length ? names.join(',') : 'none') + (payload.status === false ? ' (status=false)' : ''));
      notifyReadyWaiters();
      return;
    }

    if (message.type === 'updateAlert') {
      log('lx: ' + state.name + ' update available: '
          + String((message.payload && (message.payload.log || message.payload.updateUrl)) || '').slice(0, 200));
      return;
    }

    if (message.type === 'log') {
      log('lx[' + state.name + '] ' + message.message);
      return;
    }

    if (message.type === 'http-cancel') {
      const entry = state.inflightHttp.get(message.id);
      if (entry) {
        state.inflightHttp.delete(message.id);
        try { entry.controller.abort(); } catch { /* ignore */ }
      }
      return;
    }

    if (message.type === 'http') {
      forward(state, child, message);
      return;
    }

    if (message.type === 'result' || message.type === 'error') {
      const pendingReq = state.pending.get(message.id);
      if (!pendingReq) return;
      state.pending.delete(message.id);
      clearTimeout(pendingReq.timer);
      if (message.type === 'result') pendingReq.resolve(message.value);
      else pendingReq.reject(new Error(message.message || 'script error'));
      return;
    }

    if (message.type === 'fatal') {
      log('lx: ' + state.name + ' crashed: ' + String(message.message || '').slice(0, 300));
    }
  }

  // ---------------------------------------------------------------- network

  function forward(state, child, message) {
    const reply = (payload) => {
      if (state.child !== child || !child || !child.connected) return;
      try { child.send(Object.assign({ type: 'http-result', id: message.id }, payload)); }
      catch { /* child gone */ }
    };

    const askId = Number(message.askId) || 0;
    if (askId > 0 && !state.pending.has(askId)) {
      return reply({ err: 'request aborted', aborted: true });
    }

    let url;
    try { url = new URL(message.url); }
    catch { return reply({ err: 'bad url' }); }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') return reply({ err: 'only http(s)' });

    const normHost = normalizeHostname(url.hostname);
    const isLoopback = isLoopbackHost(normHost);
    const allowLoopback = isLoopback && state.allowed.has(normHost);
    if (isLoopback && !allowLoopback) {
      log('lx: ' + state.name + ' tried a blocked host: ' + url.host);
      return reply({ err: 'host not allowed: ' + url.host });
    }
    if (!isLoopback && isPrivateIp(normHost)) {
      log('lx: ' + state.name + ' tried a blocked private host: ' + url.host);
      return reply({ err: 'SSRF blocked address: ' + url.host });
    }

    const rawOpts = message.options || {};
    let reqBody = rawOpts.body === undefined ? null : rawOpts.body;
    if (reqBody && typeof reqBody === 'object' && reqBody.type === 'Buffer' && Array.isArray(reqBody.data)) {
      reqBody = Buffer.from(reqBody.data);
    }

    const method = String(rawOpts.method || 'GET').toUpperCase();
    const reqHeaders = rawOpts.headers || {};
    let truncateOn200Bytes = 0;
    if (method === 'GET' && reqHeaders && typeof reqHeaders === 'object') {
      for (const [k, v] of Object.entries(reqHeaders)) {
        if (String(k).toLowerCase() !== 'range') continue;
        const m = /^bytes\s*=\s*0\s*-\s*(\d+)$/i.exec(String(v || '').trim());
        if (m) {
          const end = Number(m[1]);
          if (Number.isFinite(end) && end >= 0) {
            truncateOn200Bytes = Math.min(MaxBody, Math.max(end + 1, 65536));
          }
        }
        break;
      }
    }

    const hasFollowMax = rawOpts.follow_max !== undefined && rawOpts.follow_max !== null
      && Number.isFinite(Number(rawOpts.follow_max));
    const maxRedirects = hasFollowMax ? Math.max(0, Math.floor(Number(rawOpts.follow_max))) : 3;
    const followRedirect = maxRedirects > 0;
    const timeoutMs = Math.min(Math.max(Number(rawOpts.timeout) || 10000, 100), 20000);

    const controller = new AbortController();
    state.inflightHttp.set(message.id, { askId, controller, child });

    requestTransport(url.toString(), {
      method,
      headers: reqHeaders,
      body: reqBody,
      timeoutMs,
      lookup,
      signal: controller.signal,
      followRedirect,
      maxRedirects,
      maxBytes: MaxBody,
      truncateOn200Bytes,
      binary: !!rawOpts.binary,
      decompress: true,
      ssrfProtect: true,
      allowLoopback,
    }).then(
      (result) => {
        state.inflightHttp.delete(message.id);
        const bytes = result.rawBuffer ? result.rawBuffer.length : 0;
        if (rawOpts.binary) {
          reply({
            statusCode: result.statusCode,
            statusMessage: result.statusMessage || '',
            headers: result.headers,
            bytes,
            body: result.rawBuffer,
            raw: result.rawBuffer,
          });
        } else {
          const text = typeof result.body === 'string'
            ? result.body
            : result.rawBuffer.toString('utf8');
          reply({
            statusCode: result.statusCode,
            statusMessage: result.statusMessage || '',
            headers: result.headers,
            bytes,
            body: parseBody(text),
            raw: text,
          });
        }
      },
      (error) => {
        state.inflightHttp.delete(message.id);
        const aborted = !!(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'))
          || controller.signal.aborted;
        reply({ err: String((error && error.message) || error), aborted });
      },
    );
  }
}

let askSeq = 0;

function makeAbortError(message = 'The operation was aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/** "Not yet" rather than "never": the kernel retries these while a script is still starting. */
function pending(message) {
  const error = new Error(message);
  error.pending = true;
  return error;
}

// ---------------------------------------------------------------- helpers

function scriptFolder() {
  return path.dirname(fileURLToPath(import.meta.url));
}

function writeCache(state, cacheFolder) {
  fs.mkdirSync(cacheFolder, { recursive: true });
  const base = state.fileBase || state.name;
  const safe = base.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40);
  const file = path.join(cacheFolder, safe + '.js');
  fs.writeFileSync(file, state.text, 'utf8');
  return file;
}

function parseScriptMeta(raw) {
  const meta = { name: '', description: '', version: '', author: '', homepage: '' };
  const head = String(raw || '').split(/\r?\n/).slice(0, 80).join('\n');
  for (const match of head.matchAll(/^\s*(?:\/\*\*?|\*|\/\/)\s*@(name|description|version|author|homepage)\b[:\s]*(.*)$/gmi)) {
    const key = match[1].toLowerCase();
    const val = String(match[2] || '').replace(/\*\/\s*$/, '').trim();
    if (!meta[key] && val) meta[key] = val;
  }
  return meta;
}

function loadScripts(folder, log) {
  const entries = [];
  const seen = new Set();   // the same script twice would mean two processes doing one job

  const add = (fileBase, text) => {
    if (!text || seen.has(text)) return;
    seen.add(text);
    const meta = parseScriptMeta(text);
    entries.push({
      name: meta.name || fileBase,
      fileBase,
      version: meta.version || '',
      description: meta.description || '',
      author: meta.author || '',
      homepage: meta.homepage || '',
      text,
    });
  };

  if (folder && fs.existsSync(folder)) {
    for (const file of fs.readdirSync(folder)) {
      if (!/\.js$/i.test(file)) continue;
      try {
        const text = decodeScript(fs.readFileSync(path.join(folder, file), 'utf8'));
        add(path.basename(file, '.js'), text);
      } catch (error) {
        log('lx: cannot read ' + file + ': ' + ((error && error.message) || error));
      }
    }
  }

  return entries;
}

/** LX stores imported scripts as base64 + zlib behind a "gz_" prefix; plain text passes through. */
function decodeScript(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const text = raw.trim();
  if (!text.startsWith('gz_')) return text;
  const buffer = Buffer.from(text.slice(3), 'base64');
  for (const inflate of [zlib.inflateSync, zlib.gunzipSync, zlib.inflateRawSync]) {
    try { return inflate(buffer).toString('utf8'); } catch { /* next */ }
  }
  return null;
}

/** Extracts explicit hosts named in script source (used as the loopback allowlist; public hosts go through SSRF protection). */
function hostsIn(text) {
  const hosts = new Set();
  for (const match of String(text || '').matchAll(/https?:\/\/(\[[0-9a-f:.%]+\]|[a-z0-9][a-z0-9.-]*)/gi)) {
    const norm = normalizeHostname(match[1]);
    if (norm) hosts.add(norm);
  }
  return hosts;
}

/** LX scripts expect resp.body to already be an object when the endpoint speaks JSON. */
function parseBody(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed); } catch { /* not json after all */ }
  }
  return text;
}
