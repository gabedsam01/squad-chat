import { HEARD_RATE } from "./segments";

// Kaldi's filter banks as its defaults have them: what a voice print network was trained on.
const FRAME = 400; // 25 ms
const SHIFT = 160; // 10 ms
const SIZE = 512;
export const BANDS = 80;
const LOWEST_HZ = 20;
const FLOOR = 1.1920929e-7;

const mel = (hz: number) => 1127 * Math.log(1 + hz / 700);

const WINDOW = Float64Array.from(
  { length: FRAME },
  (_, i) => (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1))) ** 0.85,
);

/** What each band takes of each frequency. */
const WEIGHTS = (() => {
  const low = mel(LOWEST_HZ);
  const wide = (mel(HEARD_RATE / 2) - low) / (BANDS + 1);
  return Array.from({ length: BANDS }, (_, b) => {
    const left = low + b * wide;
    return Float64Array.from({ length: SIZE / 2 }, (_, i) => {
      const at = mel((i * HEARD_RATE) / SIZE);
      return Math.max(0, Math.min(at - left, left + 2 * wide - at) / wide);
    });
  });
})();

/** In place, radix 2. */
function fft(re: Float64Array, im: Float64Array) {
  for (let i = 1, j = 0; i < SIZE; i++) {
    let bit = SIZE >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [re[i], re[j]] = [re[j] as number, re[i] as number];
  }
  for (let len = 2; len <= SIZE; len *= 2)
    for (let k = 0; k < len / 2; k++) {
      const c = Math.cos((-2 * Math.PI * k) / len);
      const s = Math.sin((-2 * Math.PI * k) / len);
      for (let a = k; a < SIZE; a += len) {
        const b = a + len / 2;
        const [x, y] = [re[b] as number, im[b] as number];
        const [r, i] = [x * c - y * s, x * s + y * c];
        re[b] = (re[a] as number) - r;
        im[b] = (im[a] as number) - i;
        re[a] = (re[a] as number) + r;
        im[a] = (im[a] as number) + i;
      }
    }
}

/** Frames of `BANDS` values each, every band around its own mean over the sound. */
export function fbank(pcm: Int16Array): Float32Array {
  const frames = Math.floor((pcm.length + SHIFT / 2) / SHIFT);
  const out = new Float32Array(frames * BANDS);
  for (let f = 0; f < frames; f++) {
    const re = new Float64Array(SIZE);
    const im = new Float64Array(SIZE);
    const from = f * SHIFT + SHIFT / 2 - FRAME / 2;
    let sum = 0;
    for (let i = 0; i < FRAME; i++) {
      let at = from + i;
      // Past either end the sound goes on mirrored.
      while (at < 0 || at >= pcm.length) at = at < 0 ? -at - 1 : 2 * pcm.length - 1 - at;
      re[i] = (pcm[at] as number) / 32_768;
      sum += re[i] as number;
    }
    for (let i = 0; i < FRAME; i++) re[i] = (re[i] as number) - sum / FRAME;
    for (let i = FRAME - 1; i >= 0; i--)
      re[i] = ((re[i] as number) - 0.97 * (re[Math.max(0, i - 1)] as number)) * (WINDOW[i] as number);
    fft(re, im);
    for (let b = 0; b < BANDS; b++) {
      const weights = WEIGHTS[b] as Float64Array;
      let energy = 0;
      for (let i = 0; i < SIZE / 2; i++)
        energy += (weights[i] as number) * ((re[i] as number) ** 2 + (im[i] as number) ** 2);
      out[f * BANDS + b] = Math.log(Math.max(energy, FLOOR));
    }
  }
  for (let b = 0; b < BANDS; b++) {
    let mean = 0;
    for (let f = 0; f < frames; f++) mean += (out[f * BANDS + b] as number) / frames;
    for (let f = 0; f < frames; f++) out[f * BANDS + b] = (out[f * BANDS + b] as number) - mean;
  }
  return out;
}
