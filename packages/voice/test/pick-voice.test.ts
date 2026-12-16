import { expect, test } from "bun:test";
import {
  createTtsModelCatalog,
  defaultTtsModel,
  pickTtsVoice,
  TTS_PROVIDERS,
  ttsVoicesOf,
  type VoiceFetch,
} from "../src";
import { languageOfId, languageTag } from "../src/languages";

/** What each provider's own list answers, two models with voices of their own and one with none where they have them. */
const ANSWERS: [RegExp, unknown][] = [
  [
    /openrouter\.ai/,
    {
      data: [
        { id: "maker/no-voices", name: "No voices", supported_voices: null },
        { id: "maker/one", supported_voices: ["en-US-Ann", "pt-BR-Bia"] },
        { id: "maker/two", supported_voices: ["carl", "dora"] },
      ],
    },
  ],
  [
    /assemblyai.*\/openrouter\/models/,
    {
      data: [
        {
          id: "assemblyai-tts-en",
          output_modalities: [{ supported_parameters: { voice: { values: ["aai-ann", "aai-bob"] } } }],
        },
      ],
    },
  ],
  [/assemblyai.*\/v1\/models/, { models: [{ name: "assemblyai-tts-1-1", languages: ["english"] }] }],
  [/elevenlabs\.io\/v1\/models/, [{ model_id: "eleven_flash_v2_5", can_do_text_to_speech: true }]],
  [/elevenlabs\.io\/v1\/voices/, { voices: [{ voice_id: "el-ann", name: "Ann" }] }],
  [/openai\.com/, { data: [{ id: "gpt-4o-mini-tts" }, { id: "gpt-6-luna" }] }],
  [/deepgram\.com/, { tts: [{ canonical_name: "aura-2-thalia-en" }, { canonical_name: "aura-2-bob-en" }] }],
  [/speech\.example\.com\/v1\/models/, { data: [{ id: "piper" }] }],
  [/speech\.example\.com\/v1\/audio\/voices/, { voices: ["pf_dora", "am_adam"] }],
];
const answer = (async (input) => {
  const found = ANSWERS.find(([url]) => url.test(String(input)));
  return found ? Response.json(found[1]) : new Response("", { status: 404 });
}) as VoiceFetch;
const list = (provider: (typeof TTS_PROVIDERS)[number], fetch = answer) =>
  createTtsModelCatalog({ fetch }).list(provider, { apiKey: "k", baseUrl: local(provider) });
const local = (provider: string) => (provider === "local" ? "https://speech.example.com/v1" : undefined);

test.each([...TTS_PROVIDERS])(
  "%s: a voice of another provider is never asked for, one of its own is",
  async (provider) => {
    const catalog = await list(provider);
    expect(catalog.live).toBe(true);
    for (const model of [defaultTtsModel(provider, catalog.models), ...catalog.models.map((m) => m.id)]) {
      const own = catalog.models.find((m) => m.id === model)?.voices ?? catalog.voices;
      const picked = pickTtsVoice(provider, catalog, model, "another-providers", "gone-too");
      expect([undefined, ...own.map((v) => v.id)]).toContain(picked as string);
      for (const { id } of own) expect(pickTtsVoice(provider, catalog, model, id, undefined)).toBe(id);
    }
  },
);

test("each model answers with its own voices, and one with none is asked without a voice", async () => {
  const catalog = await list("openrouter");
  expect(catalog.models.map((m) => m.voices?.map((v) => v.id))).toEqual([
    [],
    ["en-US-Ann", "pt-BR-Bia"],
    ["carl", "dora"],
  ]);
  expect(pickTtsVoice("openrouter", catalog, "maker/no-voices", "aai-ann", "carl")).toBeUndefined();
  expect(pickTtsVoice("openrouter", catalog, "maker/two", "aai-ann", "dora")).toBe("dora");
  expect(pickTtsVoice("openrouter", catalog, "maker/two", null, undefined)).toBe("carl");
});

test("with no model chosen, one the provider no longer lists gives way to one it does", async () => {
  const { models } = await list("openrouter");
  expect(defaultTtsModel("openrouter", models)).toBe("maker/one");
  expect(defaultTtsModel("openrouter", [])).toBe("openai/gpt-4o-mini-tts");
  expect(defaultTtsModel("openai", (await list("openai")).models)).toBe("gpt-4o-mini-tts");
});

test("while the list can't be read, the voice in Settings is asked for, never another provider's", async () => {
  const down = (async () => new Response("", { status: 503 })) as unknown as VoiceFetch;
  const catalog = await list("openrouter", down);
  expect(catalog.live).toBe(false);
  expect(pickTtsVoice("openrouter", catalog, "maker/two", "aai-ann", "dora")).toBe("dora");
  expect(pickTtsVoice("openrouter", catalog, "maker/two", "aai-ann", undefined)).toBeUndefined();
});

test("a voice's language is read from what its maker says or from its id, and from nothing else", () => {
  const said: Record<string, string | undefined> = {
    "pt-BR-Caio:MAI-Voice-2.1": "pt-BR",
    "qwen-audio-3.1-tts-flash-aurora_pt_br": "pt-BR",
    "qwen-audio-3.1-tts-flash-or_he": "he",
    "aura-2-thalia-en": "en",
    pf_dora: "pt-BR",
    English_WhimsicalGirl: "en",
    en_paul_sad: "en",
    multi_male_audiobookbrazilianportuguesemalevoice_v3: "pt-BR",
    voice_3150: undefined,
    nadine: undefined,
    geffen_32: undefined,
  };
  expect(Object.fromEntries(Object.keys(said).map((id) => [id, languageOfId(id)]))).toEqual(said);
  expect(["Portuguese", "pt_br", "pt", "romanian", "cantonese", "multi", ""].map(languageTag)).toEqual([
    "pt",
    "pt-BR",
    "pt",
    "ro",
    "yue",
    undefined,
    undefined,
  ]);
});

test("with a language chosen, only its voices are offered and used; a model with none of it keeps them all", async () => {
  const catalog = await list("openrouter");
  const ids = (model: string, language?: string) => ttsVoicesOf(catalog, model, language)?.map((v) => v.id);
  expect(ids("maker/one", "pt-BR")).toEqual(["pt-BR-Bia"]);
  expect(ids("maker/one", "pt-PT")).toEqual(["pt-BR-Bia"]);
  expect(ids("maker/one")).toEqual(["en-US-Ann", "pt-BR-Bia"]);
  expect(ids("maker/two", "pt-BR")).toEqual(["carl", "dora"]);
  expect(pickTtsVoice("openrouter", catalog, "maker/one", "en-US-Ann", undefined, "pt-BR")).toBe("pt-BR-Bia");
  expect(catalog.models.find((m) => m.id === "maker/one")?.languages).toEqual(["en-US", "pt-BR"]);
  expect(catalog.models.find((m) => m.id === "maker/two")?.languages).toBeUndefined();
});
