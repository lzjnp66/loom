/* QQ Music official account service:
 * - Zero-npm QQ (ptqrshow/ptqrlogin + OAuth2) & WeChat QR login channels
 * - Cookie & credential normalization (uin / qm_keyst / qqmusic_key / musicid / musickey)
 * - In-memory cookie/profile session (never written to disk, never logged, never exposed to UI DOM)
 * - Read-only user playlists ("我喜欢" pinned first + created + collected, max 1000 tracks per playlist)
 *   & daily recommendations with 8-min memory cache
 * - Direct playback URL resolution via musicu.fcg CgiGetVkey with quality fallback & 30s trial detection
 */

import crypto from 'node:crypto';
import { requestTransport } from './net-transport.mjs';
import { renderQrSvg } from './qr.mjs';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const CACHE_TTL_MS = 8 * 60 * 1000;
const MEDIA_MID_TTL_MS = 30 * 60 * 1000;
const MAX_MEDIA_MID_CACHE = 500;
const QR_TTL_MS = 5 * 60 * 1000;
const MAX_PLAYLIST_CACHE = 24;
const MAX_PLAYLIST_TRACKS = 1000;
const MAX_PLAYLIST_PAGES = 10;
const ALLOWED_LEVELS = new Set(['standard', 'exhigh', 'lossless', 'hires']);

const QQ_APPID = '716027609';
const QQ_DAID = '383';
const QQ_CLIENT_ID = '100497308';
const WX_APPID = 'wx48db31d50e334801';
const WX_REDIRECT_URI = 'https://y.qq.com/portal/wx_redirect.html?login_type=2&surl=https://y.qq.com/';
const QQ_REDIRECT_URI = 'https://y.qq.com/portal/wx_redirect.html?login_type=1&surl=https://y.qq.com/';

const QUALITY_PROFILES = {
  hires: [
    { prefix: 'RS01', ext: '.flac', level: 'hires' },
    { prefix: 'F000', ext: '.flac', level: 'lossless' },
    { prefix: 'M800', ext: '.mp3', level: 'exhigh' },
    { prefix: 'M500', ext: '.mp3', level: 'standard' },
    { prefix: 'C400', ext: '.m4a', level: 'standard' },
  ],
  lossless: [
    { prefix: 'F000', ext: '.flac', level: 'lossless' },
    { prefix: 'M800', ext: '.mp3', level: 'exhigh' },
    { prefix: 'M500', ext: '.mp3', level: 'standard' },
    { prefix: 'C400', ext: '.m4a', level: 'standard' },
  ],
  exhigh: [
    { prefix: 'M800', ext: '.mp3', level: 'exhigh' },
    { prefix: 'M500', ext: '.mp3', level: 'standard' },
    { prefix: 'C400', ext: '.m4a', level: 'standard' },
  ],
  standard: [
    { prefix: 'M500', ext: '.mp3', level: 'standard' },
    { prefix: 'C400', ext: '.m4a', level: 'standard' },
  ],
};

export function hash33(str) {
  const s = String(str || '');
  let e = 0;
  for (let i = 0; i < s.length; i++) {
    e += (e << 5) + s.charCodeAt(i);
  }
  return 2147483647 & e;
}

export function calcGtk(str) {
  const s = String(str || '');
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h += (h << 5) + s.charCodeAt(i);
  }
  return h & 0x7fffffff;
}

function parseCookiePairs(rawCookie) {
  const map = new Map();
  const list = Array.isArray(rawCookie) ? rawCookie : [rawCookie];
  for (const item of list) {
    if (!item || typeof item !== 'string') continue;
    const segments = item.split(/;\s*/);
    for (const seg of segments) {
      const idx = seg.indexOf('=');
      if (idx <= 0) continue;
      const name = seg.slice(0, idx).trim();
      const low = name.toLowerCase();
      if (
        low === 'path' || low === 'domain' || low === 'expires' ||
        low === 'max-age' || low === 'samesite' || low === 'priority' ||
        low === 'httponly' || low === 'secure'
      ) {
        continue;
      }
      const val = seg.slice(idx + 1).trim();
      if (name && val) map.set(name, val);
    }
  }
  return map;
}

function cleanUin(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = /^o0*(\d+)$/i.exec(s);
  return m ? m[1] : s;
}

export function normalizeQqCookie(rawCookie) {
  if (!rawCookie) return { cookie: '', uin: '', qmKeyst: '', loginType: 'qq', gtk: 5381, euin: '' };

  let map;
  if (typeof rawCookie === 'string' && rawCookie.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(rawCookie);
      map = new Map();
      for (const [k, v] of Object.entries(obj || {})) {
        if (v !== undefined && v !== null && String(v).trim()) map.set(k, String(v).trim());
      }
    } catch {
      map = parseCookiePairs(rawCookie);
    }
  } else if (typeof rawCookie === 'object' && !Array.isArray(rawCookie)) {
    map = new Map();
    for (const [k, v] of Object.entries(rawCookie)) {
      if (v !== undefined && v !== null && String(v).trim()) map.set(k, String(v).trim());
    }
  } else {
    map = parseCookiePairs(rawCookie);
  }

  const uin = cleanUin(map.get('uin') || map.get('wxuin') || map.get('musicid') || map.get('p_uin') || '0');
  const qmKeyst = map.get('qm_keyst') || map.get('qqmusic_key') || map.get('musickey') || map.get('wxkey') || '';
  const euin = map.get('euin') || '';
  const loginType = (
    (qmKeyst && qmKeyst.startsWith('W_X_')) ||
    map.has('wxuin') ||
    map.get('tmeLoginType') === '1'
  ) ? 'wx' : 'qq';

  const gtk = calcGtk(qmKeyst || map.get('p_skey') || map.get('skey') || '');

  if (!qmKeyst || (!uin || uin === '0')) {
    const fallbackPairs = [];
    for (const [k, v] of map.entries()) fallbackPairs.push(k + '=' + v);
    return {
      cookie: fallbackPairs.join('; '),
      uin: uin === '0' ? '' : uin,
      qmKeyst,
      loginType,
      gtk,
      euin,
    };
  }

  const parts = ['uin=' + uin, 'qm_keyst=' + qmKeyst, 'qqmusic_key=' + qmKeyst];
  if (loginType === 'wx') parts.push('wxuin=' + uin);
  if (euin) parts.push('euin=' + euin);
  return { cookie: parts.join('; '), uin, qmKeyst, loginType, gtk, euin };
}

async function defaultTransport(urlStr, options = {}, lookup) {
  const resp = await requestTransport(urlStr, {
    method: options.method || 'GET',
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
  if (!song) return null;
  const mid = String(song.songmid || song.mid || '').trim();
  const id = mid || String(song.songid || song.id || '').trim();
  if (!id) return null;
  const mediaMid = String(
    song.strMediaMid ||
    (song.file && (song.file.media_mid || song.file.strMediaMid)) ||
    mid ||
    id
  ).trim();
  const singers = Array.isArray(song.singer) ? song.singer : [];
  const singer = singers.map((a) => (a && a.name ? String(a.name).trim() : '')).filter(Boolean).join(' / ');
  const albumName = String(song.albumname || (song.album && song.album.name) || '');
  const albummid = String(song.albummid || (song.album && song.album.mid) || '');
  const picUrl = albummid
    ? ('https://y.gtimg.cn/music/photo_new/T002R300x300M000' + encodeURIComponent(albummid) + '.jpg')
    : '';
  const interval = Number(song.interval || 0);
  const durationMs = interval > 0 ? interval * 1000 : (Number(song.durationMs || 0) || 0);
  return {
    source: 'tx',
    id,
    songmid: id,
    mediaMid,
    hash: id,
    name: String(song.songname || song.name || song.title || id),
    singer,
    album: albumName,
    durationMs,
    picUrl,
  };
}

function vipLabelFrom(creator) {
  const raw = String((creator && (creator.lvinfo || creator.vipinfo)) || '');
  if (creator && (Number(creator.isSvip) === 1 || Number(creator.svip) === 1 || /超级会员|svip/i.test(raw))) {
    return { vipType: 2, vipLabel: '超级会员' };
  }
  if (creator && (Number(creator.isVip) === 1 || Number(creator.vip) === 1 || Number(creator.vip_type) > 0 || /绿钻/i.test(raw))) {
    if (/豪华/i.test(raw) || Number(creator.vip_type) === 11) return { vipType: 11, vipLabel: '绿钻豪华版' };
    return { vipType: 1, vipLabel: '绿钻VIP' };
  }
  return { vipType: 0, vipLabel: '普通' };
}

function normalizeProfile(raw, fallbackUid = '') {
  if (!raw && !fallbackUid) return null;
  const creator = (raw && (raw.creator || raw.profile)) || raw || {};
  const uid = cleanUin(creator.uin || creator.userid || creator.uid || creator.musicid || fallbackUid);
  if (!uid || uid === '0') return null;
  const vip = creator.vipLabel !== undefined
    ? { vipType: Number(creator.vipType || 0) || 0, vipLabel: String(creator.vipLabel || '普通') }
    : vipLabelFrom(creator);
  return {
    uid,
    nickname: String(creator.nick || creator.nickname || uid),
    avatarUrl: String(creator.headpic || creator.avatarUrl || creator.avatar || ''),
    vipType: vip.vipType,
    vipLabel: vip.vipLabel,
  };
}

function isExpiredCode(code) {
  return code === 1000 || code === 400001 || code === -1000;
}

function parsePtuiCb(bodyText) {
  const m = /ptuiCB\(([\s\S]*?)\)/.exec(String(bodyText || ''));
  if (!m) return null;
  const args = [];
  const regex = /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|([^,\s]+)/g;
  let match;
  while ((match = regex.exec(m[1])) !== null) {
    args.push(match[1] !== undefined ? match[1] : (match[2] !== undefined ? match[2] : match[3]));
  }
  return args;
}

export function createQqAccount({ lookup, log = () => {}, transport } = {}) {
  const sendHttp = transport || ((urlStr, opts) => defaultTransport(urlStr, opts, lookup));

  const session = {
    cookie: '',
    uin: '',
    qmKeyst: '',
    loginType: 'qq',
    gtk: 5381,
    likedDissId: '',
    profile: null,
    verifiedAt: 0,
  };

  const pendingQrs = new Map(); // key -> { type, qrsig?, uuid?, createdAt }
  let playlistsCache = null; // { at, playlists }
  let dailyCache = null; // { at, tracks }
  const playlistTracksCache = new Map(); // id -> { at, playlist, tracks }
  const mediaMidCache = new Map(); // songmid -> { mid, at }

  function clearCache() {
    playlistsCache = null;
    dailyCache = null;
    playlistTracksCache.clear();
  }

  function prunePendingQrs() {
    const now = Date.now();
    for (const [k, v] of pendingQrs.entries()) {
      if (!v || now - v.createdAt > QR_TTL_MS) pendingQrs.delete(k);
    }
    while (pendingQrs.size >= 20) {
      pendingQrs.delete(pendingQrs.keys().next().value);
    }
  }

  function publicProfile() {
    return session.profile ? { ...session.profile } : null;
  }

  function getPublicStatus() {
    return {
      loggedIn: !!(session.cookie && session.qmKeyst),
      verified: session.verifiedAt > 0,
      verifiedAt: session.verifiedAt,
      loginType: session.loginType,
      profile: publicProfile(),
    };
  }

  function setSession({ cookie, profile } = {}) {
    const norm = normalizeQqCookie(cookie);
    session.cookie = norm.cookie;
    session.uin = norm.uin;
    session.qmKeyst = norm.qmKeyst;
    session.loginType = norm.loginType;
    session.gtk = norm.gtk;
    session.likedDissId = '';
    session.profile = profile ? normalizeProfile(profile, norm.uin) : (norm.uin ? normalizeProfile({}, norm.uin) : null);
    session.verifiedAt = profile ? Date.now() : 0;
    clearCache();
    return { ok: true, hasCookie: !!(session.cookie && session.qmKeyst), profile: publicProfile() };
  }

  function clearSession() {
    session.cookie = '';
    session.uin = '';
    session.qmKeyst = '';
    session.loginType = 'qq';
    session.gtk = 5381;
    session.likedDissId = '';
    session.profile = null;
    session.verifiedAt = 0;
    clearCache();
    return { ok: true };
  }

  async function requestJson(urlStr, { method = 'GET', bodyObj = null, headers = {}, overrideCookie, signal = null, timeout = 6000 } = {}) {
    const useCookie = overrideCookie !== undefined ? overrideCookie : session.cookie;
    const reqHeaders = Object.assign({
      referer: 'https://y.qq.com/',
      origin: 'https://y.qq.com',
    }, headers);
    if (useCookie) reqHeaders.cookie = useCookie;

    let body;
    if (bodyObj !== null && method === 'POST') {
      reqHeaders['content-type'] = reqHeaders['content-type'] || 'application/json; charset=utf-8';
      body = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);
    }

    const reqOpts = { method, headers: reqHeaders, body, timeout };
    if (signal) reqOpts.signal = signal;
    const resp = await sendHttp(urlStr, reqOpts);
    let json = null;
    try {
      json = JSON.parse(String(resp.body || '{}'));
    } catch {
      throw new Error('QQ 音乐接口返回非 JSON（HTTP ' + resp.statusCode + '）');
    }
    return { statusCode: resp.statusCode, headers: resp.headers || {}, json };
  }

  async function postMusicu(modulesObj, overrideCookie, { commExtra = null, useFormContentType = false, signal = null, timeout = 6000 } = {}) {
    const norm = overrideCookie !== undefined ? normalizeQqCookie(overrideCookie) : session;
    const isAuthed = !!(norm.uin && norm.qmKeyst);
    const baseComm = {
      uin: norm.uin || '0',
      format: 'json',
      inCharset: 'utf-8',
      outCharset: 'utf-8',
      notice: 0,
      platform: 'yqq.json',
      needNewCode: 1,
      g_tk: norm.gtk || 5381,
      ct: 24,
      cv: 0,
    };
    if (isAuthed) {
      baseComm.qq = norm.uin;
      baseComm.authst = norm.qmKeyst;
      baseComm.tmeAppID = 'qqmusic';
      baseComm.tmeLoginType = norm.loginType === 'wx' ? 1 : 2;
    }
    const comm = Object.assign(baseComm, commExtra || {});
    if (norm.loginType === 'wx' && comm.tmeLoginType === undefined) {
      comm.tmeLoginType = 1;
    }
    const payload = Object.assign({ comm }, modulesObj || {});
    const headers = useFormContentType ? { 'content-type': 'application/x-www-form-urlencoded' } : {};
    return requestJson('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      bodyObj: payload,
      headers,
      overrideCookie,
      signal,
      timeout,
    });
  }

  async function createQr({ type = 'qq' } = {}) {
    prunePendingQrs();
    const loginType = String(type || 'qq').toLowerCase() === 'wx' ? 'wx' : 'qq';

    if (loginType === 'wx') {
      const qrConnectUrl = 'https://open.weixin.qq.com/connect/qrconnect?appid=' + WX_APPID
        + '&redirect_uri=' + encodeURIComponent(WX_REDIRECT_URI)
        + '&response_type=code&scope=snsapi_login&state=STATE#wechat_redirect';
      const pageResp = await sendHttp(qrConnectUrl, {
        method: 'GET',
        headers: { referer: 'https://y.qq.com/' },
        timeout: 15000,
      });
      const match = /\/connect\/qrcode\/([A-Za-z0-9_-]+)/.exec(String(pageResp.body || ''));
      if (!match) return { ok: false, error: '获取微信登录二维码参数失败' };
      const uuid = match[1];
      let imageDataUrl = '';
      try {
        const imgResp = await sendHttp('https://open.weixin.qq.com/connect/qrcode/' + uuid, {
          method: 'GET',
          headers: { referer: 'https://open.weixin.qq.com/' },
          binary: true,
          timeout: 15000,
        });
        if (imgResp.statusCode === 200 && Buffer.isBuffer(imgResp.body) && imgResp.body.length > 64) {
          imageDataUrl = 'data:image/png;base64,' + imgResp.body.toString('base64');
        }
      } catch {
        // fallback to local SVG
      }
      const svg = renderQrSvg('https://open.weixin.qq.com/connect/confirm?uuid=' + uuid, {
        quiet: 4,
        label: '微信登录 QQ 音乐二维码',
      });
      const key = crypto.randomBytes(12).toString('hex');
      pendingQrs.set(key, { type: 'wx', uuid, createdAt: Date.now() });
      return {
        ok: true,
        key,
        loginType: 'wx',
        ...(imageDataUrl ? { imageDataUrl } : {}),
        svg,
      };
    }

    const ptUrl = 'https://ssl.ptlogin2.qq.com/ptqrshow?appid=' + QQ_APPID
      + '&e=2&l=M&s=3&d=72&v=4&t=' + Math.random().toFixed(6)
      + '&daid=' + QQ_DAID + '&pt_3rd_aid=' + QQ_CLIENT_ID;
    const resp = await sendHttp(ptUrl, {
      method: 'GET',
      headers: { referer: 'https://xui.ptlogin2.qq.com/' },
      binary: true,
      timeout: 15000,
    });
    const sc = parseCookiePairs(resp.headers['set-cookie']);
    const qrsig = sc.get('qrsig') || '';
    if (resp.statusCode !== 200 || !Buffer.isBuffer(resp.body) || !resp.body.length || !qrsig) {
      return { ok: false, error: '获取 QQ 登录二维码失败' };
    }
    const key = crypto.randomBytes(12).toString('hex');
    pendingQrs.set(key, { type: 'qq', qrsig, createdAt: Date.now() });
    return {
      ok: true,
      key,
      loginType: 'qq',
      imageDataUrl: 'data:image/png;base64,' + resp.body.toString('base64'),
    };
  }

  async function exchangeQqJumpUrl(jumpUrl, initialHeaders = null) {
    const cookieJar = new Map();
    const absorbCookies = (hdrs) => {
      if (!hdrs) return;
      const sc = hdrs['set-cookie'] || hdrs['Set-Cookie'];
      const parsed = parseCookiePairs(sc);
      for (const [k, v] of parsed.entries()) cookieJar.set(k, v);
    };
    const jarHeader = () => {
      const parts = [];
      for (const [k, v] of cookieJar.entries()) parts.push(k + '=' + v);
      return parts.join('; ');
    };

    absorbCookies(initialHeaders);

    let nextUrl = jumpUrl;
    for (let hop = 0; hop < 4 && nextUrl; hop++) {
      const jumpResp = await sendHttp(nextUrl, {
        method: 'GET',
        headers: {
          referer: 'https://xui.ptlogin2.qq.com/',
          ...(cookieJar.size ? { cookie: jarHeader() } : {}),
        },
        followRedirect: false,
        timeout: 15000,
      });
      absorbCookies(jumpResp.headers);
      const loc = String((jumpResp.headers && (jumpResp.headers.location || jumpResp.headers.Location)) || '').trim();
      if ((jumpResp.statusCode === 301 || jumpResp.statusCode === 302) && loc && /^https?:\/\/[^/]*(?:ptlogin2|graph\.qq\.com)/i.test(loc) && !/y\.qq\.com/i.test(loc)) {
        nextUrl = loc;
      } else {
        nextUrl = '';
      }
    }

    const gtk = calcGtk(cookieJar.get('p_skey') || cookieJar.get('skey') || '');
    const showReferer = 'https://graph.qq.com/oauth2.0/show?which=Login&display=pc&response_type=code'
      + '&client_id=' + QQ_CLIENT_ID
      + '&redirect_uri=' + encodeURIComponent(QQ_REDIRECT_URI)
      + '&state=state&scope=get_user_info';
    const formBody = new URLSearchParams({
      response_type: 'code',
      client_id: QQ_CLIENT_ID,
      redirect_uri: QQ_REDIRECT_URI,
      scope: 'get_user_info',
      state: 'state',
      switch: '',
      from_ptlogin: '1',
      src: '1',
      update_auth: '1',
      openapi: '1010',
      g_tk: String(gtk),
      auth_time: String(Date.now()),
      ui: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
    }).toString();

    const authResp = await sendHttp('https://graph.qq.com/oauth2.0/authorize', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        referer: showReferer,
        origin: 'https://graph.qq.com',
        cookie: jarHeader(),
      },
      body: formBody,
      followRedirect: false,
      timeout: 15000,
    });
    absorbCookies(authResp.headers);

    const loc = String((authResp.headers && (authResp.headers.location || authResp.headers.Location)) || '');
    let codeMatch = /[?&]code=([^&"'#\s]+)/.exec(loc);
    if (!codeMatch && authResp.body) {
      codeMatch = /[?&]code=([^&"'#\s]+)/.exec(String(authResp.body));
    }
    const code = codeMatch ? decodeURIComponent(codeMatch[1]) : '';
    if (!code) {
      log('qq-account: oauth2 authorize missing code status=' + authResp.statusCode + ' hasLoc=' + !!loc + ' cookieKeys=[' + Array.from(cookieJar.keys()).join(',') + ']');
      throw new Error('QQ 授权未返回 code（HTTP ' + authResp.statusCode + '）');
    }

    const extractFromMusicu = (resObj) => {
      const d = (resObj && resObj.json && ((resObj.json.req_0 && resObj.json.req_0.data) || (resObj.json.req && resObj.json.req.data) || resObj.json.data)) || {};
      const sc = parseCookiePairs(resObj && resObj.headers && (resObj.headers['set-cookie'] || resObj.headers['Set-Cookie']));
      const u = cleanUin(d.musicid || d.str_musicid || d.uin || sc.get('uin') || sc.get('musicid') || cookieJar.get('uin') || '');
      const k = String(d.musickey || d.key || sc.get('qm_keyst') || sc.get('qqmusic_key') || '');
      const e = String(d.euin || d.encryptUin || sc.get('euin') || '');
      return { data: d, uin: u, musickey: k, euin: e };
    };

    let res = await postMusicu({
      req_0: { module: 'QQConnectLogin.LoginServer', method: 'QQLogin', param: { code } },
    }, '', { commExtra: { platform: 'yqq', g_tk: 5381, ct: 24, cv: 0 }, useFormContentType: true });
    let extracted = extractFromMusicu(res);
    if (!extracted.uin || !extracted.musickey) {
      res = await postMusicu({
        req_0: { module: 'music.login.LoginServer', method: 'Login', param: { code, appid: Number(QQ_CLIENT_ID), login_type: 2 } },
      }, '', { commExtra: { tmeAppID: 'qqmusic', tmeLoginType: '2', platform: 'yqq', g_tk: 5381, ct: 24, cv: 0 }, useFormContentType: true });
      extracted = extractFromMusicu(res);
    }

    const { data, uin, musickey, euin } = extracted;
    if (!uin || !musickey) {
      const modCode = res && res.json && res.json.req_0 && res.json.req_0.code;
      log('qq-account: qq ticket exchange failed modCode=' + modCode);
      throw new Error('QQ 音乐登录票据置换失败');
    }

    const cookie = 'uin=' + uin + '; qm_keyst=' + musickey + '; qqmusic_key=' + musickey
      + (euin ? '; euin=' + euin : '');
    setSession({
      cookie,
      profile: { uid: uin, nick: data.nick || data.nickname || uin, headpic: data.logo || data.headurl || '' },
    });
    let verified = null;
    try {
      verified = await verifyAccount();
    } catch (err) {
      log('qq-account: qq verifyAccount error (' + ((err && err.message) || err) + ')');
    }
    return {
      ok: true,
      code: 803,
      status: 'authorized',
      cookie: session.cookie,
      profile: (verified && verified.ok && verified.profile) || publicProfile(),
    };
  }

  async function exchangeWxCode(wxCode) {
    const res = await postMusicu({
      req_0: {
        module: 'music.login.LoginServer',
        method: 'Login',
        param: { code: wxCode, strAppid: WX_APPID },
      },
    }, '', {
      commExtra: { tmeAppID: 'qqmusic', tmeLoginType: '1', platform: 'yqq', g_tk: 5381, ct: 24, cv: 0 },
      useFormContentType: true,
    });
    const data = (res.json && ((res.json.req_0 && res.json.req_0.data) || (res.json.req && res.json.req.data) || res.json.data)) || {};
    const sc = parseCookiePairs(res.headers && (res.headers['set-cookie'] || res.headers['Set-Cookie']));
    const uin = cleanUin(data.musicid || data.str_musicid || data.uin || sc.get('uin') || sc.get('wxuin') || sc.get('musicid') || '');
    const musickey = String(data.musickey || data.key || sc.get('qm_keyst') || sc.get('qqmusic_key') || '');
    const euin = String(data.euin || data.encryptUin || sc.get('euin') || '');
    if (!uin || !musickey) {
      const modCode = res && res.json && res.json.req_0 && res.json.req_0.code;
      log('qq-account: wx ticket exchange failed modCode=' + modCode);
      throw new Error('微信登录 QQ 音乐票据置换失败');
    }

    const cookie = 'uin=' + uin + '; wxuin=' + uin + '; qm_keyst=' + musickey + '; qqmusic_key=' + musickey
      + (euin ? '; euin=' + euin : '');
    setSession({
      cookie,
      profile: { uid: uin, nick: data.nick || data.nickname || uin, headpic: data.logo || data.headurl || '' },
    });
    let verified = null;
    try {
      verified = await verifyAccount();
    } catch (err) {
      log('qq-account: wx verifyAccount error (' + ((err && err.message) || err) + ')');
    }
    return {
      ok: true,
      code: 803,
      status: 'authorized',
      cookie: session.cookie,
      profile: (verified && verified.ok && verified.profile) || publicProfile(),
    };
  }

  async function checkQr(key) {
    const k = String(key || '').trim();
    if (!k) return { ok: false, error: '缺少二维码 key' };
    const pending = pendingQrs.get(k);
    if (!pending) {
      return { ok: true, code: 800, status: 'expired', message: '二维码已过期，请刷新' };
    }
    if (pending.settledResult) {
      return pending.settledResult;
    }
    if (pending.inFlight) {
      return pending.inFlight;
    }
    if (Date.now() - pending.createdAt > QR_TTL_MS) {
      pendingQrs.delete(k);
      return { ok: true, code: 800, status: 'expired', message: '二维码已过期，请刷新' };
    }

    const runCheck = async () => {
      if (pending.type === 'wx') {
        const lastParam = pending.lastErrCode === 404 ? '&last=404' : '';
        let resp;
        try {
          resp = await sendHttp('https://lp.open.weixin.qq.com/connect/l/qrconnect?uuid=' + encodeURIComponent(pending.uuid) + lastParam + '&_=' + Date.now(), {
            method: 'GET',
            headers: { referer: 'https://open.weixin.qq.com/' },
            timeout: 8000,
          });
        } catch (err) {
          if (/timeout/i.test(String(err && err.message))) {
            return { ok: true, code: 801, status: 'waiting', message: '请使用微信扫码' };
          }
          return { ok: false, error: String((err && err.message) || err) };
        }
        const body = String(resp.body || '');
        const errMatch = /wx_errcode\s*=\s*(\d+)/.exec(body);
        const codeMatch = /wx_code\s*=\s*['"]([^'"]*)['"]/.exec(body);
        const wxErr = errMatch ? Number(errMatch[1]) : 408;
        const wxCode = codeMatch ? codeMatch[1] : '';

        if (wxErr === 408) return { ok: true, code: 801, status: 'waiting', message: '请使用微信扫码' };
        if (wxErr === 404) {
          pending.lastErrCode = 404;
          return { ok: true, code: 802, status: 'confirming', nickname: '', message: '已扫码，请在微信上确认登录' };
        }
        if (wxErr === 402) {
          const res = { ok: true, code: 800, status: 'expired', message: '二维码已过期，请刷新' };
          pending.settledResult = res;
          return res;
        }
        if (wxErr === 403) {
          const res = { ok: false, code: 403, status: 'error', error: '已在手机端取消微信登录，请刷新二维码重试', message: '已在手机端取消微信登录' };
          pending.settledResult = res;
          return res;
        }
        if (wxErr === 405 && wxCode) {
          try {
            const res = await exchangeWxCode(wxCode);
            pending.settledResult = res;
            return res;
          } catch (err) {
            const fail = { ok: false, status: 'error', error: String((err && err.message) || err) };
            pending.settledResult = fail;
            return fail;
          }
        }
        const errMsg = '微信扫码状态异常（' + wxErr + '）';
        const fail = { ok: false, code: wxErr, status: 'error', error: errMsg, message: errMsg };
        pending.settledResult = fail;
        return fail;
      }

      const ptqrtoken = hash33(pending.qrsig);
      const pollUrl = 'https://ssl.ptlogin2.qq.com/ptqrlogin?u1=' + encodeURIComponent('https://graph.qq.com/oauth2.0/login_jump')
        + '&ptqrtoken=' + ptqrtoken
        + '&ptredirect=0&h=1&t=1&g=1&from_ui=1&ptlang=2052&action=0-0-' + Date.now()
        + '&js_ver=23111510&js_type=1&login_sig=&pt_uistyle=40&aid=' + QQ_APPID
        + '&daid=' + QQ_DAID + '&pt_3rd_aid=' + QQ_CLIENT_ID + '&';
      const resp = await sendHttp(pollUrl, {
        method: 'GET',
        headers: {
          referer: 'https://xui.ptlogin2.qq.com/',
          cookie: 'qrsig=' + pending.qrsig,
        },
        timeout: 15000,
      });
      const args = parsePtuiCb(resp.body);
      if (!args || args.length < 5) {
        return { ok: false, error: 'QQ 扫码接口响应格式异常' };
      }
      const statusCode = args[0];
      const jumpUrl = args[2] || '';
      const msg = args[4] || '';
      const nick = args[5] || '';

      if (statusCode === '66') {
        return { ok: true, code: 801, status: 'waiting', message: '请使用手机 QQ 扫码' };
      }
      if (statusCode === '67') {
        return { ok: true, code: 802, status: 'confirming', nickname: nick, message: msg || '已扫码，请在手机 QQ 上确认登录' };
      }
      if (statusCode === '65' || statusCode === '68') {
        const res = { ok: true, code: 800, status: 'expired', message: msg || '二维码已过期，请刷新' };
        pending.settledResult = res;
        return res;
      }
      if (statusCode === '0') {
        try {
          const res = await exchangeQqJumpUrl(jumpUrl, resp.headers);
          pending.settledResult = res;
          return res;
        } catch (err) {
          const fail = { ok: false, status: 'error', error: String((err && err.message) || err) };
          pending.settledResult = fail;
          return fail;
        }
      }
      const fail = { ok: false, error: msg || ('QQ 扫码失败（' + statusCode + '）') };
      pending.settledResult = fail;
      return fail;
    };

    pending.inFlight = runCheck().finally(() => {
      pending.inFlight = null;
    });
    return pending.inFlight;
  }

  async function verifyAccount() {
    if (!session.cookie || !session.qmKeyst) {
      return { ok: false, expired: false, error: '尚未登录 QQ 音乐账号' };
    }
    const uin = session.uin || '0';
    const url = 'https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg?format=json&inCharset=utf8&outCharset=utf-8'
      + '&cid=205360838&userid=' + encodeURIComponent(uin)
      + '&reqfrom=1&reqtype=0&g_tk=' + session.gtk;
    const { json } = await requestJson(url);
    if (!json || isExpiredCode(json.code)) {
      return { ok: false, expired: true, error: 'QQ 音乐登录状态已过期，请重新扫码' };
    }
    const data = json.data || {};
    const creator = data.creator || null;
    if (!creator && json.code !== 0) {
      return { ok: false, expired: true, error: 'QQ 音乐登录态校验失败' };
    }
    const prof = normalizeProfile(creator || {}, uin);
    if (!prof) {
      return { ok: false, expired: true, error: 'QQ 音乐账号信息无效' };
    }
    session.profile = prof;
    session.verifiedAt = Date.now();
    const mymusic = Array.isArray(data.mymusic) ? data.mymusic : [];
    if (mymusic[0] && mymusic[0].id) {
      session.likedDissId = String(mymusic[0].id);
    }
    return { ok: true, profile: publicProfile(), likedDissId: session.likedDissId };
  }

  async function ensureVerified() {
    if (!session.cookie || !session.qmKeyst) {
      return { ok: false, expired: false, error: '尚未登录 QQ 音乐账号' };
    }
    if (session.profile && session.profile.uid && session.verifiedAt > 0) {
      return { ok: true, profile: publicProfile() };
    }
    return verifyAccount();
  }

  async function getUserPlaylists({ refresh = false } = {}) {
    if (!refresh && playlistsCache && Date.now() - playlistsCache.at < CACHE_TTL_MS) {
      return { ok: true, cached: true, playlists: playlistsCache.playlists };
    }
    const check = await ensureVerified();
    if (!check.ok) return check;
    const uin = session.uin;
    const gTk = session.gtk;

    const likedId = session.likedDissId || '';
    const merged = [];
    const seen = new Set();

    const pushRow = (idRaw, nameRaw, countRaw, coverRaw, forceLiked = false) => {
      const id = String(idRaw || '').trim();
      if (!id || id === '0' || seen.has(id)) return;
      seen.add(id);
      const isLiked = forceLiked || (likedId && id === likedId) || /我喜欢/.test(String(nameRaw || ''));
      merged.push({
        id,
        name: String(nameRaw || ('QQ 歌单 ' + id)),
        trackCount: Number(countRaw || 0) || 0,
        coverUrl: String(coverRaw || ''),
        isLiked,
      });
    };

    if (likedId) {
      pushRow(likedId, '我喜欢', 0, '', true);
    }

    const createdUrl = 'https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss?format=json&inCharset=utf8&outCharset=utf-8'
      + '&hostuin=' + encodeURIComponent(uin) + '&sin=0&size=40&g_tk=' + gTk;
    const createdResp = await requestJson(createdUrl).catch(() => ({ json: null }));
    if (createdResp.json && isExpiredCode(createdResp.json.code)) {
      return { ok: false, expired: true, error: 'QQ 音乐登录已过期，请重新扫码' };
    }
    const createdList = (createdResp.json && createdResp.json.data && createdResp.json.data.disslist) || [];
    for (const row of createdList) {
      if (!row) continue;
      const tid = String(row.tid || row.dissid || '');
      if (!tid || tid === '0') continue;
      const isFav = Number(row.dirid) === 201 || tid === likedId;
      if (isFav && seen.has(tid)) {
        const existing = merged.find((p) => p.id === tid);
        if (existing) {
          existing.name = String(row.diss_name || row.dissname || existing.name || '我喜欢');
          existing.trackCount = Number(row.song_cnt || row.songnum || existing.trackCount || 0) || 0;
          existing.coverUrl = String(row.diss_cover || row.picurl || existing.coverUrl || '');
          existing.isLiked = true;
        }
        continue;
      }
      pushRow(tid, row.diss_name || row.dissname, row.song_cnt || row.songnum, row.diss_cover || row.picurl, isFav);
    }

    const favUrl = 'https://c.y.qq.com/fav/fcgi-bin/fcg_get_profile_order_asset.fcg?format=json&inCharset=utf8&outCharset=utf-8'
      + '&ct=20&cid=205360956&userid=' + encodeURIComponent(uin)
      + '&reqtype=3&sin=0&ein=30&g_tk=' + gTk;
    const favResp = await requestJson(favUrl).catch(() => ({ json: null }));
    const favList = (favResp.json && favResp.json.data && favResp.json.data.cdlist) || [];
    for (const row of favList) {
      if (!row) continue;
      pushRow(row.dissid || row.tid, row.dissname || row.diss_name, row.songnum || row.song_cnt, row.logo || row.picurl, false);
    }

    merged.sort((a, b) => (a.isLiked === b.isLiked ? 0 : (a.isLiked ? -1 : 1)));
    playlistsCache = { at: Date.now(), playlists: merged };
    return { ok: true, cached: false, playlists: merged };
  }

  async function getPlaylistTracks(id, { limit = MAX_PLAYLIST_TRACKS, refresh = false } = {}) {
    const pid = String(id || '').trim();
    if (!pid) return { ok: false, error: '缺少歌单 id' };
    if (!session.cookie || !session.qmKeyst) {
      return { ok: false, expired: false, error: '尚未登录 QQ 音乐账号' };
    }
    const maxCount = Math.max(1, Math.min(MAX_PLAYLIST_TRACKS, Number(limit) || MAX_PLAYLIST_TRACKS));
    const cacheKey = pid + ':' + maxCount;
    const cached = playlistTracksCache.get(cacheKey);
    if (!refresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
      return {
        ok: true,
        cached: true,
        playlist: cached.playlist,
        tracks: cached.tracks,
      };
    }

    const tracks = [];
    const seenIds = new Set();
    let dissName = '';
    let totalCount = 0;
    let offset = 0;

    for (let page = 0; page < MAX_PLAYLIST_PAGES && tracks.length < maxCount; page++) {
      const remain = maxCount - tracks.length;
      const url = 'https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0'
        + '&disstid=' + encodeURIComponent(pid)
        + '&format=json&g_tk=' + session.gtk
        + '&loginUin=' + encodeURIComponent(session.uin || '0')
        + '&hostUin=0&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0'
        + '&song_begin=' + offset + '&song_num=' + remain;
      const { json } = await requestJson(url);
      if (!json || isExpiredCode(json.code)) {
        return { ok: false, expired: true, error: 'QQ 音乐登录已过期，请重新扫码' };
      }
      const cd = Array.isArray(json.cdlist) ? json.cdlist[0] : null;
      if (!cd) {
        if (page === 0) return { ok: false, error: '未找到该 QQ 音乐歌单' };
        break;
      }
      if (!dissName && cd.dissname) dissName = String(cd.dissname);
      const reportedTotal = Number(cd.songcount || cd.total_song_num || 0) || 0;
      if (reportedTotal > totalCount) totalCount = reportedTotal;

      const rawSongs = Array.isArray(cd.songlist) ? cd.songlist : [];
      if (rawSongs.length === 0) break;

      let added = 0;
      for (const raw of rawSongs) {
        const t = normalizeTrack(raw);
        if (!t || seenIds.has(t.id)) continue;
        seenIds.add(t.id);
        tracks.push(t);
        added++;
        if (tracks.length >= maxCount) break;
      }
      offset += rawSongs.length;

      if (added === 0 || tracks.length >= maxCount || totalCount === 0 || offset >= totalCount) {
        break;
      }
    }

    const finalTotal = Math.max(totalCount, tracks.length);
    const playlistMeta = {
      id: pid,
      name: String(dissName || ('QQ 歌单 ' + pid)),
      totalCount: finalTotal,
      loadedCount: tracks.length,
      fetchedCount: tracks.length,
      truncated: finalTotal > tracks.length,
    };

    if (playlistTracksCache.size >= MAX_PLAYLIST_CACHE) {
      playlistTracksCache.delete(playlistTracksCache.keys().next().value);
    }
    playlistTracksCache.set(cacheKey, { at: Date.now(), playlist: playlistMeta, tracks });
    return { ok: true, cached: false, playlist: playlistMeta, tracks };
  }

  async function getDailyRecommend({ refresh = false } = {}) {
    if (!session.cookie || !session.qmKeyst) {
      return { ok: false, expired: false, error: '尚未登录 QQ 音乐账号' };
    }
    if (!refresh && dailyCache && Date.now() - dailyCache.at < CACHE_TTL_MS) {
      return { ok: true, cached: true, tracks: dailyCache.tracks };
    }

    const { json } = await postMusicu({
      req_0: {
        module: 'music.recommend.TrackRelationServer',
        method: 'GetDailyRecommend',
        param: {},
      },
    });
    if (!json || isExpiredCode(json.code)) {
      return { ok: false, expired: true, error: 'QQ 音乐登录已过期，请重新扫码' };
    }

    const mod = json.req_0 || {};
    if (isExpiredCode(mod.code)) {
      return { ok: false, expired: true, error: 'QQ 音乐登录已过期，请重新扫码' };
    }
    const data = mod.data || {};
    let rawSongs = [];
    if (Array.isArray(data.songlist)) rawSongs = data.songlist;
    else if (Array.isArray(data.tracks)) rawSongs = data.tracks;
    else if (Array.isArray(data.list)) rawSongs = data.list;
    else if (data.dissid) {
      const detail = await getPlaylistTracks(String(data.dissid), { limit: 30, refresh: true });
      if (!detail.ok) return detail;
      dailyCache = { at: Date.now(), tracks: detail.tracks.slice(0, 30) };
      return { ok: true, cached: false, tracks: dailyCache.tracks };
    }

    const tracks = rawSongs.map(normalizeTrack).filter(Boolean).slice(0, 30);
    dailyCache = { at: Date.now(), tracks };
    return { ok: true, cached: false, tracks };
  }

  async function fetchMediaMid(songmid, { signal = null } = {}) {
    if (signal && signal.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      throw err;
    }
    const cached = mediaMidCache.get(songmid);
    if (cached && Date.now() - cached.at < MEDIA_MID_TTL_MS) {
      return cached.mid;
    }
    if (cached) mediaMidCache.delete(songmid);

    try {
      const { json } = await postMusicu({
        req_0: {
          module: 'music.pf_song_detail_svr',
          method: 'get_song_detail_yqq',
          param: { song_mid: songmid, song_type: 0 },
        },
      }, undefined, { signal });
      const info = json && json.req_0 && json.req_0.data && json.req_0.data.track_info;
      const mid = info && info.file && (info.file.media_mid || info.file.strMediaMid);
      const cleanMid = mid ? String(mid).trim() : '';
      if (cleanMid) {
        if (mediaMidCache.size >= MAX_MEDIA_MID_CACHE) {
          mediaMidCache.delete(mediaMidCache.keys().next().value);
        }
        mediaMidCache.set(songmid, { mid: cleanMid, at: Date.now() });
        return cleanMid;
      }
      return songmid;
    } catch (err) {
      if ((signal && signal.aborted) || (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))) {
        throw err;
      }
      return songmid;
    }
  }

  function inferLevelFromFilename(filename, fallbackLevel) {
    const fn = String(filename || '');
    if (/^RS01/i.test(fn)) return 'hires';
    if (/^F000/i.test(fn)) return 'lossless';
    if (/^M800/i.test(fn)) return 'exhigh';
    if (/^(?:M500|C400|O600|O400|C200|RS02)/i.test(fn)) return 'standard';
    return fallbackLevel;
  }

  function isTrialPurl(row, purl, filename) {
    return /^(?:RS02|O400|C200)/i.test(filename) ||
      /^(?:RS02|O400|C200)/i.test(purl) ||
      Number(row && row.if_trial) === 1 ||
      /preview|trial/i.test(purl);
  }

  function describeVkeyFailure(modCodes, resultCodes) {
    if (resultCodes.includes(104003)) {
      return 'QQ 音乐需绿钻/付费权限（104003），当前账号无完整播放权限';
    }
    if (resultCodes.includes(104001) || resultCodes.includes(104002)) {
      const code = resultCodes.includes(104001) ? 104001 : 104002;
      return 'QQ 音乐该曲目无版权或已下架（' + code + '）';
    }
    if (modCodes.length > 0) {
      return 'QQ 音乐取链接口返回异常（code=' + modCodes[0] + '）';
    }
    return 'QQ 音乐未返回可播放直链（可能无版权或需付费）';
  }

  async function getSongUrl(id, level = 'exhigh', providedMediaMid = '', { signal = null } = {}) {
    if (signal && signal.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      throw err;
    }
    const songmid = String(id || '').trim();
    if (!songmid) return { ok: false, error: '缺少歌曲 songmid' };
    if (!session.cookie || !session.qmKeyst) {
      return { ok: false, expired: false, error: '尚未登录 QQ 音乐账号' };
    }
    const wantLevel = ALLOWED_LEVELS.has(level) ? level : 'exhigh';
    const profiles = QUALITY_PROFILES[wantLevel] || QUALITY_PROFILES.exhigh;

    const mediaMid = String(providedMediaMid || '').trim() || await fetchMediaMid(songmid, { signal });
    const attempts = profiles.map((p) => ({
      filename: p.prefix + mediaMid + p.ext,
      level: p.level,
    }));
    attempts.push({ filename: '', level: 'standard' });

    const guid = String(Math.floor(1000000000 + Math.random() * 8999999999));
    const modCodes = new Set();
    const resultCodes = new Set();
    let firstTrial = null;

    for (const attempt of attempts) {
      if (signal && signal.aborted) {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        err.code = 'ABORT_ERR';
        throw err;
      }
      const param = {
        guid,
        songmid: [songmid],
        songtype: [0],
        uin: session.uin || '0',
        loginflag: 1,
        platform: '20',
      };
      if (attempt.filename) {
        param.filename = [attempt.filename];
      }

      const { json } = await postMusicu({
        req_0: {
          module: 'vkey.GetVkeyServer',
          method: 'CgiGetVkey',
          param,
        },
      }, undefined, { signal });

      if (!json || isExpiredCode(json.code)) {
        return { ok: false, expired: true, error: 'QQ 音乐登录已过期，请重新扫码' };
      }
      const mod = json.req_0 || {};
      if (isExpiredCode(mod.code)) {
        return { ok: false, expired: true, error: 'QQ 音乐登录已过期，请重新扫码' };
      }
      if (mod.code !== undefined && Number(mod.code) !== 0) {
        modCodes.add(Number(mod.code));
      }

      const data = mod.data || {};
      const sip = (Array.isArray(data.sip) && data.sip.find(Boolean)) || 'https://ws.stream.qqmusic.qq.com/';
      const base = sip.endsWith('/') ? sip : (sip + '/');
      const midurlinfo = Array.isArray(data.midurlinfo) ? data.midurlinfo : [];

      let fatalNoRights = false;
      for (const row of midurlinfo) {
        if (!row) continue;
        const purl = typeof row.purl === 'string' ? row.purl.trim() : '';
        if (!purl) {
          if (row.result !== undefined && Number(row.result) !== 0) {
            const code = Number(row.result);
            resultCodes.add(code);
            if (code === 104001 || code === 104002) {
              fatalNoRights = true;
            }
          }
          continue;
        }
        const url = /^https?:\/\//i.test(purl) ? purl : (base + purl.replace(/^\/+/, ''));
        const filename = String(row.filename || attempt.filename || '');
        const isTrial = isTrialPurl(row, purl, filename);
        const actualLevel = inferLevelFromFilename(filename, attempt.level || wantLevel);
        if (!isTrial) {
          log('qq-account: url resolved ' + songmid + ' level=' + actualLevel);
          return {
            ok: true,
            url,
            level: actualLevel,
            isTrial: false,
          };
        }
        if (!firstTrial) {
          firstTrial = {
            ok: true,
            url,
            level: actualLevel,
            isTrial: true,
          };
        }
      }
      if (fatalNoRights) break;
    }

    if (firstTrial) {
      log('qq-account: url resolved ' + songmid + ' level=' + firstTrial.level + ' (trial)');
      return firstTrial;
    }

    const modList = Array.from(modCodes);
    const resList = Array.from(resultCodes);
    const reason = describeVkeyFailure(modList, resList);
    log('qq-account: url miss ' + songmid + ' modCodes=' + JSON.stringify(modList) + ' results=' + JSON.stringify(resList) + ' reason=' + reason);
    return {
      ok: false,
      error: reason,
      vkeyResults: resList,
    };
  }

  return {
    getPublicStatus,
    setSession,
    clearSession,
    verifyAccount,
    createQr,
    checkQr,
    getUserPlaylists,
    getPlaylistTracks,
    getDailyRecommend,
    getSongUrl,
  };
}
