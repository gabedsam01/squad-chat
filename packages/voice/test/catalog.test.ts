import { describe, expect, test } from "bun:test";
import {
  ASSEMBLYAI_FALLBACK_VOICES,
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

  test("AssemblyAI has no list: its models are the ones it names as it refuses one, and a refused key names none", async () => {
    const answer = (status: number, error: string) =>
      (async () => Response.json({ error }, { status })) as unknown as VoiceFetch;
    const refused = answer(
      400,
      '"speech_models" must be a non-empty list containing one or more of: "new-5-pro", "old-2"',
    );
    expect(
      (await fetchStreamingSttModels("assemblyai", { apiKey: "k" }, { fetch: refused }))?.map((m) => m.id),
    ).toEqual(["new-5-pro", "old-2"]);
    const catalog = createStreamingSttCatalog({ fetch: answer(401, "Invalid API key") });
    expect((await catalog.list("assemblyai", { apiKey: "bad" })).live).toBe(false);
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
    const [a, b] = await Promise.all([catalog.list("groq", { apiKey: "k1" }), catalog.list("groq", { apiKey: "k1" })]);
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
  test("queries OpenRouter /models?output_modalities=speech first, extracts supported_voices, and parses ElevenLabs, Deepgram, OpenAI, and AssemblyAI", async () => {
    const requestedUrls: string[] = [];
    const authHeaders = new Map<string, string | undefined>();
    const fetch = (async (url: string, init?: RequestInit) => {
      const target = String(url);
      requestedUrls.push(target);
      authHeaders.set(target, (init?.headers as Record<string, string> | undefined)?.authorization);
      if (target === "https://openrouter.ai/api/v1/models?output_modalities=speech") {
        return Response.json({
          data: [
            {
              id: "hexgrad/kokoro-82m",
              name: "Kokoro 82M",
              supported_voices: ["af_heart", "af_bella", { id: "bf_emma", label: "Emma" }],
            },
            {
              id: "openai/gpt-4o-mini-tts",
              name: "GPT-4o Mini TTS",
              output_modalities: [
                {
                  type: "speech",
                  supported_parameters: {
                    voice: { values: ["alloy", { id: "coral", label: "Coral" }] },
                  },
                },
              ],
            },
          ],
        });
      }
      if (target === "https://openrouter.ai/api/v1/audio/speech/models") {
        throw new Error("should not query /audio/speech/models when primary succeeds");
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
      if (target === "https://tts.us.assemblyai.com/v1/openrouter/models") {
        const speech = (values: string[]) => [
          { type: "speech", supported_parameters: { voice: { type: "enum", values } } },
        ];
        return Response.json({
          data: [
            { id: "assemblyai-tts-en", output_modalities: speech(["aai-kyla", "aai-nelson", "aai-kanon"]) },
            { id: "assemblyai-tts-pt", output_modalities: speech(["aai-nelson", "aai-kyla", "aai-kanon"]) },
            { id: "assemblyai-tts-ja", output_modalities: speech(["aai-kanon", "aai-kyla", "aai-nelson"]) },
          ],
        });
      }
      if (target === "https://tts.us.assemblyai.com/v1/models") {
        return Response.json({
          models: [
            { name: "assemblyai-tts-1", languages: ["english", "portuguese"] },
            { name: "assemblyai-tts-1-1", languages: ["english", "portuguese", "japanese"] },
          ],
        });
      }
      return Response.json({});
    }) as unknown as VoiceFetch;

    const orModels = await fetchTtsModels("openrouter", { apiKey: "k" }, { fetch });
    expect(orModels?.map((m) => m.id)).toEqual(["hexgrad/kokoro-82m", "openai/gpt-4o-mini-tts"]);
    expect(requestedUrls[0]).toBe("https://openrouter.ai/api/v1/models?output_modalities=speech");
    expect(requestedUrls).not.toContain("https://openrouter.ai/api/v1/audio/speech/models");
    const kokoroVoices = await fetchTtsVoices("openrouter", { apiKey: "k" }, "hexgrad/kokoro-82m", { fetch });
    expect(kokoroVoices.map((v) => v.id)).toEqual(["af_heart", "af_bella", "bf_emma"]);
    const gptVoices = await fetchTtsVoices("openrouter", { apiKey: "k" }, "openai/gpt-4o-mini-tts", { fetch });
    expect(gptVoices.map((v) => v.id)).toEqual(["alloy", "coral"]);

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
    expect(authHeaders.get("https://tts.us.assemblyai.com/v1/models")).toBe("Bearer k");
    const spoken = aaiResult.models.map((m) => [m.id, m.languages, m.voices?.map((v) => `${v.id} ${v.language}`)]);
    expect(spoken).toEqual([
      ["assemblyai-tts-1", ["en", "pt"], ["aai-kyla en", "aai-nelson pt"]],
      ["assemblyai-tts-1-1", ["en", "pt", "ja"], ["aai-kyla en", "aai-nelson pt", "aai-kanon ja"]],
    ]);
    expect(aaiResult.voices.map((v) => v.id)).toEqual(["aai-kyla", "aai-nelson", "aai-kanon"]);
  });

  test("falls back to OpenRouter /audio/speech/models and AssemblyAI aai-* fallback voices when primary fails", async () => {
    const requestedUrls: string[] = [];
    const fetch = (async (url: string) => {
      const target = String(url);
      requestedUrls.push(target);
      if (target === "https://openrouter.ai/api/v1/models?output_modalities=speech") {
        return new Response("unavailable", { status: 503 });
      }
      if (target === "https://openrouter.ai/api/v1/audio/speech/models") {
        return Response.json({ data: [{ id: "openai/gpt-4o-mini-tts", name: "GPT-4o Mini TTS" }] });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as VoiceFetch;

    const orModels = await fetchTtsModels("openrouter", { apiKey: "k" }, { fetch });
    expect(requestedUrls).toEqual([
      "https://openrouter.ai/api/v1/models?output_modalities=speech",
      "https://openrouter.ai/api/v1/audio/speech/models",
    ]);
    expect(orModels?.map((m) => m.id)).toEqual(["openai/gpt-4o-mini-tts"]);

    const aaiVoices = await fetchTtsVoices("assemblyai", { apiKey: "k" }, undefined, { fetch });
    expect(aaiVoices).toEqual([...ASSEMBLYAI_FALLBACK_VOICES]);
    expect(aaiVoices.map((v) => v.id)).toContain("aai-kyla");
    expect(aaiVoices.map((v) => v.id)).toContain("aai-antonioluis");
  });
});
