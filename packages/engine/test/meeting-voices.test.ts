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
        ],
      });
    if (url.endsWith("/audio/voices")) return Response.json({ voices: ["aai-ann", "aai-bob"] });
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
  return { settings, speak };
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
  expect(await speak(null)).toEqual({ model: "maker/two", voice: "carl" });
});
