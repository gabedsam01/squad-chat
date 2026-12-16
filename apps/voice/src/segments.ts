/** The rate everyone in a call is heard at: what speech-to-text wants, and a third of the room's own. */
export const HEARD_RATE = 16_000;

const STEP = HEARD_RATE / 50; // 20 ms
const PRE_ROLL = 15; // steps kept from before the voice starts, so a first syllable isn't cut
const START = 4;
const END = 35; // 700 ms of quiet ends a phrase
const SHORTEST = 12; // under 240 ms of voice is a cough or a key
const INSISTS = 18; // 360 ms of voice means to be heard: an "uh-huh" or a knock is shorter
const LONGEST = 25 * 50;
const QUIETEST = 220;

export interface Phrase {
  pcm: Int16Array;
  startMs: number;
  endMs: number;
}

const loudness = (step: Int16Array) => {
  let sum = 0;
  for (const v of step) sum += v * v;
  return Math.sqrt(sum / step.length);
};

/**
 * Cuts one person's audio into phrases. shortcut: voice is told by loudness over the room's own noise (the browser has
 * already suppressed most of it), move to a trained detector when noisy rooms matter.
 */
export class PhraseCutter {
  private rest = new Int16Array(0);
  private steps: Int16Array[] = [];
  private noise = 60;
  private loud = 0;
  private quiet = 0;
  private voiced = 0;
  private talking = false;

  constructor(private readonly on: { start(): void; insists(): void; stop(): void; phrase(p: Phrase): void }) {}

  push(pcm: Int16Array, nowMs: number) {
    const all = new Int16Array(this.rest.length + pcm.length);
    all.set(this.rest);
    all.set(pcm, this.rest.length);
    let at = 0;
    for (; at + STEP <= all.length; at += STEP) this.step(all.slice(at, at + STEP), nowMs);
    this.rest = all.slice(at);
  }

  /** Ends the phrase in hand: the mic went off, or no audio came for a while. */
  flush(nowMs: number) {
    if (this.talking) this.end(nowMs);
  }

  private step(step: Int16Array, nowMs: number) {
    const level = loudness(step);
    const voice = level > Math.max(QUIETEST, this.noise * 3);
    if (!voice) this.noise = this.noise * 0.95 + level * 0.05;
    this.steps.push(step);
    if (!this.talking) {
      this.loud = voice ? this.loud + 1 : 0;
      if (this.steps.length > PRE_ROLL) this.steps.shift();
      if (this.loud < START) return;
      this.talking = true;
      this.voiced = this.loud;
      this.quiet = 0;
      this.on.start();
      return;
    }
    if (voice && ++this.voiced === INSISTS) this.on.insists();
    this.quiet = voice ? 0 : this.quiet + 1;
    if (this.quiet >= END || this.steps.length >= LONGEST) this.end(nowMs);
  }

  private end(nowMs: number) {
    const { steps, voiced } = this;
    this.steps = [];
    this.talking = false;
    this.loud = 0;
    this.on.stop();
    if (voiced < SHORTEST) return;
    const pcm = new Int16Array(steps.length * STEP);
    for (const [i, s] of steps.entries()) pcm.set(s, i * STEP);
    this.on.phrase({ pcm, startMs: nowMs - steps.length * 20, endMs: nowMs });
  }
}

/** Mono 16-bit PCM as a WAV file. */
export function wavOf(pcm: Int16Array, rate: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(44 + pcm.byteLength);
  const v = new DataView(out.buffer);
  const word = (at: number, s: string) => out.set(new TextEncoder().encode(s), at);
  word(0, "RIFF");
  v.setUint32(4, 36 + pcm.byteLength, true);
  word(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  word(36, "data");
  v.setUint32(40, pcm.byteLength, true);
  out.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 44);
  return out;
}
