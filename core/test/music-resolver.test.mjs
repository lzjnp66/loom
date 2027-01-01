/* M2 & search.mjs 离线单元测试：probeAudioUrl、createMusicResolver、/v1/music/resolve、search('all')
 * Run with: node --test --test-timeout=15000 core/test/music-resolver.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createProxy, probeAudioUrl } from '../proxy.mjs';
import { createMusicResolver } from '../music-resolver.mjs';
import { createSearch } from '../search.mjs';
import { createApi } from '../api.mjs';

async function startServer(handler, host = '127.0.0.1') {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    const onErr = (err) => {
      server.removeListener('listening', onListen);
      reject(err);
    };
    const onListen = () => {
      server.removeListener('error', onErr);
      resolve();
    };
    server.once('error', onErr);
    server.once('listening', onListen);
    server.listen(0, host);
  });
  const addr = server.address();
  return {
    base: `http://${host}:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function makeMemoryStore() {
  const state = new Map();
  return {
    file: ':memory:',
    getState: (k, d) => (state.has(k) ? state.get(k) : d),
    setState: (k, v) => state.set(k, v),
    countTracks: () => 0,
    tracks: () => [],
    favorites: () => [],
    getLyric: () => null,
    putLyric: () => {},
  };
}

test('probeAudioUrl: 200/206 audio, 522 upstream, HTML/JSON rejection, empty body, timeout and AbortSignal', async () => {
  const srv = await startServer((req, res) => {
    if (req.url === '/ok-200') {
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': '4096' });
      res.end(Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00audio-bytes'));
      return;
    }
    if (req.url === '/ok-206') {
      res.writeHead(206, {
        'content-type': 'audio/mp4',
        'content-range': 'bytes 0-15/4096',
        'content-length': '16',
      });
      res.end(Buffer.from('00000020ftypM4A '));
      return;
    }
    if (req.url === '/err-522') {
      res.writeHead(522, { 'content-type': 'text/plain' });
      res.end('origin timeout');
      return;
    }
    if (req.url === '/html-ct') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body>blocked</body></html>');
      return;
    }
    if (req.url === '/json-sniff') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('{"code":403,"msg":"denied"}');
      return;
    }
    if (req.url === '/empty-hdr') {
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': '0' });
      res.end();
      return;
    }
    if (req.url === '/empty-stream') {
      res.writeHead(200, { 'content-type': 'audio/mpeg' });
      res.end();
      return;
    }
    if (req.url === '/slow') {
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { 'content-type': 'audio/mpeg' });
          res.end(Buffer.from('ID3late'));
        }
      }, 2000);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const r200 = await probeAudioUrl(srv.base + '/ok-200');
    assert.equal(r200.ok, true);
    assert.equal(r200.statusCode, 200);

    const r206 = await probeAudioUrl(srv.base + '/ok-206');
    assert.equal(r206.ok, true);
    assert.equal(r206.statusCode, 206);

    const r522 = await probeAudioUrl(srv.base + '/err-522');
    assert.equal(r522.ok, false);
    assert.equal(r522.statusCode, 522);
    assert.equal(r522.reason, 'http_522');

    const rHtml = await probeAudioUrl(srv.base + '/html-ct');
    assert.equal(rHtml.ok, false);
    assert.equal(rHtml.reason, 'invalid_content_type');

    const rJson = await probeAudioUrl(srv.base + '/json-sniff');
    assert.equal(rJson.ok, false);
    assert.equal(rJson.reason, 'invalid_content_type');

    const rEmptyHdr = await probeAudioUrl(srv.base + '/empty-hdr');
    assert.equal(rEmptyHdr.ok, false);
    assert.equal(rEmptyHdr.reason, 'empty_body');

    const rEmptyStream = await probeAudioUrl(srv.base + '/empty-stream');
    assert.equal(rEmptyStream.ok, false);
    assert.equal(rEmptyStream.reason, 'empty_body');

    const rTimeout = await probeAudioUrl(srv.base + '/slow', { timeoutMs: 80 });
    assert.equal(rTimeout.ok, false);
    assert.equal(rTimeout.reason, 'timeout');

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);
    const rAborted = await probeAudioUrl(srv.base + '/slow', { timeoutMs: 3000, signal: ac.signal });
    assert.equal(rAborted.ok, false);
    assert.equal(rAborted.aborted, true);
    assert.equal(rAborted.reason, 'aborted');
  } finally {
    await srv.close();
  }
});

test('createMusicResolver: 长青 522 auto-fallback to second script and explicit 522 attribution when sole script fails', async () => {
  const outcomes = [];
  const lxBoth = {
    supports: () => true,
    candidates: () => ['长青SVIP', '星海备选'],
    async askScript(name) {
      if (name === '长青SVIP') return 'https://cdn.example.com/evergreen-522.mp3';
      return 'https://cdn.example.com/backup-ok.mp3';
    },
    reportOutcome(name, ok, meta) {
      outcomes.push({ name, ok, meta });
    },
  };

  const resolver = createMusicResolver({
    lx: lxBoth,
    probeAudioUrl: async (url) => {
      if (url.includes('evergreen-522')) return { ok: false, statusCode: 522, reason: 'http_522', error: 'HTTP 522' };
      return { ok: true, statusCode: 200, contentType: 'audio/mpeg' };
    },
  });

  const okRes = await resolver.resolve({
    track: { source: 'tx', id: '001', name: '晴天', singer: '周杰伦' },
    quality: '320k',
    autoSwitch: false,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.url, 'https://cdn.example.com/backup-ok.mp3');
  assert.equal(okRes.resolvedBy, 'lx:星海备选');
  assert.equal(okRes.switched, false);
  assert.equal(outcomes[0].name, '长青SVIP');
  assert.equal(outcomes[0].ok, false);
  assert.equal(outcomes[0].meta.statusCode, 522);
  assert.equal(outcomes[1].name, '星海备选');
  assert.equal(outcomes[1].ok, true);

  // When only 长青SVIP is enabled and upstream returns 522
  const lxOnlyEvergreen = {
    supports: () => true,
    candidates: () => ['长青SVIP'],
    async askScript() { return 'https://cdn.example.com/evergreen-522-only.mp3'; },
    reportOutcome() {},
  };
  const resolverOnly = createMusicResolver({
    lx: lxOnlyEvergreen,
    probeAudioUrl: async () => ({ ok: false, statusCode: 522, reason: 'http_522', error: 'HTTP 522' }),
  });
  const failRes = await resolverOnly.resolve({
    track: { source: 'tx', id: '002', name: '稻香', singer: '周杰伦' },
    autoSwitch: false,
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error, '长青SVIP音源上游不可达（HTTP 522）');
});

test('createMusicResolver: accountPriority, expiredAccounts, and 30s trial holding vs fallback', async () => {
  const order = [];
  const txAccount = {
    getPublicStatus: () => ({ loggedIn: true }),
    async getSongUrl() {
      order.push('tx_account');
      return { ok: true, isTrial: true, url: 'https://cdn.example.com/tx-trial.mp3' };
    },
  };
  const wyAccount = {
    getPublicStatus: () => ({ loggedIn: true }),
    async getSongUrl() {
      order.push('wy_account');
      return { ok: false, expired: true, error: 'cookie expired' };
    },
  };
  const lx = {
    supports: () => true,
    candidates: () => ['ScriptA'],
    async askScript() {
      order.push('lx');
      return 'https://cdn.example.com/lx-full.flac';
    },
    reportOutcome() {},
  };

  const resolver = createMusicResolver({
    lx,
    txAccount,
    wyAccount,
    probeAudioUrl: async () => ({ ok: true, statusCode: 200, contentType: 'audio/mpeg' }),
  });

  // 1. account_first: tx returns 30s trial -> kept as bestTrial without stopping -> lx full wins
  const res1 = await resolver.resolve({
    track: { source: 'tx', id: 't1', name: 'A', singer: 'B' },
    accountPriority: 'account_first',
    autoSwitch: false,
  });
  assert.deepEqual(order, ['tx_account', 'lx']);
  assert.equal(res1.ok, true);
  assert.equal(res1.trial, false);
  assert.equal(res1.resolvedBy, 'lx:ScriptA');

  // 2. lx_first: lx runs before account
  order.length = 0;
  const res2 = await resolver.resolve({
    track: { source: 'tx', id: 't2', name: 'A', singer: 'B' },
    accountPriority: 'lx_first',
    autoSwitch: false,
  });
  assert.deepEqual(order, ['lx']);
  assert.equal(res2.resolvedBy, 'lx:ScriptA');

  // 3. account_only: skips LX and falls back to bestTrial (trial: true)
  order.length = 0;
  const res3 = await resolver.resolve({
    track: { source: 'tx', id: 't3', name: 'A', singer: 'B' },
    accountPriority: 'account_only',
    autoSwitch: false,
  });
  assert.deepEqual(order, ['tx_account']);
  assert.equal(res3.ok, true);
  assert.equal(res3.trial, true);
  assert.equal(res3.resolvedBy, 'tx_account_trial');
  assert.equal(res3.url, 'https://cdn.example.com/tx-trial.mp3');

  // 4. wy expiredAccounts collection
  const res4 = await resolver.resolve({
    track: { source: 'wy', id: 'w1', name: 'A', singer: 'B' },
    accountPriority: 'account_only',
    autoSwitch: false,
  });
  assert.equal(res4.ok, false);
  assert.deepEqual(res4.expiredAccounts, ['wy']);
});

test('createMusicResolver: parallel cross-platform switch (Step B) matches normalized title+singer', async () => {
  const searchedPlats = [];
  const resolver = createMusicResolver({
    lx: {
      supports: (src) => src === 'wy',
      candidates: (src) => (src === 'wy' ? ['WyScript'] : []),
      async askScript(name, src, action, { musicInfo }) {
        assert.equal(src, 'wy');
        assert.equal(musicInfo.id, 'wy-hit-2');
        return 'https://cdn.example.com/wy-switched.mp3';
      },
      reportOutcome() {},
    },
    search: {
      async search(plat) {
        searchedPlats.push(plat);
        if (plat === 'tx') throw new Error('tx search error');
        if (plat === 'wy') {
          return {
            tracks: [
              { source: 'wy', id: 'wy-wrong-singer', name: '海阔天空', singer: '信乐团', durationMs: 240000 },
              { source: 'wy', id: 'wy-hit-2', name: '海阔天空 (Live)', singer: 'Beyond', durationMs: 326000 },
            ],
          };
        }
        return { tracks: [] };
      },
    },
    probeAudioUrl: async () => ({ ok: true, statusCode: 200, contentType: 'audio/mpeg' }),
  });

  const res = await resolver.resolve({
    track: { source: 'kw', id: 'kw-1', name: '海阔天空', singer: 'Beyond' },
    autoSwitch: true,
  });

  assert.equal(searchedPlats.includes('wy'), true);
  assert.equal(searchedPlats.includes('tx'), true);
  assert.equal(searchedPlats.includes('kg'), true);
  assert.equal(searchedPlats.includes('kw'), false);
  assert.equal(res.ok, true);
  assert.equal(res.switched, true);
  assert.equal(res.switchFrom, 'kw');
  assert.equal(res.resolvedTrack.source, 'wy');
  assert.equal(res.resolvedTrack.id, 'wy-hit-2');
});

test('createMusicResolver & POST /v1/music/resolve: AbortController cancellation and HTTP status codes', async () => {
  const resolver = createMusicResolver({
    lx: {
      supports: () => true,
      candidates: () => ['SlowScript'],
      askScript(_n, _s, _a, _i, { signal }) {
        return new Promise((_resolve, reject) => {
          const timer = setTimeout(() => _resolve('https://cdn.example.com/late.mp3'), 4000);
          if (signal) {
            signal.addEventListener('abort', () => {
              clearTimeout(timer);
              const err = new Error('aborted');
              err.name = 'AbortError';
              err.code = 'ABORT_ERR';
              reject(err);
            }, { once: true });
          }
        });
      },
      reportOutcome() {},
    },
    probeAudioUrl: async () => ({ ok: true, statusCode: 200 }),
  });

  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(
    () => resolver.resolve({ track: { source: 'tx', id: 's1', name: 'Slow' }, autoSwitch: false }, { signal: ac.signal }),
    { code: 'ABORT_ERR' },
  );

  // HTTP route /v1/music/resolve with abort propagation
  let observedSignal = null;
  let releasePending = null;
  const mockResolver = {
    resolve(body, { signal }) {
      observedSignal = signal;
      const track = body.track || {};
      if (track.id === 'ok') {
        return Promise.resolve({ ok: true, url: 'https://cdn.example.com/ok.mp3', resolvedTrack: track, resolvedBy: 'lx' });
      }
      if (track.id === 'hang') {
        return new Promise((resolve) => {
          releasePending = resolve;
          signal.addEventListener('abort', () => resolve({ ok: false, error: 'aborted' }), { once: true });
        });
      }
      return Promise.resolve({ ok: false, error: 'not found' });
    },
  };

  const TOKEN = 'mr-token';
  const api = createApi({
    store: makeMemoryStore(),
    token: TOKEN,
    startedAt: Date.now(),
    version: 'test',
    musicResolver: mockResolver,
  });
  const srv = await startServer(api);

  try {
    const r400 = await fetch(`${srv.base}/v1/music/resolve?token=${TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ track: { source: 'tx' } }),
    });
    assert.equal(r400.status, 400);

    const r200 = await fetch(`${srv.base}/v1/music/resolve?token=${TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ track: { source: 'tx', id: 'ok', name: 'OK' } }),
    });
    assert.equal(r200.status, 200);
    assert.equal((await r200.json()).url, 'https://cdn.example.com/ok.mp3');

    const r404 = await fetch(`${srv.base}/v1/music/resolve?token=${TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ track: { source: 'tx', id: 'missing' } }),
    });
    assert.equal(r404.status, 404);

    // Client-side abort propagates via res.on('close') -> signal.aborted
    const clientAc = new AbortController();
    setTimeout(() => clientAc.abort(), 50);
    await assert.rejects(() => fetch(`${srv.base}/v1/music/resolve?token=${TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ track: { source: 'tx', id: 'hang' } }),
      signal: clientAc.signal,
    }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(observedSignal && observedSignal.aborted, true, 'closing HTTP response must abort resolver signal');
    if (releasePending) releasePending({ ok: false, error: 'done' });
  } finally {
    await srv.close();
  }
});

test('search.mjs: platforms() has 5 real platforms and search("all") aggregates, interleaves and deduplicates', async () => {
  const search = createSearch({
    getJson: async (url) => {
      if (url.includes('music.163.com')) {
        return {
          result: {
            songs: [
              { id: 101, name: '海阔天空', artists: [{ name: 'Beyond' }], album: { name: '乐与怒' }, duration: 326000 },
              { id: 102, name: '光辉岁月', artists: [{ name: 'Beyond' }], album: { name: '命运派对' }, duration: 299000 },
            ],
          },
        };
      }
      if (url.includes('c.y.qq.com')) {
        return {
          data: {
            song: {
              list: [
                { songmid: 'Q1', songname: '海阔天空', singer: [{ name: 'Beyond' }], albumname: '乐与怒', interval: 326 },
                { songmid: 'Q2', songname: '真的爱你', singer: [{ name: 'Beyond' }], albumname: 'Beyond IV', interval: 278 },
              ],
            },
          },
        };
      }
      if (url.includes('mobilecdn.kugou.com')) {
        return {
          data: {
            info: [
              { hash: 'KG1', songname: '喜欢你', singername: 'Beyond', album_name: '秘密警察', duration: 273 },
            ],
          },
        };
      }
      throw new Error('unexpected json url: ' + url);
    },
    getText: async () => {
      // Simulate kw failing while wy/tx/kg succeed
      throw new Error('kw down');
    },
  });

  const plats = search.platforms().map((p) => p.source);
  assert.deepEqual(plats, ['wy', 'tx', 'kg', 'kw', 'mg']);
  assert.equal(search.supports('all'), true);

  const allRes = await search.search('all', 'Beyond', 10);
  // Interleaved: wy[0] (海阔天空), tx[0] (deduped), kg[0] (喜欢你), wy[1] (光辉岁月), tx[1] (真的爱你)
  assert.equal(allRes.tracks.length, 4);
  assert.deepEqual(
    allRes.tracks.map((t) => `${t.source}:${t.name}`),
    ['wy:海阔天空', 'kg:喜欢你', 'wy:光辉岁月', 'tx:真的爱你'],
  );

  // When all 4 platforms reject, search('all') rejects
  const failSearch = createSearch({
    getJson: async () => { throw new Error('down'); },
    getText: async () => { throw new Error('down'); },
  });
  await assert.rejects(() => failSearch.search('all', 'Beyond', 5), /down/);
});

test('createMusicResolver: deadHostCache short-circuits same provider+host timeouts without blocking other scripts, and formats Chinese timeout error', async () => {
  const probeCalls = [];
  const resolver = createMusicResolver({
    lx: {
      supports: () => true,
      candidates: () => ['长青SVIP', '星海'],
      async askScript(name, src) {
        if (name === '长青SVIP') return `http://dead.example.com/song-${src}.mp3`;
        return `http://dead.example.com/xinghai-${src}.mp3`;
      },
      reportOutcome() {},
    },
    search: {
      async search(plat) {
        if (plat === 'tx') {
          return { tracks: [{ source: 'tx', id: 'tx-1', name: '晴天', singer: '周杰伦' }] };
        }
        return { tracks: [] };
      },
    },
    probeAudioUrl: async (url) => {
      probeCalls.push(url);
      if (url.includes('song-')) {
        return { ok: false, statusCode: 0, reason: 'timeout', error: 'probe timed out' };
      }
      return { ok: false, statusCode: 403, reason: 'http_403', error: 'HTTP 403' };
    },
  });

  // First resolve with only 长青SVIP enabled across Step A (wy) and Step B (tx):
  // dead.example.com times out once in Step A and MUST short-circuit in Step B.
  const soleCalls = [];
  const soleResolver = createMusicResolver({
    lx: {
      supports: () => true,
      candidates: () => ['长青SVIP'],
      async askScript(_name, src) { return `http://dead.example.com/song-${src}.mp3`; },
      reportOutcome() {},
    },
    search: {
      async search(plat) {
        if (plat === 'tx') {
          return { tracks: [{ source: 'tx', id: 'tx-1', name: '晴天', singer: '周杰伦' }] };
        }
        return { tracks: [] };
      },
    },
    probeAudioUrl: async (url) => {
      soleCalls.push(url);
      return { ok: false, statusCode: 0, reason: 'timeout', error: 'probe timed out' };
    },
  });

  const failRes = await soleResolver.resolve({
    track: { source: 'wy', id: 'wy-1', name: '晴天', singer: '周杰伦' },
    autoSwitch: true,
  });
  assert.equal(failRes.ok, false);
  assert.equal(soleCalls.length, 1, 'same provider+host must short-circuit on Step B after Step A timeout');
  assert.equal(failRes.error, '长青SVIP上游连接超时（可能已失效或网络不可达）');
  assert.equal(soleResolver.stats().deadHostsCached, 1);

  // Second script (星海) on the SAME host must NOT be blocked by 长青SVIP's deadHostCache entry.
  const mixedRes = await resolver.resolve({
    track: { source: 'wy', id: 'wy-1', name: '晴天', singer: '周杰伦' },
    autoSwitch: true,
  });
  assert.equal(mixedRes.ok, false);
  assert.ok(probeCalls.includes('http://dead.example.com/song-wy.mp3'));
  assert.ok(!probeCalls.includes('http://dead.example.com/song-tx.mp3'), '长青SVIP Step B must short-circuit dead host');
  assert.ok(probeCalls.includes('http://dead.example.com/xinghai-wy.mp3'), 'other script must not be blocked by deadHostCache');
});

test('createProxy: auto-infers Referer for music.126.net when ref= query param is omitted', async () => {
  let seenReferer = '';
  const fwdProxy = await startServer((req, res) => {
    seenReferer = req.headers.referer || '';
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': '8' });
    res.end('ID3audio');
  });
  const proxyHandler = createProxy();
  const loomProxySrv = await startServer((req, res) => {
    proxyHandler(req, res, new URL(req.url, 'http://127.0.0.1'));
  });

  const prevProxy = process.env.PENGUIN_HTTP_PROXY;
  const prevNoProxy = process.env.NO_PROXY;
  process.env.PENGUIN_HTTP_PROXY = fwdProxy.base;
  delete process.env.NO_PROXY;
  try {
    const target = encodeURIComponent('http://m701.music.126.net/song.mp3');
    const resp = await fetch(`${loomProxySrv.base}/proxy?u=${target}`);
    assert.equal(resp.status, 200);
    assert.equal(await resp.text(), 'ID3audio');
    assert.equal(seenReferer, 'https://music.163.com/');
  } finally {
    if (prevProxy === undefined) delete process.env.PENGUIN_HTTP_PROXY;
    else process.env.PENGUIN_HTTP_PROXY = prevProxy;
    if (prevNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevNoProxy;
    await loomProxySrv.close();
    await fwdProxy.close();
  }
});

test('QQ mediaMid / strMediaMid passthrough across search, resolver, and /v1/lx/url', async () => {
  // 1. createMusicResolver passes mediaMid, strMediaMid, and meta.strMediaMid when present (and omits when absent)
  const capturedMusicInfos = [];
  const resolver = createMusicResolver({
    lx: {
      supports: () => true,
      candidates: () => ['TxScript'],
      async askScript(_name, _src, _action, { musicInfo }) {
        capturedMusicInfos.push(musicInfo);
        return 'https://cdn.example.com/tx.mp3';
      },
      reportOutcome() {},
    },
    probeAudioUrl: async () => ({ ok: true, statusCode: 200, contentType: 'audio/mpeg' }),
  });

  await resolver.resolve({
    track: { source: 'tx', id: '003N7EbT2mUdPG', mediaMid: '002MediaMidABC', name: '愿与愁', singer: '林俊杰' },
    autoSwitch: false,
  });
  await resolver.resolve({
    track: { source: 'tx', id: '000NoMediaMid', name: '普通歌曲', singer: '歌手' },
    autoSwitch: false,
  });

  assert.equal(capturedMusicInfos[0].mediaMid, '002MediaMidABC');
  assert.equal(capturedMusicInfos[0].strMediaMid, '002MediaMidABC');
  assert.deepEqual(capturedMusicInfos[0].meta, { songmid: '003N7EbT2mUdPG', strMediaMid: '002MediaMidABC' });
  assert.equal('mediaMid' in capturedMusicInfos[1], false);
  assert.equal('strMediaMid' in capturedMusicInfos[1], false);
  assert.equal('meta' in capturedMusicInfos[1], false);

  // 2. createSearch().search('tx') extracts strMediaMid and file.media_mid into track.mediaMid
  const search = createSearch({
    getJson: async () => ({
      data: {
        song: {
          list: [
            { songmid: 'Q1', strMediaMid: 'M1', songname: 'A', singer: [{ name: 'S1' }], albumname: 'AL1', interval: 200 },
            { songmid: 'Q2', file: { media_mid: 'M2' }, songname: 'B', singer: [{ name: 'S2' }], albumname: 'AL2', interval: 210 },
            { songmid: 'Q3', songname: 'C', singer: [{ name: 'S3' }], albumname: 'AL3', interval: 220 },
          ],
        },
      },
    }),
  });
  const searchRes = await search.search('tx', 'test', 5);
  assert.equal(searchRes.tracks[0].mediaMid, 'M1');
  assert.equal(searchRes.tracks[1].mediaMid, 'M2');
  assert.equal('mediaMid' in searchRes.tracks[2], false);

  // 3. GET /v1/lx/url forwards mediaMid, strMediaMid, and meta.strMediaMid to lx.ask
  let seenLxAskInfo = null;
  const TOKEN = 'mid-token';
  const api = createApi({
    store: makeMemoryStore(),
    token: TOKEN,
    startedAt: Date.now(),
    version: 'test',
    lx: {
      sources: () => [],
      async ask(_src, _action, info) {
        seenLxAskInfo = info;
        return 'https://cdn.example.com/ok.mp3';
      },
    },
  });
  const srv = await startServer(api);
  try {
    const resp = await fetch(`${srv.base}/v1/lx/url?token=${TOKEN}&source=tx&id=003N7EbT2mUdPG&mediaMid=009StrMid`);
    assert.equal(resp.status, 200);
    assert.equal(seenLxAskInfo.musicInfo.mediaMid, '009StrMid');
    assert.equal(seenLxAskInfo.musicInfo.strMediaMid, '009StrMid');
    assert.deepEqual(seenLxAskInfo.musicInfo.meta, { songmid: '003N7EbT2mUdPG', strMediaMid: '009StrMid' });
  } finally {
    await srv.close();
  }
});
