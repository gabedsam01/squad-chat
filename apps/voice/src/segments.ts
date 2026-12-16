import { VOICE_STEP, type VoiceDetector } from "./vad";

/** The rate everyone in a call is heard at: what speech-to-text wants, and a third of the room's own. */
export const HEARD_RATE = 16_000;

// Counted in steps of 32 ms.
const PRE_ROLL = 10; // kept from before the voice starts, so a first syllable isn't cut
const START = 3;
const END = 22; // 700 ms of quiet ends a phrase
const SHORTEST = 8; // under 260 ms of voice is a cough
const INSISTS = 11; // 350 ms of voice means to be heard: an "uh-huh" is shorter
const LONGEST = 780; // 25 s
const VOICE = 0.5;
/** A voice already going is still one while the detector is this sure: it dips between words. */
const STILL_VOICE = 0.35;

export interface Phrase {
  pcm: Int16Array;
  startMs: number;
  endMs: number;
  /** How loud the voice in it was. */
  level: number;
}

export interface PhraseEvents {
  start(): void;
  /** It has been a voice for long enough to mean it, this loud. */
  insists(level: number): void;
  stop(): void;
  phrase(p: Phrase): void;
}

const loudness = (step: Int16Array) => {
  let sum = 0;
  for (const v of step) sum += v * v;
  return Math.sqrt(sum / step.length);
};

/** Cuts one person's audio into phrases: what is a voice is the detector's word, so a knock, a fan or a street is none. */
export class PhraseCutter {
  private rest = new Int16Array(0);
  private steps: Int16Array[] = [];
  private run = 0;
  private quiet = 0;
  private voiced = 0;
  private loud = 0;
  private talking = false;

  constructor(
    private readonly on: PhraseEvents,
    private readonly detect: VoiceDetector,
  ) {}

  push(pcm: Int16Array, nowMs: number) {
    const all = new Int16Array(this.rest.length + pcm.length);
    all.set(this.rest);
    all.set(pcm, this.rest.length);
    let at = 0;
    for (; at + VOICE_STEP <= all.length; at += VOICE_STEP) this.step(all.slice(at, at + VOICE_STEP), nowMs);
    this.rest = all.slice(at);
  }

  /** Ends the phrase in hand: the mic went off, or no audio came for a while. */
  flush(nowMs: number) {
    if (this.talking) this.end(nowMs);
  }

  private step(step: Int16Array, nowMs: number) {
    const voice = this.detect(step) >= (this.talking ? STILL_VOICE : VOICE);
    this.steps.push(step);
    if (!this.talking) {
      this.run = voice ? this.run + 1 : 0;
      if (this.steps.length > PRE_ROLL) this.steps.shift();
      if (this.run < START) return;
      this.talking = true;
      this.voiced = this.run;
      this.loud = this.steps.slice(-START).reduce((sum, s) => sum + loudness(s), 0);
      this.quiet = 0;
      this.on.start();
      return;
    }
    if (voice) {
      this.voiced++;
      this.loud += loudness(step);
      if (this.voiced === INSISTS) this.on.insists(this.loud / this.voiced);
    }
    this.quiet = voice ? 0 : this.quiet + 1;
    if (this.quiet >= END || this.steps.length >= LONGEST) this.end(nowMs);
  }

  private end(nowMs: number) {
    const { steps, voiced, loud } = this;
    this.steps = [];
    this.talking = false;
    this.run = 0;
    this.on.stop();
    if (voiced < SHORTEST) return;
    const pcm = new Int16Array(steps.length * VOICE_STEP);
    for (const [i, s] of steps.entries()) pcm.set(s, i * VOICE_STEP);
    this.on.phrase({ pcm, startMs: nowMs - steps.length * 32, endMs: nowMs, level: loud / voiced });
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
