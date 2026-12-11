import { describe, expect, test } from "bun:test";
import {
  createSttProvider,
  createTtsProvider,
  FallbackSttProvider,
  FallbackTtsProvider,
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
});
