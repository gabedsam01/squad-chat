import { readFileSync } from "node:fs";

/** Samples the detector takes at a time: 32 ms at 16 kHz. */
export const VOICE_STEP = 512;
const BEFORE = 64; // samples of the step before, which the network reads again
const WIDTH = 128;

/** How sure it is, from 0 to 1, that the next `VOICE_STEP` samples are a person's voice. */
export type VoiceDetector = (step: Int16Array) => number;

type Weights = Record<string, Float32Array>;

let loaded: Weights | null = null;
function weights(): Weights {
  if (loaded) return loaded;
  const file = new Uint8Array(readFileSync(new URL("../models/silero_vad_16k.safetensors", import.meta.url)));
  const start = 8 + Number(new DataView(file.buffer).getBigUint64(0, true));
  const head = JSON.parse(new TextDecoder().decode(file.subarray(8, start))) as Record<
    string,
    { data_offsets: [number, number] }
  >;
  loaded = {};
  for (const [name, at] of Object.entries(head))
    if (at.data_offsets)
      loaded[name] = new Float32Array(file.slice(start + at.data_offsets[0], start + at.data_offsets[1]).buffer);
  return loaded;
}

/** A 3-wide convolution with a step of quiet on each side, then ReLU. Laid out channel by channel. */
function conv(w: Weights, name: string, x: Float32Array, from: number, to: number, stride: number) {
  const k = w[`${name}.weight`] as Float32Array;
  const bias = w[`${name}.bias`] as Float32Array;
  const n = x.length / from;
  const m = Math.floor((n - 1) / stride) + 1;
  const out = new Float32Array(to * m);
  for (let o = 0; o < to; o++)
    for (let t = 0; t < m; t++) {
      let sum = bias[o] as number;
      for (let j = 0; j < 3; j++) {
        const at = t * stride + j - 1;
        if (at < 0 || at >= n) continue;
        for (let c = 0; c < from; c++) sum += (k[(o * from + c) * 3 + j] as number) * (x[c * n + at] as number);
      }
      out[o * m + t] = Math.max(0, sum);
    }
  return out;
}

const sigmoid = (v: number) => 1 / (1 + Math.exp(-v));

/**
 * Silero VAD (MIT, `models/LICENSE`), the 16 kHz network, run here in plain code: it is small enough to need no native
 * runtime. `vad.test.ts` holds it to what the published model answers. One per person heard: it remembers.
 */
export function createVoiceDetector(): VoiceDetector {
  const w = weights();
  const stft = w["stft_conv.weight"] as Float32Array;
  const [wi, wh] = [w["lstm_cell.weight_ih"] as Float32Array, w["lstm_cell.weight_hh"] as Float32Array];
  const [bi, bh] = [w["lstm_cell.bias_ih"] as Float32Array, w["lstm_cell.bias_hh"] as Float32Array];
  const last = w["final_conv.weight"] as Float32Array;
  let h = new Float32Array(WIDTH);
  let c = new Float32Array(WIDTH);
  const x = new Float32Array(BEFORE + VOICE_STEP + 64);

  return (step) => {
    x.copyWithin(0, VOICE_STEP, VOICE_STEP + BEFORE);
    for (let i = 0; i < VOICE_STEP; i++) x[BEFORE + i] = (step[i] ?? 0) / 32768;
    const end = BEFORE + VOICE_STEP;
    for (let i = 0; i < 64; i++) x[end + i] = x[end - 2 - i] as number;

    // How strong each of 129 pitches is, at 4 moments.
    const bins = 129;
    const seen = new Float32Array(bins * 4);
    for (let t = 0; t < 4; t++)
      for (let b = 0; b < bins; b++) {
        let re = 0;
        let im = 0;
        for (let i = 0; i < 256; i++) {
          const v = x[t * 128 + i] as number;
          re += v * (stft[b * 256 + i] as number);
          im += v * (stft[(b + bins) * 256 + i] as number);
        }
        seen[b * 4 + t] = Math.sqrt(re * re + im * im);
      }
    let y = conv(w, "conv1", seen, bins, 128, 1);
    y = conv(w, "conv2", y, 128, 64, 2);
    y = conv(w, "conv3", y, 64, 64, 2);
    y = conv(w, "conv4", y, 64, WIDTH, 1);

    const gate = (row: number) => {
      let sum = (bi[row] as number) + (bh[row] as number);
      for (let i = 0; i < WIDTH; i++)
        sum += (wi[row * WIDTH + i] as number) * (y[i] as number) + (wh[row * WIDTH + i] as number) * (h[i] as number);
      return sum;
    };
    const nextH = new Float32Array(WIDTH);
    const nextC = new Float32Array(WIDTH);
    let sure = (w["final_conv.bias"] as Float32Array)[0] as number;
    for (let i = 0; i < WIDTH; i++) {
      const keep = sigmoid(gate(WIDTH + i)) * (c[i] as number) + sigmoid(gate(i)) * Math.tanh(gate(2 * WIDTH + i));
      nextC[i] = keep;
      nextH[i] = sigmoid(gate(3 * WIDTH + i)) * Math.tanh(keep);
      sure += Math.max(0, nextH[i] as number) * (last[i] as number);
    }
    h = nextH;
    c = nextC;
    return sigmoid(sure);
  };
}
