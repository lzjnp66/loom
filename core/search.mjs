/* Finding a song by name - the one thing an LX source cannot do.
 *
 * LX user scripts only answer "this id -> an address"; searching is the LX client's own job. So
 * the panel's search box asks a platform directly. Every platform here answers without a key,
 * a cookie or a signature, and every one returns ids in exactly the shape the 星海 source wants:
 *
 *   网易云  wy  song.id          https://music.163.com/api/search/get/web
 *   QQ     tx  songmid           https://c.y.qq.com/soso/fcgi-bin/client_search_cp
 *   酷狗    kg  hash             http://mobilecdn.kugou.com/api/v3/search/song   (https 连不上)
 *   酷我    kw  MUSIC_<rid> 里的 rid, 老接口回的是 GB18030 的伪 JSON（单引号）
 *   咪咕    mg  copyrightId      https://app.c.nf.migu.cn ... search_all.do
 *
 * 汽水（qs）没有公开搜索，列表里就不出现它。结果按平台缓存几分钟，输入时不至于每敲一下都打一次。
 */

import { getJson as defaultGetJson, getText as defaultGetText } from './http.mjs';

const CacheTtlMs = 300000;
const CacheMax = 60;
const MaxLimit = 50;
const SearchTimeoutMs = 6000;
const AllPlatforms = ['wy', 'tx', 'kw', 'kg'];
const MiguSwitch = '{"song":1,"album":0,"singer":0,"tagSong":1,"mvSong":0,"bestShow":1,"songlist":0}';

export function createSearch({
  lookup,
  log = () => {},
  getJson = defaultGetJson,
  getText = defaultGetText,
  timeoutMs = SearchTimeoutMs,
} = {}) {
  const cache = new Map();     // 'source|query|limit' -> { at, tracks }
  const inflight = new Map();  // 'source|query|limit' -> Promise<{ tracks, cached }>

  /** source -> { label, load(query, limit) }. `load` returns raw rows in the common shape. */
  const Platforms = {
    wy: { label: '网易云', load: loadNetease },
    tx: { label: 'QQ 音乐', load: loadQQ },
    kg: { label: '酷狗', load: loadKugou },
    kw: { label: '酷我', load: loadKuwo },
    mg: { label: '咪咕', load: loadMigu },
  };

  return { search, supports, platforms };

  function supports(source) {
    return source === 'all' || Object.prototype.hasOwnProperty.call(Platforms, source);
  }

  /** What the panel offers in its platform picker (5 real platforms only). */
  function platforms() {
    return Object.keys(Platforms).map((source) => ({ source, label: Platforms[source].label }));
  }

  async function search(source, query, limit) {
    const q = String(query || '').trim();
    if (!q) throw new Error('搜索词是空的');
    if (!supports(source)) throw new Error('这个音源还不支持搜索：' + source);

    const size = Math.max(1, Math.min(MaxLimit, Number(limit) || 20));
    const key = source + '|' + q + '|' + size;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CacheTtlMs) return { tracks: hit.tracks, cached: true };

    const pending = inflight.get(key);
    if (pending) return pending;

    const work = (source === 'all' ? runAllSearch(q, size, key) : runSingleSearch(source, q, size, key))
      .finally(() => {
        if (inflight.get(key) === work) inflight.delete(key);
      });
    inflight.set(key, work);
    return work;
  }

  function putCache(key, tracks) {
    if (cache.size >= CacheMax) cache.delete(cache.keys().next().value);
    cache.set(key, { at: Date.now(), tracks });
  }

  async function runSingleSearch(source, q, size, key) {
    const rows = await Platforms[source].load(q, size);
    const tracks = [];
    for (const row of rows.slice(0, size)) {   // 咪咕 ignores pageSize, so the limit is enforced here
      if (!row || !row.id) continue;
      const track = {
        source,
        id: String(row.id),
        name: String(row.name || ''),
        singer: String(row.singer || ''),
        album: String(row.album || ''),
        durationMs: Number(row.durationMs) || 0,
      };
      if (row.mediaMid) track.mediaMid = String(row.mediaMid);
      tracks.push(track);
    }

    putCache(key, tracks);
    log('search: "' + q + '" -> ' + tracks.length + ' track(s) via ' + source);
    return { tracks, cached: false };
  }

  async function runAllSearch(q, size, key) {
    const settled = await Promise.allSettled(
      AllPlatforms.map((plat) => search(plat, q, size)),
    );
    const fulfilled = settled.filter((item) => item.status === 'fulfilled');
    if (fulfilled.length === 0) {
      const firstRejected = settled.find((item) => item.status === 'rejected');
      throw (firstRejected && firstRejected.reason) || new Error('全平台搜索全部失败');
    }

    const lists = fulfilled.map((item) => (item.value && Array.isArray(item.value.tracks)) ? item.value.tracks : []);
    const maxLen = lists.reduce((max, list) => Math.max(max, list.length), 0);
    const seen = new Set();
    const merged = [];

    for (let i = 0; i < maxLen && merged.length < size; i++) {
      for (const list of lists) {
        if (i >= list.length) continue;
        const track = list[i];
        const dedupKey = normalizeSearchKey(track.name) + '\0' + normalizeSearchKey(track.singer);
        if (dedupKey !== '\0') {
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
        }
        merged.push(track);
        if (merged.length >= size) break;
      }
    }

    putCache(key, merged);
    log('search: "' + q + '" -> ' + merged.length + ' track(s) via all');
    return { tracks: merged, cached: false };
  }

  // ---------------------------------------------------------------- 网易云
  function loadNetease(query, limit) {
    return getJson('https://music.163.com/api/search/get/web?s=' + encodeURIComponent(query)
      + '&type=1&limit=' + limit + '&offset=0', { referer: 'https://music.163.com/', lookup, timeout: timeoutMs })
      .then((body) => {
        const songs = body && body.result && body.result.songs;
        return (Array.isArray(songs) ? songs : []).map((song) => ({
          id: song.id,
          name: song.name,
          singer: names(song.artists || song.ar),
          album: (song.album || song.al || {}).name,
          durationMs: Number(song.duration || song.dt || 0),
        }));
      });
  }

  // ---------------------------------------------------------------- QQ 音乐
  function loadQQ(query, limit) {
    return getJson('https://c.y.qq.com/soso/fcgi-bin/client_search_cp?p=1&n=' + limit
      + '&w=' + encodeURIComponent(query) + '&format=json', { referer: 'https://y.qq.com/', lookup, timeout: timeoutMs })
      .then((body) => {
        const list = body && body.data && body.data.song && body.data.song.list;
        return (Array.isArray(list) ? list : []).map((song) => ({
          id: song.songmid,
          mediaMid: String(song.strMediaMid || song.media_mid || (song.file && (song.file.media_mid || song.file.strMediaMid)) || ''),
          name: song.songname,
          singer: names(song.singer),
          album: song.albumname,
          durationMs: Number(song.interval || 0) * 1000,
        }));
      });
  }

  // ---------------------------------------------------------------- 酷狗
  function loadKugou(query, limit) {
    // http, not https: on this machine the TLS endpoint of mobilecdn.kugou.com never answers.
    return getJson('http://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword='
      + encodeURIComponent(query) + '&page=1&pagesize=' + limit, { lookup, timeout: timeoutMs })
      .then((body) => {
        const list = body && body.data && body.data.info;
        return (Array.isArray(list) ? list : []).map((song) => ({
          id: song.hash,
          name: song.songname,
          singer: song.singername,
          album: song.album_name,
          durationMs: Number(song.duration || 0) * 1000,
        }));
      });
  }

  // ---------------------------------------------------------------- 酷我
  function loadKuwo(query, limit) {
    // The old endpoint: no token needed, but it answers with single-quoted "JSON".
    return getText('http://search.kuwo.cn/r.s?all=' + encodeURIComponent(query)
      + '&ft=music&itemset=web_2013&client=kt&pn=0&rn=' + limit + '&rformat=json&encoding=utf8',
      { lookup, timeout: timeoutMs })
      .then((text) => {
        const rows = [];
        const marker = /'MUSICRID'\s*:\s*'MUSIC_(\d+)'/g;
        let match;
        while ((match = marker.exec(text))) {
          const start = text.lastIndexOf('{', match.index);
          const end = text.indexOf('}', match.index);
          if (start < 0 || end < 0) continue;
          const block = text.slice(start, end + 1);
          rows.push({
            id: match[1],
            name: clean(field(block, 'SONGNAME') || field(block, 'NAME')),
            singer: clean(field(block, 'ARTIST')),
            album: clean(field(block, 'ALBUM')),
            durationMs: Number(field(block, 'DURATION') || 0) * 1000,
          });
        }
        return rows;
      });
  }

  // ---------------------------------------------------------------- 咪咕
  function loadMigu(query, limit) {
    return getJson('https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do?ua=Android_migu'
      + '&version=5.0.1&text=' + encodeURIComponent(query)
      + '&pageNo=1&pageSize=' + limit
      + '&searchSwitch=' + encodeURIComponent(MiguSwitch),
      { referer: 'https://m.music.migu.cn/v3/search', lookup, timeout: timeoutMs })
      .then((body) => {
        const list = body && body.songResultData && body.songResultData.result;
        return (Array.isArray(list) ? list : []).map((song) => ({
          id: song.copyrightId,
          name: song.name,
          singer: names(song.singers),
          album: (song.albums && song.albums[0] && song.albums[0].name) || '',
          durationMs: 0,   // 咪咕的搜索不给时长；播放拿到地址后由播放器补
        }));
      });
  }
}

function names(list) {
  if (!Array.isArray(list)) return '';
  return list.map((entry) => entry && entry.name).filter(Boolean).join(' / ');
}

/** `'KEY':'value'` out of one 酷我 record block. */
function field(block, key) {
  const match = new RegExp("'" + key + "'\\s*:\\s*'(.*?)'\\s*(?=,|\\})").exec(block);
  return match ? match[1] : '';
}

function clean(text) {
  return String(text || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function normalizeSearchKey(text) {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000/／,，、·.。!！?？'"`()（）[\]【】-]+/g, '');
}
