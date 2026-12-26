/* 音游 · 瞄准靶场：Web Audio API 零延迟打击音效合成器（无重枪声不抢歌）。 */
(function (root) {
  "use strict";

  var PENTATONIC_RATIOS = [1.0, 1.12246, 1.25992, 1.49831, 1.68179, 2.0];

  function createSfx() {
    var ctx = null;
    var masterGain = null;
    var volume = 0.65;
    var lastTickTs = 0;

    function ensureContext() {
      if (volume <= 0.001) return null;
      if (!ctx) {
        var AudioCtor = root.AudioContext || root.webkitAudioContext;
        if (!AudioCtor) return null;
        try {
          ctx = new AudioCtor();
          masterGain = ctx.createGain();
          masterGain.gain.value = volume;
          masterGain.connect(ctx.destination);
        } catch (e) {
          ctx = null;
          return null;
        }
      }
      if (ctx.state === "suspended") {
        try { ctx.resume(); } catch (e) { }
      }
      return ctx;
    }

    function setVolume(vol01) {
      var v = Number(vol01);
      if (!isFinite(v)) v = 0.65;
      volume = Math.max(0, Math.min(1, v));
      if (masterGain && ctx) {
        try { masterGain.gain.setTargetAtTime(volume, ctx.currentTime, 0.015); } catch (e) { }
      }
    }

    function playTone(freq, endFreq, durSec, peakGain, type, delaySec) {
      var ac = ensureContext();
      if (!ac || !masterGain) return;
      var t0 = ac.currentTime + (delaySec || 0);
      var t1 = t0 + durSec;
      var osc = ac.createOscillator();
      var g = ac.createGain();
      osc.type = type || "triangle";
      osc.frequency.setValueAtTime(freq, t0);
      if (endFreq && endFreq !== freq) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(40, endFreq), t1);
      }
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(peakGain, t0 + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t1);
      osc.connect(g);
      g.connect(masterGain);
      osc.start(t0);
      osc.stop(t1 + 0.02);
    }

    function playHit(combo, isBeatCrit) {
      if (volume <= 0.001) return;
      var stage = Math.min(PENTATONIC_RATIOS.length - 1, Math.max(0, Math.floor((Number(combo) || 0) / 3)));
      var ratio = PENTATONIC_RATIOS[stage];
      // 类 Valorant 清脆金属升调击杀反馈，短瞬态不压背景音乐
      playTone(620 * ratio, 920 * ratio, 0.075, 0.24, "triangle", 0);
      playTone(1240 * ratio, 1680 * ratio, 0.095, 0.11, "sine", 0.002);
      if (isBeatCrit) {
        playTone(1860 * ratio, 2240 * ratio, 0.13, 0.09, "sine", 0.012);
      }
    }

    function playTrackTick(progress01) {
      if (volume <= 0.001) return;
      var now = performance.now();
      if (now - lastTickTs < 72) return;
      lastTickTs = now;
      var p = Math.max(0, Math.min(1, Number(progress01) || 0));
      playTone(760 + p * 520, 900 + p * 600, 0.032, 0.085, "sine", 0);
    }

    function playMiss() {
      if (volume <= 0.001) return;
      playTone(155, 92, 0.065, 0.08, "sine", 0);
    }

    return {
      setVolume: setVolume,
      playHit: playHit,
      playTrackTick: playTrackTick,
      playMiss: playMiss
    };
  }

  root.AimSfx = createSfx();
})(typeof window !== "undefined" ? window : globalThis);
