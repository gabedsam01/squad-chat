import { afterEach, expect, test } from "bun:test";
import type { VoiceFetch } from "@agenteschat/voice";
import { createLocalKeyWrapper, createMeetingSettings } from "../src";
import { type Fixture, SECRET, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

async function meetings() {
  f = await setup();
  const said: Record<string, unknown>[] = [];
  const keyWrapper = createLocalKeyWrapper(SECRET);
  const fetch = (async (input, init) => {
    const url = String(input);
    if (url.includes("output_modalities=speech"))
      return Response.json({
        data: [
          { id: "maker/no-voices", supported_voices: null },
          { id: "maker/two", supported_voices: ["carl", "dora"] },
          { id: "maker/three", supported_voices: ["en-US-Ann", "pt-BR-Bia"] },
        ],
      });
    if (url.endsWith("/openrouter/models")) {
      const entry = (id: string, values: string[]) => ({
        id,
        output_modalities: [{ supported_parameters: { voice: { values } } }],
      });
      return Response.json({
        data: [entry("assemblyai-tts-en", ["aai-ann", "aai-bob"]), entry("assemblyai-tts-pt", ["aai-bob", "aai-ann"])],
      });
    }
    if (url === "https://tts.us.assemblyai.com/v1/models")
      return Response.json({ models: [{ name: "assemblyai-tts-1-1", languages: ["english", "portuguese"] }] });
    if (url.endsWith("/audio/speech")) {
      said.push(JSON.parse(String(init?.body)));
      return new Response(new Uint8Array(4), { headers: { "content-type": "audio/pcm" } });
    }
    return new Response("", { status: 404 });
  }) as VoiceFetch;
  const settings = createMeetingSettings({
    db: f.db,
    keyWrapper,
    keyWrappers: [keyWrapper],
    defaultFallbackToLocal: false,
    fetch,
  });
  const speak = async (asked: string | null) => {
    const { tts, voiceFor } = await settings.resolveProviders();
    await tts?.synthesize("Oi", voiceFor(asked) ?? "");
    const { model, voice } = said.at(-1) as { model: string; voice?: string };
    return { model, voice };
  };
  return { settings, speak, said };
}

const openrouter = { way: "provider", provider: "openrouter", apiKey: "sk-test" } as const;

test("after a change of provider, an agent's old voice is never asked of the new one", async () => {
  const { settings, speak } = await meetings();
  await settings.save({ tts: { way: "provider", provider: "assemblyai", apiKey: "k", voice: "aai-ann" } });
  expect((await speak("aai-bob")).voice).toBe("aai-bob");

  await settings.save({ tts: { ...openrouter, model: "maker/no-voices" } });
  expect(await speak("aai-bob")).toEqual({ model: "maker/no-voices", voice: undefined });
  expect((await settings.resolveProviders()).ttsVoices).toEqual([]);

  await settings.save({ tts: { ...openrouter, model: "maker/two", voice: "dora" } });
  expect(await speak("aai-bob")).toEqual({ model: "maker/two", voice: "dora" });
  expect((await settings.resolveProviders()).ttsVoices.map((v) => v.id)).toEqual(["carl", "dora"]);

  // Back to the provider's own model and voice: what was saved goes, and both exist there now.
  const view = await settings.save({ tts: { ...openrouter, model: "", voice: "" } });
  expect(view.tts.active?.model ?? null).toBeNull();
  expect(view.tts.active?.voice ?? null).toBeNull();
  expect(await speak(null)).toEqual({ model: "maker/three", voice: "pt-BR-Bia" });
});

test("the language in Settings decides which voices agents get, and is kept until it is cleared", async () => {
  const { settings, speak } = await meetings();
  const tts = { ...openrouter, model: "maker/three" };
  const view = await settings.save({ tts: { ...tts, language: "pt_br" } });
  expect(view.tts.active?.language).toBe("pt-BR");
  expect((await settings.resolveProviders()).ttsVoices.map((v) => v.id)).toEqual(["pt-BR-Bia"]);
  expect((await speak("en-US-Ann")).voice).toBe("pt-BR-Bia");

  expect((await settings.save({ tts })).tts.active?.language).toBe("pt-BR");
  expect((await settings.save({ tts: { ...tts, language: "" } })).tts.active?.language).toBeUndefined();
  expect((await speak("en-US-Ann")).voice).toBe("en-US-Ann");
});

test("AssemblyAI, which never detects a language, is told the one in Settings", async () => {
  const { settings, speak, said } = await meetings();
  const tts = { way: "provider", provider: "assemblyai", apiKey: "k" } as const;
  await settings.save({ tts });
  expect((await speak("aai-ann")).voice).toBe("aai-ann");
  expect(said.at(-1)).not.toHaveProperty("language");

  await settings.save({ tts: { ...tts, language: "pt-BR" } });
  expect((await speak("aai-ann")).voice).toBe("aai-bob");
  expect(said.at(-1)?.language).toBe("pt");
});

test("a model is tried with a sound long enough for every provider, and a refusal says what was refused", async () => {
  f = await setup();
  const keyWrapper = createLocalKeyWrapper(SECRET);
  let heard = 0;
  const fetch = (async (input, init) => {
    const url = String(input);
    if (url.endsWith("/upload")) {
      heard = new Uint8Array(init?.body as Uint8Array<ArrayBuffer>).byteLength;
      return Response.json({ upload_url: "https://example.com/a" });
    }
    if (url.endsWith("/transcript")) return Response.json({ id: "job" });
    if (url.endsWith("/transcript/job"))
      return Response.json(
        heard < 44 + 32 * 160 ? { status: "error", error: "Audio duration is too short." } : { status: "completed" },
      );
    return new Response("{}", { status: url.includes("model=beyond-the-plan") ? 403 : 401 });
  }) as VoiceFetch;
  const settings = createMeetingSettings({ db: f.db, keyWrapper, keyWrappers: [keyWrapper], fetch });
  const view = await settings.save({
    stt: { way: "provider", provider: "assemblyai", apiKey: "k", model: "universal-2" },
  });
  expect(view.stt.active).toMatchObject({ provider: "assemblyai", model: "universal-2" });

  const deepgram = { way: "provider", provider: "deepgram", apiKey: "k" } as const;
  await expect(settings.save({ stt: { ...deepgram, model: "beyond-the-plan" } })).rejects.toThrow("take this model");
  await expect(settings.save({ stt: { ...deepgram, model: "" } })).rejects.toThrow("accept this key");
});
