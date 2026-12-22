/* Loom · 逐字歌词打歌台前端控制器与 60fps DPI 自适应波形时间轴 */
(function () {
  'use strict';

  var Core = window.TapperCore;
  var host = window.penguinTapper || null;

  var $ = function (id) { return document.getElementById(id); };
  var shell = $('shell');
  var lineListEl = $('lineList');
  var stagePrevEl = $('stagePrev');
  var stageCurrentEl = $('stageCurrent');
  var stageTransEl = $('stageTrans');
  var stageNextEl = $('stageNext');
  var progressPillEl = $('progressPill');
  var trackTitleEl = $('trackTitle');
  var trackSubEl = $('trackSub');
  var clockReadoutEl = $('clockReadout');
  var statusToastEl = $('statusToast');
  var tlStatusEl = $('tlStatus');
  var wiWordEl = $('wiWord');
  var wiTimeEl = $('wiTime');
  var draftBannerEl = $('draftBanner');
  var draftBannerTextEl = $('draftBannerText');
  var canvas = $('timelineCanvas');
  var canvasWrap = $('canvasWrap');
  var ctx = canvas ? canvas.getContext('2d') : null;

  var engine = new Core.TapperEngine();

  var app = {
    track: null,
    trackKey: '',
    playing: false,
    durationMs: 0,
    speed: 1,
    clockPosMs: 0,
    clockAt: performance.now(),
    latencyMs: Core.DEFAULT_LATENCY_MS,
    tapMode: 'hold',
    topmost: true,
    previewOn: true,
    loopLine: false,
    mode: 'tap',
    zoomPxPerSec: 140,
    envelope: null,
    pendingDraft: null,
    dirty: false,
    formalLoadedForKey: '',
    toastTimer: 0,
    previewTimer: 0,
    dirtyMirrorTimer: 0,
    autoDraftTimer: 0,
    resizing: false,
    dragState: null,
    rafId: 0,
    lastClockBucket: -1,
    lastSeekLoopAt: 0
  };

  function nowMs() {
    return (window.performance && performance.now) ? performance.now() : Date.now();
  }

  function currentPosMs() {
    var pos = app.playing ? app.clockPosMs + (nowMs() - app.clockAt) * (app.speed || 1) : app.clockPosMs;
    if (pos < 0) pos = 0;
    if (app.durationMs > 0 && pos > app.durationMs) pos = app.durationMs;
    return pos;
  }

  function fmtClock(ms) {
    var total = Math.max(0, Number(ms) || 0);
    var m = Math.floor(total / 60000);
    var s = (total % 60000) / 1000;
    var mm = m < 10 ? '0' + m : String(m);
    var ss = s < 10 ? '0' + s.toFixed(2) : s.toFixed(2);
    return mm + ':' + ss;
  }

  function showToast(text, isWarn) {
    if (!statusToastEl) return;
    statusToastEl.textContent = text || '';
    statusToastEl.classList.toggle('warn', !!isWarn);
    clearTimeout(app.toastTimer);
    if (text) {
      app.toastTimer = setTimeout(function () {
        statusToastEl.textContent = '';
      }, 3200);
    }
  }

  function trackKeyOf(track) {
    if (!track || !track.source || !track.id) return '';
    return String(track.source) + ':' + String(track.id);
  }

  function applyTheme(accent, motion) {
    if (accent && typeof accent === 'string' && accent[0] === '#') {
      document.documentElement.style.setProperty('--accent', accent);
    }
    if (motion === 0 || motion === false) {
      document.body.classList.add('motion-off');
    } else if (motion === 1 || motion === true) {
      document.body.classList.remove('motion-off');
    }
  }

  function syncPrefsUI() {
    var rngLat = $('rngLatency');
    var lblLat = $('lblLatency');
    if (rngLat) rngLat.value = String(app.latencyMs);
    if (lblLat) lblLat.textContent = app.latencyMs + 'ms';

    var modeBtns = document.querySelectorAll('[data-tap-mode]');
    for (var i = 0; i < modeBtns.length; i++) {
      modeBtns[i].classList.toggle('active', modeBtns[i].getAttribute('data-tap-mode') === app.tapMode);
    }

    var tmBtn = $('btnTopmost');
    if (tmBtn) tmBtn.classList.toggle('active', !!app.topmost);

    var prBtn = $('btnPreview');
    if (prBtn) prBtn.classList.toggle('active', !!app.previewOn);

    var lpBtn = $('btnLoopLine');
    if (lpBtn) lpBtn.classList.toggle('active', !!app.loopLine);

    var spdBtns = document.querySelectorAll('[data-speed]');
    for (var s = 0; s < spdBtns.length; s++) {
      var v = Number(spdBtns[s].getAttribute('data-speed'));
      spdBtns[s].classList.toggle('active', Math.abs(v - app.speed) < 0.01);
    }
  }

  function renderHeader() {
    if (app.track) {
      trackTitleEl.textContent = app.track.name || app.track.id || '未知曲目';
      trackSubEl.textContent = [app.track.singer || '未知歌手', app.track.album || ''].filter(Boolean).join(' · ');
    } else {
      trackTitleEl.textContent = '暂无播放曲目';
      trackSubEl.textContent = '可在左侧粘贴纯文本或导入歌词文件';
    }
    var p = engine.getProgress();
    progressPillEl.textContent = '已打 ' + p.doneLines + '/' + p.totalLines + ' 句';
    $('btnPlayPause').textContent = app.playing ? '暂停' : '播放';
    $('btnUndoStack').disabled = !engine.canUndo();
    $('btnRedoStack').disabled = !engine.canRedo();
  }

  function renderLineList() {
    var lines = engine.state.lines;
    if (!lines.length) {
      lineListEl.innerHTML = '<div style="padding:18px 10px;color:var(--text-dim);font-size:11.5px;text-align:center;">暂无歌词<br>点击上方「贴词 / 编辑」或「导入文本…」</div>';
      return;
    }
    var curLi = engine.state.cursor.line;
    var frag = document.createDocumentFragment();
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      var done = Core.isLineComplete(ln);
      var item = document.createElement('div');
      item.className = 'line-item' + (i === curLi ? ' active' : '') + (done ? ' done' : '');
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', i === curLi ? 'true' : 'false');
      item.setAttribute('data-line-idx', String(i));

      var st = document.createElement('span');
      st.className = 'li-state';
      st.textContent = done ? '✓' : '○';

      var body = document.createElement('div');
      body.className = 'li-body';

      var tx = document.createElement('div');
      tx.className = 'li-text';
      tx.textContent = ln.text || '♪';

      var tm = document.createElement('div');
      tm.className = 'li-time mono';
      var rs = ln.words && ln.words.length ? ln.words[0].start : ln.refStart;
      tm.textContent = fmtClock((rs || 0) * 1000);

      body.appendChild(tx);
      body.appendChild(tm);
      item.appendChild(st);
      item.appendChild(body);
      frag.appendChild(item);
    }
    lineListEl.innerHTML = '';
    lineListEl.appendChild(frag);
    var activeEl = lineListEl.querySelector('.line-item.active');
    if (activeEl && activeEl.scrollIntoView) activeEl.scrollIntoView({ block: 'nearest' });
  }

  function renderStage() {
    var lines = engine.state.lines;
    if (!lines.length) {
      stagePrevEl.textContent = '';
      stageTransEl.textContent = '';
      stageNextEl.textContent = '';
      stageCurrentEl.innerHTML = '<span style="color:var(--text-dim);font-size:13px;">先播放有歌词的歌曲，或点左侧「贴词 / 编辑」从零打轴</span>';
      return;
    }
    var li = Math.max(0, Math.min(lines.length - 1, engine.state.cursor.line));
    var wi = engine.state.cursor.word;
    var sel = engine.state.selected || { line: li, word: wi };
    var prev = li > 0 ? lines[li - 1] : null;
    var cur = lines[li];
    var next = li < lines.length - 1 ? lines[li + 1] : null;

    stagePrevEl.textContent = prev ? prev.text : '';
    stageTransEl.textContent = cur.translation || '';
    stageNextEl.textContent = next ? next.text : '';

    var frag = document.createDocumentFragment();
    for (var k = 0; k < cur.words.length; k++) {
      var w = cur.words[k];
      var tok = document.createElement('button');
      tok.type = 'button';
      var cls = 'tok';
      if (w.tapped) cls += ' tapped';
      if (k === wi) cls += ' cursor';
      if (sel.line === li && sel.word === k) cls += ' selected';
      tok.className = cls;
      tok.setAttribute('data-word-idx', String(k));

      var fill = document.createElement('span');
      fill.className = 'tok-fill';
      fill.setAttribute('data-fill-idx', String(k));

      var lbl = document.createElement('span');
      lbl.className = 'tok-label';
      lbl.textContent = w.text;

      tok.appendChild(fill);
      tok.appendChild(lbl);
      frag.appendChild(tok);
    }
    stageCurrentEl.innerHTML = '';
    stageCurrentEl.appendChild(frag);
  }

  function renderInspector() {
    var sel = engine.state.selected;
    var line = sel && engine.state.lines[sel.line];
    var word = line && line.words[sel.word];
    if (!word) {
      wiWordEl.textContent = '未选中词块';
      wiTimeEl.textContent = '—';
      return;
    }
    wiWordEl.textContent = word.text;
    var spanMs = Math.round(Math.max(0, word.end - word.start) * 1000);
    wiTimeEl.textContent = fmtClock(word.start * 1000) + ' → ' + fmtClock(word.end * 1000) + ' (' + spanMs + 'ms)';
  }

  function renderAll() {
    renderHeader();
    renderLineList();
    renderStage();
    renderInspector();
  }

  function markEdited(triggerPreview) {
    app.dirty = true;
    renderAll();
    if (triggerPreview !== false && app.previewOn) schedulePreview();
    scheduleDirtyMirror();
    scheduleAutoDraft();
  }

  function buildDraftPayload() {
    if (!app.track) return null;
    return {
      source: app.track.source || '',
      id: app.track.id || '',
      title: app.track.name || '',
      dirty: app.dirty,
      draft: {
        offsetMs: engine.state.offsetMs,
        lines: engine.state.lines,
        cursor: engine.state.cursor
      }
    };
  }

  function schedulePreview() {
    if (!host || !app.previewOn) return;
    clearTimeout(app.previewTimer);
    app.previewTimer = setTimeout(function () {
      try {
        var doc = engine.toCanonicalLyricDoc({ providerId: 'manual' });
        if (doc.lines.length) host.lyric.preview(doc);
      } catch (e) { /* ignore incomplete preview error */ }
    }, 80);
  }

  function scheduleDirtyMirror() {
    if (!host) return;
    clearTimeout(app.dirtyMirrorTimer);
    app.dirtyMirrorTimer = setTimeout(function () {
      var p = buildDraftPayload();
      if (p) host.lyric.syncDirtyDraft(p);
    }, 3000);
  }

  function scheduleAutoDraft() {
    if (!host) return;
    if (app.autoDraftTimer) return;
    app.autoDraftTimer = setTimeout(function () {
      app.autoDraftTimer = 0;
      if (!app.dirty) return;
      var p = buildDraftPayload();
      if (p) host.lyric.saveDraft(p);
    }, 15000);
  }

  function flushDirtyMirrorNow() {
    if (!host || !app.dirty) return;
    var p = buildDraftPayload();
    if (p) host.lyric.syncDirtyDraft(p);
  }

  function jumpToLine(lineIdx, preRollSec) {
    var ln = engine.state.lines[lineIdx];
    if (!ln) return;
    engine.setCursor(lineIdx, 0);
    renderAll();
    if (host) {
      var startSec = ln.words && ln.words.length ? ln.words[0].start : ln.refStart;
      var targetMs = Math.max(0, ((Number(startSec) || 0) - (preRollSec == null ? 1.2 : preRollSec)) * 1000);
      host.music.seek(targetMs);
    }
  }

  function setSpeed(spd) {
    var allowed = [0.5, 0.75, 0.85, 1];
    var best = 1;
    var minD = 9;
    for (var i = 0; i < allowed.length; i++) {
      var d = Math.abs(allowed[i] - spd);
      if (d < minD) { minD = d; best = allowed[i]; }
    }
    app.speed = best;
    syncPrefsUI();
    if (host) host.music.setSpeed(best);
  }

  function doSaveManual() {
    if (!engine.state.lines.length) { showToast('没有可保存的歌词行', true); return; }
    if (!app.track || !app.track.source || !app.track.id) { showToast('当前没有绑定播放曲目，可先使用导出', true); return; }
    var doc = engine.toCanonicalLyricDoc({ providerId: 'manual' });
    if (!doc.lines.length) { showToast('有效歌词行为空', true); return; }
    if (host) {
      host.lyric.saveManual({
        source: app.track.source,
        id: app.track.id,
        title: app.track.name || '',
        doc: doc
      });
    }
  }

  function doSaveDraft() {
    var p = buildDraftPayload();
    if (!p) { showToast('暂无可保存的曲目草稿', true); return; }
    if (host) host.lyric.saveDraft(p);
  }

  function handleTapDown() {
    if (!engine.state.lines.length) return;
    var res = engine.tapDown(currentPosMs(), app.latencyMs, app.tapMode);
    if (res && res.ok) {
      markEdited(true);
    } else if (res && res.done) {
      showToast('已打到最后一句末尾，记得点「保存并应用」');
    }
  }

  function handleTapUp() {
    if (!engine.state.activeHold) return;
    var res = engine.tapUp(currentPosMs(), app.latencyMs, app.tapMode);
    if (res && res.ok) {
      markEdited(true);
    }
  }

  // ---------------------------------------------------------------- Canvas 波形时间轴

  function resizeCanvas() {
    if (!canvas || !canvasWrap) return;
    var dpr = window.devicePixelRatio || 1;
    var w = Math.max(100, Math.floor(canvasWrap.clientWidth));
    var h = Math.max(60, Math.floor(canvasWrap.clientHeight));
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }
  }

  function timelineWindow(posSec, viewWidth) {
    var pxPerSec = app.zoomPxPerSec;
    var spanSec = viewWidth / Math.max(30, pxPerSec);
    var curLine = engine.state.lines[engine.state.cursor.line];
    var centerSec = posSec;
    if (!app.playing && curLine && curLine.words.length) {
      var mid = (curLine.words[0].start + curLine.words[curLine.words.length - 1].end) * 0.5;
      if (Math.abs(posSec - mid) > spanSec * 0.8) centerSec = mid;
    }
    var winStart = Math.max(0, centerSec - spanSec * 0.35);
    return { winStart: winStart, winEnd: winStart + spanSec, pxPerSec: pxPerSec };
  }

  function drawTimeline() {
    if (!canvas || !ctx) return;
    resizeCanvas();
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.width / dpr;
    var h = canvas.height / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var posMs = currentPosMs();
    var posSec = posMs / 1000;
    var win = timelineWindow(posSec, w);
    var winStart = win.winStart;
    var winEnd = win.winEnd;
    var pxPerSec = win.pxPerSec;
    var toX = function (t) { return (t - winStart) * pxPerSec; };

    var accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#5ce1e6';

    // 时间网格线
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.fillStyle = 'rgba(198,214,236,0.45)';
    ctx.font = '10px Cascadia Mono, Consolas, monospace';
    var tickStart = Math.floor(winStart);
    for (var t = tickStart; t <= Math.ceil(winEnd); t++) {
      var gx = Math.round(toX(t)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.stroke();
      ctx.fillText(t + 's', gx + 3, 11);
    }

    // M22 离线音频波形：全带 energy + 人声中频 vocal + 节拍竖线
    var env = app.envelope;
    if (env && env.ready && Array.isArray(env.energy) && env.effectiveFps > 0) {
      var baseLineY = h - 8;
      var maxAmp = Math.max(24, h - 46);
      var i0 = Math.max(0, Math.floor(winStart * env.effectiveFps));
      var i1 = Math.min(env.energy.length - 1, Math.ceil(winEnd * env.effectiveFps));

      ctx.fillStyle = 'rgba(120, 155, 200, 0.18)';
      ctx.beginPath();
      ctx.moveTo(toX(i0 / env.effectiveFps), baseLineY);
      for (var ei = i0; ei <= i1; ei++) {
        var ex = toX(ei / env.effectiveFps);
        var eh = (env.energy[ei] / 255) * maxAmp;
        ctx.lineTo(ex, baseLineY - eh);
      }
      ctx.lineTo(toX(i1 / env.effectiveFps), baseLineY);
      ctx.closePath();
      ctx.fill();

      if (Array.isArray(env.vocal)) {
        ctx.fillStyle = 'rgba(92, 225, 230, 0.28)';
        ctx.beginPath();
        ctx.moveTo(toX(i0 / env.effectiveFps), baseLineY);
        for (var vi = i0; vi <= i1; vi++) {
          var vx = toX(vi / env.effectiveFps);
          var vh = (env.vocal[vi] / 255) * maxAmp;
          ctx.lineTo(vx, baseLineY - vh);
        }
        ctx.lineTo(toX(i1 / env.effectiveFps), baseLineY);
        ctx.closePath();
        ctx.fill();
      }

      if (Array.isArray(env.beatsMs)) {
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.28)';
        ctx.beginPath();
        for (var bi = 0; bi < env.beatsMs.length; bi++) {
          var bt = env.beatsMs[bi] / 1000;
          if (bt < winStart) continue;
          if (bt > winEnd) break;
          var bx = Math.round(toX(bt)) + 0.5;
          ctx.moveTo(bx, 16);
          ctx.lineTo(bx, h);
        }
        ctx.stroke();
      }
    }

    // 绘制可见逐字块（当前句高亮可拖拽）
    var curLi = engine.state.cursor.line;
    var sel = engine.state.selected || { line: -1, word: -1 };
    var blockTop = 20;
    var blockH = Math.max(30, Math.min(48, h - 38));

    for (var li = 0; li < engine.state.lines.length; li++) {
      var ln = engine.state.lines[li];
      var words = ln.words || [];
      if (!words.length) continue;
      if (words[words.length - 1].end < winStart || words[0].start > winEnd) continue;
      var isCur = li === curLi;
      for (var k = 0; k < words.length; k++) {
        var wd = words[k];
        if (wd.end < winStart || wd.start > winEnd) continue;
        var x1 = toX(wd.start);
        var x2 = toX(wd.end);
        var bw = Math.max(6, x2 - x1);
        var isSel = sel.line === li && sel.word === k;

        ctx.fillStyle = isSel
          ? 'rgba(92, 225, 230, 0.42)'
          : (wd.tapped
            ? (isCur ? 'rgba(61, 224, 154, 0.26)' : 'rgba(148, 178, 214, 0.16)')
            : 'rgba(255, 255, 255, 0.08)');
        ctx.strokeStyle = isSel ? accent : (wd.tapped ? 'rgba(61, 224, 154, 0.65)' : 'rgba(255, 255, 255, 0.25)');
        ctx.lineWidth = isSel ? 1.8 : 1;
        ctx.fillRect(x1, isCur ? blockTop : blockTop + 6, bw, isCur ? blockH : blockH - 12);
        ctx.strokeRect(x1 + 0.5, (isCur ? blockTop : blockTop + 6) + 0.5, Math.max(1, bw - 1), (isCur ? blockH : blockH - 12) - 1);

        if (bw >= 16) {
          ctx.fillStyle = wd.tapped ? '#f2fbff' : 'rgba(220,232,248,0.65)';
          ctx.font = '12px Microsoft YaHei UI, sans-serif';
          ctx.fillText(wd.text.trim() || wd.text, x1 + 4, (isCur ? blockTop + blockH * 0.6 : blockTop + blockH * 0.56), Math.max(8, bw - 6));
        }
      }
    }

    // 播放头光刃
    var px = Math.round(toX(posSec)) + 0.5;
    ctx.strokeStyle = '#ff6b81';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, h);
    ctx.stroke();

    // 舞台按住进度填充条（scaleX 合成层）
    if (engine.state.activeHold) {
      var hold = engine.state.activeHold;
      var fillEl = stageCurrentEl.querySelector('[data-fill-idx="' + hold.word + '"]');
      if (fillEl) {
        var frac = Math.min(1, Math.max(0.05, (posSec - hold.startSec) / 0.8));
        fillEl.style.transform = 'scaleX(' + frac.toFixed(3) + ')';
      }
    }
  }

  function frameLoop() {
    var posMs = currentPosMs();
    var bucket = Math.floor(posMs / 50);
    if (bucket !== app.lastClockBucket) {
      app.lastClockBucket = bucket;
      clockReadoutEl.textContent = fmtClock(posMs) + ' / ' + fmtClock(app.durationMs);
    }

    // 单句循环看门狗
    if (app.loopLine && app.playing && host && engine.state.lines.length) {
      var ln = engine.state.lines[engine.state.cursor.line];
      if (ln && ln.words && ln.words.length) {
        var lStart = ln.words[0].start;
        var lEnd = ln.words[ln.words.length - 1].end;
        var tNow = posMs / 1000;
        if (tNow > lEnd + 0.35 && nowMs() - app.lastSeekLoopAt > 400) {
          app.lastSeekLoopAt = nowMs();
          host.music.seek(Math.max(0, (lStart - 0.8) * 1000));
        }
      }
    }

    drawTimeline();
    app.rafId = requestAnimationFrame(frameLoop);
  }

  // Canvas 拖拽字边界
  function hitTestCanvas(clientX, clientY) {
    if (!canvas) return null;
    var rect = canvas.getBoundingClientRect();
    var x = clientX - rect.left;
    var w = rect.width;
    var win = timelineWindow(currentPosMs() / 1000, w);
    var toX = function (t) { return (t - win.winStart) * win.pxPerSec; };

    var curLi = engine.state.cursor.line;
    var order = [curLi];
    for (var i = 0; i < engine.state.lines.length; i++) if (i !== curLi) order.push(i);

    for (var oi = 0; oi < order.length; oi++) {
      var li = order[oi];
      var ln = engine.state.lines[li];
      if (!ln) continue;
      for (var k = 0; k < ln.words.length; k++) {
        var wd = ln.words[k];
        var x1 = toX(wd.start);
        var x2 = toX(wd.end);
        if (Math.abs(x - x1) <= 6) return { line: li, word: k, edge: 'start', win: win };
        if (Math.abs(x - x2) <= 6) return { line: li, word: k, edge: 'end', win: win };
        if (x > x1 && x < x2) return { line: li, word: k, edge: null, win: win };
      }
    }
    return { line: -1, word: -1, edge: null, sec: win.winStart + x / win.pxPerSec };
  }

  if (canvas) {
    canvas.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      var hit = hitTestCanvas(e.clientX, e.clientY);
      if (!hit) return;
      if (hit.line >= 0) {
        engine.state.selected = { line: hit.line, word: hit.word };
        if (hit.edge) {
          engine.recordUndoSnapshot();
          app.dragState = {
            line: hit.line,
            word: hit.word,
            edge: hit.edge,
            lastX: e.clientX,
            pxPerSec: hit.win.pxPerSec
          };
          try { canvas.setPointerCapture(e.pointerId); } catch (err) { }
        }
        renderStage();
        renderInspector();
      } else if (typeof hit.sec === 'number' && host) {
        host.music.seek(Math.max(0, hit.sec * 1000));
      }
    });
    canvas.addEventListener('pointermove', function (e) {
      if (app.dragState) {
        var ds = app.dragState;
        var dx = e.clientX - ds.lastX;
        ds.lastX = e.clientX;
        var dt = dx / ds.pxPerSec;
        if (Math.abs(dt) > 0.0005) {
          engine.shiftWordEdge(ds.line, ds.word, ds.edge, dt, true);
          renderInspector();
          app.dirty = true;
        }
      } else {
        var h = hitTestCanvas(e.clientX, e.clientY);
        canvas.style.cursor = (h && h.edge) ? 'ew-resize' : (h && h.line >= 0 ? 'pointer' : 'crosshair');
      }
    });
    var endDrag = function () {
      if (!app.dragState) return;
      app.dragState = null;
      markEdited(true);
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
  }

  // ---------------------------------------------------------------- UI 事件绑定

  var dragZone = $('dragZone');
  if (dragZone) {
    dragZone.addEventListener('mousedown', function (e) {
      if (e.button === 0 && host) host.window.drag();
    });
  }

  var grip = $('resizeGrip');
  if (grip && host) {
    grip.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      app.resizing = true;
      try { grip.setPointerCapture(e.pointerId); } catch (err) { }
      host.window.resizeStart();
    });
    grip.addEventListener('pointermove', function () {
      if (app.resizing) host.window.resizeMove();
    });
    var endR = function () {
      if (!app.resizing) return;
      app.resizing = false;
      host.window.resizeEnd();
    };
    grip.addEventListener('pointerup', endR);
    grip.addEventListener('pointercancel', endR);
  }

  $('btnMinimize').addEventListener('click', function () { if (host) host.window.minimize(); });
  $('btnClose').addEventListener('click', function () {
    flushDirtyMirrorNow();
    if (host) host.window.close();
  });

  $('btnTopmost').addEventListener('click', function () {
    app.topmost = !app.topmost;
    syncPrefsUI();
    if (host) host.window.setTopmost(app.topmost);
  });

  $('btnPreview').addEventListener('click', function () {
    app.previewOn = !app.previewOn;
    syncPrefsUI();
    if (app.previewOn) schedulePreview();
    else if (host) host.lyric.restorePreview();
  });

  $('btnShortcuts').addEventListener('click', function () {
    var dlg = $('helpDialog');
    if (dlg && dlg.showModal) dlg.showModal();
  });

  $('btnEditAll').addEventListener('click', function () {
    var ta = $('editTextarea');
    if (ta) {
      ta.value = engine.state.lines.map(function (ln) {
        return ln.translation ? (ln.text + ' || ' + ln.translation) : ln.text;
      }).join('\n');
    }
    var dlg = $('editDialog');
    if (dlg && dlg.showModal) dlg.showModal();
  });

  $('btnApplyEditText').addEventListener('click', function () {
    var ta = $('editTextarea');
    var raw = ta ? ta.value : '';
    var model = Core.parseImportedText(raw, app.durationMs / 1000);
    if (!model.lines.length) { showToast('未识别到有效歌词行', true); return; }
    engine.loadModel(model, true);
    markEdited(true);
    var dlg = $('editDialog');
    if (dlg && dlg.close) dlg.close();
    showToast('已载入 ' + model.lines.length + ' 行歌词');
  });

  $('btnImportFile').addEventListener('click', function () {
    if (host) host.lyric.importTextFile();
  });

  $('btnRestoreDraft').addEventListener('click', function () {
    if (!app.pendingDraft) return;
    var d = app.pendingDraft;
    engine.loadModel({
      offsetMs: d.offsetMs || 0,
      lines: d.lines || [],
      cursor: d.cursor || { line: 0, word: 0 },
      selected: d.cursor || { line: 0, word: 0 },
      activeHold: null
    }, true);
    app.pendingDraft = null;
    draftBannerEl.hidden = true;
    markEdited(true);
    showToast('已恢复草稿');
  });

  $('btnDiscardDraft').addEventListener('click', function () {
    app.pendingDraft = null;
    draftBannerEl.hidden = true;
    if (host && app.track) host.lyric.deleteDraft(app.track.source, app.track.id);
    showToast('已忽略并清除草稿');
  });

  lineListEl.addEventListener('click', function (e) {
    var item = e.target && e.target.closest ? e.target.closest('[data-line-idx]') : null;
    if (!item) return;
    jumpToLine(Number(item.getAttribute('data-line-idx')), 1.2);
  });

  stageCurrentEl.addEventListener('click', function (e) {
    var tok = e.target && e.target.closest ? e.target.closest('[data-word-idx]') : null;
    if (!tok) return;
    var wi = Number(tok.getAttribute('data-word-idx'));
    engine.setCursor(engine.state.cursor.line, wi);
    renderStage();
    renderInspector();
  });

  document.querySelectorAll('.mode-tab').forEach(function (btn) {
    btn.addEventListener('click', function () {
      app.mode = btn.getAttribute('data-mode') === 'timeline' ? 'timeline' : 'tap';
      shell.classList.toggle('mode-timeline', app.mode === 'timeline');
      document.querySelectorAll('.mode-tab').forEach(function (b) {
        var on = b === btn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
    });
  });

  $('rngLatency').addEventListener('input', function () {
    app.latencyMs = Core.clampLatencyMs(Number($('rngLatency').value));
    $('lblLatency').textContent = app.latencyMs + 'ms';
  });
  $('rngLatency').addEventListener('change', function () {
    if (host) host.prefs.save({ latencyMs: app.latencyMs });
  });

  document.querySelectorAll('[data-tap-mode]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      app.tapMode = btn.getAttribute('data-tap-mode') === 'split' ? 'split' : 'hold';
      syncPrefsUI();
      if (host) host.prefs.save({ tapMode: app.tapMode });
    });
  });

  $('btnTapHit').addEventListener('pointerdown', function (e) {
    if (e.button === 0) handleTapDown();
  });
  $('btnTapHit').addEventListener('pointerup', handleTapUp);
  $('btnCutTail').addEventListener('click', function () {
    var r = engine.markEnd(currentPosMs(), app.latencyMs);
    if (r && r.ok) markEdited(true);
  });
  $('btnUndoWord').addEventListener('click', function () {
    if (engine.undoLastTap()) markEdited(true);
  });
  $('btnResetLine').addEventListener('click', function () {
    if (engine.resetLine(engine.state.cursor.line)) {
      markEdited(true);
      jumpToLine(engine.state.cursor.line, 1.2);
    }
  });
  $('btnUndoStack').addEventListener('click', function () {
    if (engine.undo()) markEdited(true);
  });
  $('btnRedoStack').addEventListener('click', function () {
    if (engine.redo()) markEdited(true);
  });

  $('rngZoom').addEventListener('input', function () {
    app.zoomPxPerSec = Number($('rngZoom').value) || 140;
  });

  $('btnShiftLineBack').addEventListener('click', function () { if (engine.shiftLine(engine.state.cursor.line, -0.05)) markEdited(true); });
  $('btnShiftLineFwd').addEventListener('click', function () { if (engine.shiftLine(engine.state.cursor.line, 0.05)) markEdited(true); });
  $('btnShiftAllBack').addEventListener('click', function () { if (engine.shiftAll(-0.05)) markEdited(true); });
  $('btnShiftAllFwd').addEventListener('click', function () { if (engine.shiftAll(0.05)) markEdited(true); });

  function nudgeSel(edge, delta) {
    var sel = engine.state.selected;
    if (!sel) return;
    if (engine.shiftWordEdge(sel.line, sel.word, edge, delta, false)) markEdited(true);
  }
  $('btnStartMinus').addEventListener('click', function () { nudgeSel('start', -0.02); });
  $('btnStartPlus').addEventListener('click', function () { nudgeSel('start', 0.02); });
  $('btnEndMinus').addEventListener('click', function () { nudgeSel('end', -0.02); });
  $('btnEndPlus').addEventListener('click', function () { nudgeSel('end', 0.02); });
  $('btnSplitWord').addEventListener('click', function () {
    var sel = engine.state.selected;
    if (sel && engine.splitWord(sel.line, sel.word)) markEdited(true);
    else showToast('当前词块无法继续拆分', true);
  });
  $('btnMergeWord').addEventListener('click', function () {
    var sel = engine.state.selected;
    if (sel && engine.mergeWordWithNext(sel.line, sel.word)) markEdited(true);
    else showToast('没有可合并的下一个词块', true);
  });

  $('btnSeekBack').addEventListener('click', function () {
    if (host) host.music.seek(Math.max(0, currentPosMs() - 2000));
  });
  $('btnPlayPause').addEventListener('click', function () {
    if (host) host.music.playPause();
  });
  $('btnLoopLine').addEventListener('click', function () {
    app.loopLine = !app.loopLine;
    syncPrefsUI();
  });
  document.querySelectorAll('[data-speed]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      setSpeed(Number(btn.getAttribute('data-speed')));
    });
  });
  $('btnSaveDraft').addEventListener('click', doSaveDraft);
  $('btnSaveManual').addEventListener('click', doSaveManual);

  document.querySelectorAll('[data-export]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var fmt = btn.getAttribute('data-export');
      var pop = $('exportPopover');
      if (pop && pop.hidePopover) { try { pop.hidePopover(); } catch (e) { } }
      var doc = null;
      try { doc = engine.toCanonicalLyricDoc({ providerId: 'manual' }); } catch (e) { }
      if (host) host.lyric.export(fmt, doc);
    });
  });
  $('btnResetManual').addEventListener('click', function () {
    var pop = $('exportPopover');
    if (pop && pop.hidePopover) { try { pop.hidePopover(); } catch (e) { } }
    if (host && app.track) host.lyric.resetManual(app.track.source, app.track.id);
  });

  // ---------------------------------------------------------------- 全套键盘快捷键

  function isTypingContext(el) {
    if (!el) return false;
    var tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (document.querySelector('dialog[open]')) return true;
    return false;
  }

  var heldTapKeys = {};

  window.addEventListener('keydown', function (e) {
    if (isTypingContext(e.target)) return;
    if (e.ctrlKey || e.metaKey) {
      var k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) {
        e.preventDefault();
        if (engine.undo()) markEdited(true);
        return;
      }
      if (k === 'y' || (k === 'z' && e.shiftKey)) {
        e.preventDefault();
        if (engine.redo()) markEdited(true);
        return;
      }
      if (k === 's') {
        e.preventDefault();
        doSaveManual();
        return;
      }
      return;
    }

    if (e.repeat) {
      if (e.code === 'Space' || e.code === 'KeyF' || e.code === 'KeyJ') e.preventDefault();
      return;
    }

    if (e.code === 'Space' || e.code === 'KeyF' || e.code === 'KeyJ') {
      e.preventDefault();
      heldTapKeys[e.code] = true;
      handleTapDown();
      return;
    }
    if (e.code === 'KeyK' || e.code === 'KeyD') {
      e.preventDefault();
      var r = engine.markEnd(currentPosMs(), app.latencyMs);
      if (r && r.ok) markEdited(true);
      return;
    }
    if (e.code === 'Backspace') {
      e.preventDefault();
      if (engine.undoLastTap()) markEdited(true);
      return;
    }
    if (e.code === 'KeyR') {
      e.preventDefault();
      if (engine.resetLine(engine.state.cursor.line)) {
        markEdited(true);
        jumpToLine(engine.state.cursor.line, 1.2);
        if (host) host.music.play();
      }
      return;
    }
    if (e.code === 'KeyP' || e.code === 'Tab') {
      e.preventDefault();
      if (host) host.music.playPause();
      return;
    }
    if (e.code === 'ArrowLeft') {
      e.preventDefault();
      if (host) host.music.seek(Math.max(0, currentPosMs() - (e.shiftKey ? 200 : 2000)));
      return;
    }
    if (e.code === 'ArrowRight') {
      e.preventDefault();
      if (host) host.music.seek(currentPosMs() + (e.shiftKey ? 200 : 2000));
      return;
    }
    if (e.code === 'ArrowUp') {
      e.preventDefault();
      jumpToLine(Math.max(0, engine.state.cursor.line - 1), 1.2);
      return;
    }
    if (e.code === 'ArrowDown') {
      e.preventDefault();
      jumpToLine(Math.min(engine.state.lines.length - 1, engine.state.cursor.line + 1), 1.2);
      return;
    }
    if (e.code === 'KeyL') {
      e.preventDefault();
      app.loopLine = !app.loopLine;
      syncPrefsUI();
      showToast(app.loopLine ? '单句循环已开启' : '单句循环已关闭');
      return;
    }
    if (e.code === 'Digit1') { setSpeed(0.5); return; }
    if (e.code === 'Digit2') { setSpeed(0.75); return; }
    if (e.code === 'Digit3') { setSpeed(0.85); return; }
    if (e.code === 'Digit4') { setSpeed(1); return; }
    if (e.key === '?') {
      var dlg = $('helpDialog');
      if (dlg && dlg.showModal) dlg.showModal();
    }
  });

  window.addEventListener('keyup', function (e) {
    if (heldTapKeys[e.code]) {
      delete heldTapKeys[e.code];
      handleTapUp();
    }
  });

  // ---------------------------------------------------------------- 宿主消息接入

  function updateEnvelopeUI(env) {
    app.envelope = env && env.ready ? env : null;
    if (app.envelope) {
      tlStatusEl.textContent = '波形时间轴 · BPM ' + (app.envelope.bpm || '?') + ' · 人声中频（青）+ 能量（蓝）+ 节拍（黄）';
    } else {
      var st = env && env.status ? env.status : 'idle';
      tlStatusEl.textContent = st === 'unavailable'
        ? '波形时间轴 · 未检测到 ffmpeg（仅显示字块轴）'
        : '波形时间轴 · 等待音频分析…';
    }
  }

  function applyTrack(track, playing, posMs, durMs, speed) {
    var nextKey = trackKeyOf(track);
    var changed = nextKey !== app.trackKey;
    app.track = track || null;
    app.trackKey = nextKey;
    app.playing = !!playing;
    app.clockPosMs = Number(posMs) || 0;
    app.clockAt = nowMs();
    app.durationMs = Number(durMs) || (track && Number(track.durationMs)) || 0;
    app.speed = (typeof speed === 'number' && isFinite(speed) && speed > 0) ? speed : 1;

    if (changed) {
      app.dirty = false;
      app.pendingDraft = null;
      app.formalLoadedForKey = '';
      draftBannerEl.hidden = true;
      app.envelope = null;
      updateEnvelopeUI(null);
      engine.loadModel({ offsetMs: 0, lines: [], cursor: { line: 0, word: 0 }, selected: { line: 0, word: 0 }, activeHold: null }, false);
    }
    syncPrefsUI();
    renderAll();
  }

  function onHostMessage(msg) {
    if (!msg || !msg.type) return;
    switch (msg.type) {
      case 'tapperInit':
        if (msg.prefs) {
          if (typeof msg.prefs.latencyMs === 'number') app.latencyMs = Core.clampLatencyMs(msg.prefs.latencyMs);
          if (msg.prefs.tapMode) app.tapMode = msg.prefs.tapMode === 'split' ? 'split' : 'hold';
          if (typeof msg.prefs.topmost === 'boolean') app.topmost = msg.prefs.topmost;
        }
        applyTheme(msg.accent, msg.motion);
        applyTrack(msg.track, msg.playing, msg.positionMs, msg.durationMs, msg.speed);
        if (msg.doc && Array.isArray(msg.doc.lines) && msg.doc.lines.length) {
          engine.loadModel(Core.fromLyricDoc(msg.doc, app.durationMs / 1000), false);
          app.formalLoadedForKey = app.trackKey;
          renderAll();
        }
        updateEnvelopeUI(msg.envelope);
        break;

      case 'tapperTrack':
        applyTrack(msg.track, msg.playing, msg.positionMs, msg.durationMs, msg.speed);
        break;

      case 'tapperTick':
        app.playing = !!msg.playing;
        app.clockPosMs = Number(msg.positionMs) || 0;
        app.clockAt = nowMs();
        if (msg.durationMs) app.durationMs = Number(msg.durationMs);
        if (typeof msg.speed === 'number' && isFinite(msg.speed) && msg.speed > 0) app.speed = msg.speed;
        $('btnPlayPause').textContent = app.playing ? '暂停' : '播放';
        break;

      case 'tapperTheme':
        applyTheme(msg.accent, msg.motion);
        break;

      case 'tapperFormalLyric':
        if (msg.trackKey && app.trackKey && msg.trackKey !== app.trackKey) return;
        if (!app.dirty && msg.doc && Array.isArray(msg.doc.lines)) {
          engine.loadModel(Core.fromLyricDoc(msg.doc, app.durationMs / 1000), false);
          app.formalLoadedForKey = app.trackKey;
          renderAll();
        }
        break;

      case 'tapperDraft':
        if (msg.trackKey && app.trackKey && msg.trackKey !== app.trackKey) return;
        if (msg.draft && Array.isArray(msg.draft.lines) && msg.draft.lines.length) {
          app.pendingDraft = msg.draft;
          var dtText = msg.updatedAt ? new Date(msg.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '上次';
          draftBannerTextEl.textContent = '发现未保存草稿（' + dtText + '，' + msg.draft.lines.length + ' 行），是否继续校对？';
          draftBannerEl.hidden = false;
        }
        break;

      case 'tapperEnvelope':
        updateEnvelopeUI(msg.envelope);
        break;

      case 'tapperImportedText':
        if (typeof msg.content === 'string' && msg.content.trim()) {
          var model = Core.parseImportedText(msg.content, app.durationMs / 1000);
          if (model.lines.length) {
            engine.loadModel(model, true);
            markEdited(true);
            showToast('已导入 ' + (msg.fileName || '歌词') + '（' + model.lines.length + ' 行）');
          } else {
            showToast('导入文件里没有有效歌词', true);
          }
        }
        break;

      case 'tapperResult':
        if (msg.action === 'saveManual') {
          if (msg.ok) {
            app.dirty = false;
            draftBannerEl.hidden = true;
            showToast(msg.message || '已保存并应用');
          } else {
            showToast(msg.message || '保存失败', true);
          }
        } else if (msg.action === 'saveDraft') {
          showToast(msg.ok ? (msg.message || '草稿已暂存') : (msg.message || '草稿保存失败'), !msg.ok);
        } else if (msg.action === 'setSpeed' && typeof msg.speed === 'number') {
          app.speed = msg.speed;
          syncPrefsUI();
        } else if (msg.action === 'resetManual') {
          if (msg.ok) {
            app.dirty = false;
            draftBannerEl.hidden = true;
          }
          showToast(msg.message || (msg.ok ? '已恢复自动歌词' : '恢复失败'), !msg.ok);
        } else if (msg.message) {
          showToast(msg.message, !msg.ok);
        }
        break;
    }
  }

  if (host) {
    host.on(onHostMessage);
    host.ready();
  }
  syncPrefsUI();
  renderAll();
  app.rafId = requestAnimationFrame(frameLoop);
})();
