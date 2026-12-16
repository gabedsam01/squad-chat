import { HEARD_RATE } from "./segments";
import type { VoicePrint } from "./voiceprint";

/** How alike a stretch of sound and the person must be: less for a "yes", or while little of them was heard. */
const ALIKE = 0.3;
const ALIKE_LITTLE = 0.2;
const LITTLE = HEARD_RATE * 1.4;
const KNOWN = 4;
/** Surely them: what they are known by is learned from this alone. */
const SURELY = 0.45;
/** As loud as the person, another voice is someone sharing their mic; louder by this much, the first one was not them. */
const AS_LOUD = 0.8;
const NEARER = 1.5;
/** Each voice turned away in a row makes the next one easier to take: a person taken for someone else gets back in. */
const DOUBT = 0.95;

const alike = (a: Float32Array, b: Float32Array) => {
  let [ab, aa, bb] = [0, 0, 0];
  for (const [i, x] of a.entries()) {
    const y = b[i] as number;
    ab += x * y;
    aa += x * x;
    bb += y * y;
  }
  return ab / Math.sqrt(aa * bb || 1);
};

/**
 * Whose voice a mic hears: its person's, or someone's behind them, or a TV's. Learned from what is said in the call,
 * kept in memory for as long as they are in it, and never written down.
 */
export function ownVoice(print: VoicePrint): (pcm: Int16Array, level: number) => Promise<boolean> {
  let known: Float32Array | null = null;
  let times = 0;
  let usual = 0;
  let doubt = 1;
  const learn = (heard: Float32Array, level: number) => {
    const size = Math.sqrt(heard.reduce((sum, v) => sum + v * v, 0)) || 1;
    const before = known;
    known = heard.map((v, i) => v / size + (before?.[i] ?? 0));
    usual = times++ ? usual * 0.8 + level * 0.2 : level;
  };
  return async (pcm, level) => {
    const heard = await print(pcm).catch(() => null);
    // Better someone else's words than none of the person's.
    if (!heard) return true;
    if (known) {
      const sure = alike(heard, known);
      if (sure >= (times < KNOWN || pcm.length < LITTLE ? ALIKE_LITTLE : ALIKE)) {
        doubt = 1;
        if (times < KNOWN || sure >= SURELY) learn(heard, level);
        return true;
      }
      if (level <= usual * NEARER) {
        const near = level >= usual * AS_LOUD * doubt;
        if (!near) doubt *= DOUBT;
        return near;
      }
      known = null;
      times = 0;
    }
    learn(heard, level);
    return true;
  };
}
