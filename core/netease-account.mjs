/* NetEase Cloud Music official account service:
 * - Zero-npm weapi (AES-128-CBC + BigInt RSA modPow) and eapi (MD5 + AES-128-ECB) encryption
 * - Local SVG QR login state machine (800/801/802/803)
 * - In-memory cookie/profile session (never written to disk, never logged, never exposed to UI DOM)
 * - Read-only user playlists (up to 1000 tracks per playlist) & daily recommendations with 8-min memory cache
 * - Direct playback URL resolution with trial detection & session expiry detection
 */

import crypto from 'node:crypto';
import { requestTransport } from './net-transport.mjs';
import { renderQrSvg } from './qr.mjs';

const WEAPI_PRESET_KEY = Buffer.from('0CoJUm6Qyw8W8jud', 'utf8');
const WEAPI_IV = Buffer.from('0102030405060708', 'utf8');
const EAPI_KEY = Buffer.from('e82ckenh8dichen8', 'utf8');
const BASE62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const RSA_MODULUS = BigInt(
  '0x' +
  '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7' +
  'b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280' +
  '104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932' +
  '575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b' +
  '3ece0462db0a22b8e7'
);
const RSA_EXP = 0x10001n;

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const EAPI_OS = 'pc';
const EAPI_APPVER = '3.0.18.203152';
const EAPI_CHANNEL = 'netease';
const QR_TTL_MS = 5 * 60 * 1000;
const CACHE_TTL_MS = 8 * 60 * 1000;
const MAX_PLAYLIST_CACHE = 24;
const MAX_PLAYLIST_TRACKS = 1000;
const SONG_DETAIL_BATCH_SIZE = 200;
const ALLOWED_LEVELS = new Set(['standard', 'exhigh', 'lossless', 'hires']);

function makeDeviceId() {
  return crypto.randomBytes(26).toString('hex');
}

function buildEapiHeader(deviceId) {
  return JSON.stringify({
    os: EAPI_OS,
    appver: EAPI_APPVER,
    channel: EAPI_CHANNEL,
    deviceId: deviceId || makeDeviceId(),
  });
}

function modPow(base, exp, mod) {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function aesEncrypt(plainBuf, mode, key, iv) {
  const cipher = crypto.createCipheriv(mode, key, iv);
  return Buffer.concat([cipher.update(plainBuf), cipher.final()]);
}

function randomSecretKey() {
  const bytes = crypto.randomBytes(16);
  let out = '';
  for (let i = 0; i < 16; i++) {
    out += BASE62[bytes[i] % BASE62.length];
  }
  return out;
}

export function weapiEncrypt(dataObj) {
  const text = JSON.stringify(dataObj || {});
  const secretKey = randomSecretKey();
  const first = aesEncrypt(Buffer.from(text, 'utf8'), 'aes-128-cbc', WEAPI_PRESET_KEY, WEAPI_IV).toString('base64');
  const params = aesEncrypt(Buffer.from(first, 'utf8'), 'aes-128-cbc', Buffer.from(secretKey, 'utf8'), WEAPI_IV).toString('base64');

  const reversed = Buffer.from(secretKey.split('').reverse().join(''), 'utf8');
  const msgInt = BigInt('0x' + reversed.toString('hex'));
  const encInt = modPow(msgInt, RSA_EXP, RSA_MODULUS);
  const encSecKey = encInt.toString(16).padStart(256, '0');
  return { params, encSecKey };
}

export function eapiEncrypt(apiPath, dataObj) {
  const text = JSON.stringify(dataObj || {});
  const message = 'nobody' + apiPath + 'use' + text + 'md5forencrypt';
  const digest = crypto.createHash('md5').update(message, 'utf8').digest('hex');
  const data = apiPath + '-36cd479b6b5-' + text + '-36cd479b6b5-' + digest;
  const encrypted = aesEncrypt(Buffer.from(data, 'utf8'), 'aes-128-ecb', EAPI_KEY, null);
  return { params: encrypted.toString('hex').toUpperCase() };
}

function parseCookiePairs(rawCookie) {
  const map = new Map();
  const list = Array.isArray(rawCookie) ? rawCookie : [rawCookie];
  for (const item of list) {
    if (!item || typeof item !== 'string') continue;
    // Handle both Set-Cookie header ("MUSIC_U=abc; Path=/; ...") and Cookie header ("a=1; b=2")
    const segments = item.split(/;\s*/);
    for (const seg of segments) {
      const idx = seg.indexOf('=');
      if (idx <= 0) continue;
      const name = seg.slice(0, idx).trim();
      const low = name.toLowerCase();
      if (
        low === 'path' || low === 'domain' || low === 'expires' ||
        low === 'max-age' || low === 'samesite' || low === 'priority' ||
        low === 'httponly' || low === 'secure' || low === 'version'
      ) {
        continue;
      }
      const val = seg.slice(idx + 1).trim();
      if (name && val) map.set(name, val);
    }
  }
  return map;
}

export function normalizeCookie(rawCookie) {
  const raw = String(rawCookie || '').trim();
  if (!raw) return { cookie: '', csrf: '' };

  if (!raw.includes('=')) {
    return { cookie: 'MUSIC_U=' + raw, csrf: '' };
  }
  const map = parseCookiePairs(raw);
  const musicU = map.get('MUSIC_U') || '';
  const csrf = map.get('__csrf') || '';
  if (!musicU) {
    // Allow full cookie string if caller supplied another valid session shape, or reject?
    // Keep minimal sanitized k=v pairs excluding empty values.
    const pairs = [];
    for (const [k, v] of map.entries()) pairs.push(k + '=' + v);
    return { cookie: pairs.join('; '), csrf };
  }
  const parts = ['MUSIC_U=' + musicU];
  if (csrf) parts.push('__csrf=' + csrf);
  const os = map.get('os');
  if (os) parts.push('os=' + os);
  const nmtid = map.get('NMTID');
  if (nmtid) parts.push('NMTID=' + nmtid);
  return { cookie: parts.join('; '), csrf };
}

function withClientCookie(cookieStr) {
  const map = parseCookiePairs(cookieStr || '');
  if (!map.has('os')) map.set('os', EAPI_OS);
  if (!map.has('appver')) map.set('appver', EAPI_APPVER);
  const parts = [];
  for (const [k, v] of map.entries()) parts.push(k + '=' + v);
  return parts.join('; ');
}

function absorbCookieJar(jar, rawCookie) {
  if (!rawCookie) return;
  const parsed = parseCookiePairs(rawCookie);
  for (const [k, v] of parsed.entries()) jar.set(k, v);
}

function cookieJarToString(jar) {
  const parts = [];
  for (const [k, v] of jar.entries()) parts.push(k + '=' + v);
  return parts.join('; ');
}

async function defaultTransport(urlStr, options = {}, lookup) {
  const resp = await requestTransport(urlStr, {
    method: options.method || 'POST',
    headers: Object.assign({
      'user-agent': DEFAULT_UA,
    }, options.headers || {}),
    body: options.body === undefined ? null : options.body,
    timeoutMs: options.timeout || 6000,
    lookup,
    signal: options.signal || null,
    followRedirect: options.followRedirect !== false,
    binary: !!options.binary,
    decompress: true,
    maxBytes: 16 * 1024 * 1024,
  });
  return {
    statusCode: resp.statusCode,
    headers: resp.headers || {},
    body: resp.body,
  };
}

function normalizeTrack(song) {
  if (!song || !song.id) return null;
  const artists = Array.isArray(song.ar) ? song.ar : (Array.isArray(song.artists) ? song.artists : []);
  const singer = artists.map((a) => (a && a.name ? String(a.name).trim() : '')).filter(Boolean).join(' / ');
  const al = song.al || song.album || {};
  const id = String(song.id);
  return {
    source: 'wy',
    id,
    songmid: id,
    hash: id,
    name: String(song.name || id),
    singer,
    album: String(al.name || ''),
    durationMs: Number(song.dt || song.duration || 0) || 0,
    picUrl: al.picUrl ? String(al.picUrl) : '',
  };
}

function normalizeProfile(raw) {
  if (!raw) return null;
  const profile = raw.profile || raw;
  const uid = String(profile.userId || profile.uid || '');
  if (!uid) return null;
  const vipType = Number(profile.vipType || 0) || 0;
  let vipLabel = '普通';
  if (vipType === 11) vipLabel = '黑胶VIP';
  else if (vipType > 0) vipLabel = 'VIP';
  return {
    uid,
    nickname: String(profile.nickname || uid),
    avatarUrl: String(profile.avatarUrl || ''),
    vipType,
    vipLabel,
  };
}

export function createNeteaseAccount({ lookup, log = () => {}, transport } = {}) {
  const sendHttp = transport || ((urlStr, opts) => defaultTransport(urlStr, opts, lookup));

  const instanceDeviceId = makeDeviceId();
  const pendingQrs = new Map(); // key -> { cookieJar, deviceId, apiMode, type, createdAt, nickname, avatarUrl, inFlight, settledResult }

  const session = {
    cookie: '',
    csrf: '',
    profile: null,
    verifiedAt: 0,
  };

  let playlistsCache = null; // { at, playlists }
  let dailyCache = null; // { at, tracks }
  const playlistTracksCache = new Map(); // id -> { at, playlist, tracks }

  function prunePendingQrs() {
    const now = Date.now();
    for (const [k, v] of pendingQrs.entries()) {
      if (!v || now - v.createdAt > QR_TTL_MS) pendingQrs.delete(k);
    }
    while (pendingQrs.size >= 20) {
      pendingQrs.delete(pendingQrs.keys().next().value);
    }
  }

  function clearCache() {
    playlistsCache = null;
    dailyCache = null;
    playlistTracksCache.clear();
  }

  function publicProfile() {
    return session.profile ? { ...session.profile } : null;
  }

  function getPublicStatus() {
    return {
      loggedIn: !!session.cookie,
      verified: session.verifiedAt > 0,
      verifiedAt: session.verifiedAt,
      profile: publicProfile(),
    };
  }

  function setSession({ cookie, profile } = {}) {
    const norm = normalizeCookie(cookie);
    session.cookie = norm.cookie;
    session.csrf = norm.csrf;
    session.profile = profile ? normalizeProfile(profile) : null;
    session.verifiedAt = profile ? Date.now() : 0;
    clearCache();
    return { ok: true, hasCookie: !!session.cookie, profile: publicProfile() };
  }

  function clearSession() {
    session.cookie = '';
    session.csrf = '';
    session.profile = null;
    session.verifiedAt = 0;
    clearCache();
    return { ok: true };
  }

  async function postWeapi(urlStr, dataObj, overrideCookie, { signal = null, timeout = 6000 } = {}) {
    const useCookie = overrideCookie !== undefined ? overrideCookie : session.cookie;
    const norm = overrideCookie !== undefined ? normalizeCookie(overrideCookie) : session;
    const payload = Object.assign({}, dataObj || {});
    if (norm.csrf && payload.csrf_token === undefined) payload.csrf_token = norm.csrf;

    const form = new URLSearchParams(weapiEncrypt(payload)).toString();
    const fullUrl = norm.csrf
      ? (urlStr + (urlStr.includes('?') ? '&' : '?') + 'csrf_token=' + encodeURIComponent(norm.csrf))
      : urlStr;

    const headers = {
      'content-type': 'application/x-www-form-urlencoded',
      'referer': 'https://music.163.com/',
      'origin': 'https://music.163.com',
      'cookie': withClientCookie(useCookie),
    };

    const reqOpts = { method: 'POST', headers, body: form, timeout };
    if (signal) reqOpts.signal = signal;
    const resp = await sendHttp(fullUrl, reqOpts);
    let json = null;
    try {
      json = JSON.parse(resp.body || '{}');
    } catch {
      throw new Error('网易云接口返回非 JSON（HTTP ' + resp.statusCode + '）');
    }
    return { statusCode: resp.statusCode, headers: resp.headers || {}, json };
  }

  async function postEapi(urlStr, apiPath, dataObj, overrideCookie, { signal = null, timeout = 6000 } = {}) {
    const useCookie = overrideCookie !== undefined ? overrideCookie : session.cookie;
    const form = new URLSearchParams(eapiEncrypt(apiPath, dataObj)).toString();
    const headers = {
      'content-type': 'application/x-www-form-urlencoded',
      'referer': 'https://music.163.com/',
      'cookie': withClientCookie(useCookie),
    };

    const reqOpts = { method: 'POST', headers, body: form, timeout };
    if (signal) reqOpts.signal = signal;
    const resp = await sendHttp(urlStr, reqOpts);
    let json = null;
    try {
      json = JSON.parse(resp.body || '{}');
    } catch {
      throw new Error('网易云 eapi 返回非 JSON（HTTP ' + resp.statusCode + '）');
    }
    return { statusCode: resp.statusCode, headers: resp.headers || {}, json };
  }

  function isExpiredCode(json) {
    return !json || json.code === 301 || json.code === -460 || (json.code === 200 && json.account === null && json.profile === null);
  }

  async function createQr() {
    prunePendingQrs();
    const deviceId = makeDeviceId();
    const cookieJar = new Map();
    let apiMode = 'eapi';
    let qrType = 3;
    let resp = null;

    try {
      resp = await postEapi(
        'https://interface3.music.163.com/eapi/login/qrcode/unikey',
        '/api/login/qrcode/unikey',
        { type: 3, header: buildEapiHeader(deviceId) },
        ''
      );
    } catch (err) {
      log('wy: eapi unikey failed, fallback to weapi (' + ((err && err.message) || err) + ')');
      resp = null;
    }

    if (!resp || !resp.json || resp.json.code !== 200 || !resp.json.unikey) {
      apiMode = 'weapi';
      qrType = 1;
      resp = await postWeapi('https://music.163.com/weapi/login/qrcode/unikey', { type: 1 }, '');
    }

    const { headers, json } = resp || {};
    if (!json || json.code !== 200 || !json.unikey) {
      return { ok: false, error: (json && json.message) || '获取二维码 key 失败' };
    }
    absorbCookieJar(cookieJar, headers && (headers['set-cookie'] || headers['Set-Cookie']));

    const key = String(json.unikey);
    pendingQrs.set(key, {
      cookieJar,
      deviceId,
      apiMode,
      type: qrType,
      createdAt: Date.now(),
      nickname: '',
      avatarUrl: '',
      inFlight: null,
      settledResult: null,
    });
    const qrUrl = 'https://music.163.com/login?codekey=' + encodeURIComponent(key);
    const svg = renderQrSvg(qrUrl, { quiet: 4 });
    return { ok: true, key, qrUrl, svg };
  }

  async function verifyAccount(overrideCookie, { clearOnFail = true } = {}) {
    const useCookie = overrideCookie !== undefined ? overrideCookie : session.cookie;
    if (!useCookie) {
      return { ok: false, expired: false, error: '尚未登录网易云账号' };
    }
    let json = null;
    try {
      const eapiResp = await postEapi(
        'https://interface3.music.163.com/eapi/nuser/account/get',
        '/api/nuser/account/get',
        { header: buildEapiHeader(instanceDeviceId) },
        useCookie
      );
      json = eapiResp && eapiResp.json;
    } catch (err) {
      log('wy: eapi account/get fallback to weapi (' + ((err && err.message) || err) + ')');
    }

    if (!json || (json.code !== 301 && (json.code !== 200 || !json.profile))) {
      const weapiResp = await postWeapi('https://music.163.com/weapi/nuser/account/get', {}, useCookie);
      json = weapiResp && weapiResp.json;
    }

    if (isExpiredCode(json)) {
      if (clearOnFail && overrideCookie === undefined) clearSession();
      return { ok: false, expired: true, error: '网易云登录已过期，请重新扫码' };
    }
    if (json.code !== 200 || !json.profile) {
      return { ok: false, expired: false, error: json.message || ('账号校验失败（code=' + json.code + '）') };
    }
    const profile = normalizeProfile(json.profile);
    if (!profile) {
      return { ok: false, expired: true, error: '未能读取到账号信息，请重新扫码' };
    }
    if (overrideCookie === undefined || overrideCookie === session.cookie) {
      session.profile = profile;
      session.verifiedAt = Date.now();
    }
    return { ok: true, profile };
  }

  async function checkQr(key) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return { ok: false, error: '缺少二维码 key' };
    prunePendingQrs();

    const pending = pendingQrs.get(cleanKey);
    if (pending && pending.settledResult) return pending.settledResult;
    if (pending && pending.inFlight) return pending.inFlight;

    const runCheck = async () => {
      const jar = (pending && pending.cookieJar) || new Map();
      const deviceId = (pending && pending.deviceId) || instanceDeviceId;
      const mode = (pending && pending.apiMode) || 'weapi';
      const qrType = (pending && pending.type) || 1;
      const reqCookie = cookieJarToString(jar);

      let resp;
      if (mode === 'eapi') {
        try {
          resp = await postEapi(
            'https://interface3.music.163.com/eapi/login/qrcode/client/login',
            '/api/login/qrcode/client/login',
            { key: cleanKey, type: qrType, header: buildEapiHeader(deviceId) },
            reqCookie
          );
        } catch (err) {
          log('wy: eapi checkQr fallback to weapi (' + ((err && err.message) || err) + ')');
          resp = await postWeapi('https://music.163.com/weapi/login/qrcode/client/login', {
            type: 1,
            key: cleanKey,
          }, reqCookie);
        }
      } else {
        resp = await postWeapi('https://music.163.com/weapi/login/qrcode/client/login', {
          type: qrType,
          key: cleanKey,
        }, reqCookie);
      }

      const { headers, json } = resp;
      absorbCookieJar(jar, headers && (headers['set-cookie'] || headers['Set-Cookie']));
      const code = Number(json && json.code);
      if (code === 800) {
        const res = { ok: true, code: 800, status: 'expired', message: '二维码已过期，请刷新' };
        if (pending) pending.settledResult = res;
        return res;
      }
      if (code === 801) return { ok: true, code: 801, status: 'waiting', message: '等待扫码' };
      if (code === 802) {
        const nickname = String((json && json.nickname) || '');
        const avatarUrl = String((json && json.avatarUrl) || '');
        if (pending) {
          if (nickname) pending.nickname = nickname;
          if (avatarUrl) pending.avatarUrl = avatarUrl;
        }
        return {
          ok: true,
          code: 802,
          status: 'confirming',
          nickname,
          avatarUrl,
          message: '已扫码，请在手机端确认登录',
        };
      }
      if (code === 803) {
        const mergedJar = new Map(jar);
        absorbCookieJar(mergedJar, headers && (headers['set-cookie'] || headers['Set-Cookie']));
        if (json && typeof json.cookie === 'string' && json.cookie.trim()) {
          absorbCookieJar(mergedJar, json.cookie);
        }
        const musicU = mergedJar.get('MUSIC_U') || '';
        if (!musicU) {
          log('wy: qr 803 missing MUSIC_U, received cookie keys=[' + Array.from(mergedJar.keys()).join(',') + ']');
          const fail = { ok: false, code: 803, error: '扫码已确认但未收到有效登录凭证' };
          if (pending) pending.settledResult = fail;
          return fail;
        }
        const parts = ['MUSIC_U=' + musicU];
        if (mergedJar.get('__csrf')) parts.push('__csrf=' + mergedJar.get('__csrf'));
        if (mergedJar.get('NMTID')) parts.push('NMTID=' + mergedJar.get('NMTID'));
        const cookie = parts.join('; ');

        const fallbackProfile = pending && pending.nickname
          ? { uid: '', nickname: pending.nickname, avatarUrl: pending.avatarUrl || '', vipType: 0, vipLabel: '普通' }
          : null;
        setSession({ cookie });
        let verified = { ok: false };
        try {
          verified = await verifyAccount(session.cookie, { clearOnFail: false });
        } catch (err) {
          log('wy: qr 803 verifyAccount error (' + ((err && err.message) || err) + ')');
        }
        const result = {
          ok: true,
          code: 803,
          status: 'authorized',
          cookie: session.cookie,
          profile: (verified && verified.ok && verified.profile) || fallbackProfile,
        };
        if (pending) pending.settledResult = result;
        return result;
      }
      return { ok: false, code: code || 0, error: (json && json.message) || ('扫码状态异常（' + code + '）') };
    };

    if (!pending) return runCheck();
    pending.inFlight = runCheck().finally(() => {
      pending.inFlight = null;
    });
    return pending.inFlight;
  }

  async function ensureLoggedInUid() {
    if (!session.cookie) return { ok: false, expired: false, error: '尚未登录网易云账号' };
    if (session.profile && session.profile.uid) return { ok: true, uid: session.profile.uid };
    const verified = await verifyAccount();
    if (!verified.ok) return verified;
    return { ok: true, uid: verified.profile.uid };
  }

  async function getUserPlaylists({ refresh = false } = {}) {
    const auth = await ensureLoggedInUid();
    if (!auth.ok) return auth;

    const now = Date.now();
    if (!refresh && playlistsCache && now - playlistsCache.at < CACHE_TTL_MS) {
      return { ok: true, cached: true, playlists: playlistsCache.playlists };
    }

    const { json } = await postWeapi('https://music.163.com/weapi/user/playlist', {
      uid: auth.uid,
      limit: 100,
      offset: 0,
      includeVideo: true,
    });
    if (json && json.code === 301) {
      clearSession();
      return { ok: false, expired: true, error: '网易云登录已过期，请重新扫码' };
    }
    if (!json || json.code !== 200 || !Array.isArray(json.playlist)) {
      return { ok: false, error: (json && json.message) || '获取用户歌单失败' };
    }

    const playlists = json.playlist.map((pl) => ({
      id: String(pl.id),
      name: String(pl.name || ''),
      trackCount: Number(pl.trackCount || 0) || 0,
      coverUrl: String(pl.coverImgUrl || ''),
      isLiked: Number(pl.specialType) === 5,
      creator: pl.creator ? String(pl.creator.nickname || '') : '',
    }));
    playlists.sort((a, b) => (a.isLiked === b.isLiked ? 0 : (a.isLiked ? -1 : 1)));

    playlistsCache = { at: now, playlists };
    return { ok: true, cached: false, playlists };
  }

  async function getPlaylistTracks(playlistId, { limit = MAX_PLAYLIST_TRACKS, refresh = false } = {}) {
    const id = String(playlistId || '').trim();
    if (!id) return { ok: false, error: '缺少歌单 id' };
    if (!session.cookie) return { ok: false, error: '尚未登录网易云账号' };

    const cap = Math.max(1, Math.min(MAX_PLAYLIST_TRACKS, Number(limit) || MAX_PLAYLIST_TRACKS));
    const cacheKey = id + ':' + cap;
    const now = Date.now();
    const cached = playlistTracksCache.get(cacheKey);
    if (!refresh && cached && now - cached.at < CACHE_TTL_MS) {
      return { ok: true, cached: true, playlist: cached.playlist, tracks: cached.tracks };
    }

    const { json } = await postWeapi('https://music.163.com/weapi/v6/playlist/detail', {
      id,
      n: cap,
      s: 0,
    });
    if (json && json.code === 301) {
      clearSession();
      return { ok: false, expired: true, error: '网易云登录已过期，请重新扫码' };
    }
    if (!json || json.code !== 200 || !json.playlist) {
      return { ok: false, error: (json && json.message) || '读取歌单详情失败' };
    }

    const pl = json.playlist;
    const rawTracks = Array.isArray(pl.tracks) ? pl.tracks : [];
    const trackIds = Array.isArray(pl.trackIds) ? pl.trackIds.slice(0, cap) : [];

    const byId = new Map();
    for (const s of rawTracks) {
      const t = normalizeTrack(s);
      if (t) byId.set(t.id, t);
    }

    const targetIds = trackIds.length
      ? trackIds.map((entry) => String((entry && entry.id) || entry || '')).filter(Boolean).slice(0, cap)
      : Array.from(byId.keys()).slice(0, cap);

    const missingIds = targetIds.filter((tid) => !byId.has(tid));
    for (let i = 0; i < missingIds.length; i += SONG_DETAIL_BATCH_SIZE) {
      const chunk = missingIds.slice(i, i + SONG_DETAIL_BATCH_SIZE);
      try {
        const detailResp = await postWeapi('https://music.163.com/weapi/v3/song/detail', {
          c: JSON.stringify(chunk.map((tid) => ({ id: Number(tid) || tid }))),
        });
        if (detailResp && detailResp.json && detailResp.json.code === 301) {
          clearSession();
          return { ok: false, expired: true, error: '网易云登录已过期，请重新扫码' };
        }
        const songs = detailResp && detailResp.json && Array.isArray(detailResp.json.songs) ? detailResp.json.songs : [];
        for (const s of songs) {
          const t = normalizeTrack(s);
          if (t) byId.set(t.id, t);
        }
      } catch (err) {
        log('wy: song detail backfill failed at offset ' + i + ': ' + ((err && err.message) || err));
        break;
      }
    }

    const tracks = [];
    for (const tid of targetIds) {
      const t = byId.get(tid);
      if (t) tracks.push(t);
      if (tracks.length >= cap) break;
    }

    const totalCount = Number(pl.trackCount || (Array.isArray(pl.trackIds) ? pl.trackIds.length : tracks.length)) || tracks.length;
    const playlist = {
      id: String(pl.id || id),
      name: String(pl.name || ''),
      totalCount,
      fetchedCount: tracks.length,
      truncated: totalCount > tracks.length,
    };

    if (playlistTracksCache.size >= MAX_PLAYLIST_CACHE) {
      const oldestKey = playlistTracksCache.keys().next().value;
      playlistTracksCache.delete(oldestKey);
    }
    playlistTracksCache.set(cacheKey, { at: now, playlist, tracks });

    return { ok: true, cached: false, playlist, tracks };
  }

  async function getDailyRecommend({ refresh = false } = {}) {
    if (!session.cookie) return { ok: false, error: '尚未登录网易云账号' };

    const now = Date.now();
    if (!refresh && dailyCache && now - dailyCache.at < CACHE_TTL_MS) {
      return { ok: true, cached: true, tracks: dailyCache.tracks };
    }

    const { json } = await postWeapi('https://music.163.com/weapi/v3/discovery/recommend/songs', {});
    if (json && json.code === 301) {
      clearSession();
      return { ok: false, expired: true, error: '网易云登录已过期，请重新扫码' };
    }
    if (!json || json.code !== 200) {
      return { ok: false, error: (json && json.message) || '获取每日推荐失败' };
    }

    const rawList = (json.data && Array.isArray(json.data.dailySongs) && json.data.dailySongs)
      || (Array.isArray(json.recommend) && json.recommend)
      || [];
    const tracks = rawList.map(normalizeTrack).filter(Boolean);
    dailyCache = { at: now, tracks };
    return { ok: true, cached: false, tracks };
  }

  async function getSongUrl(songId, level = 'exhigh', { signal = null } = {}) {
    if (signal && signal.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      throw err;
    }
    const id = String(songId || '').trim();
    if (!id) return { ok: false, error: '缺少歌曲 id' };
    if (!session.cookie) return { ok: false, error: '尚未登录网易云账号' };

    const useLevel = ALLOWED_LEVELS.has(level) ? level : 'exhigh';
    let json = null;
    try {
      const eapiResp = await postEapi(
        'https://interface3.music.163.com/eapi/song/enhance/player/url/v1',
        '/api/song/enhance/player/url/v1',
        {
          ids: '[' + id + ']',
          level: useLevel,
          encodeType: 'flac',
          header: JSON.stringify({ os: 'pc', appver: '2.10.13' }),
        },
        undefined,
        { signal }
      );
      json = eapiResp.json;
    } catch (err) {
      if ((signal && signal.aborted) || (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))) {
        throw err;
      }
      log('wy: eapi url fallback to weapi (' + ((err && err.message) || err) + ')');
    }

    if (signal && signal.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      throw err;
    }

    if (!json || (json.code !== 200 && json.code !== 301) || !Array.isArray(json.data) || !json.data.length) {
      try {
        const weapiResp = await postWeapi('https://music.163.com/weapi/song/enhance/player/url/v1', {
          ids: [Number(id) || id],
          level: useLevel,
          encodeType: 'flac',
        }, undefined, { signal });
        json = weapiResp.json;
      } catch (err) {
        if ((signal && signal.aborted) || (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))) {
          throw err;
        }
        return { ok: false, error: '网易云直链请求失败：' + ((err && err.message) || err) };
      }
    }

    if (json && json.code === 301) {
      clearSession();
      return { ok: false, expired: true, error: '网易云登录已过期，请重新扫码' };
    }
    if (!json || json.code !== 200 || !Array.isArray(json.data) || !json.data[0]) {
      return { ok: false, noRights: true, error: (json && json.message) || '账号未返回播放地址' };
    }

    const item = json.data[0];
    if (!item.url) {
      return { ok: false, noRights: true, error: '当前账号无该曲目完整播放权限' };
    }

    const trial = !!(item.freeTrialInfo && Number(item.freeTrialInfo.end) > Number(item.freeTrialInfo.start));
    return {
      ok: true,
      url: String(item.url),
      level: String(item.level || useLevel),
      br: Number(item.br || 0) || 0,
      type: String(item.type || ''),
      size: Number(item.size || 0) || 0,
      isTrial: trial,
      freeTrialInfo: item.freeTrialInfo || null,
    };
  }

  return {
    setSession,
    clearSession,
    getPublicStatus,
    createQr,
    checkQr,
    verifyAccount,
    getUserPlaylists,
    getPlaylistTracks,
    getDailyRecommend,
    getSongUrl,
  };
}
