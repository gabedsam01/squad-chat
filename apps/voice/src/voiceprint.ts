import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** 3D-Speaker's CAM++ (Apache-2.0): what makes a voice one person's. The image brings it (Dockerfile). */
export const PRINT_MODEL = fileURLToPath(new URL("../models/campplus_sv_zh_en_16k.onnx", import.meta.url));

/** A voice in numbers, close to another's when one person said both; null when it could not be told. */
export type VoicePrint = (pcm: Int16Array) => Promise<Float32Array | null>;

/** A phrase waits for its answer no longer than this. */
const PATIENCE_MS = 2000;

/** Null without the model: every voice in a mic is then its owner's. */
export function createVoicePrint(): VoicePrint | null {
  if (!existsSync(PRINT_MODEL)) return null;
  const waiting = new Map<number, (print: Float32Array | null) => void>();
  const answer = (id: number, print: Float32Array | null) => {
    waiting.get(id)?.(print);
    waiting.delete(id);
  };
  const worker = new Worker(new URL("./voiceprint-worker.ts", import.meta.url).href);
  worker.onmessage = ({ data }: MessageEvent<{ id: number; print: Float32Array | null }>) =>
    answer(data.id, data.print);
  worker.onerror = (event) =>
    console.warn(JSON.stringify({ level: "warn", message: "voice prints stopped", error: event.message }));
  worker.unref();
  let last = 0;
  return (pcm) =>
    new Promise((done) => {
      const id = ++last;
      waiting.set(id, done);
      setTimeout(() => answer(id, null), PATIENCE_MS).unref();
      worker.postMessage({ id, pcm });
    });
}
