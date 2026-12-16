import { env, InferenceSession, Tensor } from "onnxruntime-web/wasm";
import { BANDS, fbank } from "./fbank";
import { PRINT_MODEL } from "./voiceprint";

// In a thread of its own: a print takes about 150 ms, and the agents' sound is fed every 50.
declare const self: Worker;

env.wasm.numThreads = 1;
const network = Bun.file(PRINT_MODEL)
  .arrayBuffer()
  .then((bytes) => InferenceSession.create(new Uint8Array(bytes)));

self.onmessage = async ({ data: { id, pcm } }: MessageEvent<{ id: number; pcm: Int16Array }>) => {
  let print: Float32Array | null = null;
  try {
    const x = fbank(pcm);
    const out = await (await network).run({ x: new Tensor("float32", x, [1, x.length / BANDS, BANDS]) });
    print = out.embedding?.data as Float32Array;
  } catch (error) {
    console.warn(JSON.stringify({ level: "warn", message: "a voice print failed", error: String(error) }));
  }
  self.postMessage({ id, print });
};
