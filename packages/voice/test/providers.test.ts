import { describe, expect, test } from "bun:test";
import {
  AssemblyAiTtsProvider,
  audioFileOf,
  createSttProvider,
  createTtsProvider,
  loadVoiceConfig,
  normalizeIso6391Language,
  ProviderHttpError,
  type VoiceFetch,
} from "../src/index";

type RecordedCall = { url: string; init?: RequestInit };

function mockFetch(...responses: Array<Response | (() => Response)>) {
  const calls: RecordedCall[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (!next) return Response.json({});
    return typeof next === "function" ? next() : next;
  }) as unknown as VoiceFetch;
  return { fetch, calls };
}

const sampleAudio = {
  data: new Uint8Array([1, 2, 3, 4]),
  mimeType: "audio/wav",
  sampleRate: 16_000,
};

describe("STT providers", () => {
  test("LocalSttProvider posts multipart form with default model and pt language", async () => {
    const f = mockFetch(Response.json({ text: "olá equipe", language: "pt", duration: 1.5 }));
    const stt = createSttProvider({ provider: "local", localUrl: "http://whisper:8000/v1/" }, { fetch: f.fetch });
    const result = await stt.transcribe(sampleAudio);

    expect(result).toEqual({
      text: "olá equipe",
      provider: "local",
      model: "faster-whisper-tiny",
      language: "pt",
      durationMs: 1500,
    });
    expect(f.calls[0]?.url).toBe("http://whisper:8000/v1/audio/transcriptions");
    const form = f.calls[0]?.init?.body as FormData;
    expect(form.get("model")).toBe("faster-whisper-tiny");
    expect(form.get("language")).toBe("pt");
  });

  test("OpenRouterSttProvider posts to OpenRouter transcription endpoint", async () => {
    const f = mockFetch(Response.json({ text: "hello from openrouter" }));
    const stt = createSttProvider(
      { provider: "openrouter", apiKey: "or-key", model: "openai/gpt-4o-transcribe" },
      { fetch: f.fetch },
    );
    const result = await stt.transcribe(sampleAudio, { language: "en" });

    expect(result.text).toBe("hello from openrouter");
    expect(result.provider).toBe("openrouter");
    expect(f.calls[0]?.url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(f.calls[0]?.init?.headers).toEqual({ authorization: "Bearer or-key" });
    const form = f.calls[0]?.init?.body as FormData;
    expect(form.get("model")).toBe("openai/gpt-4o-transcribe");
  });

  test("GroqSttProvider and OpenAiSttProvider use expected endpoints and defaults", async () => {
    const f = mockFetch(Response.json({ text: "groq ok" }), Response.json({ text: "openai ok" }));
    const groq = createSttProvider({ provider: "groq", apiKey: "g-key" }, { fetch: f.fetch });
    const openai = createSttProvider({ provider: "openai", apiKey: "o-key" }, { fetch: f.fetch });

    expect((await groq.transcribe(sampleAudio)).text).toBe("groq ok");
    expect((await openai.transcribe(sampleAudio)).text).toBe("openai ok");
    expect(f.calls[0]?.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    const groqForm = f.calls[0]?.init?.body as FormData | undefined;
    expect(groqForm?.get("model")).toBe("whisper-large-v3-turbo");
    expect(f.calls[1]?.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(openai.getStreamWsConfig?.()?.url).toContain("wss://api.openai.com/v1/realtime");
  });

  test("Deepgram, ElevenLabs, AssemblyAI, and Soniox expose WS configs and HTTP transcription", async () => {
    const f = mockFetch(
      Response.json({ results: { channels: [{ detected_language: "pt", alternatives: [{ transcript: "dg" }] }] } }),
      Response.json({ text: "el", language_code: "en" }),
      Response.json({ upload_url: "https://cdn.example.com/u1" }),
      Response.json({ id: "aai-1" }),
      Response.json({ status: "completed", text: "aai" }),
      Response.json({ id: "soniox-file" }),
      Response.json({ id: "soniox-job" }),
      Response.json({ status: "completed" }),
      Response.json({ text: "soniox" }),
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }),
    );

    const dg = createSttProvider({ provider: "deepgram", apiKey: "dg-key" }, { fetch: f.fetch });
    const el = createSttProvider({ provider: "elevenlabs", apiKey: "el-key" }, { fetch: f.fetch });
    const aai = createSttProvider(
      { provider: "assemblyai", apiKey: "aai-key" },
      { fetch: f.fetch, sleep: async () => {} },
    );
    const soniox = createSttProvider(
      { provider: "soniox", apiKey: "sx-key" },
      { fetch: f.fetch, sleep: async () => {} },
    );

    expect((await dg.transcribe(sampleAudio)).text).toBe("dg");
    expect((await el.transcribe(sampleAudio)).text).toBe("el");
    expect((await aai.transcribe(sampleAudio)).text).toBe("aai");
    expect((await soniox.transcribe(sampleAudio)).text).toBe("soniox");

    expect(dg.getStreamWsConfig?.()?.url).toStartWith("wss://api.deepgram.com/v1/listen");
    expect(el.getStreamWsConfig?.()?.url).toStartWith("wss://api.elevenlabs.io/v1/speech-to-text/realtime");
    expect(aai.getStreamWsConfig?.()?.url).toStartWith("wss://streaming.assemblyai.com/v3/ws");
    expect(soniox.getStreamWsConfig?.()?.url).toBe("wss://stt-rt.soniox.com/transcribe-websocket");
    expect(soniox.getStreamWsConfig?.()?.initMessage).toMatchObject({ api_key: "sx-key", audio_format: "pcm_s16le" });
  });

  test("classifies HTTP 429 and 5xx as ProviderHttpError", async () => {
    const f = mockFetch(new Response("rate limited", { status: 429 }));
    const stt = createSttProvider({ provider: "openai", apiKey: "o-key" }, { fetch: f.fetch });
    const err = await stt.transcribe(sampleAudio).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderHttpError);
    expect((err as ProviderHttpError).status).toBe(429);
    expect((err as ProviderHttpError).isRetryable).toBe(true);
  });

  test("normalizes BCP-47 languages to ISO-639-1 across STT providers except Deepgram and strips codecs in audioFileOf", async () => {
    expect(normalizeIso6391Language("pt-BR")).toBe("pt");
    expect(normalizeIso6391Language("en_US")).toBe("en");
    expect(normalizeIso6391Language("pt")).toBe("pt");
    expect(normalizeIso6391Language("PT-br")).toBe("pt");
    expect(normalizeIso6391Language("")).toBeUndefined();
    expect(normalizeIso6391Language("   ")).toBeUndefined();
    expect(normalizeIso6391Language("auto")).toBeUndefined();
    expect(normalizeIso6391Language("123")).toBeUndefined();
    expect(normalizeIso6391Language(undefined)).toBeUndefined();

    const webmAudio = { data: new Uint8Array([1, 2, 3]), mimeType: "audio/webm;codecs=opus" };
    const cleanFile = audioFileOf(webmAudio);
    expect(cleanFile.type).toBe("audio/webm");
    expect(cleanFile.name).toBe("audio.webm");

    const f = mockFetch(
      Response.json({ text: "groq" }),
      Response.json({ text: "openai" }),
      Response.json({ upload_url: "https://cdn.example.com/u1" }),
      Response.json({ id: "aai-1" }),
      Response.json({ status: "completed", text: "aai" }),
      Response.json({ text: "el" }),
      Response.json({ id: "sx-file" }),
      Response.json({ id: "sx-job" }),
      Response.json({ status: "completed" }),
      Response.json({ text: "soniox" }),
      new Response(null, { status: 204 }),
      new Response(null, { status: 204 }),
      Response.json({ results: { channels: [{ alternatives: [{ transcript: "dg" }] }] } }),
    );

    const groq = createSttProvider({ provider: "groq", apiKey: "g-key" }, { fetch: f.fetch });
    const openai = createSttProvider({ provider: "openai", apiKey: "o-key" }, { fetch: f.fetch });
    const aai = createSttProvider(
      { provider: "assemblyai", apiKey: "aai-key" },
      { fetch: f.fetch, sleep: async () => {} },
    );
    const el = createSttProvider({ provider: "elevenlabs", apiKey: "el-key" }, { fetch: f.fetch });
    const soniox = createSttProvider(
      { provider: "soniox", apiKey: "sx-key" },
      { fetch: f.fetch, sleep: async () => {} },
    );
    const dg = createSttProvider({ provider: "deepgram", apiKey: "dg-key" }, { fetch: f.fetch });

    await groq.transcribe(webmAudio, { language: "pt-BR" });
    const groqForm = f.calls[0]?.init?.body as FormData;
    expect(groqForm.get("language")).toBe("pt");
    expect((groqForm.get("file") as File).type).toBe("audio/webm");

    await openai.transcribe(sampleAudio, { language: "en_US" });
    const openaiForm = f.calls[1]?.init?.body as FormData | undefined;
    expect(openaiForm?.get("language")).toBe("en");
    expect(openai.getStreamWsConfig?.({ language: "pt-BR" })?.initMessage).toMatchObject({
      input_audio_transcription: { language: "pt" },
    });

    await aai.transcribe(sampleAudio, { language: "pt-BR" });
    expect(JSON.parse(String(f.calls[3]?.init?.body))).toMatchObject({ language_code: "pt" });

    await el.transcribe(sampleAudio, { language: "pt-BR" });
    const elForm = f.calls[5]?.init?.body as FormData | undefined;
    expect(elForm?.get("language_code")).toBe("pt");
    expect(new URL(el.getStreamWsConfig?.({ language: "en_US" })?.url ?? "").searchParams.get("language_code")).toBe(
      "en",
    );

    await soniox.transcribe(sampleAudio, { language: "pt-BR" });
    expect(JSON.parse(String(f.calls[7]?.init?.body))).toMatchObject({ language_hints: ["pt"] });
    expect(soniox.getStreamWsConfig?.({ language: "en_US" })?.initMessage).toMatchObject({
      language_hints: ["en"],
    });

    await dg.transcribe(sampleAudio, { language: "pt-BR" });
    expect(new URL(f.calls[12]?.url ?? "").searchParams.get("language")).toBe("pt-BR");
    expect(new URL(dg.getStreamWsConfig?.({ language: "pt-BR" })?.url ?? "").searchParams.get("language")).toBe(
      "pt-BR",
    );
  });
});

describe("TTS providers", () => {
  test("AssemblyAiTtsProvider supports HTTP speech and WS streaming config", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([10, 20]));
        controller.enqueue(new Uint8Array([30, 40]));
        controller.close();
      },
    });
    const f = mockFetch(
      new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/pcm" } }),
      new Response(stream, { headers: { "content-type": "audio/pcm" } }),
    );
    const tts = new AssemblyAiTtsProvider({ apiKey: "aai-key" }, { fetch: f.fetch });

    const res = await tts.synthesize("Olá mundo", "aai-kyla", {
      language: "pt-BR",
      wordTimestamps: true,
    });
    expect(res.provider).toBe("assemblyai");
    expect(res.model).toBe("assemblyai-tts-1-1");
    expect(res.sampleRate).toBe(24_000);
    expect(res.audio).toEqual(new Uint8Array([1, 2, 3]));
    expect(f.calls[0]?.url).toBe("https://tts.us.assemblyai.com/v1/openai/audio/speech");
    expect(f.calls[0]?.init?.headers).toEqual({
      authorization: "Bearer aai-key",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(f.calls[0]?.init?.body))).toEqual({
      model: "assemblyai-tts-1-1",
      input: "Olá mundo",
      voice: "aai-kyla",
      sample_rate: 24_000,
      response_format: "pcm",
      language: "pt-BR",
      word_timestamps: true,
    });

    const wsConfig = tts.getStreamWsConfig("aai-kyla", {
      model: "assemblyai-tts-1-1",
      sampleRate: 24_000,
      language: "pt-BR",
      wordTimestamps: true,
    });
    expect(wsConfig.url).toBe("wss://tts.us.assemblyai.com/v1/ws");
    expect(wsConfig.headers).toEqual({ authorization: "aai-key" });
    expect(wsConfig.initMessage).toEqual({
      model: "assemblyai-tts-1-1",
      voice: "aai-kyla",
      sample_rate: 24_000,
      language: "pt-BR",
      word_timestamps: true,
    });

    const chunks: Uint8Array[] = [];
    for await (const chunk of tts.synthesizeStream("Streaming test", "aai-kyla")) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([new Uint8Array([10, 20]), new Uint8Array([30, 40])]);
  });

  test("OpenRouterTtsProvider and AssemblyAiTtsProvider omit voice when empty (never defaulting OpenRouter to alloy)", async () => {
    const f = mockFetch(
      new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }),
      new Response(new Uint8Array([2]), { headers: { "content-type": "audio/pcm" } }),
    );

    const openrouter = createTtsProvider(
      { provider: "openrouter", apiKey: "or-key", model: "hexgrad/kokoro-82m" },
      { fetch: f.fetch },
    );
    const orRes = await openrouter.synthesize("ok", "");
    expect(orRes.voice).toBeUndefined();
    const orBody = JSON.parse(String(f.calls[0]?.init?.body)) as Record<string, unknown>;
    expect(orBody).not.toHaveProperty("voice");
    expect(orBody.model).toBe("hexgrad/kokoro-82m");

    const assemblyai = createTtsProvider({ provider: "assemblyai", apiKey: "aai-key" }, { fetch: f.fetch });
    const aaiRes = await assemblyai.synthesize("ok", "");
    expect(aaiRes.voice).toBeUndefined();
    const aaiBody = JSON.parse(String(f.calls[1]?.init?.body)) as Record<string, unknown>;
    expect(aaiBody).not.toHaveProperty("voice");
    expect(assemblyai.getStreamWsConfig?.("")?.initMessage).not.toHaveProperty("voice");
  });

  test("OpenRouter, OpenAI, ElevenLabs, Deepgram, and Local TTS synthesize cleanly", async () => {
    const f = mockFetch(
      new Response(new Uint8Array([11]), { headers: { "content-type": "audio/mpeg" } }),
      new Response(new Uint8Array([12]), { headers: { "content-type": "audio/mpeg" } }),
      new Response(new Uint8Array([13]), { headers: { "content-type": "audio/mpeg" } }),
      new Response(new Uint8Array([14]), { headers: { "content-type": "audio/pcm" } }),
      new Response(new Uint8Array([15]), { headers: { "content-type": "audio/mpeg" } }),
    );

    const openrouter = createTtsProvider({ provider: "openrouter", apiKey: "or-key" }, { fetch: f.fetch });
    const openai = createTtsProvider({ provider: "openai", apiKey: "oa-key" }, { fetch: f.fetch });
    const elevenlabs = createTtsProvider({ provider: "elevenlabs", apiKey: "el-key" }, { fetch: f.fetch });
    const deepgram = createTtsProvider({ provider: "deepgram", apiKey: "dg-key" }, { fetch: f.fetch });
    const local = createTtsProvider({ provider: "local", localUrl: "http://kokoro:8880/v1" }, { fetch: f.fetch });

    expect((await openrouter.synthesize("hi", "alloy")).provider).toBe("openrouter");
    expect((await openai.synthesize("hi", "nova")).provider).toBe("openai");
    expect((await elevenlabs.synthesize("hi", "voice-1")).provider).toBe("elevenlabs");
    expect((await deepgram.synthesize("hi", "aura-2-thalia-en", { format: "pcm" })).provider).toBe("deepgram");
    expect((await local.synthesize("oi", "pf_dora")).provider).toBe("local");

    expect(f.calls[0]?.url).toBe("https://openrouter.ai/api/v1/audio/speech");
    expect(f.calls[1]?.url).toBe("https://api.openai.com/v1/audio/speech");
    expect(f.calls[2]?.url).toContain("https://api.elevenlabs.io/v1/text-to-speech/voice-1/stream");
    expect(f.calls[3]?.url).toContain("https://api.deepgram.com/v1/speak?model=aura-2-thalia-en");
    expect(f.calls[4]?.url).toBe("http://kokoro:8880/v1/audio/speech");
  });

  test("rejects groq as a TTS provider in factory and config loader", () => {
    expect(() => createTtsProvider({ provider: "groq" as never, apiKey: "g-key" })).toThrow(
      /Groq does not support Text-to-Speech/i,
    );

    expect(() => loadVoiceConfig({ VOICE_TTS_PROVIDER: "groq" })).toThrow(/VOICE_TTS_PROVIDER cannot be "groq"/);
  });
});
