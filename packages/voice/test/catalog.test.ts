import { describe, expect, test } from "bun:test";
import {
  createStreamingSttCatalog,
  createTtsModelCatalog,
  fetchStreamingSttModels,
  fetchTtsModels,
  fetchTtsVoices,
  type VoiceFetch,
} from "../src/index";

describe("dynamic streaming STT catalog", () => {
  test("parses all live STT providers without capping models", async () => {
    const routes: Record<string, unknown> = {
      "https://openrouter.ai/api/v1/models?output_modalities=transcription": {
        data: [
          { id: "openai/gpt-4o-transcribe", name: "GPT-4o Transcribe" },
          { id: "deepgram/nova-3", name: "Deepgram Nova-3" },
          { id: "google/gemini-2.5-flash", name: "Gemini Flash Audio" },
        ],
      },
      "https://api.deepgram.com/v1/models": {
        stt: [
          { canonical_name: "nova-3", name: "Nova-3", streaming: true, languages: ["en", "pt"] },
          { canonical_name: "flux-general-en", name: "Flux", streaming: true },
          { canonical_name: "batch-only-model", streaming: false },
        ],
      },
      "https://api.soniox.com/v1/models": {
        models: [
          { id: "stt-rt-v6", name: "Soniox RT v6", transcription_mode: "real_time" },
          { id: "stt-rt-alias", transcription_mode: "real_time", aliased_model_id: "stt-rt-v6" },
          { id: "stt-async-v6", transcription_mode: "async" },
        ],
      },
      "https://api.elevenlabs.io/v1/models": [
        { model_id: "scribe_v2_realtime", name: "Scribe v2 Realtime", languages: [{ language_id: "pt" }] },
        { model_id: "scribe_v2", name: "Scribe v2" },
        { model_id: "eleven_flash_v2_5", name: "Flash v2.5" },
      ],
      "https://api.openai.com/v1/models": {
        data: [{ id: "gpt-4o-transcribe" }, { id: "gpt-4o-realtime-preview" }, { id: "whisper-1" }, { id: "gpt-4o" }],
      },
      "https://api.groq.com/openai/v1/models": {
        data: [{ id: "whisper-large-v3-turbo" }, { id: "whisper-large-v3" }, { id: "llama-3.3-70b" }],
      },
    };

    const fetch = (async (url: string) => Response.json(routes[String(url)])) as unknown as VoiceFetch;

    expect((await fetchStreamingSttModels("openrouter", { apiKey: "k" }, { fetch }))?.map((m) => m.id)).toEqual([
      "openai/gpt-4o-transcribe",
      "deepgram/nova-3",
      "google/gemini-2.5-flash",
    ]);
    expect((await fetchStreamingSttModels("deepgram", { apiKey: "k" }, { fetch }))?.map((m) => m.id)).toEqual([
      "nova-3",
      "flux-general-en",
    ]);
    expect((await fetchStreamingSttModels("soniox", { apiKey: "k" }, { fetch }))?.map((m) => m.id)).toEqual([
      "stt-rt-v6",
    ]);
    expect((await fetchStreamingSttModels("elevenlabs", { apiKey: "k" }, { fetch }))?.map((m) => m.id)).toEqual([
      "scribe_v2_realtime",
      "scribe_v2",
    ]);
    expect((await fetchStreamingSttModels("openai", { apiKey: "k" }, { fetch }))?.map((m) => m.id)).toEqual([
      "gpt-4o-realtime-preview",
      "gpt-4o-transcribe",
      "whisper-1",
    ]);
    expect((await fetchStreamingSttModels("groq", { apiKey: "k" }, { fetch }))?.map((m) => m.id)).toEqual([
      "whisper-large-v3",
      "whisper-large-v3-turbo",
    ]);
  });

  test("caches for 1h, deduplicates concurrent requests, and falls back for 5m on error", async () => {
    let calls = 0;
    let shouldFail = false;
    let nowMs = 1_000;
    const fetch = (async () => {
      calls++;
      if (shouldFail) return new Response("unavailable", { status: 503 });
      return Response.json({ data: [{ id: "whisper-large-v3-turbo" }] });
    }) as unknown as VoiceFetch;

    const catalog = createStreamingSttCatalog({ fetch, now: () => nowMs });
    const [a, b] = await Promise.all([
      catalog.list("groq", { apiKey: "k1" }),
      catalog.list("groq", { apiKey: "k1" }),
    ]);
    expect(calls).toBe(1);
    expect(a.live).toBe(true);
    expect(b.models.map((m) => m.id)).toEqual(["whisper-large-v3-turbo"]);

    // Within 1h TTL -> served from cache.
    nowMs += 30 * 60_000;
    await catalog.list("groq", { apiKey: "k1" });
    expect(calls).toBe(1);

    // Past 1h TTL with upstream failure -> keeps last live list for 5m retry window.
    nowMs += 31 * 60_000;
    shouldFail = true;
    const cachedOnErr = await catalog.list("groq", { apiKey: "k1" });
    expect(calls).toBe(2);
    expect(cachedOnErr.models.map((m) => m.id)).toEqual(["whisper-large-v3-turbo"]);

    // Within 5m error retry window -> does not hammer upstream.
    nowMs += 2 * 60_000;
    await catalog.list("groq", { apiKey: "k1" });
    expect(calls).toBe(2);

    // New key with failing upstream -> returns fallback table with live: false.
    const fallback = await catalog.list("groq", { apiKey: "k2" });
    expect(fallback.live).toBe(false);
    expect(fallback.models.length).toBeGreaterThan(0);
  });
});

describe("dynamic TTS catalog", () => {
  test("parses OpenRouter speech models & voices, ElevenLabs, Deepgram, OpenAI, and AssemblyAI", async () => {
    const fetch = (async (url: string) => {
      const target = String(url);
      if (target === "https://openrouter.ai/api/v1/audio/speech/models") {
        return new Response("not found", { status: 404 });
      }
      if (target === "https://openrouter.ai/api/v1/models?output_modalities=speech") {
        return Response.json({
          data: [
            {
              id: "openai/gpt-4o-mini-tts",
              name: "GPT-4o Mini TTS",
              supported_voices: ["alloy", "nova", { id: "coral", label: "Coral" }],
            },
          ],
        });
      }
      if (target === "https://api.elevenlabs.io/v1/models") {
        return Response.json([
          { model_id: "eleven_flash_v2_5", name: "Flash v2.5", can_do_text_to_speech: true },
          { model_id: "scribe_v2", name: "Scribe v2", can_do_text_to_speech: false },
        ]);
      }
      if (target === "https://api.elevenlabs.io/v1/voices") {
        return Response.json({
          voices: [
            { voice_id: "v1", name: "Clara", labels: { language: "pt", gender: "female" } },
            { voice_id: "v2", name: "Mateus", labels: { language: "pt", gender: "male" } },
          ],
        });
      }
      if (target === "https://api.deepgram.com/v1/models") {
        return Response.json({
          tts: [
            { canonical_name: "aura-2-thalia-en", name: "Thalia", languages: ["en"] },
            { canonical_name: "aura-2-luna-en", name: "Luna", languages: ["en"] },
          ],
        });
      }
      if (target === "https://api.openai.com/v1/models") {
        return Response.json({
          data: [{ id: "gpt-4o-mini-tts" }, { id: "tts-1" }, { id: "gpt-4o-transcribe" }],
        });
      }
      if (target === "https://api.assemblyai.com/v1/audio/voices") {
        return Response.json({
          voices: [{ id: "aria", name: "Aria", language: "pt-BR" }, { id: "custom-br", name: "Custom BR" }],
        });
      }
      return Response.json({});
    }) as unknown as VoiceFetch;

    const orModels = await fetchTtsModels("openrouter", { apiKey: "k" }, { fetch });
    expect(orModels?.map((m) => m.id)).toEqual(["openai/gpt-4o-mini-tts"]);
    const orVoices = await fetchTtsVoices("openrouter", { apiKey: "k" }, "openai/gpt-4o-mini-tts", { fetch });
    expect(orVoices.map((v) => v.id)).toEqual([
      "alloy",
      "nova",
      "coral",
    ]);

    const ttsCatalog = createTtsModelCatalog({ fetch });
    const elResult = await ttsCatalog.list("elevenlabs", { apiKey: "k" });
    expect(elResult.live).toBe(true);
    expect(elResult.models.map((m) => m.id)).toEqual(["eleven_flash_v2_5"]);
    expect(elResult.voices.map((v) => v.id)).toEqual(["v1", "v2"]);

    const dgResult = await ttsCatalog.list("deepgram", { apiKey: "k" });
    expect(dgResult.models.map((m) => m.id)).toEqual(["aura-2-thalia-en", "aura-2-luna-en"]);
    expect(dgResult.voices.map((v) => v.id)).toEqual(["aura-2-thalia-en", "aura-2-luna-en"]);

    const oaResult = await ttsCatalog.list("openai", { apiKey: "k" });
    expect(oaResult.models.map((m) => m.id)).toEqual(["gpt-4o-mini-tts", "tts-1"]);
    expect(oaResult.voices.length).toBe(10);

    const aaiResult = await ttsCatalog.list("assemblyai", { apiKey: "k" });
    expect(aaiResult.live).toBe(true);
    expect(aaiResult.models[0]?.id).toBe("assemblyai-tts-1-1");
    expect(aaiResult.models[0]?.languages).toContain("pt-BR");
    expect(aaiResult.voices.map((v) => v.id)).toEqual(["aria", "custom-br"]);
  });
});
