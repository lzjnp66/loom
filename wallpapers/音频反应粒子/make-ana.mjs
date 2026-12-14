// 生成「音频反应粒子」示范壁纸要的频谱数据（离线算，页面里不做 FFT）。
//
//   1. 这里自己合成一段 20 秒的鼓点 + 贝斯 + 扫频（纯代码，无版权问题，可复现）
//   2. 顺便写一份 pattern.wav，想听可以直接放
//   3. 32 段对数频带能量 → spectrum.ana.json（30 fps，600 帧）
//
// 用法：node make-ana.mjs
//
// 一开始想用 ffmpeg 的 aevalsrc 合成，但它的表达式里 mod(t,0.5) 的逗号会被当成
// 滤镜参数分隔符（报 "No option name near '44100:d=20'"），绕开反而更绕；纯 node 更省事。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const wav = path.join(dir, 'pattern.wav');
const out = path.join(dir, 'spectrum.ana.json');

const FPS = 30;
const SECONDS = 20;
const RATE = 44100;
const WINDOW = 2048;
const BANDS = 32;
const MIN_HZ = 40;
const MAX_HZ = 16000;

const total = Math.round(RATE * SECONDS);
const samples = new Float32Array(total);
let noiseSeed = 12345;
const noise = () => {
  noiseSeed = (noiseSeed * 1103515245 + 12345) & 0x7fffffff;
  return noiseSeed / 0x7fffffff * 2 - 1;
};

for (let i = 0; i < total; i++) {
  const t = i / RATE;
  const kick = Math.exp(-26 * (t % 0.5)) * Math.sin(2 * Math.PI * 70 * (t % 0.5));
  const hat = Math.exp(-70 * (t % 0.25)) * noise() * 0.35;
  const bassHz = 55 + 25 * Math.sin(2 * Math.PI * 0.15 * t);
  const bass = 0.42 * Math.sin(2 * Math.PI * bassHz * t) * (0.55 + 0.45 * Math.sin(2 * Math.PI * 0.5 * t));
  const sweepPos = (t % 4) / 4;
  const sweep = 0.10 * Math.sin(2 * Math.PI * (300 + 2600 * sweepPos) * t) * Math.exp(-1.2 * (t % 4));
  const pad = 0.06 * Math.sin(2 * Math.PI * 220 * t) + 0.05 * Math.sin(2 * Math.PI * 277.2 * t);
  samples[i] = Math.max(-1, Math.min(1, bass + 0.5 * kick + hat + sweep + pad));
}

// 写一份可播放的 wav（16 bit），方便人耳确认这段素材
(function writeWav() {
  const buffer = Buffer.alloc(44 + total * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + total * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(RATE, 24);
  buffer.writeUInt32LE(RATE * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(total * 2, 40);
  for (let i = 0; i < total; i++) buffer.writeInt16LE(Math.round(samples[i] * 32767), 44 + i * 2);
  fs.writeFileSync(wav, buffer);
})();

/** 就地 radix-2 FFT。 */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wr = Math.cos(angle), wi = Math.sin(angle);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const ar = re[i + k], ai = im[i + k];
        const br = re[i + k + half] * cr - im[i + k + half] * ci;
        const bi = re[i + k + half] * ci + im[i + k + half] * cr;
        re[i + k] = ar + br; im[i + k] = ai + bi;
        re[i + k + half] = ar - br; im[i + k + half] = ai - bi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

const hzPerBin = RATE / WINDOW;
const edges = [];
for (let b = 0; b <= BANDS; b++) {
  const hz = MIN_HZ * Math.pow(MAX_HZ / MIN_HZ, b / BANDS);
  edges.push(Math.max(1, Math.min(WINDOW / 2 - 1, Math.round(hz / hzPerBin))));
}

const hann = new Float32Array(WINDOW);
for (let i = 0; i < WINDOW; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WINDOW - 1));

const hop = Math.floor(RATE / FPS);
const frames = [];
for (let f = 0; f < FPS * SECONDS; f++) {
  const start = f * hop;
  const re = new Float64Array(WINDOW);
  const im = new Float64Array(WINDOW);
  for (let i = 0; i < WINDOW; i++) re[i] = (samples[start + i] || 0) * hann[i];
  fft(re, im);
  const bands = [];
  for (let b = 0; b < BANDS; b++) {
    let sum = 0;
    for (let k = edges[b]; k < edges[b + 1]; k++) sum += re[k] * re[k] + im[k] * im[k];
    bands.push(Math.sqrt(sum / Math.max(1, edges[b + 1] - edges[b])));
  }
  frames.push(bands);
}

let peak = 0;
for (const frame of frames) for (const v of frame) if (v > peak) peak = v;
const scaled = frames.map((frame) =>
  frame.map((v) => Math.round(Math.min(1, Math.pow(v / peak, 0.6)) * 1000) / 1000));

const doc = { schema: 'penguin.ana/1', fps: FPS, bands: BANDS, frames: scaled.length, data: scaled };
fs.writeFileSync(out, JSON.stringify(doc));
console.log('wrote ' + out + ' (' + Math.round(fs.statSync(out).size / 1024) + ' KB, '
  + scaled.length + ' frames x ' + BANDS + ' bands)');
console.log('wrote ' + wav + ' (' + Math.round(fs.statSync(wav).size / 1024) + ' KB)');
