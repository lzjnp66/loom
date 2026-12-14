/* §3.7 P3 · 音频节拍/起音（Onset）增强分析器：
 *
 * 1. 纯 JS 8 频段正谱通量（positive spectral flux）起音检测器，零外部依赖；
 * 2. 可选预构建 Rust WASM 模块（core/vendor/rhythm_onset.wasm）热插拔加载：
 *    ABI 约定导出 `memory` 与 `score_onsets(inPtr, frameCount, outPtr) -> count`；
 *    不存在或校验失败时透明降级为纯 JS 实现，绝不阻塞主流程。
 */

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const WASM_ONSET_REL_PATH = 'vendor/rhythm_onset.wasm';

const FRAME_BYTES = 10;
const BAND_COUNT = 8;
const BAND_WEIGHTS = [1.35, 1.3, 1.2, 1.15, 1.05, 0.9, 0.85, 0.8];

let cachedDefaultPath = null;
let cachedWasmChecked = false;
let cachedWasmScorer = null;

export function defaultWasmOnsetFile() {
  if (!cachedDefaultPath) {
    cachedDefaultPath = fileURLToPath(new URL('./' + WASM_ONSET_REL_PATH, import.meta.url));
  }
  return cachedDefaultPath;
}

/**
 * Pure-JS 8-band positive spectral flux onset scorer.
 * Input frames are 10-byte records: [8 bands (0..255), energy (0..255), beat (0|1)].
 */
export function scoreAudioOnsetsJs(buf, frameCount) {
  const count = Math.max(0, Math.min(Math.floor(Number(frameCount) || 0), buf ? Math.floor(buf.length / FRAME_BYTES) : 0));
  const scores = new Uint8Array(count);
  if (count === 0) return { scores, engine: 'js' };

  const raw = new Float64Array(count);
  let maxFlux = 0;

  for (let f = 1; f < count; f++) {
    const curBase = f * FRAME_BYTES;
    const prevBase = (f - 1) * FRAME_BYTES;
    let flux = 0;
    for (let b = 0; b < BAND_COUNT; b++) {
      const delta = buf[curBase + b] - buf[prevBase + b];
      if (delta > 0) flux += delta * BAND_WEIGHTS[b];
    }
    const energyDelta = buf[curBase + 8] - buf[prevBase + 8];
    if (energyDelta > 0) flux += energyDelta * 0.5;
    raw[f] = flux;
    if (flux > maxFlux) maxFlux = flux;
  }

  if (maxFlux > 0) {
    const scale = 255 / maxFlux;
    for (let f = 1; f < count; f++) {
      const v = Math.round(raw[f] * scale);
      scores[f] = v > 255 ? 255 : (v < 0 ? 0 : v);
    }
  }

  return { scores, engine: 'js' };
}

/**
 * Load an optional prebuilt WebAssembly onset scorer.
 * Accepts either raw WASM bytes (Buffer/Uint8Array) or a filesystem path (defaults to core/vendor/rhythm_onset.wasm).
 * Returns null if missing or invalid (never throws).
 */
export function loadWasmOnsetModule(wasmBytesOrPath = defaultWasmOnsetFile()) {
  try {
    if (typeof WebAssembly === 'undefined' || typeof WebAssembly.Module !== 'function') {
      return null;
    }
    let bytes = null;
    if (Buffer.isBuffer(wasmBytesOrPath) || wasmBytesOrPath instanceof Uint8Array) {
      bytes = wasmBytesOrPath;
    } else if (typeof wasmBytesOrPath === 'string' && wasmBytesOrPath) {
      if (!fs.existsSync(wasmBytesOrPath)) return null;
      bytes = fs.readFileSync(wasmBytesOrPath);
    }
    if (!bytes || bytes.byteLength < 8) return null;

    const mod = new WebAssembly.Module(bytes);
    const inst = new WebAssembly.Instance(mod, {});
    const exp = inst.exports || {};
    if (!(exp.memory instanceof WebAssembly.Memory) || typeof exp.score_onsets !== 'function') {
      return null;
    }

    return {
      engine: 'wasm',
      score(buf, frameCount) {
        const count = Math.max(0, Math.min(Math.floor(Number(frameCount) || 0), buf ? Math.floor(buf.length / FRAME_BYTES) : 0));
        if (count === 0) return { scores: new Uint8Array(0), engine: 'wasm' };

        const inBytes = count * FRAME_BYTES;
        const outOffset = (inBytes + 15) & ~15;
        const neededBytes = outOffset + count;
        const currentBytes = exp.memory.buffer.byteLength;
        if (neededBytes > currentBytes) {
          const pages = Math.ceil((neededBytes - currentBytes) / 65536);
          exp.memory.grow(pages);
        }

        const mem = new Uint8Array(exp.memory.buffer);
        mem.set(buf.subarray(0, inBytes), 0);
        const written = Number(exp.score_onsets(0, count, outOffset)) || 0;
        if (written <= 0) {
          return scoreAudioOnsetsJs(buf, count);
        }
        const outLen = Math.min(count, written);
        const scores = new Uint8Array(count);
        scores.set(new Uint8Array(exp.memory.buffer, outOffset, outLen));
        return { scores, engine: 'wasm' };
      },
    };
  } catch {
    return null;
  }
}

function getDefaultWasmScorer() {
  if (!cachedWasmChecked) {
    cachedWasmChecked = true;
    cachedWasmScorer = loadWasmOnsetModule(defaultWasmOnsetFile());
  }
  return cachedWasmScorer;
}

export function scoreAudioOnsets(buf, frameCount, options = {}) {
  const scorer = options && typeof options.wasmLoader === 'function'
    ? options.wasmLoader()
    : (options && options.wasmScorer ? options.wasmScorer : getDefaultWasmScorer());

  if (scorer && typeof scorer.score === 'function') {
    try {
      const res = scorer.score(buf, frameCount);
      if (res && res.scores instanceof Uint8Array) {
        return res;
      }
    } catch { /* fallback to pure JS */ }
  }
  return scoreAudioOnsetsJs(buf, frameCount);
}

export function getOnsetEngineInfo() {
  const wasmPath = defaultWasmOnsetFile();
  const scorer = getDefaultWasmScorer();
  return {
    activeEngine: scorer ? 'wasm' : 'js',
    wasmAvailable: !!scorer,
    wasmPath,
  };
}
