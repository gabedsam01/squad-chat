import { FfiHandle, FfiRequest, FfiResponse, livekitFfiRequest, livekitRetrievePtr } from "@livekit/rtc-ffi-bindings";
import { HEARD_RATE } from "./segments";

/** What WebRTC's canceller takes at a time: 10 ms. */
const STEP = HEARD_RATE / 100;
/** How far back an echo is looked for, and over how much sound, in steps: 1 s over 4 s. */
const LAGS = 100;
const WINDOW = 400;
/** The canceller finds an echo by itself this many steps behind what it is given as played, less a margin. */
const REACH = 36;
const MARGIN = 6;
/** How alike the two must rise and fall to be the same sound. */
const ALIKE = 0.5;
/** Clocks this far apart are not in step any more. */
const ADRIFT = HEARD_RATE / 5;

/** What the agents of a call are playing, on the clock it comes out at: what an echo is told by. */
export class Aloud {
  private parts: { at: number; pcm: Int16Array }[] = [];
  private head = 0;

  /** Sound handed over for playing, after what is still on its way out. */
  add(pcm: Int16Array, now: number) {
    const at = (now * HEARD_RATE) / 1000;
    this.head = Math.round(this.head > at - STEP * 5 ? this.head : at);
    this.parts.push({ at: this.head, pcm });
    this.head += pcm.length;
    const old = at - STEP * (LAGS * 2 + WINDOW);
    this.parts = this.parts.filter((p) => p.at + p.pcm.length > old);
  }

  /** Cut short: what had not come out yet never will. */
  cut(now: number) {
    const at = Math.round((now * HEARD_RATE) / 1000);
    this.parts = this.parts
      .filter((p) => p.at < at)
      .map((p) => (p.at + p.pcm.length > at ? { at: p.at, pcm: p.pcm.subarray(0, at - p.at) } : p));
    this.head = 0;
  }

  read(from: number): Int16Array {
    const out = new Int16Array(STEP);
    for (const { at, pcm } of this.parts) {
      const a = Math.max(from, at);
      const b = Math.min(from + STEP, at + pcm.length);
      if (b > a) out.set(pcm.subarray(a - at, b - at), a - from);
    }
    return out;
  }
}

const native = (kind: "newApm" | "apmProcessStream" | "apmProcessReverseStream", value: object) =>
  FfiResponse.fromBinary(
    livekitFfiRequest(new FfiRequest({ message: { case: kind, value } as FfiRequest["message"] }).toBinary()),
  ).message;

function newCanceller(): FfiHandle {
  const made = native("newApm", {
    echoCancellerEnabled: true,
    noiseSuppressionEnabled: true,
    highPassFilterEnabled: true,
    gainControllerEnabled: false,
  });
  const id = made.case === "newApm" ? made.value.apm?.handle?.id : undefined;
  if (id === undefined) throw new Error("The echo canceller could not be made");
  // Let go, the canceller goes with it.
  return new FfiHandle(id);
}

function process(canceller: FfiHandle, kind: "apmProcessStream" | "apmProcessReverseStream", frame: Int16Array) {
  const bytes = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength);
  native(kind, {
    apmHandle: canceller.handle,
    dataPtr: livekitRetrievePtr(bytes),
    size: bytes.byteLength,
    sampleRate: HEARD_RATE,
    numChannels: 1,
  });
}

const loudness = (pcm: Int16Array) => {
  let sum = 0;
  for (const v of pcm) sum += v * v;
  return Math.log10(Math.sqrt(sum / pcm.length) + 10);
};

/** How alike `near` and `far` moved, `far` being `lag` steps earlier: 1 is the same sound. */
function alike(near: number[], far: number[], lag: number): number {
  let [n, sx, sy, sxx, syy, sxy] = [0, 0, 0, 0, 0, 0];
  for (let i = LAGS; i < near.length; i++) {
    const x = near[i] as number;
    const y = far[i - lag] as number;
    n++;
    sx += x;
    sy += y;
    sxx += x * x;
    syy += y * y;
    sxy += x * y;
  }
  const spread = Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
  return spread > 0 ? (n * sxy - sx * sy) / spread : 0;
}

/**
 * One person's mic without the agents' own voice in it, nor steady noise: WebRTC's canceller (AEC3) and noise
 * suppressor, the ones browsers use, inside the library that already carries the call.
 */
export class EchoCanceller {
  private canceller = newCanceller();
  private rest = new Int16Array(0);
  private at = 0;
  /** How much later than played the canceller is told of it, in steps: an echo too late for it is brought near. */
  private shift = 0;
  /** The last sound heard, as it came: a canceller started over learns from it. */
  private heard: Int16Array[] = [];
  private near: number[] = [];
  private far: number[] = [];
  private steps = 0;

  constructor(private readonly aloud: Aloud) {}

  hear(pcm: Int16Array, now: number): Int16Array {
    const data = new Int16Array(this.rest.length + pcm.length);
    data.set(this.rest);
    data.set(pcm, this.rest.length);
    const whole = data.length - (data.length % STEP);
    const at = Math.round((now * HEARD_RATE) / 1000) - data.length;
    if (Math.abs(at - this.at) > ADRIFT) this.at = at;
    for (let i = 0; i < whole; i += STEP) {
      const frame = data.subarray(i, i + STEP);
      this.measure(frame);
      this.clean(frame, this.at);
      this.at += STEP;
    }
    this.rest = data.slice(whole);
    return data.subarray(0, whole);
  }

  /** In place. A frame it refuses stays as it was heard. */
  private clean(frame: Int16Array, at: number) {
    process(this.canceller, "apmProcessReverseStream", this.aloud.read(at - this.shift * STEP));
    process(this.canceller, "apmProcessStream", frame);
  }

  /** How late the echo comes, from how both sounds rise and fall: networks and phones hold it longer than it looks. */
  private measure(frame: Int16Array) {
    this.heard.push(frame.slice());
    this.near.push(loudness(frame));
    this.far.push(loudness(this.aloud.read(this.at)));
    if (this.near.length > LAGS + WINDOW) {
      this.heard.shift();
      this.near.shift();
      this.far.shift();
    }
    if (++this.steps % 50 || this.near.length < LAGS * 2) return;
    if (this.far.filter((v) => v > 2).length < LAGS / 2) return;
    let best = 0;
    let late = 0;
    for (let lag = 0; lag < LAGS; lag++) {
      const a = alike(this.near, this.far, lag);
      if (a > best) [best, late] = [a, lag];
    }
    if (best < ALIKE) return;
    if (late >= this.shift && late <= this.shift + REACH) return;
    this.shift = Math.max(0, late - MARGIN);
    // Moved under it, a canceller lets the echo through until it learns again: a new one learns now, from what was heard.
    this.canceller = newCanceller();
    const from = this.at - (this.heard.length - 1) * STEP;
    for (const [i, past] of this.heard.slice(0, -1).entries()) this.clean(past.slice(), from + i * STEP);
  }
}
