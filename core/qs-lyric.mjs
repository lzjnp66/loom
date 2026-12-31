/* 汽水（Qishui / Soda Music）逐字歌词，作为一个**可选的加分项**。
 *
 * 为什么需要它：网易云只有约 1/5 的歌带 yrc 逐字轨（实测 3/14）。汽水官方接口
 * `/luna/h5/seo_track` 是**免签名**的，给一个 track id 就返回明文 KRC：
 *
 *   [19110,5810]<0,330,0>今<400,330,0>天<800,330,0>我 <3520,270,0>寒...
 *
 * 行头是「行起点ms,行时长ms」，词是「组内偏移ms,组内时长ms,0」，偏移相对行首。
 * 一个组可能盖多个字（比如「今天」写成一组配 330ms），官方渲染器在组内按码点均分。
 *
 * 但「按歌名找到汽水的 track id」这一步要 x-helios / x-medusa 签名，那是官方 SDK
 * 的产物（黑盒，不是能自己算的公式）。所以搜索这一步**借中转**，拿到 id 后歌词
 * 由我们自己直连官方取——第三方只看得到搜索词。
 *
 * 跨源 = 跨版本（汽水那版《海阔天空》4:00，库里可能是 5:26）。所以这里**不采用
 * 汽水的时间轴**：行的起止仍用用户自己那份 LRC，只把「字在行内怎么分布」搬过来。
 * 唱法决定行内分布，跟音频时长无关；版本不同也不受影响，而文本对不上的行会被
 * 逐行跳过（宁可不错，也不要错）。
 */

const RELAY = 'https://yy1.zddyr.top/lx/api/qs.php';
const SEO = 'https://api.qishui.com/luna/h5/seo_track';
const LINE = /^\[(\d+),(\d+)\](.*)$/;
const GROUP = /<(\d+),(\d+),(-?\d+)>([^<]*)/g;
const STRIP = /[\s\u3000，。、！？；：""''《》〈〉（）【】…—～·,.!?;:"'()\[\]{}<>~`|]/g;
const DEFAULT_BUDGET_MS = 8000;
const RELAY_FAIL_THRESHOLD = 2;
const RELAY_COOLDOWN_MS = 10 * 60 * 1000;

/** 「今天我 寒夜里看雪飘过」和「今天我寒夜里看雪飘过」要能对上。 */
export function normalize(text) {
  return String(text || '').replace(STRIP, '').toLowerCase();
}

/**
 * KRC 文本 -> 行数组（秒）。组内多字按码点均分，与官方渲染器一致。
 * 不是 [行起点,行时长] 开头的行（纯 LRC、元信息）直接忽略。
 */
export function parseQishuKrc(text) {
  const lines = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const head = LINE.exec(raw.trim());
    if (!head) continue;
    const lineStart = Number(head[1]) || 0;
    const lineDur = Number(head[2]) || 0;
    if (!(lineDur > 0)) continue;

    const body = head[3] || '';
    const words = [];
    let cursor = 0;
    let bad = false;
    GROUP.lastIndex = 0;
    let group;
    while ((group = GROUP.exec(body))) {
      // 组之间必须紧挨着，中间有字就说明格式变了，整行放弃（宁可不错）。
      if (group.index !== cursor) { bad = true; break; }
      cursor = group.index + group[0].length;
      const chars = [...(group[4] || '')];
      if (!chars.length) continue;
      const at = lineStart + (Number(group[1]) || 0);
      const span = Number(group[2]) || 0;
      // 越界就整行放弃：宁可这一行不逐字，也不要给出错的时间。
      if (at < lineStart || at + span > lineStart + lineDur) { bad = true; break; }
      for (let i = 0; i < chars.length; i++) {
        words.push({
          text: chars[i],
          start: (at + span * i / chars.length) / 1000,
          end: (at + span * (i + 1) / chars.length) / 1000,
        });
      }
    }
    if (bad || !words.length) continue;
    lines.push({
      text: words.map((word) => word.text).join(''),
      start: lineStart / 1000,
      end: (lineStart + lineDur) / 1000,
      words,
    });
  }
  return lines;
}

/**
 * 把汽水的「行内相对分布」搬到 doc 上。行的起止一律用 doc 自己的。
 * 返回改了多少行。文本对不上（不同版本/不同歌词）的行跳过。
 */
export function applyKrc(doc, krcLines) {
  if (!doc || !Array.isArray(doc.lines) || !krcLines || !krcLines.length) return 0;
  const byText = new Map();
  for (const line of krcLines) {
    const key = normalize(line.text);
    if (key.length >= 2 && !byText.has(key)) byText.set(key, line);
  }

  let changed = 0;
  for (const line of doc.lines) {
    const span = line.end - line.start;
    if (!(span > 0) || !Array.isArray(line.words) || line.words.length < 2) continue;
    const krc = byText.get(normalize(line.text));
    if (!krc) continue;

    // 只比非空白字：doc 的字（含空格）与汽水的字逐个对齐，错一个就整行放弃。
    const solid = [];
    for (let i = 0; i < line.words.length; i++) {
      const text = line.words[i].text;
      if (!normalize(text)) continue;
      solid.push({ index: i, text: normalize(text) });
    }
    const krcSolid = krc.words.filter((word) => normalize(word.text));
    if (solid.length < 2 || solid.length !== krcSolid.length) continue;
    let fits = true;
    for (let i = 0; i < solid.length; i++) {
      if (solid[i].text !== normalize(krcSolid[i].text)) { fits = false; break; }
    }
    if (!fits) continue;

    // 每个字在汽水那一行里的相对位置（0..1），再按 doc 这一行的时长还原。
    const rel = new Array(line.words.length);
    const krcSpan = krc.end - krc.start;
    if (!(krcSpan > 0)) continue;
    let last = 0;
    let at = 0;
    for (let i = 0; i < line.words.length; i++) {
      if (normalize(line.words[i].text)) {
        const ratio = (krcSolid[at].start - krc.start) / krcSpan;
        last = Math.min(0.999, Math.max(0, ratio));
        at++;
      }
      rel[i] = last;
    }

    // 单调、不越界：每个字的终点 = 下一个字的起点，最后一个到行尾。
    const words = line.words;
    for (let i = 0; i < words.length; i++) {
      const next = i + 1 < words.length ? rel[i + 1] : 1;
      const start = line.start + rel[i] * span;
      const end = line.start + Math.max(next, rel[i]) * span;
      words[i].start = round(start);
      words[i].end = round(end > start ? end : Math.min(line.end, start + 0.02));
    }
    changed++;
  }
  return changed;
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

/** 已知 track id：跳过搜索，直接取歌词。 */
export async function fetchQishuById({ id, json, log }) {
  const trackId = trackIdFrom(id);
  if (!trackId) { log('lyric: qishu override is not an id/link'); return null; }
  const seo = await json(SEO + '?track_id=' + encodeURIComponent(trackId),
    { timeout: 8000, referer: 'https://music.douyin.com/' });
  const lyric = seo && seo.lyric;
  const content = lyric && typeof lyric.content === 'string' ? lyric.content : '';
  if (!content || !/^\[\d+,\d+\]/m.test(content)) {
    log('lyric: qishu ' + trackId + ' has no word track');
    return null;
  }
  log('lyric: qishu override ' + trackId + ' (' + content.length + ' bytes)');
  return { id: trackId, krc: content, name: '' };
}

/**
 * 搜汽水 -> 拿 KRC。整件事有总预算：拿不到就当没有，绝不让播放等太久。
 * 返回 { id, krc } 或 null。
 */
export async function fetchQishuKrc({ title, artist, durationMs, json, log, budgetMs }) {
  if (!title) return null;
  // 总预算默认收紧至 8000ms，避免首次抓词拖慢播放响应。
  const budget = Math.max(1000, budgetMs || DEFAULT_BUDGET_MS);
  const until = Date.now() + budget;
  const left = () => Math.max(300, until - Date.now());

  const keyword = (String(title) + ' ' + String(artist || '')).trim();
  const startedAt = Date.now();
  const searchUrl = RELAY + '?action=search&keywords=' + encodeURIComponent(keyword) + '&page=1';
  // 中转会偶发 5xx/超时；一次失败在预算内重试一次，已超时则直接抛出不再等 400ms。
  let search = null;
  for (let attempt = 0; attempt < 2 && !search; attempt++) {
    try {
      search = await json(searchUrl, { timeout: left() });
    } catch (error) {
      if (attempt === 1) throw error;
      if (Date.now() >= until) throw error;
      log('lyric: qishu search retry after ' + ((error && error.message) || error));
      const sleepMs = Math.min(400, Math.max(0, until - Date.now()));
      if (sleepMs <= 0) throw error;
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }
  const list = (search && Array.isArray(search.list)) ? search.list : [];
  if (!list.length) { log('lyric: qishu has no match for ' + keyword); return null; }

  const want = normalize(title);
  const who = normalize(artist);
  const scored = list.map((item) => {
    const name = normalize(item.name);
    const singer = normalize(item.artist);
    let score = 0;
    if (name === want) score += 2; else if (name.includes(want) || want.includes(name)) score += 1;
    if (who && (singer.includes(who) || who.includes(singer.slice(0, who.length)))) score += 1;
    // 时长只是参考：跨版本时它必然不同，所以只用来在同名候选里挑更像的那个。
    const ms = Number(item.duration) || 0;
    const delta = durationMs && ms ? Math.abs(ms - durationMs) : Infinity;
    if (delta < 3000) score += 1;
    return { item, score, delta };
  }).sort((a, b) => (b.score - a.score) || (a.delta - b.delta));

  // 时长闸门：汽水那份和这首歌**不是同一版录音**时，行内分布不能拿来用。
  // 实测《海阔天空》库里 5:26、汽水 4:00，文字一样但整首只对齐 59% —— 硬套就是错轴。
  // 两边时长都知道时，差超过 5 秒就宁可不做（退回行级均分，至少不会越弄越歪）。
  const best = scored[0];
  if (!best || best.score < 2) { log('lyric: qishu match too weak for ' + keyword); return null; }
  if (durationMs && Number(best.item.duration) && Math.abs(Number(best.item.duration) - durationMs) > 5000) {
    log('lyric: qishu ' + best.item.id + ' is a different version ('
        + Math.round(Number(best.item.duration) / 1000) + 's vs our ' + Math.round(durationMs / 1000) + 's), skipped');   // 都是毫秒进、秒出
    return null;
  }

  const searchMs = Date.now() - startedAt;
  const seo = await json(SEO + '?track_id=' + encodeURIComponent(String(best.item.id)),
    { timeout: left(), referer: 'https://music.douyin.com/' });
  const lyric = seo && seo.lyric;
  const content = lyric && typeof lyric.content === 'string' ? lyric.content : '';
  if (!content || !/^\[\d+,\d+\]/m.test(content)) {
    log('lyric: qishu ' + best.item.id + ' has no word track (' + (lyric && lyric.type) + ')');
    return null;
  }
  log('lyric: qishu hop ' + searchMs + 'ms search + ' + (Date.now() - startedAt - searchMs)
      + 'ms lyrics (track ' + best.item.id + ')');
  return { id: String(best.item.id), krc: content, name: best.item.name || '' };
}

/**
 * 「换源」时人可能粘的是分享链接，也可能只粘了 id。汽水的 id 是长数字串，
 * 链接里一般也带着它，所以直接抽最长的数字段；抽不到就当没给。
 */
export function trackIdFrom(text) {
  const value = String(text || '').trim();
  if (!value) return '';
  if (/^\d{6,}$/.test(value)) return value;
  const digits = value.match(/\d{8,}/g);
  return digits ? digits.sort((a, b) => b.length - a.length)[0] : '';
}

function isRelayNetworkOr5xx(error) {
  if (!error) return false;
  const status = Number(error.statusCode || error.status || 0);
  if (status >= 400 && status < 500) return false;
  const msg = String(error.message || error || '');
  if (/^HTTP\s+4\d\d\b/i.test(msg)) return false;
  return true;
}

/** createApi 要用的那个服务：开关由内核传进来，关着就整个不建。 */
export function createQishuLyric({ json, log = () => {}, cooldownMs = RELAY_COOLDOWN_MS, now = Date.now }) {
  let relayFailCount = 0;
  let relayCooldownUntil = 0;

  return {
    /** 就地增强 doc，返回 { ok, id, matched } —— 失败也在返回值里说清楚。 */
    async enhance(doc, info, forced) {
      const title = info && (info.name || info.title || '');
      const artist = info && (info.singer || info.artist || '');
      // 内核传的 interval 是**秒**（TrackQuery 里 round(ms/1000)），汽水给的是毫秒。
      // 不换算的话下面那个时长闸门会把每一首都判成「另一版」——踩过。
      const raw = Number(info && info.interval) || 0;
      const durationMs = raw > 0 && raw < 10000 ? raw * 1000 : raw;

      // forced：手动指定了汽水那首歌（id 或分享链接）——直连官方，不走中转也不受中转熔断影响。
      if (forced) {
        try {
          const found = await fetchQishuById({ id: forced, json, log });
          if (!found) return { ok: false, reason: 'no match' };
          const matched = applyKrc(doc, parseQishuKrc(found.krc));
          if (!matched) { log('lyric: qishu ' + found.id + ' words did not line up'); return { ok: false, reason: 'no line matched' }; }
          log('lyric: qishu ' + found.id + ' word timing applied to ' + matched + ' line(s)');
          return { ok: true, id: found.id, matched };
        } catch (error) {
          log('lyric: qishu failed - ' + ((error && error.message) || error));
          return { ok: false, reason: 'error' };
        }
      }

      const currentTime = now();
      if (relayCooldownUntil > currentTime) {
        log('lyric: qishu relay circuit open (' + Math.ceil((relayCooldownUntil - currentTime) / 1000) + 's left)');
        return { ok: false, reason: 'circuit_open' };
      }

      let relayCalled = false;
      let relaySucceeded = false;
      let relayError = null;
      const trackedJson = async (targetUrl, opts) => {
        const isRelay = typeof targetUrl === 'string' && targetUrl.startsWith(RELAY);
        if (isRelay) relayCalled = true;
        try {
          const res = await json(targetUrl, opts);
          if (isRelay) relaySucceeded = true;
          return res;
        } catch (err) {
          if (isRelay) relayError = err;
          throw err;
        }
      };

      try {
        const found = await fetchQishuKrc({ title, artist, durationMs, json: trackedJson, log });
        if (relaySucceeded) {
          relayFailCount = 0;
          relayCooldownUntil = 0;
        }
        if (!found) return { ok: false, reason: 'no match' };
        const matched = applyKrc(doc, parseQishuKrc(found.krc));
        if (!matched) { log('lyric: qishu ' + found.id + ' words did not line up'); return { ok: false, reason: 'no line matched' }; }
        log('lyric: qishu ' + found.id + ' word timing applied to ' + matched + ' line(s)');
        return { ok: true, id: found.id, matched };
      } catch (error) {
        if (relaySucceeded) {
          relayFailCount = 0;
          relayCooldownUntil = 0;
        } else if (relayCalled && isRelayNetworkOr5xx(relayError || error)) {
          relayFailCount++;
          if (relayFailCount >= RELAY_FAIL_THRESHOLD) {
            relayCooldownUntil = now() + cooldownMs;
            log('lyric: qishu relay circuit tripped for ' + Math.round(cooldownMs / 1000) + 's');
          }
        }
        log('lyric: qishu failed - ' + ((error && error.message) || error));
        return { ok: false, reason: 'error' };
      }
    },
  };
}
