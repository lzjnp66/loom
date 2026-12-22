/* 企鹅壁纸 · 歌词层（注入式，无依赖）
 *
 * 由内核推消息驱动，自己从不在页面上累加时间：
 *   收 {"type":"penguin-clock","positionMs":..,"playing":bool,"durationMs":..,"clockHz":..}
 *       M22 起可选带音频字段：bands[8]/energy/beat/audioIndex（分析就绪）或 audioPending:true
 *       （分析中/软关）；--no-audio 与老内核什么都不带。映射与降级见下方 audio 段。
 *       M23 起再可选带 styleIntensity（自动风格强度 0.5..1.4，乘在脉冲/粒子柱上；缺省=1）。
 *       M34 起再可选带 motion（1=动效开，0=用户按了「暂停动画」；缺省=1，老内核没有）。
 *       动效无障碍两条轴任何一条说停就停：系统 prefers-reduced-motion（matchMedia 实时读）
 *       与 motion 字段。停的只是装饰动效（粒子柱/呼吸缩放/beat 击打/光晕脉冲），歌词文字
 *       与已唱高亮照常画（必要内容），元素停在终态（全不透明），见下方 motion 段。
 *   收 {"type":"penguin-lyric","doc":{schema,offsetMs,lines:[{text,start,end,words:[{text,start,end}]}]}}
 * 每秒回一条 {"type":"penguin-ack","positionMs":..} 让内核量漂移。
 *
 * 用在两种地方：演示页直接 <script> 引入；真实场景壁纸由内核 AddScriptToExecuteOnDocumentCreated
 * 注入到第三方页面里，因此这里不能依赖页面自己的任何东西。
 */
(function () {
  if (window.penguinLyric) return;

  var VERSION = 'penguin.lyric/1';

  // ---------------------------------------------------------------- clock

  var clock = { pos: 0, at: 0, playing: false, duration: 0, speed: 1, seen: false };
  // M25（§8.9）：累计收到的 penguin-clock 条数，随 ack 上报（可选字段，老内核不认识就忽略）。
  // 内核把它追加进 drift 日志，验收据此量桌面页实收帧率；插值算法本身与频率无关，不变。
  var clocks = 0;

  function now() {
    return window.performance && performance.now ? performance.now() : Date.now();
  }

  function position() {
    if (!clock.seen) return 0;
    if (!clock.playing) return clock.pos;
    return clock.pos + (now() - clock.at) * (clock.speed || 1);
  }

  function setClock(message) {
    var prevPos = clock.pos;
    var prevPlaying = clock.playing;
    var prevDuration = clock.duration;
    var prevSpeed = clock.speed;
    var prevMotion = motionIni;
    var wasSeen = clock.seen;

    var pos = Number(message.positionMs) || 0;
    clock.duration = Number(message.durationMs) || 0;
    clock.playing = !!message.playing;
    var spd = Number(message.speed);
    clock.speed = (isFinite(spd) && spd > 0) ? spd : 1;
    // A seek or a pause lands here: trust the host, never our own accumulated time.
    clock.pos = pos;
    clock.at = now();
    clock.seen = true;
    // M34（可选字段，老内核没有）：用户「暂停动画」按钮的状态（ini ui_motion）。
    if (typeof message.motion === 'number' || typeof message.motion === 'boolean')
      motionIni = message.motion !== 0 && message.motion !== false;
    var audioChanged = updateAudio(message);
    var changed = !wasSeen || clock.pos !== prevPos || clock.playing !== prevPlaying
      || clock.duration !== prevDuration || clock.speed !== prevSpeed || motionIni !== prevMotion || audioChanged;
    if (doc && (clock.playing || changed || !audioSettled())) {
      dirty = true;
      scheduleDraw();
    }
  }

  // ---------------------------------------------------------------- motion (M34)
  // 动效无障碍（WCAG 2.2.2 + motion 指南）：canvas 动画由 JS 驱动，CSS 媒体查询管不到，
  // 这里自己读两条轴——① 系统 prefers-reduced-motion（matchMedia，每帧实时读，系统设置
  // 变化立刻生效）；② 用户暂停（ini ui_motion，内核搭 penguin-clock 的 motion 字段下发）。
  // 任何一条说停，装饰动效（粒子柱/呼吸缩放/beat 击打/光晕）就停；歌词文字与已唱高亮
  // 是必要内容照常画，且停在终态（全不透明，不留 opacity:0）。缺省动效开（老内核兼容）。
  var motionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  var motionIni = true;
  var lastRenderPulse = 0;

  function motionOn() {
    return motionIni && !(motionQuery && motionQuery.matches);
  }

  function onMotionPrefChange() {
    if (doc) {
      dirty = true;
      scheduleDraw();
    }
  }
  if (motionQuery) {
    if (motionQuery.addEventListener) motionQuery.addEventListener('change', onMotionPrefChange);
    else if (motionQuery.addListener) motionQuery.addListener(onMotionPrefChange);
  }

  // ---------------------------------------------------------------- doc

  var doc = null;
  var wordSweep = true;      // 文档说 wordByWord=false（行内是均分假时间）时不做字级扫光
  var dirty = true;
  var rafId = 0;
  var drawCount = 0;

  function scheduleDraw() {
    if (!rafId) rafId = requestAnimationFrame(draw);
  }

  function setDoc(next) {
    if (!next || !next.lines || !next.lines.length) {
      doc = null;
      resetAudio();          // 没有文档 = 静态档，音频值一并清掉
      dirty = true;
      scheduleDraw();
      return;
    }
    var offset = Number(next.offsetMs) || 0;
    // 逐字轨（wordByWord）是唱片/平台给的真时间；false 表示行内是按字数均分的假时间。
    // 假时间就别做字级扫光——那是在骗人（2026-11-26 用户拍的板）：整行亮，不做半行。
    wordSweep = !(next.source && next.source.wordByWord === false);
    doc = {
      offsetMs: offset,
      lines: next.lines.map(function (line) {
        var start = Number(line.start) || 0;
        var end = Number(line.end) || (start + 2);
        var words = (line.words && line.words.length ? line.words : null) || synthesize(line.text, start, end);
        return { text: line.text || '', start: start, end: end, words: words, translation: line.translation || '' };
      })
    };
    audio.mode = audioModeOf();   // 文档到位后档位可能从 static 升回 bands/beat/words
    dirty = true;
    scheduleDraw();
  }

  // Line-level lyrics still get a usable word timeline: spread the text evenly, then push each
  // word's box by its share of the punctuation pauses (comma/period get a little more room).
  function synthesize(text, start, end) {
    var chars = String(text || '').split('');
    if (!chars.length) return [{ text: '', start: start, end: end }];
    var weights = chars.map(function (c) { return /[,，、;；]/.test(c) ? 2 : (/[.。!！?？]/.test(c) ? 3 : 1); });
    var total = weights.reduce(function (a, b) { return a + b; }, 0);
    var span = Math.max(0.2, end - start);
    var words = [];
    var t = start;
    for (var i = 0; i < chars.length; i++) {
      var d = span * weights[i] / total;
      words.push({ text: chars[i], start: t, end: t + d });
      t += d;
    }
    return words;
  }

  // ---------------------------------------------------------------- beat
  // 节拍层（M21）：没有音频也能动。词时间就是节拍源——每个字开始的那一刻算一记击打，
  // 用指数衰减折成 0..1 的脉冲；行首那一记更重。M22 已把真频段挂上 penguin-clock
  // （bands/energy/beat，见下方 audio 段）；这一层是 audioPending / 无音频字段时的兜底。

  var BEAT_DECAY = 0.34;         // 秒：中文一句里相邻字大概这个间隔
  var BEAT_LINE_WEIGHT = 1.0;    // 行首
  var BEAT_WORD_WEIGHT = 0.62;   // 句中每个字

  function lineBeat(line, t) {
    if (!line || !line.words || !line.words.length) return 0;
    var startedAt = -1;
    var weight = 0;
    for (var i = 0; i < line.words.length; i++) {
      var start = line.words[i].start;
      if (start > t) break;
      startedAt = start;
      weight = BEAT_WORD_WEIGHT;
    }
    if (line.start <= t && (startedAt < 0 || line.start >= startedAt)) {
      startedAt = line.start;
      weight = BEAT_LINE_WEIGHT;
    }
    if (startedAt < 0 || startedAt > t) return 0;
    return weight * Math.exp(-(t - startedAt) / BEAT_DECAY);
  }

  // ---------------------------------------------------------------- audio (M22)
  // v1 §5.6 的默认映射（内核只给原始值，平滑与映射都在渲染器侧）：
  //   energy(0..255) → 呼吸/缩放（沿用 M21 的涨缩门限 2.2%，光晕/阴影同一套公式）
  //   bands[8](各 0..255) → 8 个粒子柱的高度/色相（低频青 → 高频紫，对数频段顺序）
  //   beat(0/1) → 一记击打：权重 1.0、按 M21 的 BEAT_DECAY=0.34s 指数衰减（不是硬切）
  // 降级链（v1 §5.7，四档都要能跑）：
  //   bands  分析就绪：bands+energy+beat 全在 → 真频段映射
  //   beat   只有 beat 字段（没有 bands/energy）→ 只用节拍脉冲，不画粒子柱
  //   words  audioPending:true 或压根没有音频字段（分析中/软关/--no-audio/老内核）
  //          → 退回 M21 词时间节拍层；**pending 期间绝不沿用上一帧的音频值**
  //   static 没有歌词文档 → 什么都不画
  // 暂停冻结：beat 包络按 position()（唯一真相）算，暂停时 t 不走，包络不衰减；
  // energy/bands 朝内核给的同一帧平滑收敛后静止。性能预算（v1 §5.8/§6.1）：粒子柱
  // 只是 8 个 fillRect，不开 shadowBlur/filter；光晕仍只画在当前行附近。

  var AUDIO_SMOOTH = 0.18;       // 秒：平滑时间常数（渲染器侧默认，教程里可调）
  var AUDIO_BAR_HUE0 = 190;      // 第 0 段（低频）色相：青
  var AUDIO_BAR_HUE_STEP = 16;   // 每段往紫走 16°（8 段 190..302）
  var AUDIO_EPS = 0.001;         // 平滑收敛判定阈值

  var audio = {
    mode: 'static', pending: false, index: -1,
    hasBands: false, hasBeat: false,
    energy: 0, bands: [0, 0, 0, 0, 0, 0, 0, 0],   // 平滑后的 0..1
    rawEnergy: 0, rawBands: [0, 0, 0, 0, 0, 0, 0, 0],
    beatAt: -1, beatIndex: -1,
    intensity: 1        // M23：自动风格强度（styleIntensity，0.5..1.4；缺省/老内核=1）
  };

  function clamp01(v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }

  function audioSettled() {
    if (Math.abs(audio.rawEnergy - audio.energy) > AUDIO_EPS) return false;
    for (var i = 0; i < 8; i++) {
      if (Math.abs(audio.rawBands[i] - audio.bands[i]) > AUDIO_EPS) return false;
    }
    return true;
  }

  function snapAudio() {
    audio.energy = audio.rawEnergy;
    for (var i = 0; i < 8; i++) audio.bands[i] = audio.rawBands[i];
  }

  function audioModeOf() {
    if (!doc) return 'static';
    if (audio.pending || (!audio.hasBands && !audio.hasBeat)) return 'words';
    return audio.hasBands ? 'bands' : 'beat';
  }

  function resetAudio() {
    audio.pending = false; audio.index = -1;
    audio.hasBands = false; audio.hasBeat = false;
    audio.energy = 0; audio.rawEnergy = 0;
    audio.beatAt = -1; audio.beatIndex = -1;
    audio.intensity = 1;   // M23：pending/无字段先回 1，绝不沿用上一首的强度
    for (var i = 0; i < 8; i++) { audio.bands[i] = 0; audio.rawBands[i] = 0; }
    audio.mode = audioModeOf();
  }

  function updateAudio(message) {
    var prevMode = audio.mode;
    var prevPending = audio.pending;
    var prevIntensity = audio.intensity;
    var prevBeatAt = audio.beatAt;
    var prevRawE = audio.rawEnergy;
    var prevRawB = audio.rawBands.slice();

    if (message.audioPending) { resetAudio(); audio.pending = true; audio.mode = audioModeOf(); return prevMode !== audio.mode || !prevPending || prevRawE !== 0 || prevBeatAt !== -1; }
    var hasBands = message.bands && message.bands.length === 8
      && typeof message.energy === 'number';
    var hasBeat = typeof message.beat === 'number';
    if (!hasBands && !hasBeat) { resetAudio(); return prevMode !== audio.mode || prevPending || prevRawE !== 0 || prevBeatAt !== -1; }   // 老内核 / --no-audio：无音频字段
    audio.pending = false;
    audio.hasBands = !!hasBands; audio.hasBeat = hasBeat;
    audio.index = typeof message.audioIndex === 'number' ? message.audioIndex : -1;
    var changed = prevPending || prevMode !== audioModeOf();
    if (hasBands) {
      var nextE = clamp01(message.energy / 255);
      if (nextE !== prevRawE) changed = true;
      audio.rawEnergy = nextE;
      for (var i = 0; i < 8; i++) {
        var nextB = clamp01((Number(message.bands[i]) || 0) / 255);
        if (nextB !== prevRawB[i]) changed = true;
        audio.rawBands[i] = nextB;
      }
    } else {
      if (prevRawE !== 0) changed = true;
      audio.rawEnergy = 0;
      for (var j = 0; j < 8; j++) {
        if (prevRawB[j] !== 0) changed = true;
        audio.rawBands[j] = 0;
      }
    }
    audio.mode = audioModeOf();
    if (audio.mode !== prevMode) changed = true;
    // M23（可选字段，老内核没有）：整首歌的自动风格强度，乘在脉冲与粒子柱高度上。
    if (typeof message.styleIntensity === 'number' && isFinite(message.styleIntensity)) {
      var nextInt = Math.min(1.4, Math.max(0.5, message.styleIntensity));
      if (nextInt !== prevIntensity) changed = true;
      audio.intensity = nextInt;
    }
    // beat=1 且是新的一帧才算一记击打；包络起点记在位置时间上（暂停即冻结）。
    if (message.beat === 1 && audio.index !== audio.beatIndex) {
      audio.beatIndex = audio.index;
      audio.beatAt = position() / 1000;
      if (audio.beatAt !== prevBeatAt) changed = true;
    }
    return changed;
  }

  // 每帧把原始值朝目标平滑一步（dt 秒）。暂停时目标不变 → 收敛后静止。
  function smoothAudio(dt) {
    var k = 1 - Math.exp(-Math.min(0.1, Math.max(0, dt)) / AUDIO_SMOOTH);
    audio.energy += (audio.rawEnergy - audio.energy) * k;
    for (var i = 0; i < 8; i++) audio.bands[i] += (audio.rawBands[i] - audio.bands[i]) * k;
  }

  // 真音频脉冲 = max(能量呼吸, beat 包络)，0..1——与 M21 脉冲同一个量纲，
  // 下游的涨缩/光晕/阴影门限（0.01 / 0.45 等）原样复用，不另起一套。
  function audioPulse(t) {
    var env = audio.beatAt >= 0 ? Math.exp(-(t - audio.beatAt) / BEAT_DECAY) : 0;
    if (env < 0.001) env = 0;
    return Math.min(1, Math.max(audio.energy, env));
  }

  // bands → 8 个粒子柱：高度 = 频段值 × 上限，色相按段序从青到紫。
  // 只画在屏幕底部一条窄带里（歌词行在 0.80h，翻译约 0.85h，互不打架）。
  function drawAudioBars(w, h) {
    if (!motionOn()) return;   // M34：粒子柱是持续动画，动效暂停/系统减弱时不画
    if (audio.mode !== 'bands') return;
    var bw = Math.round(w * 0.045), gap = Math.round(w * 0.012);
    var x0 = Math.round((w - (8 * bw + 7 * gap)) / 2);
    var baseY = Math.round(h * 0.985), maxH = h * 0.068 * audio.intensity;   // M23 强度
    ctx.save();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = 'rgba(8,12,22,0.48)';
    for (var i = 0; i < 8; i++) {
      var v = audio.bands[i];
      var bh = Math.max(3, Math.round(maxH * v));
      var bx = x0 + i * (bw + gap);
      var by = baseY - bh;
      ctx.fillStyle = 'hsla(' + (AUDIO_BAR_HUE0 + i * AUDIO_BAR_HUE_STEP) + ',88%,'
        + Math.round(54 + 24 * v) + '%,' + (0.45 + 0.50 * v).toFixed(3) + ')';
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeRect(bx + 0.5, by + 0.5, Math.max(1, bw - 1), Math.max(1, bh - 1));
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------- canvas

  var canvas = null, ctx = null, dpr = 1, lastDrawAt = 0;

  function mount() {
    if (canvas) return;
    canvas = document.createElement('canvas');
    canvas.id = 'penguin-lyric-layer';
    canvas.setAttribute('aria-hidden', 'true');
    var s = canvas.style;
    s.position = 'fixed';
    s.left = '0';
    s.top = '0';
    s.width = '100%';
    s.height = '100%';
    s.pointerEvents = 'none';       // never eat the wallpaper's own clicks
    s.zIndex = '2147483000';
    s.contain = 'strict';
    (document.body || document.documentElement).appendChild(canvas);
    ctx = canvas.getContext('2d');
    resize();
    dirty = true;
    scheduleDraw();
  }

  function resize() {
    if (!canvas) return;
    dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(innerWidth * dpr);
    canvas.height = Math.round(innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    dirty = true;
    scheduleDraw();
  }

  addEventListener('resize', resize);

  // ---------------------------------------------------------------- draw

  function currentIndex(t) {
    if (!doc) return -1;
    var lines = doc.lines;
    var offset = doc.offsetMs / 1000;      // LyricDoc times are seconds, the clock is milliseconds
    for (var i = lines.length - 1; i >= 0; i--) {
      if (t >= lines[i].start - offset) return i;
    }
    return -1;
  }

  function fitFont(text, maxWidth, size) {
    var font = '700 ' + size + 'px "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';
    ctx.font = font;
    var width = ctx.measureText(text).width;
    if (width <= maxWidth) return font;
    var scaled = Math.max(14, Math.floor(size * maxWidth / width));
    return '700 ' + scaled + 'px "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';
  }

  function draw() {
    rafId = 0;
    if (!canvas || !ctx) return;
    drawCount++;
    if (!doc) {
      if (dirty) { ctx.clearRect(0, 0, innerWidth, innerHeight); dirty = false; }
      lastDrawAt = 0;
      return;
    }
    dirty = false;

    var t = position() / 1000;
    var w = innerWidth, h = innerHeight;
    var lines = doc.lines;
    var idx = currentIndex(t);

    var at = now();
    smoothAudio((at - (lastDrawAt || at)) / 1000);
    lastDrawAt = at;
    var settled = audioSettled();
    if (!clock.playing && settled) snapAudio();

    ctx.clearRect(0, 0, w, h);
    if (idx < 0) {
      drawAudioBars(w, h);
    } else {
      var size = Math.max(18, Math.round(h * 0.055));
      var baseY = h * 0.80;
      var gap = Math.round(size * 1.75);

      // One line above: dim, for context.
      if (idx > 0) {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = fitFont(lines[idx - 1].text, w * 0.82, Math.round(size * 0.82));
        ctx.fillStyle = 'rgba(255,255,255,0.26)';
        ctx.shadowBlur = 0;
        ctx.fillText(lines[idx - 1].text, w / 2, baseY - gap);
      }

      var line = lines[idx];
      // 脉冲来源按降级链选：真频段（bands/beat 档）用音频能量与节拍包络，
      // words 档（audioPending / 无音频字段）退回 M21 词时间——这一句每唱到一个字
      // 就亮一下，行首最亮，字与字之间自然衰减。两档同一个 0..1 量纲，门限共用。
      // M34：动效暂停/系统减弱时脉冲归零——呼吸缩放、光晕、beat 击打全停，文字停在终态。
      var pulse = motionOn()
        ? ((audio.mode === 'bands' || audio.mode === 'beat') ? audioPulse(t) : lineBeat(line, t)) * audio.intensity   // M23 强度
        : 0;
      lastRenderPulse = pulse;   // M34：门控后真正画出去的脉冲（audio() 快照可验动效是否真停）
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.font = fitFont(line.text, w * 0.9, size);

      var full = line.text;
      var fullWidth = ctx.measureText(full).width;
      var x = (w - fullWidth) / 2;
      var y = baseY;

      // 节拍层：字的时间在跑，画面就跟着呼吸——一句里每唱一个字都有一次轻微的涨缩与光晕。
      // 只在这一行附近画，不整屏开阴影，30 fps 下开销可以忽略。
      if (pulse > 0.01) {
        var radius = size * (2.4 + 1.2 * pulse);
        var halo = ctx.createRadialGradient(w / 2, y, 0, w / 2, y, radius);
        halo.addColorStop(0, 'rgba(120,220,255,' + (0.15 * pulse).toFixed(3) + ')');
        halo.addColorStop(1, 'rgba(120,220,255,0)');
        ctx.save();
        ctx.fillStyle = halo;
        ctx.fillRect(w / 2 - radius, y - radius, radius * 2, radius * 2);
        ctx.restore();
      }

      var beatScale = 1 + 0.022 * pulse;
      ctx.save();
      ctx.translate(w / 2, y);
      ctx.scale(beatScale, beatScale);
      ctx.translate(-w / 2, -y);

      // Base layer: everything dim.
      ctx.fillStyle = 'rgba(255,255,255,0.42)';
      ctx.fillText(full, x, y);

      // Sung part: walk the words, clip to the width reached so far.
      // 没有逐字轨时不做这趟逐字 —— 直接整行点亮（见 wordSweep）。
      var sungWidth = 0;
      if (!wordSweep) {
        sungWidth = t >= line.start ? ctx.measureText(full).width : 0;
      } else for (var i = 0; i < line.words.length; i++) {
        var word = line.words[i];
        var width = ctx.measureText(word.text).width;
        if (t >= word.end) { sungWidth += width; continue; }
        if (t > word.start) {
          var part = (t - word.start) / Math.max(0.001, word.end - word.start);
          sungWidth += width * Math.max(0, Math.min(1, part));
        }
        break;
      }

      if (sungWidth > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x - 2, y - size, sungWidth + 4, size * 2);
        ctx.clip();
        ctx.fillStyle = pulse > 0.45 ? '#b6f0ff' : '#8fe6ff';
        ctx.shadowColor = 'rgba(120,220,255,0.85)';
        ctx.shadowBlur = Math.round(size * (0.4 + 0.6 * pulse));
        ctx.textAlign = 'left';
        ctx.fillText(full, x, y);
        ctx.restore();
      }

      ctx.restore();

      // 真频段档：屏幕底部那条 8 粒子柱（bands → 高度/色相）。words/beat/static 档不画。
      drawAudioBars(w, h);

      if (line.translation) {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = '400 ' + Math.round(size * 0.52) + 'px "Microsoft YaHei", "PingFang SC", sans-serif';
        ctx.fillStyle = 'rgba(255,255,255,0.55)';
        ctx.shadowBlur = 0;
        ctx.fillText(line.translation, w / 2, y + Math.round(size * 0.95));
      }
    }

    if (clock.playing || dirty || !settled) scheduleDraw();
    else lastDrawAt = 0;
  }

  // ---------------------------------------------------------------- host channel

  function connect() {
    if (!window.chrome || !window.chrome.webview || !window.chrome.webview.addEventListener) return false;
    window.chrome.webview.addEventListener('message', function (event) {
      var message = event.data;
      if (!message || !message.type) return;
      if (message.type === 'penguin-clock') { clocks++; setClock(message); }
      else if (message.type === 'penguin-lyric') setDoc(message.doc);
    });
    return true;
  }

  function ack() {
    if (!window.chrome || !window.chrome.webview || !window.chrome.webview.postMessage) return;
    try {
      var p = position();
      window.chrome.webview.postMessage(JSON.stringify({
        type: 'penguin-ack',
        version: VERSION,
        positionMs: p,
        clocks: clocks,
        // M22：当前降级档位（bands/beat/words/static），可选字段——内核记进 drift 日志，
        // 老内核不认识就忽略。验收靠它证明「渲染器真的在用音频」而不是只看内核下发。
        audioMode: audio.mode,
        // M34：当前动效状态（两条轴合成后），可选字段——内核记进 drift 日志（motion=0/1）。
        motion: motionOn() ? 1 : 0,
        index: currentIndex(p / 1000),
        offsetMs: doc ? doc.offsetMs : null,
        lines: doc ? doc.lines.length : 0,
        first: doc && doc.lines.length ? doc.lines[0].start : null,
        last: doc && doc.lines.length ? doc.lines[doc.lines.length - 1].start : null,
        seen: clock.seen
      }));
    } catch (e) { }
  }

  window.penguinLyric = {
    version: VERSION,
    setClock: setClock,
    setDoc: setDoc,
    position: position,
    hasDoc: function () { return !!doc; },
    // 节拍层对外的读法：beat() 给当前时刻的脉冲，beat(t) 给任意秒数的脉冲（秒，和词一样）。
    // 自测和"能不能动"的检查都靠它，别的渲染器也可以照这个套路自己算。
    beat: function (seconds) {
      if (!doc) return 0;
      var t = typeof seconds === 'number' ? seconds : position() / 1000;
      var idx = currentIndex(t);
      return idx < 0 ? 0 : lineBeat(doc.lines[idx], t);
    },
    // M22 音频状态的只读快照（附加 API，契约仍是 penguin.lyric/1）：
    // mode 四档降级；energy/bands 是平滑后的 0..255；pulse 是当前合成脉冲 0..1。
    audio: function () {
      var t = position() / 1000;
      var bands = [];
      for (var i = 0; i < 8; i++) bands.push(Math.round(audio.bands[i] * 255));
      return {
        mode: audio.mode, pending: audio.pending, audioIndex: audio.index,
        energy: Math.round(audio.energy * 255), bands: bands,
        pulse: +((audio.mode === 'bands' || audio.mode === 'beat') ? audioPulse(t) : 0).toFixed(4),
        intensity: audio.intensity,   // M23：当前自动风格强度（快照只加不改）
        motion: motionOn() ? 1 : 0,   // M34：动效两条轴合成后的状态（快照只加不改）
        renderPulse: +lastRenderPulse.toFixed(4)   // M34：门控后真正画出去的脉冲（0=动效真停了）
      };
    },
    idleStats: function () { return { raf: !!rafId, draws: drawCount }; }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
  connect();
  setInterval(ack, 1000);
  scheduleDraw();
})();
