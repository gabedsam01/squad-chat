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
// Whose voice it is, asked as it goes: 1.5 s at a time, every 750 ms, and once it seems over.
const ASKED = 47;
const EVERY = 23;
const SEEMS_OVER = 6;

export interface Phrase {
  pcm: Int16Array;
  startMs: number;
  endMs: number;
  /** How loud the voice in it was. */
  level: number;
}

/** `R`: what the listener made of a start, handed back with all that comes of it. */
export interface PhraseEvents<R> {
  start(): R;
  /** It has been a voice for long enough to mean it, this loud. */
  insists(level: number, of: R): void;
  stop(): void;
  /** Not the person's own voice after all. One that turns out to be starts again. */
  nobody?(of: R): void;
  phrase(p: Phrase, of: R): void;
}

/** Whether a stretch of sound, its voice this loud, is the mic's own person. */
export type IsOwn = (pcm: Int16Array, level: number) => Promise<boolean>;

interface Asked {
  from: number;
  to: number;
  own?: boolean;
  answer: Promise<void>;
}

/** A phrase being heard. */
interface Hearing<R> {
  steps: Int16Array[];
  /** How loud the voice in each step was, nothing where there was none. */
  loud: number[];
  asked: Asked[];
  told: { of: R } | null;
}

const loudness = (step: Int16Array) => {
  let sum = 0;
  for (const v of step) sum += v * v;
  return Math.sqrt(sum / step.length);
};

const joined = (steps: Int16Array[]) => {
  const pcm = new Int16Array(steps.length * VOICE_STEP);
  for (const [i, s] of steps.entries()) pcm.set(s, i * VOICE_STEP);
  return pcm;
};

/** The voices among these steps: how many, and how loud. */
const voicesIn = (loud: number[]) => {
  const voices = loud.filter((v) => v > 0);
  return { count: voices.length, level: voices.reduce((sum, v) => sum + v, 0) / Math.max(1, voices.length) };
};

/**
 * Cuts one person's audio into phrases: what is a voice is the detector's word, so a knock, a fan or a street is none.
 * With `isOwn`, someone else's voice in the same mic is left out, ends the phrase it talks on after, and is no phrase.
 */
export class PhraseCutter<R = void> {
  private rest = new Int16Array(0);
  private steps: Int16Array[] = [];
  private loud: number[] = [];
  private run = 0;
  private quiet = 0;
  private hearing: Hearing<R> | null = null;
  /** Someone else is talking on: nobody is told of a voice until it is the person's. */
  private others = false;
  /** When the last sound came. */
  private now = 0;

  constructor(
    private readonly on: PhraseEvents<R>,
    private readonly detect: VoiceDetector,
    private readonly isOwn: IsOwn | null = null,
  ) {}

  push(pcm: Int16Array, nowMs: number) {
    this.now = nowMs;
    const all = new Int16Array(this.rest.length + pcm.length);
    all.set(this.rest);
    all.set(pcm, this.rest.length);
    let at = 0;
    for (; at + VOICE_STEP <= all.length; at += VOICE_STEP) this.step(all.slice(at, at + VOICE_STEP), nowMs);
    this.rest = all.slice(at);
  }

  /** Ends the phrase in hand: the mic went off, or no audio came for a while. */
  flush(nowMs: number) {
    if (this.hearing) this.end(this.hearing, nowMs);
  }

  private step(step: Int16Array, nowMs: number) {
    const voice = this.detect(step) >= (this.hearing ? STILL_VOICE : VOICE);
    this.steps.push(step);
    this.loud.push(voice ? loudness(step) : 0);
    this.quiet = voice ? 0 : this.quiet + 1;
    const h = this.hearing;
    if (!h) {
      this.run = voice ? this.run + 1 : 0;
      if (this.quiet >= END) this.others = false;
      if (this.steps.length > PRE_ROLL) {
        this.steps.shift();
        this.loud.shift();
      }
      if (this.run < START) return;
      this.hearing = { steps: this.steps, loud: this.loud, asked: [], told: null };
      if (!this.others) this.tell(this.hearing);
      return;
    }
    if (voice && h.told) {
      const { count, level } = voicesIn(h.loud);
      if (count === INSISTS) this.on.insists(level, h.told.of);
    }
    const last = h.asked.at(-1);
    const from = last ? last.from + EVERY : 0;
    if (h.steps.length - from >= ASKED) this.ask(h, from);
    else if (this.quiet === SEEMS_OVER) this.askRest(h);
    if (this.quiet >= END || h.steps.length >= LONGEST) this.end(h, nowMs);
  }

  private tell(h: Hearing<R>) {
    h.told = { of: this.on.start() };
    const { count, level } = voicesIn(h.loud);
    if (count >= INSISTS) this.on.insists(level, h.told.of);
  }

  /** Voice no question covered yet, with what came before it: a syllable alone tells nobody. */
  private askRest(h: Hearing<R>) {
    if (h.loud.slice(h.asked.at(-1)?.to ?? 0).some((v) => v > 0)) this.ask(h, Math.max(0, h.steps.length - ASKED));
  }

  private ask(h: Hearing<R>, from: number) {
    if (!this.isOwn) return;
    const to = h.steps.length;
    const { count, level } = voicesIn(h.loud.slice(from, to));
    if (count < SHORTEST) return;
    const asked: Asked = { from, to, answer: Promise.resolve() };
    h.asked.push(asked);
    asked.answer = this.isOwn(joined(h.steps.slice(from, to)), level).then((own) => {
      asked.own = own;
      if (this.hearing !== h) return;
      if (own) {
        if (!h.told) this.tell(h);
        return;
      }
      if (h.asked.some((a) => a.own)) {
        // They stopped and someone else goes on: their turn is over.
        if (h.asked.filter((a) => a.own !== undefined).at(-2)?.own === false) this.end(h, this.now, true);
      } else if (h.told) {
        this.on.nobody?.(h.told.of);
        h.told = null;
      }
    });
  }

  private end(h: Hearing<R>, nowMs: number, others = false) {
    if (!others) this.askRest(h);
    this.hearing = null;
    this.others = others;
    this.steps = others ? h.steps.slice(-PRE_ROLL) : [];
    this.loud = others ? h.loud.slice(-PRE_ROLL) : [];
    this.run = 0;
    if (h.told) this.on.stop();
    if (voicesIn(h.loud).count < SHORTEST) return;
    if (h.asked.length === 0) return this.cut(h, nowMs);
    void Promise.all(h.asked.map((a) => a.answer)).then(() => this.cut(h, nowMs));
  }

  private cut(h: Hearing<R>, nowMs: number) {
    const own = h.asked.filter((a) => a.own);
    if (h.asked.length > 0 && own.length === 0) {
      if (h.told) this.on.nobody?.(h.told.of);
      return;
    }
    const all = h.asked.every((a) => a.own);
    const kept = h.steps.map((_, i) => all || own.some((a) => i >= a.from && i < a.to));
    const of = h.told?.of ?? this.on.start();
    if (!h.told) this.on.stop();
    const startMs = nowMs - (h.steps.length - kept.indexOf(true)) * 32;
    const endMs = nowMs - (h.steps.length - 1 - kept.lastIndexOf(true)) * 32;
    const { level } = voicesIn(h.loud.filter((_, i) => kept[i]));
    this.on.phrase({ pcm: joined(h.steps.filter((_, i) => kept[i])), startMs, endMs, level }, of);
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
