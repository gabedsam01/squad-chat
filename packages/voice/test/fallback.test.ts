import { describe, expect, test } from "bun:test";
import {
  createSttProvider,
  createTtsProvider,
  FallbackSttProvider,
  FallbackTtsProvider,
  ProviderHttpError,
  type TtsProvider,
  type VoiceFetch,
} from "../src/index";

const sampleAudio = {
  data: new Uint8Array([1, 2, 3]),
  mimeType: "audio/wav",
};

describe("FallbackSttProvider", () => {
  test("falls back to local on HTTP 429, HTTP 500, and network error", async () => {
    const cases: Array<{ name: string; primaryFetch: VoiceFetch }> = [
      {
        name: "HTTP 429",
        primaryFetch: (async () => new Response("rate limit", { status: 429 })) as unknown as VoiceFetch,
      },
      {
        name: "HTTP 500",
        primaryFetch: (async () => new Response("internal error", { status: 500 })) as unknown as VoiceFetch,
      },
      {
        name: "network error",
        primaryFetch: (async () => {
          throw new TypeError("fetch failed: ECONNREFUSED");
        }) as unknown as VoiceFetch,
      },
    ];

    for (const testCase of cases) {
      const reasons: string[] = [];
      const localFetch = (async () => Response.json({ text: `local ok (${testCase.name})` })) as unknown as VoiceFetch;
      const primary = createSttProvider({ provider: "openai", apiKey: "oa-key" }, { fetch: testCase.primaryFetch });
      const local = createSttProvider({ provider: "local" }, { fetch: localFetch });
      const stt = new FallbackSttProvider(primary, local, {
        onFallback: (reason) => reasons.push(reason),
      });

      const result = await stt.transcribe(sampleAudio);
      expect(result.text).toBe(`local ok (${testCase.name})`);
      expect(result.provider).toBe("local");
      expect(result.usedFallback).toBe(true);
      expect(result.fallbackReason).toBeTruthy();
      expect(reasons.length).toBe(1);
    }
  });

  test("does not fall back when caller AbortSignal is aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("user cancelled"));
    const primaryFetch = (async () => {
      throw new DOMException("Aborted", "AbortError");
    }) as unknown as VoiceFetch;
    const localFetch = (async () => Response.json({ text: "should not run" })) as unknown as VoiceFetch;

    const stt = new FallbackSttProvider(
      createSttProvider({ provider: "openai", apiKey: "oa-key" }, { fetch: primaryFetch }),
      createSttProvider({ provider: "local" }, { fetch: localFetch }),
    );

    await expect(stt.transcribe(sampleAudio, { signal: controller.signal })).rejects.toThrow();
  });

  test("preserves primary error when local fallback also fails", async () => {
    const fallbackFetch = (async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    }) as unknown as VoiceFetch;
    const local = createSttProvider({ provider: "local" }, { fetch: fallbackFetch });

    const httpPrimary = createSttProvider(
      { provider: "openai", apiKey: "oa-key" },
      { fetch: (async () => new Response("bad language", { status: 400 })) as unknown as VoiceFetch },
    );
    const httpErr = await new FallbackSttProvider(httpPrimary, local).transcribe(sampleAudio).catch((e: unknown) => e);
    expect(httpErr).toBeInstanceOf(ProviderHttpError);
    expect((httpErr as ProviderHttpError).status).toBe(400);
    expect((httpErr as ProviderHttpError).provider).toBe("openai");
    expect((httpErr as ProviderHttpError).message).toContain("bad language");
    expect((httpErr as ProviderHttpError).message).toContain("local fallback also failed");
    expect((httpErr as ProviderHttpError).message).toContain("ECONNREFUSED");

    const primaryNetworkErr = new TypeError("primary socket closed");
    const networkPrimary = createSttProvider(
      { provider: "openai", apiKey: "oa-key" },
      {
        fetch: (async () => {
          throw primaryNetworkErr;
        }) as unknown as VoiceFetch,
      },
    );
    const netErr = await new FallbackSttProvider(networkPrimary, local)
      .transcribe(sampleAudio)
      .catch((e: unknown) => e);
    expect(netErr).toBeInstanceOf(Error);
    expect(netErr).not.toBeInstanceOf(ProviderHttpError);
    expect((netErr as Error).cause).toBe(primaryNetworkErr);
    expect((netErr as Error).message).toContain("primary socket closed");
    expect((netErr as Error).message).toContain("local fallback also failed");
    expect((netErr as Error).message).toContain("ECONNREFUSED");
  });
});

describe("FallbackTtsProvider", () => {
  test("falls back to local on HTTP 429, HTTP 500, and network error for synthesize and synthesizeStream", async () => {
    const cases: Array<{ name: string; primaryFetch: VoiceFetch }> = [
      {
        name: "HTTP 429",
        primaryFetch: (async () => new Response("rate limit", { status: 429 })) as unknown as VoiceFetch,
      },
      {
        name: "HTTP 500",
        primaryFetch: (async () => new Response("server down", { status: 500 })) as unknown as VoiceFetch,
      },
      {
        name: "network error",
        primaryFetch: (async () => {
          throw new TypeError("socket hang up");
        }) as unknown as VoiceFetch,
      },
    ];

    for (const testCase of cases) {
      const localBytes = new Uint8Array([9, 8, 7]);
      const localFetch = (async () =>
        new Response(localBytes, { headers: { "content-type": "audio/mpeg" } })) as unknown as VoiceFetch;

      const primary = createTtsProvider(
        { provider: "assemblyai", apiKey: "aai-key" },
        { fetch: testCase.primaryFetch },
      );
      const local = createTtsProvider({ provider: "local" }, { fetch: localFetch });
      const tts = new FallbackTtsProvider(primary, local);

      const res = await tts.synthesize("Olá", "aria");
      expect(res.provider).toBe("local");
      expect(res.audio).toEqual(localBytes);
      expect(res.usedFallback).toBe(true);
      expect(res.fallbackReason).toBeTruthy();

      const streamed: Uint8Array[] = [];
      for await (const chunk of tts.synthesizeStream("Olá", "aria")) {
        streamed.push(chunk);
      }
      expect(streamed).toEqual([localBytes]);
    }
  });

  test("preserves primary error for synthesize and synthesizeStream when local fallback also fails", async () => {
    const fallbackFetch = (async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    }) as unknown as VoiceFetch;
    const local = createTtsProvider({ provider: "local" }, { fetch: fallbackFetch });

    const httpPrimary = createTtsProvider(
      { provider: "assemblyai", apiKey: "aai-key" },
      { fetch: (async () => new Response("upstream down", { status: 500 })) as unknown as VoiceFetch },
    );
    const ttsHttp = new FallbackTtsProvider(httpPrimary, local);

    const synthErr = await ttsHttp.synthesize("Olá", "aria").catch((e: unknown) => e);
    expect(synthErr).toBeInstanceOf(ProviderHttpError);
    expect((synthErr as ProviderHttpError).status).toBe(500);
    expect((synthErr as ProviderHttpError).provider).toBe("assemblyai");
    expect((synthErr as ProviderHttpError).message).toContain("upstream down");
    expect((synthErr as ProviderHttpError).message).toContain("local fallback also failed");
    expect((synthErr as ProviderHttpError).message).toContain("ECONNREFUSED");

    const streamErr = await (async () => {
      for await (const _chunk of ttsHttp.synthesizeStream("Olá", "aria")) {
        // should throw before yielding
      }
    })().catch((e: unknown) => e);
    expect(streamErr).toBeInstanceOf(ProviderHttpError);
    expect((streamErr as ProviderHttpError).status).toBe(500);
    expect((streamErr as ProviderHttpError).provider).toBe("assemblyai");
    expect((streamErr as ProviderHttpError).message).toContain("local fallback also failed");
    expect((streamErr as ProviderHttpError).message).toContain("ECONNREFUSED");

    const primaryNetErr = new TypeError("primary connection reset");
    const nonStreamFallback: TtsProvider = {
      id: "local",
      supportsStreaming: false,
      async synthesize() {
        throw new TypeError("fetch failed: ECONNREFUSED");
      },
    };
    const netPrimary: TtsProvider = {
      id: "assemblyai",
      supportsStreaming: false,
      async synthesize() {
        throw primaryNetErr;
      },
    };
    const ttsNet = new FallbackTtsProvider(netPrimary, nonStreamFallback);

    const synthNetErr = await ttsNet.synthesize("Olá", "aria").catch((e: unknown) => e);
    expect(synthNetErr).toBeInstanceOf(Error);
    expect((synthNetErr as Error).cause).toBe(primaryNetErr);
    expect((synthNetErr as Error).message).toContain("primary connection reset");
    expect((synthNetErr as Error).message).toContain("ECONNREFUSED");

    const streamNetErr = await (async () => {
      for await (const _chunk of ttsNet.synthesizeStream("Olá", "aria")) {
        // should throw before yielding
      }
    })().catch((e: unknown) => e);
    expect(streamNetErr).toBeInstanceOf(Error);
    expect((streamNetErr as Error).cause).toBe(primaryNetErr);
    expect((streamNetErr as Error).message).toContain("primary connection reset");
    expect((streamNetErr as Error).message).toContain("ECONNREFUSED");
  });
});
