import { describe, expect, test } from "bun:test";
import { cleanTerms, createSpeechEngine, SpeechError, type SpeechFetch, silentWav } from "../src/speech";
import { autoSpeechModel, createSpeechModelCatalog, fetchSpeechModels, SPEECH_MODELS } from "../src/speech-models";

type Call = { url: string; init?: RequestInit };

/** A fake provider: each call takes the next answer, and is recorded. */
function fake(...answers: Response[]) {
  const calls: Call[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return answers.shift() ?? Response.json({});
  }) as unknown as SpeechFetch;
  return { fetch, calls };
}

const options = (f: { fetch: SpeechFetch }) => ({ fetch: f.fetch, sleep: async () => {} });
const input = { audio: silentWav(), contentType: "audio/mp4", language: "pt", terms: ["Ada", "Theo"] };
const form = (call: Call | undefined) => call?.init?.body as FormData;
const json = (call: Call | undefined) => JSON.parse(String(call?.init?.body));

describe("providers", () => {
  test("AssemblyAI uploads, asks and polls until it is done", async () => {
    const f = fake(
      Response.json({ upload_url: "https://cdn.example/a" }),
      Response.json({ id: "t1" }),
      Response.json({ status: "processing" }),
      Response.json({ status: "completed", text: "Ada, oi" }),
    );
    const engine = createSpeechEngine("assemblyai", { apiKey: "key" }, options(f));
    expect(await engine?.file(input)).toEqual({ text: "Ada, oi" });
    expect(f.calls.map((c) => c.url)).toEqual([
      "https://api.assemblyai.com/v2/upload",
      "https://api.assemblyai.com/v2/transcript",
      "https://api.assemblyai.com/v2/transcript/t1",
      "https://api.assemblyai.com/v2/transcript/t1",
    ]);
    expect(json(f.calls[1])).toMatchObject({ keyterms_prompt: ["Ada", "Theo"] });
  });

  test("AssemblyAI reads no speech as an empty answer", async () => {
    const f = fake(
      Response.json({ upload_url: "u" }),
      Response.json({ id: "t1" }),
      Response.json({ status: "error", error: "language_detection cannot be performed: no spoken audio" }),
    );
    expect(await createSpeechEngine("assemblyai", { apiKey: "key" }, options(f))?.file(input)).toEqual({ text: "" });
  });

  test("AssemblyAI names no model on Automático, and its chosen one with Universal 2 beside it", async () => {
    const answers = () => [
      Response.json({ upload_url: "u" }),
      Response.json({ id: "t1" }),
      Response.json({ status: "completed", text: "oi" }),
    ];
    const auto = fake(...answers());
    await createSpeechEngine("assemblyai", { apiKey: "key" }, options(auto))?.file(input);
    expect(json(auto.calls[1]).speech_models).toBeUndefined();
    const chosen = fake(...answers());
    await createSpeechEngine("assemblyai", { apiKey: "key", model: "assemblyai-stt-3-7" }, options(chosen))?.file(
      input,
    );
    expect(json(chosen.calls[1]).speech_models).toEqual(["assemblyai-stt-3-7", "universal-2"]);
  });

  test("Deepgram gets the bytes as they are, its token and Nova-3's key terms; the words from its first channel", async () => {
    const f = fake(Response.json({ results: { channels: [{ alternatives: [{ transcript: "oi Ada" }] }] } }));
    const engine = createSpeechEngine("deepgram", { apiKey: "dg-key" }, options(f));
    expect(engine?.model).toBe("nova-3-general");
    expect(await engine?.file(input)).toEqual({ text: "oi Ada" });
    const url = new URL(f.calls[0]?.url ?? "");
    expect(url.origin + url.pathname).toBe("https://api.deepgram.com/v1/listen");
    expect(url.searchParams.get("model")).toBe("nova-3-general");
    expect(url.searchParams.getAll("keyterm")).toEqual(["Ada", "Theo"]);
    expect(f.calls[0]?.init?.headers).toMatchObject({ authorization: "Token dg-key", "content-type": "audio/mp4" });
    expect(f.calls[0]?.init?.body).toBe(input.audio);
    const old = fake(Response.json({ results: { channels: [{ alternatives: [{ transcript: "" }] }] } }));
    await createSpeechEngine("deepgram", { apiKey: "k", model: "nova-2-general" }, options(old))?.file(input);
    expect(new URL(old.calls[0]?.url ?? "").searchParams.getAll("keyterm")).toEqual([]);
  });

  test("Deepgram's refused key stops at once", async () => {
    const f = fake(new Response('{"err_code":"INVALID_AUTH"}', { status: 401 }));
    const error = await createSpeechEngine("deepgram", { apiKey: "bad" }, options(f))
      ?.file(input)
      .catch((e) => e);
    expect(error).toBeInstanceOf(SpeechError);
    expect((error as SpeechError).reason).toBe("auth");
  });

  test("OpenRouter speaks the OpenAI format on the chosen model and says what the call cost", async () => {
    const f = fake(Response.json({ text: "oi", usage: { seconds: 1, cost: 0.0000075 } }));
    const engine = createSpeechEngine("openrouter", { apiKey: "or-key", model: "deepgram/nova-3" }, options(f));
    expect(await engine?.file(input)).toEqual({ text: "oi", costNanoUsd: 7500 });
    expect(f.calls[0]?.url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(form(f.calls[0]).get("model")).toBe("deepgram/nova-3");
    expect(f.calls[0]?.init?.headers).toMatchObject({ authorization: "Bearer or-key" });
  });

  test("a chosen model goes as it is; none is the provider's current default", async () => {
    const f = fake(Response.json({ text: "oi" }), Response.json({ text: "oi" }));
    await createSpeechEngine("groq", { apiKey: "k", model: "whisper-large-v3" }, options(f))?.file(input);
    await createSpeechEngine("groq", { apiKey: "k" }, options(f))?.file(input);
    expect(f.calls.map((c) => form(c).get("model"))).toEqual(["whisper-large-v3", "whisper-large-v3-turbo"]);
    expect(createSpeechEngine("soniox", { apiKey: "k" })?.model).toBe("stt-async-v6");
  });

  test("ElevenLabs sends the terms one by one", async () => {
    const f = fake(Response.json({ text: "oi" }));
    expect(await createSpeechEngine("elevenlabs", { apiKey: "key" }, options(f))?.file(input)).toEqual({ text: "oi" });
    expect(f.calls[0]?.url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
    expect(form(f.calls[0]).getAll("keyterms")).toEqual(["Ada", "Theo"]);
    expect(form(f.calls[0]).get("model_id")).toBe("scribe_v3");
  });

  test("Soniox leaves nothing behind at the provider", async () => {
    const f = fake(
      Response.json({ id: "f1" }),
      Response.json({ id: "t1" }),
      Response.json({ status: "completed" }),
      Response.json({ text: "oi" }),
    );
    expect(await createSpeechEngine("soniox", { apiKey: "key" }, options(f))?.file(input)).toEqual({ text: "oi" });
    const deleted = f.calls.filter((c) => c.init?.method === "DELETE").map((c) => c.url);
    expect(deleted).toEqual(["https://api.soniox.com/v1/transcriptions/t1", "https://api.soniox.com/v1/files/f1"]);
  });

  test("Groq, OpenAI, DeepInfra and a local server speak the same format", async () => {
    for (const [provider, credentials, url] of [
      ["groq", { apiKey: "key" }, "https://api.groq.com/openai/v1/audio/transcriptions"],
      ["openai", { apiKey: "key" }, "https://api.openai.com/v1/audio/transcriptions"],
      ["deepinfra", { apiKey: "key" }, "https://api.deepinfra.com/v1/openai/audio/transcriptions"],
      ["local", { baseUrl: "http://whisper:8000/v1/" }, "http://whisper:8000/v1/audio/transcriptions"],
    ] as const) {
      const f = fake(Response.json({ text: "oi" }));
      expect(await createSpeechEngine(provider, credentials, options(f))?.file(input)).toEqual({ text: "oi" });
      expect(f.calls[0]?.url).toBe(url);
      expect(form(f.calls[0]).get("prompt")).toBe("Ada, Theo");
    }
  });

  test("DeepInfra gets Whisper large v3 turbo and its key, never the app's language or the workspace", async () => {
    const f = fake(Response.json({ text: "Oi, tudo bem?" }));
    const engine = createSpeechEngine("deepinfra", { apiKey: "fake-deepinfra-key" }, options(f));
    expect(await engine?.file({ ...input, orgId: "org-1" })).toEqual({ text: "Oi, tudo bem?" });
    const [call] = f.calls;
    expect(call?.url).toBe("https://api.deepinfra.com/v1/openai/audio/transcriptions");
    expect(call?.init?.method).toBe("POST");
    expect(call?.init?.headers).toEqual({ authorization: "Bearer fake-deepinfra-key" });
    expect(form(call).get("model")).toBe("openai/whisper-large-v3-turbo");
    expect(form(call).get("file")).toBeInstanceOf(File);
    expect(form(call).get("language")).toBeNull();
  });

  test("the app's language goes only where it is a hint: every other engine hears the language in the audio", async () => {
    // Someone with the app in English may speak Portuguese, and Whisper takes `language` as an order.
    for (const [provider, credentials, field] of [
      ["groq", { apiKey: "key" }, "language"],
      ["openai", { apiKey: "key" }, "language"],
      ["local", { baseUrl: "http://speech/v1" }, "language"],
      ["elevenlabs", { apiKey: "key" }, "language_code"],
    ] as const) {
      const f = fake(Response.json({ text: "oi" }));
      await createSpeechEngine(provider, credentials, options(f))?.file(input);
      expect(form(f.calls[0]).get(field)).toBeNull();
    }
    const assembly = fake(
      Response.json({ upload_url: "u" }),
      Response.json({ id: "t1" }),
      Response.json({ status: "completed" }),
    );
    await createSpeechEngine("assemblyai", { apiKey: "key" }, options(assembly))?.file(input);
    expect(json(assembly.calls[1]).language_code).toBeUndefined();
    const soniox = fake(
      Response.json({ id: "f1" }),
      Response.json({ id: "t1" }),
      Response.json({ status: "completed" }),
    );
    await createSpeechEngine("soniox", { apiKey: "key" }, options(soniox))?.file(input);
    expect(json(soniox.calls[1]).language_hints).toEqual(["pt"]);
  });

  test("a server of one's own that says a language isn't for it is refused at once, so the next engine tries", async () => {
    const notForMe = Response.json(
      { error: { message: "Parakeet doesn't know this language (it heard ja)", code: "unsupported_language" } },
      { status: 422 },
    );
    const f = fake(notForMe);
    const error = await createSpeechEngine("local", { baseUrl: "http://speech/v1" }, options(f))
      ?.file(input)
      .catch((e: unknown) => e);
    expect((error as SpeechError).reason).toBe("refused");
    expect(f.calls).toHaveLength(1);
  });

  test("a server of one's own is told the workspace and its key; a provider is never told the workspace", async () => {
    const local = fake(Response.json({ text: "oi" }));
    await createSpeechEngine("local", { baseUrl: "http://speech/v1", apiKey: "own-key" }, options(local))?.file({
      ...input,
      orgId: "org-1",
    });
    expect(local.calls[0]?.init?.headers).toEqual({ authorization: "Bearer own-key", "x-agentes-org": "org-1" });
    for (const provider of ["groq", "openai"] as const) {
      const f = fake(Response.json({ text: "oi" }));
      await createSpeechEngine(provider, { apiKey: "key" }, options(f))?.file({ ...input, orgId: "org-1" });
      expect(f.calls[0]?.init?.headers).toEqual({ authorization: "Bearer key" });
    }
  });

  test("a server that gives no answer in time is busy, so the next engine tries", async () => {
    const hanging = (async (_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as unknown as SpeechFetch;
    const error = await createSpeechEngine("local", { baseUrl: "http://speech/v1" }, { fetch: hanging, timeoutMs: 20 })
      ?.file(input)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SpeechError);
    expect((error as SpeechError).reason).toBe("busy");
  });

  test("a warm-up goes to a server of one's own only where asked for, and never throws", async () => {
    const warm = fake(new Response(null, { status: 202 }));
    const engine = createSpeechEngine("local", { baseUrl: "http://speech/v1/", warm: true }, options(warm));
    engine?.warm?.("org-1");
    await Bun.sleep(1);
    expect(warm.calls.map((call) => [call.url, call.init?.method, call.init?.headers])).toEqual([
      ["http://speech/v1/warm", "POST", { "x-agentes-org": "org-1" }],
    ]);
    expect(createSpeechEngine("local", { baseUrl: "http://speech/v1" })?.warm).toBeUndefined();
    expect(createSpeechEngine("groq", { apiKey: "key" })?.warm).toBeUndefined();
    const failing = (async () => {
      throw new Error("down");
    }) as unknown as SpeechFetch;
    expect(() =>
      createSpeechEngine("local", { baseUrl: "http://speech/v1", warm: true }, { fetch: failing })?.warm?.("org-1"),
    ).not.toThrow();
  });

  test("what a provider needs is required", () => {
    expect(createSpeechEngine("groq", {})).toBeNull();
    expect(createSpeechEngine("deepinfra", {})).toBeNull();
    expect(createSpeechEngine("local", {})).toBeNull();
  });
});

describe("errors", () => {
  test("say whether another try can work, and never carry the key", async () => {
    for (const provider of ["elevenlabs", "deepinfra"] as const) {
      for (const [status, reason] of [
        [401, "auth"],
        [429, "busy"],
        [500, "busy"],
        [503, "busy"],
        [400, "refused"],
      ] as const) {
        const f = fake(new Response("nope", { status }));
        const error = await createSpeechEngine(provider, { apiKey: "secret-key" }, options(f))
          ?.file(input)
          .catch((e) => e);
        expect(error).toBeInstanceOf(SpeechError);
        expect((error as SpeechError).reason).toBe(reason);
        expect((error as SpeechError).message).not.toContain("secret-key");
      }
    }
  });
});

test("cleanTerms drops repeats, long phrases and refused characters", () => {
  expect(cleanTerms(["Ada", "ada", "x", "a b c d e f g", "<Theo>"], 10, 6)).toEqual(["Ada", "Theo"]);
  expect(cleanTerms(["Ada", "Theo", "Lia"], 2, 6)).toEqual(["Ada", "Theo"]);
});

describe("models (ADR 0100 addendum of 2026-12-06)", () => {
  test("each list keeps what transcribes a recording: no streaming, diarizing, retired or alias", async () => {
    const lists: Record<string, unknown> = {
      "https://api.deepinfra.com/models/list": [
        {
          model_name: "openai/whisper-large-v3-turbo",
          type: "automatic-speech-recognition",
          pricing: { type: "input_length", cents_per_input_sec: 0.000333 },
        },
        { model_name: "nvidia/Nemotron-3-Diarization", type: "automatic-speech-recognition" },
        { model_name: "old/asr", type: "automatic-speech-recognition", deprecated: 1700000000 },
        { model_name: "meta/llama", type: "text-generation" },
      ],
      "https://api.deepgram.com/v1/models": {
        stt: [
          { canonical_name: "nova-3-general", batch: true },
          { canonical_name: "nova-3-general", batch: true },
          { canonical_name: "flux-general-en", batch: false },
        ],
      },
      "https://api.soniox.com/v1/models": {
        models: [
          { id: "stt-async-v6", transcription_mode: "async" },
          { id: "stt-async-v4", transcription_mode: "async", aliased_model_id: "stt-async-v5" },
          { id: "stt-rt-v6", transcription_mode: "real_time" },
        ],
      },
      "https://api.groq.com/openai/v1/models": {
        data: [{ id: "whisper-large-v3-turbo" }, { id: "llama-4" }, { id: "distil-whisper-large-v3-en" }],
      },
    };
    const fetch = (async (url: string) => Response.json(lists[String(url)])) as unknown as SpeechFetch;
    const ids = async (provider: "deepinfra" | "deepgram" | "soniox" | "groq") =>
      (await fetchSpeechModels(provider, { apiKey: "k" }, { fetch }))?.map((m) => m.id);
    expect(await ids("deepinfra")).toEqual(["openai/whisper-large-v3-turbo"]);
    expect(await ids("deepgram")).toEqual(["nova-3-general"]);
    expect(await ids("soniox")).toEqual(["stt-async-v6"]);
    expect(await ids("groq")).toEqual(["whisper-large-v3-turbo"]);
    // DeepInfra's own price, cents a second as dollars an hour.
    expect((await fetchSpeechModels("deepinfra", {}, { fetch }))?.[0]?.nanoUsdPerHour).toBe(
      Math.round(0.000333 * 36 * 1e9),
    );
    expect(await fetchSpeechModels("assemblyai", { apiKey: "k" }, { fetch })).toBeNull();
  });

  test("Automático follows the newest of a family, else the recommended model while it is listed", () => {
    const of = (...ids: string[]) => ids.map((id) => ({ id }));
    expect(autoSpeechModel("soniox", of("stt-async-v6", "stt-async-v7"))).toBe("stt-async-v7");
    expect(autoSpeechModel("elevenlabs", of("scribe_v2", "scribe_v3"))).toBe("scribe_v3");
    expect(autoSpeechModel("deepgram", of("nova-2-general", "nova-3-general", "nova-3-medical"))).toBe(
      "nova-3-general",
    );
    expect(autoSpeechModel("groq", of("whisper-large-v3", "whisper-large-v3-turbo"))).toBe("whisper-large-v3-turbo");
    expect(autoSpeechModel("openai", of("whisper-1"))).toBe("whisper-1");
    expect(autoSpeechModel("assemblyai", SPEECH_MODELS.assemblyai)).toBeUndefined();
  });

  test("the catalog reads a list once an hour, and keeps the last one through a failure", async () => {
    let calls = 0;
    let fail = false;
    let t = 0;
    const fetch = (async () => {
      calls++;
      return fail ? new Response("down", { status: 503 }) : Response.json({ data: [{ id: "whisper-large-v3" }] });
    }) as unknown as SpeechFetch;
    const catalog = createSpeechModelCatalog({ fetch, now: () => t });
    const ids = async () => (await catalog.list("groq", { apiKey: "key-1" })).models.map((m) => m.id);
    expect(await ids()).toEqual(["whisper-large-v3"]);
    await ids();
    expect(calls).toBe(1);
    t += 61 * 60_000;
    fail = true;
    expect(await ids()).toEqual(["whisper-large-v3"]);
    expect(calls).toBe(2);
    // Another key is another list; one that can't be read is the table's.
    expect((await catalog.list("groq", { apiKey: "key-2" })).live).toBe(false);
  });
});
