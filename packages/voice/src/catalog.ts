import { languageOfId, languageTag, voicesIn, withLanguages } from "./languages";
import { normalizeBaseUrl } from "./providers/http";
import type {
  ProviderCredentials,
  SttProviderId,
  TtsProviderId,
  VoiceCatalogResult,
  VoiceFetch,
  VoiceModelInfo,
  VoiceOption,
} from "./types";

const LIST_TIMEOUT_MS = 10_000;
const DEFAULT_TTL_MS = 60 * 60_000;
const DEFAULT_RETRY_MS = 5 * 60_000;

export const STREAMING_STT_FALLBACK_MODELS: Readonly<Record<SttProviderId, readonly VoiceModelInfo[]>> = {
  assemblyai: [
    { id: "assemblyai-stt-3-7", label: "Universal 3.7", supportsStreaming: true },
    { id: "universal-2", label: "Universal 2", supportsStreaming: true },
  ],
  deepgram: [
    { id: "nova-3", label: "Nova-3", supportsStreaming: true },
    { id: "flux-general-en", label: "Flux", supportsStreaming: true },
  ],
  elevenlabs: [
    { id: "scribe_v2_realtime", label: "Scribe v2 Realtime", supportsStreaming: true },
    { id: "scribe_v2", label: "Scribe v2", supportsStreaming: true },
  ],
  soniox: [{ id: "stt-rt-preview", label: "Soniox Real-Time", supportsStreaming: true }],
  openai: [
    { id: "gpt-4o-transcribe", label: "GPT-4o Transcribe", supportsStreaming: true },
    { id: "gpt-4o-mini-transcribe", label: "GPT-4o Mini Transcribe", supportsStreaming: true },
  ],
  groq: [
    { id: "whisper-large-v3-turbo", label: "Whisper Large v3 Turbo", supportsStreaming: false },
    { id: "whisper-large-v3", label: "Whisper Large v3", supportsStreaming: false },
  ],
  openrouter: [{ id: "openai/whisper-large-v3-turbo", label: "Whisper Large v3 Turbo", supportsStreaming: false }],
  local: [
    { id: "faster-whisper-tiny", label: "Faster Whisper Tiny", supportsStreaming: false },
    { id: "faster-whisper-base", label: "Faster Whisper Base", supportsStreaming: false },
    { id: "parakeet-tdt-0.6b-v3", label: "Parakeet TDT 0.6B v3", supportsStreaming: false },
  ],
};

export const ASSEMBLYAI_TTS_LANGUAGES = [
  "en",
  "es",
  "de",
  "it",
  "pt",
  "fr",
  "af",
  "ar",
  "yue",
  "ca",
  "zh",
  "da",
  "nl",
  "fi",
  "he",
  "hi",
  "ja",
  "ko",
  "no",
  "ro",
  "ru",
  "sv",
  "tr",
  "ur",
  "vi",
] as const;

export const ASSEMBLYAI_FALLBACK_VOICES: readonly VoiceOption[] = [
  { id: "aai-kyla", label: "Kyla", language: "en" },
  { id: "aai-antonioluis", label: "Antonio Luis", language: "es" },
  { id: "aai-magdalena", label: "Magdalena", language: "de" },
  { id: "aai-giada", label: "Giada", language: "it" },
  { id: "aai-nelson", label: "Nelson", language: "pt" },
  { id: "aai-donatien", label: "Donatien", language: "fr" },
];

export const OPENAI_STANDARD_VOICES: readonly VoiceOption[] = [
  { id: "alloy", label: "Alloy" },
  { id: "ash", label: "Ash" },
  { id: "ballad", label: "Ballad" },
  { id: "coral", label: "Coral" },
  { id: "echo", label: "Echo" },
  { id: "fable", label: "Fable" },
  { id: "nova", label: "Nova" },
  { id: "onyx", label: "Onyx" },
  { id: "sage", label: "Sage" },
  { id: "shimmer", label: "Shimmer" },
];

export const TTS_FALLBACK_MODELS: Readonly<Record<TtsProviderId, readonly VoiceModelInfo[]>> = {
  assemblyai: [
    {
      id: "assemblyai-tts-1-1",
      label: "Universal TTS 1.1",
      supportsStreaming: true,
      languages: [...ASSEMBLYAI_TTS_LANGUAGES],
      voices: [...ASSEMBLYAI_FALLBACK_VOICES],
    },
    {
      id: "assemblyai-tts-1",
      label: "Universal TTS 1.0",
      supportsStreaming: true,
      languages: ASSEMBLYAI_TTS_LANGUAGES.slice(0, 6),
      voices: [...ASSEMBLYAI_FALLBACK_VOICES],
    },
  ],
  openrouter: [
    {
      id: "openai/gpt-4o-mini-tts",
      label: "GPT-4o Mini TTS",
      supportsStreaming: true,
      voices: [...OPENAI_STANDARD_VOICES],
    },
  ],
  elevenlabs: [
    { id: "eleven_flash_v2_5", label: "Eleven Flash v2.5", supportsStreaming: true },
    { id: "eleven_multilingual_v2", label: "Eleven Multilingual v2", supportsStreaming: true },
  ],
  openai: [
    { id: "gpt-4o-mini-tts", label: "GPT-4o Mini TTS", supportsStreaming: true, voices: [...OPENAI_STANDARD_VOICES] },
    { id: "tts-1", label: "TTS-1", supportsStreaming: true, voices: [...OPENAI_STANDARD_VOICES] },
    { id: "tts-1-hd", label: "TTS-1 HD", supportsStreaming: true, voices: [...OPENAI_STANDARD_VOICES] },
  ],
  deepgram: [
    { id: "aura-2-thalia-en", label: "Aura 2 Thalia", supportsStreaming: true, languages: ["en"] },
    { id: "aura-2-apollo-en", label: "Aura 2 Apollo", supportsStreaming: true, languages: ["en"] },
  ],
  local: [
    { id: "kokoro-82m", label: "Kokoro 82M", supportsStreaming: true },
    { id: "piper-pt_BR", label: "Piper pt-BR", supportsStreaming: true, languages: ["pt-BR"] },
  ],
};

async function getJson(http: VoiceFetch, url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await http(url, { headers, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status} for ${new URL(url).pathname}`);
  return res.json();
}

function bearerHeader(credentials: ProviderCredentials): Record<string, string> {
  return credentials.apiKey ? { authorization: `Bearer ${credentials.apiKey}` } : {};
}

function parseVoiceOption(raw: unknown): VoiceOption | null {
  if (typeof raw === "string" && raw.trim()) {
    return { id: raw.trim(), label: raw.trim() };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as {
      id?: unknown;
      voice_id?: unknown;
      name?: unknown;
      label?: unknown;
      language?: unknown;
      gender?: unknown;
    };
    const id = typeof obj.id === "string" ? obj.id : typeof obj.voice_id === "string" ? obj.voice_id : undefined;
    if (!id) return null;
    const label = typeof obj.label === "string" ? obj.label : typeof obj.name === "string" ? obj.name : undefined;
    return {
      id,
      ...(label ? { label } : {}),
      ...(typeof obj.language === "string" ? { language: obj.language } : {}),
      ...(typeof obj.gender === "string" ? { gender: obj.gender } : {}),
    };
  }
  return null;
}

function parseVoicesList(raw: unknown): VoiceOption[] {
  if (!Array.isArray(raw)) return [];
  const out: VoiceOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const voice = parseVoiceOption(item);
    if (!voice || seen.has(voice.id)) continue;
    seen.add(voice.id);
    out.push(voice);
  }
  return out;
}

function dedupeVoices(voices: readonly VoiceOption[]): VoiceOption[] {
  const seen = new Set<string>();
  const out: VoiceOption[] = [];
  for (const v of voices) {
    if (seen.has(v.id)) continue;
    seen.add(v.id);
    out.push(v);
  }
  return out;
}

/**
 * Fetches streaming-capable STT models dynamically from the provider's API.
 * Returns `null` where there is none to read (`local` without `baseUrl`).
 */
export async function fetchStreamingSttModels(
  provider: SttProviderId,
  credentials: ProviderCredentials,
  options: { fetch?: VoiceFetch } = {},
): Promise<VoiceModelInfo[] | null> {
  const http = options.fetch ?? fetch;
  const headers = bearerHeader(credentials);

  switch (provider) {
    case "openrouter": {
      const { data } = (await getJson(
        http,
        "https://openrouter.ai/api/v1/models?output_modalities=transcription",
        headers,
      )) as { data?: { id: string; name?: string }[] };
      return (data ?? []).map((m) => ({
        id: m.id,
        ...(m.name ? { label: m.name } : {}),
        supportsStreaming: true,
      }));
    }
    case "deepgram": {
      const { stt } = (await getJson(http, "https://api.deepgram.com/v1/models", headers)) as {
        stt?: { canonical_name?: string; name?: string; streaming?: boolean; languages?: string[] }[];
      };
      const seen = new Map<string, VoiceModelInfo>();
      for (const m of stt ?? []) {
        if (m.streaming === false) continue;
        const id = m.canonical_name ?? m.name;
        if (!id || seen.has(id)) continue;
        seen.set(id, {
          id,
          ...(m.name && m.name !== id ? { label: m.name } : {}),
          supportsStreaming: true,
          ...(Array.isArray(m.languages) ? { languages: m.languages } : {}),
        });
      }
      return [...seen.values()];
    }
    case "soniox": {
      const { models } = (await getJson(http, "https://api.soniox.com/v1/models", headers)) as {
        models?: {
          id: string;
          name?: string;
          transcription_mode?: string;
          aliased_model_id?: string | null;
          languages?: string[];
        }[];
      };
      return (models ?? [])
        .filter((m) => !m.aliased_model_id && (m.transcription_mode === "real_time" || !m.transcription_mode))
        .map((m) => ({
          id: m.id,
          ...(m.name ? { label: m.name } : {}),
          supportsStreaming: true,
          ...(Array.isArray(m.languages) ? { languages: m.languages } : {}),
        }));
    }
    case "elevenlabs": {
      const list = (await getJson(
        http,
        "https://api.elevenlabs.io/v1/models",
        credentials.apiKey ? { "xi-api-key": credentials.apiKey } : {},
      )) as { model_id: string; name?: string; languages?: { language_id: string }[] }[];
      return (list ?? [])
        .filter((m) => /^scribe_/i.test(m.model_id))
        .map((m) => ({
          id: m.model_id,
          ...(m.name ? { label: m.name } : {}),
          supportsStreaming: true,
          ...(Array.isArray(m.languages) ? { languages: m.languages.map((l) => l.language_id) } : {}),
        }));
    }
    case "openai": {
      const { data } = (await getJson(http, "https://api.openai.com/v1/models", headers)) as {
        data?: { id: string }[];
      };
      return (data ?? [])
        .map((m) => m.id)
        .filter((id) => /transcribe|whisper|realtime/i.test(id))
        .sort()
        .map((id) => ({ id, supportsStreaming: true }));
    }
    case "groq": {
      const { data } = (await getJson(http, "https://api.groq.com/openai/v1/models", headers)) as {
        data?: { id: string }[];
      };
      return (data ?? [])
        .map((m) => m.id)
        .filter((id) => /whisper/i.test(id))
        .sort()
        .map((id) => ({ id, supportsStreaming: false }));
    }
    case "local": {
      if (!credentials.baseUrl) return null;
      const base = normalizeBaseUrl(credentials.baseUrl);
      const { data } = (await getJson(http, `${base}/models`, headers)) as { data?: { id: string }[] };
      return (data ?? []).map((m) => ({ id: m.id, supportsStreaming: false }));
    }
    case "assemblyai": {
      // No list to read, but a model it doesn't know is refused, before any work or charge, with the ones it takes.
      const res = await http("https://api.assemblyai.com/v2/transcript", {
        method: "POST",
        headers: { authorization: credentials.apiKey ?? "", "content-type": "application/json" },
        body: JSON.stringify({ speech_models: ["?"] }),
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      });
      const { error = "" } = (await res.json()) as { error?: string };
      const ids = [...(error.split("one or more of:")[1] ?? "").matchAll(/"([\w.-]+)"/g)].map((m) => m[1] as string);
      if (ids.length === 0) throw new Error(`AssemblyAI answered ${res.status} without its models`);
      return ids.map((id) => ({ id, supportsStreaming: true }));
    }
  }
}

function extractOpenRouterVoices(item: Record<string, unknown>): VoiceOption[] {
  const direct = parseVoicesList(item.supported_voices ?? item.voices);
  if (direct.length > 0) return direct;

  if (Array.isArray(item.output_modalities)) {
    const collected: VoiceOption[] = [];
    for (const entry of item.output_modalities) {
      if (!entry || typeof entry !== "object") continue;
      const voiceValues = (entry as { supported_parameters?: { voice?: { values?: unknown } } }).supported_parameters
        ?.voice?.values;
      if (voiceValues !== undefined) collected.push(...parseVoicesList(voiceValues));
    }
    if (collected.length > 0) return dedupeVoices(collected);
  }

  return [];
}

function parseOpenRouterSpeechModels(raw: unknown): VoiceModelInfo[] {
  const list = Array.isArray(raw)
    ? (raw as Record<string, unknown>[])
    : (((raw as { data?: unknown[]; models?: unknown[] } | null)?.data ??
        (raw as { models?: unknown[] } | null)?.models ??
        []) as Record<string, unknown>[]);
  const models: VoiceModelInfo[] = [];
  for (const item of list) {
    const id = typeof item.id === "string" ? item.id : undefined;
    if (!id) continue;
    models.push({
      id,
      ...(typeof item.name === "string" ? { label: item.name } : {}),
      supportsStreaming: true,
      // Said even when empty: a model with no voices refuses a request that names one.
      voices: extractOpenRouterVoices(item),
    });
  }
  return models;
}

/** AssemblyAI's models with the languages each speaks and the voices it has in them. Its list of voices is public. */
async function readAssemblyAi(http: VoiceFetch, credentials: ProviderCredentials): Promise<VoiceModelInfo[]> {
  const base = normalizeBaseUrl(credentials.baseUrl ?? "https://tts.us.assemblyai.com/v1").replace(/\/openai$/, "");
  const [byLanguage, { models }] = (await Promise.all([
    getJson(http, `${base}/openrouter/models`, {}),
    getJson(http, `${base}/models`, bearerHeader(credentials)),
  ])) as [{ data?: Record<string, unknown>[] }, { models?: { name: string; languages?: string[] }[] }];
  const voices = new Map<string, VoiceOption>();
  for (const entry of byLanguage.data ?? []) {
    const language = String(entry.id).split("-").at(-1);
    // Each language lists every voice, the one recorded in it first.
    for (const [at, { id }] of extractOpenRouterVoices(entry).entries()) {
      const name = id.replace(/^aai-/, "");
      const label = name.charAt(0).toUpperCase() + name.slice(1);
      if (at === 0) voices.set(id, { id, label, language });
      else if (!voices.has(id)) voices.set(id, { id, label });
    }
  }
  return (models ?? []).map(({ name, languages = [] }) => {
    const spoken = languages.map(languageTag).filter((l) => l !== undefined);
    return {
      id: name,
      supportsStreaming: true,
      languages: spoken,
      voices: [...voices.values()].filter((v) => !v.language || spoken.includes(v.language)),
    };
  });
}

/**
 * Fetches TTS models dynamically from the provider's API.
 */
export async function fetchTtsModels(
  provider: TtsProviderId,
  credentials: ProviderCredentials,
  options: { fetch?: VoiceFetch } = {},
): Promise<VoiceModelInfo[] | null> {
  const http = options.fetch ?? fetch;
  const headers = bearerHeader(credentials);

  switch (provider) {
    case "assemblyai":
      return readAssemblyAi(http, credentials);
    case "openrouter": {
      let models: VoiceModelInfo[] = [];
      try {
        const primary = await getJson(http, "https://openrouter.ai/api/v1/models?output_modalities=speech", headers);
        models = parseOpenRouterSpeechModels(primary);
      } catch {
        models = [];
      }
      if (models.length === 0) {
        const fallback = await getJson(http, "https://openrouter.ai/api/v1/audio/speech/models", headers);
        models = parseOpenRouterSpeechModels(fallback);
      }
      return models;
    }
    case "elevenlabs": {
      const list = (await getJson(
        http,
        "https://api.elevenlabs.io/v1/models",
        credentials.apiKey ? { "xi-api-key": credentials.apiKey } : {},
      )) as {
        model_id: string;
        name?: string;
        can_do_text_to_speech?: boolean;
        languages?: { language_id: string }[];
      }[];
      return (list ?? [])
        .filter((m) => m.can_do_text_to_speech !== false)
        .map((m) => ({
          id: m.model_id,
          ...(m.name ? { label: m.name } : {}),
          supportsStreaming: true,
          ...(Array.isArray(m.languages) ? { languages: m.languages.map((l) => l.language_id) } : {}),
        }));
    }
    case "openai": {
      const { data } = (await getJson(http, "https://api.openai.com/v1/models", headers)) as {
        data?: { id: string }[];
      };
      return (data ?? [])
        .map((m) => m.id)
        .filter((id) => /tts|audio/i.test(id) && !/transcribe/i.test(id))
        .sort()
        .map((id) => ({ id, supportsStreaming: true, voices: [...OPENAI_STANDARD_VOICES] }));
    }
    case "deepgram": {
      const { tts } = (await getJson(http, "https://api.deepgram.com/v1/models", headers)) as {
        tts?: { canonical_name?: string; name?: string; languages?: string[] }[];
      };
      const seen = new Map<string, VoiceModelInfo>();
      for (const m of tts ?? []) {
        const id = m.canonical_name ?? m.name;
        if (!id || seen.has(id)) continue;
        seen.set(id, {
          id,
          ...(m.name && m.name !== id ? { label: m.name } : {}),
          supportsStreaming: true,
          ...(Array.isArray(m.languages) ? { languages: m.languages } : {}),
        });
      }
      return [...seen.values()];
    }
    case "local": {
      if (!credentials.baseUrl) return null;
      const base = normalizeBaseUrl(credentials.baseUrl);
      const { data } = (await getJson(http, `${base}/models`, headers)) as { data?: { id: string }[] };
      return (data ?? []).map((m) => ({ id: m.id, supportsStreaming: true }));
    }
  }
}

/**
 * Fetches available voices for a TTS provider (and optional `modelId`).
 */
export async function fetchTtsVoices(
  provider: TtsProviderId,
  credentials: ProviderCredentials,
  modelId?: string,
  options: { fetch?: VoiceFetch } = {},
): Promise<VoiceOption[]> {
  const http = options.fetch ?? fetch;
  const headers = bearerHeader(credentials);

  switch (provider) {
    case "assemblyai": {
      const models = await readAssemblyAi(http, credentials).catch(() => []);
      const voices = dedupeVoices(models.flatMap((m) => m.voices ?? []));
      return voices.length > 0 ? voices : [...ASSEMBLYAI_FALLBACK_VOICES];
    }
    case "openrouter": {
      const models = (await fetchTtsModels("openrouter", credentials, options)) ?? [];
      if (modelId) {
        return models.find((m) => m.id === modelId)?.voices ?? [];
      }
      const usual = defaultTtsModel("openrouter", models);
      return models.find((m) => m.id === usual)?.voices ?? [];
    }
    case "elevenlabs": {
      const { voices } = (await getJson(
        http,
        "https://api.elevenlabs.io/v1/voices",
        credentials.apiKey ? { "xi-api-key": credentials.apiKey } : {},
      )) as {
        voices?: { voice_id: string; name?: string; labels?: { language?: string; gender?: string } }[];
      };
      return (voices ?? []).map((v) => ({
        id: v.voice_id,
        ...(v.name ? { label: v.name } : {}),
        ...(v.labels?.language ? { language: v.labels.language } : {}),
        ...(v.labels?.gender ? { gender: v.labels.gender } : {}),
      }));
    }
    case "openai":
      return [...OPENAI_STANDARD_VOICES];
    case "deepgram": {
      const models = (await fetchTtsModels("deepgram", credentials, options)) ?? [];
      return dedupeVoices(models.flatMap((m) => m.voices ?? [{ id: m.id, label: m.label }]));
    }
    case "local": {
      if (!credentials.baseUrl) return [];
      const base = normalizeBaseUrl(credentials.baseUrl);
      try {
        const payload = (await getJson(http, `${base}/audio/voices`, headers)) as { voices?: unknown[] } | unknown[];
        return parseVoicesList(Array.isArray(payload) ? payload : payload.voices);
      } catch {
        return [];
      }
    }
  }
}

const speaksPt = (v: VoiceOption) => Boolean((v.language ?? languageOfId(v.id))?.startsWith("pt"));

/** The voice each provider's adapter uses when none is named; the others need one from their list. */
const USUAL_VOICES: Partial<Record<TtsProviderId, string>> = {
  elevenlabs: "21m00Tcm4TlvDq8ikWAM",
  local: "af_heart",
  openai: "alloy",
};

/** The model with none chosen: the one named here or, once the provider no longer lists it, one it does that has voices. */
export function defaultTtsModel(provider: TtsProviderId, models: readonly VoiceModelInfo[]): string | undefined {
  const usual = TTS_FALLBACK_MODELS[provider][0]?.id;
  if (models.length === 0 || models.some((m) => m.id === usual)) return usual;
  return (models.find((m) => m.voices?.some(speaksPt)) ?? models.find((m) => m.voices?.length) ?? models[0])?.id;
}

/** The voices a model speaks with, those of a language when one is chosen: its own list, else its provider's. Undefined where nothing lists them. */
export function ttsVoicesOf(
  catalog: Pick<VoiceCatalogResult, "models" | "voices">,
  modelId: string | undefined,
  language?: string,
): VoiceOption[] | undefined {
  const model = catalog.models.find((m) => m.id === modelId);
  if (model?.voices) return voicesIn(model.voices, language);
  if (modelId && !model && catalog.models.some((m) => m.voices)) return undefined;
  return catalog.voices.length > 0 ? voicesIn(catalog.voices, language) : undefined;
}

/**
 * The voice to ask a provider for: the one asked when the model has it (an agent may keep one from another provider),
 * else the one in Settings, else a usual one. Undefined: name none.
 */
export function pickTtsVoice(
  provider: TtsProviderId,
  catalog: Pick<VoiceCatalogResult, "models" | "voices">,
  modelId: string | undefined,
  asked: string | null | undefined,
  configured: string | undefined,
  language?: string,
): string | undefined {
  const voices = ttsVoicesOf(catalog, modelId, language);
  if (!voices) return configured;
  const kept = [asked, configured].find((id) => id && voices.some((v) => v.id === id));
  if (kept) return kept;
  // A Deepgram model is a voice already, unless another language is wanted of it.
  if (provider === "deepgram" && (!language || voices.some((v) => v.id === modelId))) return undefined;
  return (voices.find((v) => v.id === USUAL_VOICES[provider]) ?? voices.find(speaksPt) ?? voices[0])?.id;
}

interface CatalogOptions {
  fetch?: VoiceFetch;
  now?: () => number;
  ttlMs?: number;
  retryMs?: number;
}

function cacheKey(provider: string, c: ProviderCredentials, extra = ""): string {
  return `${provider}|${c.baseUrl ?? ""}|${c.apiKey?.length ?? 0}|${c.apiKey?.slice(-6) ?? ""}|${extra}`;
}

/**
 * Cached dynamic catalog of streaming-capable STT models (1h TTL, 5m retry on failure, in-flight deduplication).
 */
export function createStreamingSttCatalog(options: CatalogOptions = {}) {
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
  const retry = options.retryMs ?? DEFAULT_RETRY_MS;
  const kept = new Map<string, { result: VoiceCatalogResult; until: number }>();
  const reading = new Map<string, Promise<VoiceCatalogResult>>();

  const fallbackOf = (provider: SttProviderId): VoiceCatalogResult => ({
    models: [...STREAMING_STT_FALLBACK_MODELS[provider]],
    voices: [],
    live: false,
  });

  return {
    async list(provider: SttProviderId, credentials: ProviderCredentials = {}): Promise<VoiceCatalogResult> {
      const key = cacheKey(provider, credentials);
      const hit = kept.get(key);
      if (hit && hit.until > now()) return hit.result;

      const pending = reading.get(key);
      if (pending) return pending;

      const task = fetchStreamingSttModels(provider, credentials, { fetch: options.fetch })
        .then((models) => {
          const result: VoiceCatalogResult =
            models && models.length > 0 ? { models, voices: [], live: true } : fallbackOf(provider);
          kept.set(key, { result, until: now() + ttl });
          return result;
        })
        .catch(() => {
          const result = hit?.result ?? fallbackOf(provider);
          kept.set(key, { result, until: now() + retry });
          return result;
        })
        .finally(() => reading.delete(key));

      reading.set(key, task);
      return task;
    },
  };
}

/**
 * Cached dynamic catalog of TTS models and voices (1h TTL, 5m retry on failure, in-flight deduplication).
 */
export function createTtsModelCatalog(options: CatalogOptions = {}) {
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
  const retry = options.retryMs ?? DEFAULT_RETRY_MS;
  const kept = new Map<string, { result: VoiceCatalogResult; until: number }>();
  const reading = new Map<string, Promise<VoiceCatalogResult>>();

  const fallbackOf = (provider: TtsProviderId): VoiceCatalogResult => {
    const models = [...TTS_FALLBACK_MODELS[provider]];
    const voices = dedupeVoices(models.flatMap((m) => m.voices ?? []));
    return { models, voices, live: false };
  };

  return {
    /** `voices` are those of every model that lists none of its own; with no model chosen, the usual model's. */
    async list(provider: TtsProviderId, credentials: ProviderCredentials = {}): Promise<VoiceCatalogResult> {
      const key = cacheKey(provider, credentials);
      const hit = kept.get(key);
      if (hit && hit.until > now()) return hit.result;

      const pending = reading.get(key);
      if (pending) return pending;

      const read = async (): Promise<VoiceCatalogResult> => {
        const models = await fetchTtsModels(provider, credentials, { fetch: options.fetch });
        if (!models || models.length === 0) return fallbackOf(provider);

        if (provider === "elevenlabs" || provider === "local") {
          const voices = await fetchTtsVoices(provider, credentials, undefined, { fetch: options.fetch });
          return { models, voices, live: true };
        }
        if (provider === "deepgram") {
          // Each of its models is one voice, and any of them may be asked for.
          const voices = models.map(({ id, label, languages = [] }) => {
            const language = languages.find((l) => l.includes("-")) ?? languages[0];
            return { id, ...(label ? { label } : {}), ...(language ? { language } : {}) };
          });
          return { models, voices, live: true };
        }
        const usual = defaultTtsModel(provider, models);
        return { models, voices: models.find((m) => m.id === usual)?.voices ?? [], live: true };
      };

      const task = read()
        .then((read) => {
          const result = withLanguages(read);
          kept.set(key, { result, until: now() + ttl });
          return result;
        })
        .catch(() => {
          const result = hit?.result ?? withLanguages(fallbackOf(provider));
          kept.set(key, { result, until: now() + retry });
          return result;
        })
        .finally(() => reading.delete(key));

      reading.set(key, task);
      return task;
    },
  };
}
