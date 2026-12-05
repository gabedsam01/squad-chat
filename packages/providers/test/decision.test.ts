import { describe, expect, test } from "bun:test";
import {
  checkDecisionModel,
  decisionStateOf,
  geminiDecision,
  listDecisionModels,
  openAIDecision,
  openRouterDecision,
  parseRuntimeModels,
  recommendLocalModel,
  systemOneCall,
} from "../src";

const call = (model: string, extra: Record<string, unknown> = {}) => ({
  model,
  state: { text: "hello" },
  questions: {
    yes: {
      type: "noul" as const,
      instructions: "Is it a greeting?",
      criteria: { true: "A greeting", false: "Not one" },
    },
  },
  ...extra,
});

describe("OpenAI Decisions", () => {
  test("predicate, choices and levels, answers by name", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: the fake transport's request body is JSON, read field by field.
    let seen = null as { url: string; auth: string | null; body: any } | null;
    const http = (async (url: string, init: RequestInit) => {
      seen = { url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) };
      return Response.json({
        model: "gpt-6-luna",
        answers: [
          { type: "predicate", name: "yes", probability: 0.92 },
          {
            type: "choice",
            name: "kind",
            choice: "billing",
            probabilities: [{ value: "billing", probability: 0.8 }],
            confidence: 0.7,
          },
          { type: "score", name: "urgent", score: 1.2, probabilities: [{ value: 1, probability: 0.6 }] },
        ],
        usage: { input_tokens: 40 },
      });
    }) as unknown as typeof fetch;
    const result = await openAIDecision(
      { apiKey: "sk-test", http },
      {
        model: "gpt-6-luna",
        state: { text: "I was charged twice" },
        questions: {
          yes: { type: "noul", instructions: "Is it billing?", criteria: { true: "Billing", false: "Other" } },
          kind: { type: "choice", instructions: "Which?", criteria: { billing: "money", technical: "errors" } },
          urgent: { type: "score", instructions: "How urgent?", criteria: ["Routine", "Soon", "Urgent"] },
        },
      },
    );
    expect(seen?.url).toBe("https://api.openai.com/v1/decisions");
    expect(seen?.auth).toBe("Bearer sk-test");
    expect(seen?.body.model).toBe("gpt-6-luna");
    const [yes, kind, urgent] = seen?.body.questions ?? [];
    expect(yes).toMatchObject({ type: "predicate", name: "yes" });
    expect(yes.instructions).toContain("Yes: Billing");
    expect(kind.choices).toEqual([
      { value: "billing", description: "money" },
      { value: "technical", description: "errors" },
    ]);
    expect(urgent.levels.map((l: { label: string }) => l.label)).toEqual(["0", "1", "2"]);
    expect(result.answers.yes).toEqual({ noul: 0.92 });
    expect(result.answers.kind?.choice).toBe("billing");
    expect(result.answers.kind?.probabilities).toEqual({ billing: 0.8 });
    expect(result.answers.urgent?.score).toBe(1.2);
    expect(result.usage).toEqual({ inputTokens: 40, outputTokens: 0 });
  });

  test("a picture rides as a data URL, a refused key is invalid", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: the fake transport's request body is JSON, read field by field.
    let body: any = null;
    const http = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return Response.json({ answers: [{ type: "predicate", name: "yes", probability: 1 }] });
    }) as unknown as typeof fetch;
    await openAIDecision(
      { apiKey: "sk-test", http },
      call("gpt-6-luna", { assets: { shot: { mediaType: "image/png", data: "AAAA" } } }),
    );
    // Each picture follows a line with its name, so the state's key tells several apart.
    expect(body.input[0].content.slice(1)).toEqual([
      { type: "input_text", text: "shot" },
      { type: "input_image", image_url: "data:image/png;base64,AAAA" },
    ]);
    const refused = (async () =>
      Response.json({ error: { message: "bad key" } }, { status: 401 })) as unknown as typeof fetch;
    await expect(openAIDecision({ apiKey: "sk-test", http: refused }, call("gpt-6-luna"))).rejects.toMatchObject({
      state: "invalid",
    });
  });
});

describe("Gemini Decisions", () => {
  test("noul criteria use true/false descriptions, input is multimodal, answers by id", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: the fake transport's request body is JSON, read field by field.
    let seen = null as { url: string; key: string | null; body: any } | null;
    const http = (async (url: string, init: RequestInit) => {
      seen = { url, key: new Headers(init.headers).get("x-goog-api-key"), body: JSON.parse(String(init.body)) };
      return Response.json({
        model: "gemini-decision-1",
        answers: { yes: { type: "noul", noul: 0.99, confidence: 0.9 } },
        usage: { total_input_tokens: 120 },
      });
    }) as unknown as typeof fetch;
    const result = await geminiDecision(
      { apiKey: "AQ.test", http },
      call("gemini-decision-1", {
        assets: {
          shot: { mediaType: "image/jpeg", data: "BBBB" },
          claim: { mediaType: "application/pdf", data: "CCCC" },
        },
      }),
    );
    expect(seen?.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(seen?.key).toBe("AQ.test");
    expect(seen?.body.questions.yes.criteria).toEqual({ true_description: "A greeting", false_description: "Not one" });
    expect(seen?.body.input.map((b: { type: string }) => b.type)).toEqual([
      "text",
      "text",
      "image",
      "text",
      "document",
    ]);
    expect(seen?.body.input[1]).toEqual({ type: "text", text: "shot" });
    expect(seen?.body.input[3]).toEqual({ type: "text", text: "claim" });
    expect(seen?.body.input[4]).toMatchObject({ type: "document", mime_type: "application/pdf" });
    expect(result.answers.yes).toEqual({ noul: 0.99, confidence: 0.9 });
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 0 });
  });

  test("no answers says why: a blocked input, or the fields that came back", async () => {
    const reply = (body: unknown) => (async () => Response.json(body)) as unknown as typeof fetch;
    await expect(
      geminiDecision(
        { apiKey: "AQ.test", http: reply({ prompt_feedback: { block_reason: "SAFETY" } }) },
        call("gemini-decision-1"),
      ),
    ).rejects.toThrow("Gemini blocked the input: SAFETY");
    await expect(
      geminiDecision({ apiKey: "AQ.test", http: reply({ model: "gemini-decision-1" }) }, call("gemini-decision-1")),
    ).rejects.toThrow("answered without answers (fields: model)");
  });

  test("Google's 400 API_KEY_INVALID is a refused key", async () => {
    const http = (async () =>
      Response.json(
        {
          error: {
            code: 400,
            message: "API key not valid. Please pass a valid API key.",
            details: [{ reason: "API_KEY_INVALID" }],
          },
        },
        { status: 400 },
      )) as unknown as typeof fetch;
    await expect(geminiDecision({ apiKey: "AQ.test", http }, call("gemini-decision-1"))).rejects.toMatchObject({
      state: "invalid",
      status: 400,
    });
  });

  test("a refused request says the provider's own words, the key kept out", async () => {
    const http = (async () =>
      Response.json(
        {
          error: {
            code: 400,
            message: "Model gemini-decision-1 is not enabled for key AQ.test",
            status: "INVALID_ARGUMENT",
          },
        },
        { status: 400 },
      )) as unknown as typeof fetch;
    const failed = geminiDecision({ apiKey: "AQ.test", http }, call("gemini-decision-1"));
    await expect(failed).rejects.toMatchObject({ state: "unchecked", status: 400 });
    await expect(failed).rejects.toThrow("Model gemini-decision-1 is not enabled for key [redacted]");
  });
});

describe("System One", () => {
  test("assets for a Jev-compatible runtime, images for llama.cpp and float scores", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: the fake transport's request body is JSON, read field by field.
    let body: any = null;
    const http = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return Response.json({
        model: "laya",
        answers: {
          yes: { type: "noul", noul: 0.7 },
          level: { type: "score", score: 1.6 },
        },
        usage: { input_tokens: 30, output_tokens: 0 },
      });
    }) as unknown as typeof fetch;
    const result = await systemOneCall(
      { baseURL: "http://127.0.0.1:11434", http },
      {
        model: "laya",
        state: { shot: "the screen" },
        questions: {
          yes: { type: "noul", instructions: "ok?" },
          level: { type: "score", instructions: "how?", criteria: ["a", "b", "c"] },
        },
        assets: { shot: { mediaType: "image/png", data: "DDDD" } },
      },
    );
    expect(body.assets.shot).toEqual({ data_base64: "DDDD", format: "png" });
    expect(result.answers.yes?.noul).toBe(0.7);
    expect(result.answers.level?.score).toBe(1.6);

    await systemOneCall(
      { baseURL: "http://127.0.0.1:8080", runtime: "llamacpp", http },
      {
        model: "laya",
        state: { x: "y" },
        questions: { yes: { type: "noul", instructions: "ok?" } },
        assets: { s: { mediaType: "image/png", data: "EEEE" } },
      },
    );
    expect(body.images).toEqual(["data:image/png;base64,EEEE"]);
  });
});

describe("runtime listing and recommendation", () => {
  test("llama.cpp rows carry modalities", () => {
    expect(
      parseRuntimeModels({
        data: [
          { id: "laya", architecture: { input_modalities: ["text"], output_modalities: ["decisions"] } },
          { id: "chatty", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } },
        ],
      }),
    ).toEqual([
      { id: "laya", inputs: ["text"] },
      { id: "chatty", inputs: ["text", "image"] },
    ]);
  });

  test("Laya is the only local model, and it fits a small server", () => {
    const small = recommendLocalModel({ cpus: 2, memoryGb: 8, diskGb: 50, diskFreeGb: 20 }, "llamacpp");
    expect(small.candidates.map((c) => c.id)).toEqual(["laya"]);
    expect(small.recommended?.id).toBe("laya");
    expect(small.recommended?.fits).toBe(true);
    const tiny = recommendLocalModel({ cpus: 1, memoryGb: 1, diskGb: 10, diskFreeGb: 5 }, "llamacpp");
    expect(tiny.recommended?.fits).toBe(false);
  });

  test("states", () => {
    expect(decisionStateOf(200, {})).toBe("ok");
    expect(decisionStateOf(401, {})).toBe("invalid");
    expect(decisionStateOf(429, {})).toBe("rate_limited");
    expect(decisionStateOf(500, {})).toBe("down");
    expect(decisionStateOf(402, {})).toBe("no_credit");
    expect(decisionStateOf(400, { detail: "bad request" })).toBeNull();
  });
});

describe("OpenRouter Decisions (ADR 9008)", () => {
  test("state parts with pictures, questions as written, attribution, answers and cost", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: the fake transport's request body is JSON, read field by field.
    let seen = null as { url: string; headers: Headers; body: any } | null;
    const http = (async (url: string, init: RequestInit) => {
      seen = { url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) };
      return Response.json({
        model: "liquid/d1.3-ultra",
        answers: { yes: { type: "noul", noul: 0.9, confidence: 0.8 } },
        usage: { prompt_tokens: 12, cost: 0.0000004 },
      });
    }) as unknown as typeof fetch;
    const result = await openRouterDecision(
      { apiKey: "sk-or-test", http },
      call("liquid/d1.3-ultra", { assets: { shot: { mediaType: "image/png", data: "AAAA" } } }),
    );
    expect(seen?.url).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(seen?.headers.get("authorization")).toBe("Bearer sk-or-test");
    expect(seen?.headers.get("http-referer")).toBe("https://agentes.chat");
    expect(seen?.headers.get("x-openrouter-title")).toBe("squadchat");
    expect(seen?.body.model).toBe("liquid/d1.3-ultra");
    expect(seen?.body.state).toEqual([
      JSON.stringify({ text: "hello" }),
      "shot",
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ]);
    expect(seen?.body.questions.yes.type).toBe("noul");
    expect(result.answers.yes).toEqual({ noul: 0.9, confidence: 0.8 });
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 0, costNanoUsd: 400 });
  });

  test("a document is refused, and a missing cost leaves the table's price to the caller", async () => {
    const http = (async () => Response.json({ answers: {}, usage: {} })) as unknown as typeof fetch;
    await expect(
      openRouterDecision(
        { apiKey: "k", http },
        call("m", { assets: { doc: { mediaType: "application/pdf", data: "AAAA" } } }),
      ),
    ).rejects.toMatchObject({ state: "unchecked" });
    expect((await openRouterDecision({ apiKey: "k", http }, call("m"))).usage.costNanoUsd).toBeUndefined();
    const negative = (async () => Response.json({ answers: {}, usage: { cost: -1 } })) as unknown as typeof fetch;
    expect((await openRouterDecision({ apiKey: "k", http: negative }, call("m"))).usage.costNanoUsd).toBeUndefined();
  });

  test("403 over a key limit is no credit, 403 flagged is the request's fault, 404 is down", () => {
    expect(decisionStateOf(403, { error: { message: "Key limit exceeded" } }, "openrouter")).toBe("no_credit");
    expect(decisionStateOf(403, { error: { message: "input flagged by moderation" } }, "openrouter")).toBeNull();
    expect(decisionStateOf(403, {}, "openrouter")).toBe("invalid");
    expect(decisionStateOf(404, {}, "openrouter")).toBe("down");
    expect(decisionStateOf(404, {})).toBeNull();
  });

  const listing = {
    data: [
      {
        id: "liquid/d1.3-ultra",
        name: "LiquidAI: d1.3-ultra",
        architecture: { input_modalities: ["text", "image", "audio"], output_modalities: ["decisions"] },
      },
      { id: "~typesafe/jev-latest:free", name: "Jev Latest", architecture: { input_modalities: [] } },
    ],
  };
  const lister = (ok: boolean) =>
    (async () => (ok ? Response.json(listing) : new Response("no", { status: 500 }))) as unknown as typeof fetch;

  test("the live list is parsed, and a failed read falls back to the table's one entry", async () => {
    const live = await listDecisionModels({ provider: "openrouter", http: lister(true) });
    expect(live.error).toBeUndefined();
    expect(live.models).toEqual([
      {
        provider: "openrouter",
        id: "liquid/d1.3-ultra",
        label: "LiquidAI: d1.3-ultra",
        inputs: ["text", "image"],
        site: "https://openrouter.ai/liquid/d1.3-ultra",
      },
      {
        provider: "openrouter",
        id: "~typesafe/jev-latest:free",
        label: "Jev Latest",
        inputs: ["text"],
        site: "https://openrouter.ai/typesafe/jev-latest",
      },
    ]);
    const down = await listDecisionModels({ provider: "openrouter", http: lister(false) });
    expect(down.error).toBe("Could not read OpenRouter's model list.");
    expect(down.models.map((m) => m.id)).toEqual(["~typesafe/jev-latest"]);
  });

  test("a check reads the inputs from the list, and an unlisted model is unchecked", async () => {
    const http = (async (url: string) =>
      url.includes("/v1/models")
        ? Response.json(listing)
        : Response.json({ answers: { ok: { type: "noul", noul: 1 } } })) as unknown as typeof fetch;
    const ok = await checkDecisionModel({ provider: "openrouter", model: "liquid/d1.3-ultra", apiKey: "k", http });
    expect(ok).toEqual({ state: "ok", capabilities: { inputs: ["text", "image"] } });
    const missing = await checkDecisionModel({ provider: "openrouter", model: "nope/none", apiKey: "k", http });
    expect(missing).toMatchObject({ state: "unchecked", error: "OpenRouter doesn't offer this model." });
  });
});
