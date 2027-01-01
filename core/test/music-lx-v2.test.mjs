/* M1 离线单元测试：net-transport / http / fallback / lx-host v2 / lx 多脚本与 SSRF 防护
 * Run with: node --test --test-timeout=15000 core/test/music-lx-v2.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';

import {
  isLoopbackHost,
  isPrivateIp,
  makeSsrfSafeLookup,
  openStreamTransport,
  requestTransport,
  resolveHttpProxy,
} from '../net-transport.mjs';
import { getJson, getText } from '../http.mjs';
import { createFallback } from '../fallback.mjs';
import { createLx } from '../lx.mjs';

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
  const base = host.includes(':') ? `http://[${host}]:${addr.port}` : `http://${host}:${addr.port}`;
  return {
    server,
    port: addr.port,
    base,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function makeTempDir(prefix = 'loom-lx-v2-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('net-transport: isPrivateIp, isLoopbackHost, resolveHttpProxy and makeSsrfSafeLookup', async () => {
  for (const priv of [
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '172.31.255.254', '192.168.1.10', '100.64.0.1', '100.127.255.254',
    '::1', '[::1]', '::', '::ffff:127.0.0.1', '[::ffff:7f00:1]', '::ffff:c0a8:0101',
    'fc00::1', 'fd12:3456::1', 'fe80::1',
  ]) {
    assert.equal(isPrivateIp(priv), true, `expected private IP: ${priv}`);
  }

  for (const pub of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isPrivateIp(pub), false, `expected public IP: ${pub}`);
  }

  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('127.0.0.5'), true);
  assert.equal(isLoopbackHost('sub.localhost.'), true);
  assert.equal(isLoopbackHost('[::ffff:7f00:1]'), true);
  assert.equal(isLoopbackHost('8.8.8.8'), false);

  assert.equal(resolveHttpProxy('https://music.example.com/a', { PENGUIN_HTTP_PROXY: 'http://127.0.0.1:7890' }).port, '7890');
  assert.equal(resolveHttpProxy('https://music.example.com/a', { PENGUIN_HTTP_PROXY: 'off', HTTPS_PROXY: 'http://127.0.0.1:7890' }), null);
  assert.equal(resolveHttpProxy('https://music.example.com/a', { PENGUIN_HTTP_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'example.com' }), null);
  assert.equal(resolveHttpProxy('http://192.168.1.2/a', { PENGUIN_HTTP_PROXY: 'http://127.0.0.1:7890' }), null);

  // makeSsrfSafeLookup: literal & DNS rebinding & options.all
  const safeNoLoop = makeSsrfSafeLookup({
    allowLoopback: false,
    lookup: (host, opts, cb) => {
      if (host === 'rebind.test') return cb(null, '192.168.1.50', 4);
      if (host === 'mixed.test' && opts.all) {
        return cb(null, [
          { address: '10.0.0.2', family: 4 },
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ]);
      }
      if (host === 'all-private.test' && opts.all) {
        return cb(null, [
          { address: '10.0.0.2', family: 4 },
          { address: '::ffff:7f00:1', family: 6 },
        ]);
      }
      cb(null, '93.184.216.34', 4);
    },
  });

  await assert.rejects(
    () => new Promise((res, rej) => safeNoLoop('127.0.0.1', {}, (e, a) => (e ? rej(e) : res(a)))),
    { code: 'ERR_SSRF_BLOCKED' },
  );
  await assert.rejects(
    () => new Promise((res, rej) => safeNoLoop('[::ffff:7f00:1]', {}, (e, a) => (e ? rej(e) : res(a)))),
    { code: 'ERR_SSRF_BLOCKED' },
  );
  await assert.rejects(
    () => new Promise((res, rej) => safeNoLoop('rebind.test', {}, (e, a) => (e ? rej(e) : res(a)))),
    { code: 'ERR_SSRF_BLOCKED' },
  );

  const mixedRes = await new Promise((res, rej) =>
    safeNoLoop('mixed.test', { all: true }, (e, list) => (e ? rej(e) : res(list)))
  );
  assert.deepEqual(mixedRes, [{ address: '93.184.216.34', family: 4 }]);

  await assert.rejects(
    () => new Promise((res, rej) => safeNoLoop('all-private.test', { all: true }, (e, a) => (e ? rej(e) : res(a)))),
    { code: 'ERR_SSRF_BLOCKED' },
  );

  const safeWithLoop = makeSsrfSafeLookup({ allowLoopback: true });
  const loopAddr = await new Promise((res, rej) =>
    safeWithLoop('127.0.0.1', {}, (e, addr) => (e ? rej(e) : res(addr)))
  );
  assert.equal(loopAddr, '127.0.0.1');
});

test('net-transport & http.mjs: gzip, redirect, GB18030 decoding and AbortSignal cancellation', async () => {
  const srv = await startServer((req, res) => {
    if (req.url === '/redir') {
      res.writeHead(302, { location: '/gzip-json' });
      res.end();
      return;
    }
    if (req.url === '/gzip-json') {
      const payload = zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true, msg: '你好Loom' }), 'utf8'));
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-encoding': 'gzip',
      });
      res.end(payload);
      return;
    }
    if (req.url === '/gb18030') {
      // GB18030 bytes for "中文" = D6 D0 CE C4
      res.writeHead(200, { 'content-type': 'text/plain; charset=gb18030' });
      res.end(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
      return;
    }
    if (req.url === '/slow') {
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200);
          res.end('late');
        }
      }, 4000);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const json = await getJson(srv.base + '/redir');
    assert.deepEqual(json, { ok: true, msg: '你好Loom' });

    const gbText = await getText(srv.base + '/gb18030', { encoding: 'gb18030' });
    assert.equal(gbText, '中文');

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(
      () => requestTransport(srv.base + '/slow', { signal: ac.signal, timeoutMs: 5000 }),
      { code: 'ABORT_ERR' },
    );
  } finally {
    await srv.close();
  }
});

test('lx-host & lx.mjs: LX v2 API surface, crypto/zlib/buffer, plainOptions, gzip and statusMessage/raw', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 1024,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const rawBase64Pub = publicKey
    .replace(/-----BEGIN PUBLIC KEY-----/g, '')
    .replace(/-----END PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');

  const received = [];
  const srv = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      received.push({
        url: req.url,
        method: req.method,
        contentType: req.headers['content-type'] || '',
        body: bodyBuf.toString('utf8'),
      });
      if (req.url === '/redir') {
        res.writeHead(302, 'Found Here', { location: '/final' });
        res.end('redirecting');
        return;
      }
      if (req.url === '/final') {
        res.writeHead(200, 'Custom OK', {
          'content-type': 'application/json; charset=utf-8',
          'content-encoding': 'gzip',
        });
        res.end(zlib.gzipSync(Buffer.from(JSON.stringify({ reached: true }), 'utf8')));
        return;
      }
      res.writeHead(200, 'Echo OK', { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
  });

  const dir = makeTempDir();
  const scriptText = `
/**
 * @name 测试音源V2
 * @description 覆盖 LX v2 API 与请求选项
 * @version 2.3.4
 * @author Tester
 * @homepage https://example.com/lx
 */
const { EVENT_NAMES, on, send, request, utils, version, env, currentScriptInfo } = lx;

function reqAsync(url, opts) {
  return new Promise((resolve, reject) => {
    request(url, opts, (err, resp) => (err ? reject(err) : resolve(resp)));
  });
}

on(EVENT_NAMES.request, async ({ source, action, info }) => {
  if (action === 'inspect') {
    const md5Hex = utils.crypto.md5('loom');
    const rnd = utils.crypto.randomBytes(8);
    const ecb = utils.crypto.aesEncrypt('hello-ecb', 'aes-128-ecb', '1234567890123456', '');
    const cbc = utils.crypto.aesEncrypt(utils.buffer.from(new Uint8Array([65, 66, 67]), 'utf8'), 'aes-128-cbc', '1234567890123456', '6543210987654321');
    const rsa = utils.crypto.rsaEncrypt('secret-rsa', info.rawBase64Pub);
    const deflated = await utils.zlib.deflate('compress-me-please');
    const inflated = await utils.zlib.inflate(deflated);

    const rForm = await reqAsync('${srv.base}/form', { method: 'POST', form: { a: '1', b: '中文' } });
    const rFormData = await reqAsync('${srv.base}/multipart', {
      method: 'POST',
      formData: { field: 'val', file: { value: utils.buffer.from('BIN'), options: { filename: 'a.txt', contentType: 'text/plain' } } },
    });
    const rObj = await reqAsync('${srv.base}/json', { method: 'POST', body: { song: 'test' } });
    const rNoFollow = await reqAsync('${srv.base}/redir', { method: 'GET', follow_max: 0 });
    const rFollow = await reqAsync('${srv.base}/redir', { method: 'GET', follow_max: 2 });

    return {
      version,
      env,
      currentScriptInfo: {
        name: currentScriptInfo.name,
        description: currentScriptInfo.description,
        version: currentScriptInfo.version,
        author: currentScriptInfo.author,
        homepage: currentScriptInfo.homepage,
        hasRawScript: typeof currentScriptInfo.rawScript === 'string' && currentScriptInfo.rawScript.includes('@name 测试音源V2'),
      },
      md5Hex,
      rndIsBuf: utils.buffer.isBuffer(rnd) && rnd.length === 8,
      ecbBase64: utils.buffer.bufToString(ecb, 'base64'),
      cbcBase64: utils.buffer.bufToString(cbc, 'base64'),
      rsaBase64: utils.buffer.bufToString(rsa, 'base64'),
      inflatedText: utils.buffer.bufToString(inflated, 'utf8'),
      rFormStatus: rForm.statusCode,
      rFormDataStatus: rFormData.statusCode,
      rObjStatus: rObj.statusCode,
      noFollow: { statusCode: rNoFollow.statusCode, statusMessage: rNoFollow.statusMessage, raw: rNoFollow.raw },
      follow: { statusCode: rFollow.statusCode, statusMessage: rFollow.statusMessage, body: rFollow.body, raw: rFollow.raw },
    };
  }
  return 'http://127.0.0.1/mock.mp3';
});

send(EVENT_NAMES.inited, {
  status: true,
  sources: {
    tx: { name: 'QQ', type: 'music', actions: ['musicUrl', 'inspect'], qualitys: ['128k', '320k'] },
  },
});
`;
  fs.writeFileSync(path.join(dir, 'v2-test.js'), scriptText, 'utf8');

  const lx = createLx({ folder: dir });
  try {
    lx.start();
    const ready = await lx.waitReady(4000);
    assert.equal(ready, true);

    const out = await lx.ask('tx', 'inspect', { rawBase64Pub });
    assert.equal(out.version, '2.0.0');
    assert.equal(out.env, 'desktop');
    assert.deepEqual(out.currentScriptInfo, {
      name: '测试音源V2',
      description: '覆盖 LX v2 API 与请求选项',
      version: '2.3.4',
      author: 'Tester',
      homepage: 'https://example.com/lx',
      hasRawScript: true,
    });
    assert.equal(out.md5Hex, crypto.createHash('md5').update('loom').digest('hex'));
    assert.equal(out.rndIsBuf, true);

    // Verify AES-128-ECB (empty iv) & AES-128-CBC & RSA_PKCS1_PADDING
    const ecbDec = crypto.createDecipheriv('aes-128-ecb', Buffer.from('1234567890123456'), Buffer.alloc(0));
    const ecbPlain = Buffer.concat([ecbDec.update(Buffer.from(out.ecbBase64, 'base64')), ecbDec.final()]).toString('utf8');
    assert.equal(ecbPlain, 'hello-ecb');

    const cbcDec = crypto.createDecipheriv('aes-128-cbc', Buffer.from('1234567890123456'), Buffer.from('6543210987654321'));
    const cbcPlain = Buffer.concat([cbcDec.update(Buffer.from(out.cbcBase64, 'base64')), cbcDec.final()]).toString('utf8');
    assert.equal(cbcPlain, 'ABC');

    const rsaPlain = crypto.privateDecrypt(
      { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(out.rsaBase64, 'base64'),
    ).toString('utf8');
    assert.equal(rsaPlain, 'secret-rsa');

    assert.equal(out.inflatedText, 'compress-me-please');

    assert.equal(out.rFormStatus, 200);
    assert.equal(out.rFormDataStatus, 200);
    assert.equal(out.rObjStatus, 200);
    assert.equal(out.noFollow.statusCode, 302);
    assert.equal(out.noFollow.statusMessage, 'Found Here');
    assert.equal(out.noFollow.raw, 'redirecting');

    assert.equal(out.follow.statusCode, 200);
    assert.equal(out.follow.statusMessage, 'Custom OK');
    assert.deepEqual(out.follow.body, { reached: true });
    assert.equal(out.follow.raw, '{"reached":true}');

    const formReq = received.find((r) => r.url === '/form');
    assert.ok(formReq.contentType.includes('application/x-www-form-urlencoded'));
    assert.equal(formReq.body, 'a=1&b=%E4%B8%AD%E6%96%87');

    const mpReq = received.find((r) => r.url === '/multipart');
    assert.ok(mpReq.contentType.startsWith('multipart/form-data; boundary='));
    assert.ok(mpReq.body.includes('name="file"; filename="a.txt"'));
    assert.ok(mpReq.body.includes('BIN'));

    const jsonReq = received.find((r) => r.url === '/json');
    assert.ok(jsonReq.contentType.includes('application/json'));
    assert.equal(jsonReq.body, '{"song":"test"}');
  } finally {
    lx.stop();
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lx.mjs SSRF: hostsIn parses [::1] and per-request loopback allowlist prevents cross-host loopback abuse', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok:' + req.url);
  }, '127.0.0.1');

  const dir = makeTempDir();
  // Script mentions http://127.0.0.1:<port>, http://[::1]:19999, and http://rebind.example.com
  // It does NOT mention http://localhost:<port>.
  // And rebind.example.com resolves to 127.0.0.1 via custom lookup -> must still be SSRF blocked!
  const scriptText = `
// @name SSRFIsolation
const { EVENT_NAMES, on, send, request } = lx;
function reqAsync(url) {
  return new Promise((resolve) => {
    request(url, { timeout: 1500 }, (err, resp) => {
      if (err) resolve({ ok: false, err: err.message });
      else resolve({ ok: true, statusCode: resp.statusCode, body: resp.body });
    });
  });
}
on(EVENT_NAMES.request, async ({ info }) => {
  const allowed127 = await reqAsync('${srv.base}/direct');
  const unmentionedLocalhost = await reqAsync(info.unmentionedUrl);
  const rebindHost = await reqAsync('http://rebind.example.com:${srv.port}/rebind');
  const ipv6Bracket = await reqAsync('http://[::1]:19999/v6');
  // Known endpoints in script source: ${srv.base}/direct, http://[::1]:19999/v6, http://rebind.example.com:${srv.port}/rebind
  return { allowed127, unmentionedLocalhost, rebindHost, ipv6Bracket };
});
send(EVENT_NAMES.inited, {
  status: true,
  sources: { wy: { actions: ['musicUrl'] } },
});
`;
  fs.writeFileSync(path.join(dir, 'ssrf.js'), scriptText, 'utf8');

  const customLookup = (hostname, opts, cb) => {
    if (hostname === 'rebind.example.com') {
      if (opts && opts.all) return cb(null, [{ address: '127.0.0.1', family: 4 }]);
      return cb(null, '127.0.0.1', 4);
    }
    if (opts && opts.all) return cb(null, [{ address: '127.0.0.1', family: 4 }]);
    return cb(null, '127.0.0.1', 4);
  };

  const prevProxy = process.env.PENGUIN_HTTP_PROXY;
  process.env.PENGUIN_HTTP_PROXY = 'off';
  const lx = createLx({ folder: dir, lookup: customLookup });
  try {
    lx.start();
    assert.equal(await lx.waitReady(4000), true);

    const res = await lx.ask('wy', 'musicUrl', { unmentionedUrl: `http://localhost:${srv.port}/nope` });
    assert.equal(res.allowed127.ok, true);
    assert.equal(res.allowed127.body, 'ok:/direct');

    // localhost was not in script source -> blocked at host check
    assert.equal(res.unmentionedLocalhost.ok, false);
    assert.match(res.unmentionedLocalhost.err, /host not allowed/i);

    // rebind.example.com IS in script source, and 127.0.0.1 IS also in script source,
    // yet rebind.example.com resolves to 127.0.0.1 and MUST be blocked per-request!
    assert.equal(res.rebindHost.ok, false);
    assert.match(res.rebindHost.err, /SSRF blocked/i);

    // [::1] WAS extracted by hostsIn() -> NOT rejected by "host not allowed"
    if (!res.ipv6Bracket.ok) {
      assert.doesNotMatch(res.ipv6Bracket.err, /host not allowed/i);
      assert.doesNotMatch(res.ipv6Bracket.err, /SSRF blocked/i);
    }
  } finally {
    if (prevProxy === undefined) delete process.env.PENGUIN_HTTP_PROXY;
    else process.env.PENGUIN_HTTP_PROXY = prevProxy;
    lx.stop();
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lx.mjs multi-script: supports(source, action), candidates cooldown, ask fallback, AbortSignal and sources() metadata', async () => {
  const dir = makeTempDir();

  // Script 1: supports tx musicUrl ONLY (no lyric), fails on first ask
  fs.writeFileSync(path.join(dir, '01-primary.js'), `
/**
 * @name AlphaSource
 * @version 1.0.0
 * @description Primary script
 * @author Alice
 */
const { EVENT_NAMES, on, send } = lx;
on(EVENT_NAMES.request, async ({ source, action, info }) => {
  if (info && info.mode === 'fail-alpha') {
    throw new Error('alpha upstream 522');
  }
  return 'https://cdn.example.com/alpha.mp3';
});
send(EVENT_NAMES.inited, {
  status: true,
  sources: {
    tx: { actions: ['musicUrl'], qualitys: ['128k'] },
  },
});
`, 'utf8');

  // Script 2: supports tx musicUrl + lyric, succeeds and handles slow/fast sibling requests
  fs.writeFileSync(path.join(dir, '02-backup.js'), `
/**
 * @name BetaSource
 * @version 2.1.0
 * @description Backup script
 * @author Bob
 */
const { EVENT_NAMES, on, send } = lx;
on(EVENT_NAMES.request, async ({ source, action, info }) => {
  if (action === 'lyric') {
    return { lyric: '[00:00.00]beta lyric', tlyric: '', rlyric: '', lxlyric: '' };
  }
  if (info && info.slowMs) {
    await new Promise((r) => setTimeout(r, info.slowMs));
    return 'https://cdn.example.com/slow.mp3';
  }
  return 'https://cdn.example.com/beta.mp3';
});
send(EVENT_NAMES.inited, {
  status: true,
  sources: {
    tx: { actions: ['musicUrl', 'lyric'], qualitys: ['128k', '320k'] },
  },
});
`, 'utf8');

  const lx = createLx({ folder: dir });
  try {
    lx.start();
    assert.equal(await lx.waitReady(4000), true);
    // Ensure both scripts finish inited
    const deadline = Date.now() + 3000;
    while (lx.candidates('tx', 'musicUrl').length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(lx.supports('tx', 'musicUrl'), true);
    assert.equal(lx.supports('tx', 'lyric'), true);
    assert.equal(lx.supports('wy', 'musicUrl'), false);

    // lyric action must filter out AlphaSource
    assert.deepEqual(lx.candidates('tx', 'lyric'), ['BetaSource']);
    assert.deepEqual(lx.candidates('tx', 'musicUrl'), ['AlphaSource', 'BetaSource']);

    // ask() falls back from AlphaSource to BetaSource when AlphaSource fails
    const url = await lx.ask('tx', 'musicUrl', { mode: 'fail-alpha' });
    assert.equal(url, 'https://cdn.example.com/beta.mp3');

    // AlphaSource is now in 60s cooldown -> moved after BetaSource
    assert.deepEqual(lx.candidates('tx', 'musicUrl'), ['BetaSource', 'AlphaSource']);
    let srcList = lx.sources();
    const alphaMeta = srcList.find((s) => s.name === 'AlphaSource');
    const betaMeta = srcList.find((s) => s.name === 'BetaSource');
    assert.equal(alphaMeta.healthy, false);
    assert.equal(alphaMeta.consecutiveFails, 1);
    assert.ok(alphaMeta.cooldownUntil > Date.now());
    assert.match(alphaMeta.lastError, /522/);
    assert.equal(betaMeta.healthy, true);
    assert.equal(betaMeta.version, '2.1.0');
    assert.equal(betaMeta.author, 'Bob');

    // reportOutcome recovery & failure statusCode tracking
    lx.reportOutcome('AlphaSource', true);
    assert.deepEqual(lx.candidates('tx', 'musicUrl'), ['AlphaSource', 'BetaSource']);
    lx.reportOutcome('AlphaSource', false, { statusCode: 522, error: 'HTTP 522' });
    srcList = lx.sources();
    assert.equal(srcList.find((s) => s.name === 'AlphaSource').lastStatusCode, 522);

    // AbortSignal cancels one in-flight askScript without killing child process or sibling request
    const ac = new AbortController();
    const slowReq = lx.askScript('BetaSource', 'tx', 'musicUrl', { slowMs: 2500 }, { signal: ac.signal });
    const fastReq = lx.askScript('BetaSource', 'tx', 'musicUrl', { slowMs: 120 });
    setTimeout(() => ac.abort(), 40);

    await assert.rejects(() => slowReq, { code: 'ABORT_ERR' });
    const fastUrl = await fastReq;
    assert.equal(fastUrl, 'https://cdn.example.com/beta.mp3'.replace('beta', 'slow'));

    const betaAfterAbort = lx.sources().find((s) => s.name === 'BetaSource');
    assert.equal(betaAfterAbort.alive, true, 'aborting one request must not kill the script process');
  } finally {
    lx.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fallback.mjs: upstream 522 causes ZERO unhandledRejection, skips ffmpeg, and sets X-Loom-Upstream-Status', async () => {
  const upstream = await startServer((req, res) => {
    res.writeHead(522, { 'content-type': 'text/plain' });
    res.end('origin unreachable');
  });

  const cacheDir = makeTempDir('loom-fb-cache-');
  const handler = createFallback({
    cacheDir,
    // Existing executable paths: if ffmpeg were invoked, node.exe would exit 9 ("ffmpeg exit 9")
    // rather than propagating "upstream HTTP 522".
    audioTool: process.execPath,
    ffmpeg: process.execPath,
  });
  const fbSrv = await startServer((req, res) => {
    handler(req, res, new URL(req.url, 'http://127.0.0.1'));
  });

  const rejections = [];
  const onUnhandled = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    const target = encodeURIComponent(upstream.base + '/broken.ogg');
    const [r1, r2] = await Promise.all([
      fetch(`${fbSrv.base}/fallback?u=${target}`),
      fetch(`${fbSrv.base}/fallback?u=${target}`),
    ]);

    for (const r of [r1, r2]) {
      assert.equal(r.status, 502);
      assert.equal(r.headers.get('x-loom-upstream-status'), '522');
      const body = await r.json();
      assert.equal(body.ok, false);
      assert.equal(body.upstreamStatus, 522);
      assert.match(body.error, /upstream HTTP 522/);
      assert.doesNotMatch(body.error, /ffmpeg/i);
    }

    // Give microtask queue a tick to confirm zero unhandledRejection
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(rejections.length, 0, 'fallback.mjs must never leak unhandledRejection');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    await fbSrv.close();
    await upstream.close();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

function createEphemeralTlsCredentials(commonName = 'unresolvable.tunnel.test') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const derLen = (n) => {
    if (n < 0x80) return Buffer.from([n]);
    const bytes = [];
    let v = n;
    while (v > 0) { bytes.unshift(v & 0xff); v >>= 8; }
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
  const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
  const set = (...parts) => tlv(0x31, Buffer.concat(parts));

  const sigAlg = Buffer.from('300d06092a864886f70d01010b0500', 'hex'); // sha256WithRSAEncryption
  const cnOid = Buffer.from('0603550403', 'hex');
  const name = seq(set(seq(cnOid, tlv(0x0c, Buffer.from(commonName, 'utf8')))));
  const validity = seq(
    tlv(0x17, Buffer.from('250101000000Z', 'ascii')),
    tlv(0x17, Buffer.from('350101000000Z', 'ascii')),
  );
  const tbs = seq(
    Buffer.from('020101', 'hex'), // serial 1
    sigAlg,
    name,
    validity,
    name,
    publicKey,
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const bitString = tlv(0x03, Buffer.concat([Buffer.from([0x00]), sig]));
  const certDer = seq(tbs, sigAlg, bitString);
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  return { key: privateKey, cert: certPem };
}

test('regression (Gate 2): openStreamTransport routes HTTPS through HTTP CONNECT tunnel without resolving target host', async () => {
  const creds = createEphemeralTlsCredentials('unresolvable.tunnel.test');
  const audioPayload = Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00tunneled-audio-bytes');

  const sockets = new Set();
  const tlsServer = tls.createServer({ key: creds.key, cert: creds.cert }, (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let reqBuf = '';
    sock.on('data', (chunk) => {
      reqBuf += chunk.toString('utf8');
      if (reqBuf.includes('\r\n\r\n')) {
        sock.write(
          'HTTP/1.1 200 OK\r\n'
          + 'Content-Type: audio/mpeg\r\n'
          + `Content-Length: ${audioPayload.length}\r\n`
          + 'Connection: close\r\n\r\n',
        );
        sock.write(audioPayload);
        sock.end();
      }
    });
  });
  await new Promise((resolve, reject) => {
    tlsServer.once('error', reject);
    tlsServer.listen(0, '127.0.0.1', resolve);
  });
  const tlsPort = tlsServer.address().port;

  let connectSeen = '';
  const connectProxy = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  connectProxy.on('connect', (req, clientSocket, head) => {
    sockets.add(clientSocket);
    clientSocket.on('close', () => sockets.delete(clientSocket));
    connectSeen = req.url;
    const upstreamSock = net.connect(tlsPort, '127.0.0.1', () => {
      sockets.add(upstreamSock);
      upstreamSock.on('close', () => sockets.delete(upstreamSock));
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstreamSock.write(head);
      upstreamSock.pipe(clientSocket);
      clientSocket.pipe(upstreamSock);
    });
    upstreamSock.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstreamSock.destroy());
  });
  await new Promise((resolve, reject) => {
    connectProxy.once('error', reject);
    connectProxy.listen(0, '127.0.0.1', resolve);
  });
  const proxyPort = connectProxy.address().port;

  const prevTlsReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  try {
    const res = await openStreamTransport(`https://unresolvable.tunnel.test:${tlsPort}/song.mp3`, {
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
      timeoutMs: 3000,
    });
    assert.equal(connectSeen, `unresolvable.tunnel.test:${tlsPort}`);
    assert.equal(res.statusCode, 200);
    const chunks = [];
    for await (const chunk of res.stream) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), audioPayload);
  } finally {
    if (prevTlsReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsReject;
    for (const s of sockets) {
      try { s.destroy(); } catch { /* ignore */ }
    }
    if (typeof connectProxy.closeAllConnections === 'function') connectProxy.closeAllConnections();
    if (typeof tlsServer.closeAllConnections === 'function') tlsServer.closeAllConnections();
    await new Promise((resolve) => connectProxy.close(() => resolve()));
    await new Promise((resolve) => tlsServer.close(() => resolve()));
  }
});

test('regression (Gate 2): lx-host preserves VM-realm Uint8Array body as raw binary bytes instead of JSON', async () => {
  let receivedBody = null;
  let receivedContentType = '';
  const srv = await startServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedBody = Buffer.concat(chunks);
      receivedContentType = req.headers['content-type'] || '';
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.from([0x11, 0x22]));
    });
  });

  const dir = makeTempDir('loom-lx-u8-');
  fs.writeFileSync(path.join(dir, 'u8-body.js'), `
// @name Uint8ArrayBinaryTest
const { EVENT_NAMES, on, send, request, utils } = lx;
on(EVENT_NAMES.request, async () => {
  const vmBytes = new Uint8Array([0xaa, 0xbb, 0xcc]);
  const utilBuf = utils.buffer.from(vmBytes);
  const resp = await new Promise((resolve, reject) => {
    request('${srv.base}/upload', {
      method: 'POST',
      binary: true,
      body: vmBytes,
    }, (err, r) => (err ? reject(err) : resolve(r)));
  });
  return {
    statusCode: resp.statusCode,
    utilHex: utils.buffer.bufToString(utilBuf, 'hex'),
    respHex: utils.buffer.bufToString(resp.body, 'hex'),
  };
});
send(EVENT_NAMES.inited, {
  status: true,
  sources: { wy: { actions: ['musicUrl'] } },
});
`, 'utf8');

  const lx = createLx({ folder: dir });
  try {
    lx.start();
    assert.equal(await lx.waitReady(4000), true);
    const out = await lx.ask('wy', 'musicUrl', {});
    assert.equal(out.statusCode, 200);
    assert.equal(out.utilHex, 'aabbcc');
    assert.equal(out.respHex, '1122');
    assert.deepEqual(receivedBody, Buffer.from([0xaa, 0xbb, 0xcc]));
    assert.doesNotMatch(receivedContentType, /application\/json/i);
  } finally {
    lx.stop();
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lx.mjs dynamic public host: SSRF-blocks private IP, allows dynamic public host via proxy, reports bytes & 3rd cb arg, and truncates ignored Range GET 200', async () => {
  const proxySeen = [];
  const proxySrv = await startServer((req, res) => {
    proxySeen.push({ url: req.url, method: req.method });
    res.writeHead(200, { 'content-type': 'audio/mpeg' });
    res.end('ID3proxied-ok');
  });

  const bigSrv = await startServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'audio/mpeg',
      'content-length': String(10 * 1024 * 1024),
    });
    let sent = 0;
    const chunk = Buffer.alloc(65536, 0x41);
    let stopped = false;
    res.on('close', () => { stopped = true; });
    const pump = () => {
      while (!stopped && sent < 10 * 1024 * 1024) {
        const ok = res.write(chunk);
        sent += chunk.length;
        if (!ok) {
          res.once('drain', pump);
          return;
        }
      }
      if (!stopped) res.end();
    };
    pump();
  });

  const dir = makeTempDir('loom-lx-dyn-');
  // Deliberately do NOT mention m701.music.126.net or 192.168.1.10 in script source.
  const scriptText = `
// @name DynamicHostTest
const { EVENT_NAMES, on, send, request } = lx;
function reqAsync(url, opts) {
  return new Promise((resolve) => {
    request(url, opts || { timeout: 2500 }, (err, resp, body) => {
      if (err) resolve({ ok: false, err: err.message });
      else resolve({
        ok: true,
        statusCode: resp.statusCode,
        bytes: resp.bytes,
        body: resp.body,
        thirdArg: body,
      });
    });
  });
}
on(EVENT_NAMES.request, async ({ info }) => {
  if (info.mode === 'ssrf') {
    const dynHost = await reqAsync(info.dynUrl);
    const privLit = await reqAsync(info.privUrl);
    const rangeBig = await reqAsync('${bigSrv.base}/big.mp3', {
      method: 'GET',
      headers: { Range: 'bytes=0-2047' },
      binary: true,
      timeout: 3000,
    });
    return {
      dynHost,
      privLit,
      rangeBigOk: rangeBig.ok,
      rangeBigStatus: rangeBig.statusCode,
      rangeBigBytes: rangeBig.bytes,
      rangeBigErr: rangeBig.err || '',
    };
  }
  return await reqAsync(info.dynUrl);
});
send(EVENT_NAMES.inited, {
  status: true,
  sources: { wy: { actions: ['musicUrl'] } },
});
`;
  fs.writeFileSync(path.join(dir, 'dyn.js'), scriptText, 'utf8');

  const prevProxy = process.env.PENGUIN_HTTP_PROXY;
  const prevNoProxy = process.env.NO_PROXY;
  delete process.env.NO_PROXY;

  const privateLookup = (_host, opts, cb) => {
    if (opts && opts.all) return cb(null, [{ address: '10.0.0.1', family: 4 }]);
    return cb(null, '10.0.0.1', 4);
  };

  let lx1 = null;
  let lx2 = null;
  try {
    // (a) Dynamic public host resolves to 10.0.0.1 -> SSRF blocked (NOT host not allowed);
    //     dynamic private literal IP -> SSRF blocked;
    //     Range GET returning HTTP 200 with 10MB body -> truncated cleanly instead of >8MB error.
    process.env.PENGUIN_HTTP_PROXY = 'off';
    lx1 = createLx({ folder: dir, lookup: privateLookup });
    lx1.start();
    assert.equal(await lx1.waitReady(4000), true);
    const r1 = await lx1.ask('wy', 'musicUrl', {
      mode: 'ssrf',
      dynUrl: 'http://m701.music.126.net/song.mp3',
      privUrl: 'http://192.168.1.10/test',
    });
    assert.equal(r1.dynHost.ok, false);
    assert.match(r1.dynHost.err, /SSRF blocked/i);
    assert.doesNotMatch(r1.dynHost.err, /host not allowed/i);

    assert.equal(r1.privLit.ok, false);
    assert.match(r1.privLit.err, /SSRF blocked/i);

    assert.equal(r1.rangeBigOk, true, 'expected truncated Range GET 200, got: ' + r1.rangeBigErr);
    assert.equal(r1.rangeBigStatus, 200);
    assert.equal(r1.rangeBigBytes, 65536);
    lx1.stop();
    lx1 = null;

    // (b) Dynamic public host NOT in script source succeeds via HTTP proxy,
    //     returning resp.bytes > 0 and 3rd callback arg `body`.
    process.env.PENGUIN_HTTP_PROXY = proxySrv.base;
    lx2 = createLx({ folder: dir });
    lx2.start();
    assert.equal(await lx2.waitReady(4000), true);
    const r2 = await lx2.ask('wy', 'musicUrl', {
      mode: 'proxy',
      dynUrl: 'http://m701.music.126.net/audio.mp3',
    });
    assert.equal(r2.ok, true, 'expected proxied dynamic host to succeed, got: ' + (r2.err || ''));
    assert.equal(r2.statusCode, 200);
    assert.equal(r2.bytes, Buffer.byteLength('ID3proxied-ok'));
    assert.equal(r2.body, 'ID3proxied-ok');
    assert.equal(r2.thirdArg, 'ID3proxied-ok');
    assert.ok(proxySeen.some((p) => p.url === 'http://m701.music.126.net/audio.mp3'));
  } finally {
    if (lx1) lx1.stop();
    if (lx2) lx2.stop();
    if (prevProxy === undefined) delete process.env.PENGUIN_HTTP_PROXY;
    else process.env.PENGUIN_HTTP_PROXY = prevProxy;
    if (prevNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevNoProxy;
    if (typeof bigSrv.server.closeAllConnections === 'function') bigSrv.server.closeAllConnections();
    if (typeof proxySrv.server.closeAllConnections === 'function') proxySrv.server.closeAllConnections();
    await bigSrv.close();
    await proxySrv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lx.mjs lifecycle: timeout auto-respawn, post-init crash auto-respawn, and pre-init fatal does not loop', async () => {
  const dir = makeTempDir('loom-lx-heal-');
  fs.writeFileSync(path.join(dir, '01-heal.js'), `
// @name HealSource
const { EVENT_NAMES, on, send } = lx;
on(EVENT_NAMES.request, async ({ info }) => {
  if (info && info.mode === 'hang') {
    await new Promise(() => {});
  }
  if (info && info.mode === 'crash') {
    setTimeout(() => { throw new Error('post-init boom'); }, 10);
    await new Promise((r) => setTimeout(r, 1500));
  }
  return 'https://cdn.example.com/healed.mp3';
});
send(EVENT_NAMES.inited, {
  status: true,
  sources: { tx: { actions: ['musicUrl'] } },
});
`, 'utf8');

  const lx = createLx({ folder: dir, askTimeoutMs: 250, initTimeoutMs: 4000 });
  const badDir = makeTempDir('loom-lx-bad-');
  fs.writeFileSync(path.join(badDir, '01-bad.js'), `
// @name BrokenInitSource
throw new Error('broken on load');
`, 'utf8');

  const logs = [];
  const badLx = createLx({ folder: badDir, log: (m) => logs.push(m), initTimeoutMs: 2000 });
  try {
    lx.start();
    assert.equal(await lx.waitReady(4000), true);

    // 1. Timeout kills and immediately respawns; knownSources keeps script discoverable
    await assert.rejects(() => lx.ask('tx', 'musicUrl', { mode: 'hang' }), /超时/);
    assert.equal(lx.supports('tx', 'musicUrl'), true, 'supports() must remain true while respawning after timeout');
    assert.deepEqual(lx.candidates('tx', 'musicUrl'), ['HealSource']);

    const healedAfterTimeout = await lx.ask('tx', 'musicUrl', { mode: 'ok' });
    assert.equal(healedAfterTimeout, 'https://cdn.example.com/healed.mp3');

    // 2. Post-init crash triggers delayed respawn and recovers
    await assert.rejects(() => lx.ask('tx', 'musicUrl', { mode: 'crash' }), /已退出/);
    assert.equal(lx.supports('tx', 'musicUrl'), true, 'supports() must remain true after post-init crash');
    const healedAfterCrash = await lx.ask('tx', 'musicUrl', { mode: 'ok' });
    assert.equal(healedAfterCrash, 'https://cdn.example.com/healed.mp3');

    // 3. Pre-init fatal marks script permanentlyDead and does not restart loop
    badLx.start();
    const badReady = await badLx.waitReady(2000);
    assert.equal(badReady, false);
    await new Promise((r) => setTimeout(r, 350));
    const preInitLogs = logs.filter((line) => line.includes('exited before init'));
    assert.equal(preInitLogs.length, 1, 'pre-init fatal script must exit once without restarting');
    assert.equal(badLx.supports('tx', 'musicUrl'), false);
    await assert.rejects(() => badLx.ask('tx', 'musicUrl', {}), /没有能处理|未运行/);
  } finally {
    lx.stop();
    badLx.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(badDir, { recursive: true, force: true });
  }
});

test('lx.mjs & lx-host: AbortSignal cancels in-flight HTTP request, stops chained calls, sets noCooldown, and preserves sibling request', async () => {
  let slowStartedResolve = null;
  const slowStarted = new Promise((resolve) => { slowStartedResolve = resolve; });
  let slowClosedEarly = false;
  let step2Hits = 0;

  const srv = await startServer((req, res) => {
    if (req.url === '/slow-1') {
      if (slowStartedResolve) { slowStartedResolve(); slowStartedResolve = null; }
      const timer = setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('late-slow');
        }
      }, 4000);
      req.on('close', () => {
        clearTimeout(timer);
        if (!res.writableEnded) slowClosedEarly = true;
      });
      return;
    }
    if (req.url === '/step-2') {
      step2Hits++;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('should-not-run');
      return;
    }
    if (req.url === '/fast') {
      setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('fast-ok');
        }
      }, 80);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const dir = makeTempDir('loom-lx-cancel-');
  const scriptText = `
// @name CancelChainSource
const { EVENT_NAMES, on, send, request } = lx;
const observed = [];
function reqAsync(url, opts) {
  return new Promise((resolve, reject) => {
    request(url, opts || { timeout: 5000 }, (err, resp) => (err ? reject(err) : resolve(resp)));
  });
}
on(EVENT_NAMES.request, async ({ info }) => {
  if (info && info.mode === 'inspect-observed') {
    return observed;
  }
  if (info && info.mode === 'cancel-chain') {
    try {
      await reqAsync('${srv.base}/slow-1');
    } catch (err) {
      observed.push({ code: err && err.code, name: err && err.name, noCooldown: !!(err && err.noCooldown) });
      // Chained request inside cancelled ask context must NOT hit server
      try {
        await reqAsync('${srv.base}/step-2');
      } catch (err2) {
        observed.push({ step2Code: err2 && err2.code, step2NoCooldown: !!(err2 && err2.noCooldown) });
      }
      throw err;
    }
    return 'unexpected';
  }
  const resp = await reqAsync('${srv.base}/fast');
  return 'https://cdn.example.com/' + resp.body + '.mp3';
});
send(EVENT_NAMES.inited, {
  status: true,
  sources: { wy: { actions: ['musicUrl'] } },
});
`;
  fs.writeFileSync(path.join(dir, 'cancel-chain.js'), scriptText, 'utf8');

  const prevProxy = process.env.PENGUIN_HTTP_PROXY;
  process.env.PENGUIN_HTTP_PROXY = 'off';
  const lx = createLx({ folder: dir });
  try {
    lx.start();
    assert.equal(await lx.waitReady(4000), true);

    const ac = new AbortController();
    const cancelledReq = lx.askScript('CancelChainSource', 'wy', 'musicUrl', { mode: 'cancel-chain' }, { signal: ac.signal });
    const fastReq = lx.askScript('CancelChainSource', 'wy', 'musicUrl', { mode: 'fast' });

    await slowStarted;
    ac.abort();

    await assert.rejects(() => cancelledReq, { code: 'ABORT_ERR' });
    const fastUrl = await fastReq;
    assert.equal(fastUrl, 'https://cdn.example.com/fast-ok.mp3');

    // Allow close & microtask callbacks to settle
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(slowClosedEarly, true, '/slow-1 upstream connection must close early on abort');
    assert.equal(step2Hits, 0, '/step-2 must never be requested after ask cancellation');

    const observed = await lx.askScript('CancelChainSource', 'wy', 'musicUrl', { mode: 'inspect-observed' });
    assert.ok(observed.length >= 2, 'expected cancelled errors to be observed inside script');
    assert.equal(observed[0].code, 'ABORT_ERR');
    assert.equal(observed[0].name, 'AbortError');
    assert.equal(observed[0].noCooldown, true);
    assert.equal(observed[1].step2Code, 'ABORT_ERR');
    assert.equal(observed[1].step2NoCooldown, true);
    assert.equal(lx.sources().find((s) => s.name === 'CancelChainSource').alive, true);
  } finally {
    if (prevProxy === undefined) delete process.env.PENGUIN_HTTP_PROXY;
    else process.env.PENGUIN_HTTP_PROXY = prevProxy;
    lx.stop();
    if (typeof srv.server.closeAllConnections === 'function') srv.server.closeAllConnections();
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
