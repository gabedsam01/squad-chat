import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** 3D-Speaker's CAM++ (Apache-2.0): what makes a voice one person's. The image brings it (Dockerfile). */
export const PRINT_MODEL = fileURLToPath(new URL("../models/campplus_sv_zh_en_16k.onnx", import.meta.url));

/** A voice in numbers, close to another's when one person said both; null when it could not be told. */
export type VoicePrint = (pcm: Int16Array) => Promise<Float32Array | null>;

/** A phrase waits for its answer no longer than this. */
const PATIENCE_MS = 2000;
/** More than these waiting at once, and the answers would come too late to use. */
const QUEUE = 4;

/** Null without the model: every voice in a mic is then its owner's. */
export function createVoicePrint(): VoicePrint | null {
  if (!existsSync(PRINT_MODEL)) return null;
  const waiting = new Map<number, (print: Float32Array | null) => void>();
  let broken = false;
  const answer = (id: number, print: Float32Array | null) => {
    waiting.get(id)?.(print);
    waiting.delete(id);
  };
  const worker = new Worker(new URL("./voiceprint-worker.ts", import.meta.url).href);
  worker.onmessage = ({ data }: MessageEvent<{ id: number; print: Float32Array | null }>) =>
    answer(data.id, data.print);
  worker.onerror = (event) => {
    broken = true;
    for (const id of waiting.keys()) answer(id, null);
    console.warn(JSON.stringify({ level: "warn", message: "voice prints stopped", error: event.message }));
  };
  worker.unref();
  let last = 0;
  const print: VoicePrint = (pcm) =>
    new Promise((done) => {
      if (broken || waiting.size >= QUEUE) return done(null);
      const id = ++last;
      const late = setTimeout(() => answer(id, null), PATIENCE_MS);
      late.unref();
      waiting.set(id, (found) => {
        clearTimeout(late);
        done(found);
      });
      worker.postMessage({ id, pcm });
    });
  // The first one takes a second longer than the rest: not in the middle of a call.
  void print(new Int16Array(24_000));
  return print;
}
