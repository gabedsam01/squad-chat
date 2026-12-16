import { expect, test } from "bun:test";
import { createVoiceDetector, VOICE_STEP } from "../src/vad";

/** Four steps of noise, then a hummed voice: 120 Hz wavering, with its overtones, syllable by syllable. */
function hum() {
  let seed = 7;
  return Int16Array.from({ length: VOICE_STEP * 24 }, (_, i) => {
    seed = (seed * 16807) % 2147483647;
    const t = i / 16_000;
    let voice = 0;
    if (i >= VOICE_STEP * 4)
      for (let k = 1; k < 9; k++)
        voice += Math.sin(2 * Math.PI * (120 + 25 * Math.sin(2 * Math.PI * 3 * t)) * k * t) / k;
    return Math.trunc(
      Math.round(3000 * voice * (0.5 + 0.5 * Math.sin(2 * Math.PI * 4 * t)) + 400 * (seed / 2147483647 - 0.5)),
    );
  });
}

// What Silero's own ONNX file (v6) answers for the same samples.
const PUBLISHED = [
  0.0785, 0.0291, 0.0188, 0.0193, 0.7566, 0.7527, 0.673, 0.9663, 0.9673, 0.9567, 0.9485, 0.9663, 0.9884, 0.8524, 0.6381,
  0.9705, 0.9803, 0.9743, 0.9849, 0.9193, 0.7139, 0.6034, 0.6168, 0.6601,
];

test("the detector answers what the published model does", () => {
  const detect = createVoiceDetector();
  const pcm = hum();
  for (const [i, sure] of PUBLISHED.entries())
    expect(detect(pcm.subarray(i * VOICE_STEP, (i + 1) * VOICE_STEP))).toBeCloseTo(sure, 3);
});
