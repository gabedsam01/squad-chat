import { expect, test } from "bun:test";
import type { SpeechMeetingSettings } from "@agenteschat/engine";
import { samplesOf, speechRoutes } from "../src/voice-bridge/speech";

type Speech = Pick<SpeechMeetingSettings, "resolveProviders">;
type Providers = Awaited<ReturnType<Speech["resolveProviders"]>>;

const wav = (pcm: number[], rate: number, size = pcm.length * 2) => {
  const out = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  for (const [at, s] of [
    [0, "RIFF"],
    [8, "WAVE"],
    [12, "fmt "],
    [36, "data"],
  ] as const)
    for (const [i, c] of [...s].entries()) out.setUint8(at + i, c.charCodeAt(0));
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, 1, true);
  out.setUint32(24, rate, true);
  out.setUint16(34, 16, true);
  out.setUint32(40, size, true);
  for (const [i, v] of pcm.entries()) out.setInt16(44 + i * 2, v, true);
  return new Uint8Array(out.buffer);
};

function routes(over: Partial<Providers> = {}, audio = { audio: wav([1, 2, 3], 22_050), mimeType: "audio/wav" }) {
  const asked: unknown[] = [];
  const settings = {
    resolveProviders: async () => ({
      enabled: true,
      fallbackToLocal: false,
      sttProvider: "openai",
      ttsProvider: "openai",
      ttsVoice: "nova",
      ttsVoices: [{ id: "nova", label: "Nova", gender: "female" }, { id: "echo" }],
      voiceFor: (asked?: string | null) => (asked === "echo" ? asked : "nova"),
      stt: {
        id: "openai",
        supportsStreaming: false,
        transcribe: async (a: { data: Uint8Array }, o: { language?: string }) => {
          asked.push([a.data.byteLength, o.language]);
          return { text: "Olá", provider: "openai", language: "pt" };
        },
      },
      tts: {
        id: "openai",
        supportsStreaming: false,
        synthesize: async (text: string, voice: string) => {
          asked.push([text, voice]);
          return { ...audio, sampleRate: 24_000, provider: "openai" };
        },
      },
      ...over,
    }),
  } as unknown as Speech;
  const app = speechRoutes(settings);
  return { asked, ask: (path: string, init?: RequestInit) => app.request(path, init) };
}

const post = (body: string | Uint8Array<ArrayBuffer>) => ({ method: "POST", body });

test("a phrase comes back as words, heard in the calls' own language", async () => {
  const { ask, asked } = routes({ language: "pt-BR" });
  const res = await ask("/transcribe", post(wav([0, 0], 16_000)));
  expect(await res.json()).toEqual({ text: "Olá", lang: "pt" });
  expect(asked).toEqual([[48, "pt-BR"]]);
  expect((await ask("/transcribe", post(new Uint8Array(0)))).status).toBe(400);
  expect((await ask("/transcribe", post(new Uint8Array(2 * 1024 * 1024 + 1)))).status).toBe(400);
});

test("words come back as plain samples at the provider's rate, in the agent's voice or the one in Settings", async () => {
  const { ask, asked } = routes();
  const res = await ask("/synthesize", post(JSON.stringify({ text: "Oi", voiceId: null })));
  expect(res.headers.get("x-sample-rate")).toBe("22050");
  expect([...new Int16Array(await res.arrayBuffer())]).toEqual([1, 2, 3]);
  await ask("/synthesize", post(JSON.stringify({ text: "Oi", voiceId: "echo" })));
  expect(asked).toEqual([
    ["Oi", "nova"],
    ["Oi", "echo"],
  ]);
  expect((await ask("/synthesize", post("{}"))).status).toBe(400);
  // Compressed sound can't go into a room: said as a failure, not played as noise.
  const mp3 = routes({}, { audio: new Uint8Array(100), mimeType: "audio/mpeg" });
  expect((await mp3.ask("/synthesize", post(JSON.stringify({ text: "Oi", voiceId: null })))).status).toBe(502);
});

test("with calls turned off in Settings nothing is heard or said", async () => {
  const { ask } = routes({ enabled: false });
  expect(await (await ask("/voices")).json()).toEqual({ ready: false, voices: [] });
  expect((await ask("/transcribe", post(wav([0], 16_000)))).status).toBe(409);
  expect((await ask("/synthesize", post(JSON.stringify({ text: "Oi", voiceId: null })))).status).toBe(409);
});

test("the voices say how they sound, when the provider tells", async () => {
  expect(await (await routes().ask("/voices")).json()).toEqual({
    ready: true,
    voices: [
      { id: "nova", word: "Nova", gender: "feminine" },
      { id: "echo", word: "echo", gender: null },
    ],
  });
});

test("a WAV written while it was made has no size: its samples go to the end", () => {
  const sound = samplesOf({ audio: wav([5, 6], 16_000, 0xffffffff), mimeType: "audio/wav", sampleRate: 24_000 });
  expect(sound?.pcm.byteLength).toBe(4);
  // An empty chunk ahead of the samples is only empty.
  const whole = wav([5, 6], 16_000);
  const empty = new Uint8Array(whole.length + 8);
  empty.set(whole.subarray(0, 36));
  empty.set(new TextEncoder().encode("LIST"), 36);
  empty.set(whole.subarray(36), 44);
  expect(samplesOf({ audio: empty, mimeType: "audio/wav", sampleRate: 24_000 })?.pcm.byteLength).toBe(4);
  expect(samplesOf({ audio: new Uint8Array(10), mimeType: "audio/pcm", sampleRate: 24_000 })?.rate).toBe(24_000);
  const own = { audio: new Uint8Array(10), mimeType: "audio/pcm;rate=44100;channels=1", sampleRate: 24_000 };
  expect(samplesOf(own)?.rate).toBe(44_100);
});
