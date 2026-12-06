import type { SpeechCredentials, SpeechFetch, SpeechProviderId } from "./speech";

/**
 * The models a speech provider transcribes recorded audio with, read from its own API and kept an hour, so a new
 * model shows up and a retired one goes without a release (ADR 0100 addendum of 2026-12-06, after ADR 9004's live
 * catalog). A provider with no list of its own (AssemblyAI) and a list that can't be read are answered by
 * `SPEECH_MODELS`.
 */
export interface SpeechModel {
  id: string;
  /** The provider's own name for it, when it gives one. */
  label?: string;
  /** What an hour of audio costs, in nano-USD, when the provider or our table says. */
  nanoUsdPerHour?: number;
}

const USD = 1e9;

/**
 * Each provider's models when its list can't be read, the first its default: what its docs said on 2026-12-05.
 * Prices are per hour of audio, key terms included where the provider charges for them.
 */
export const SPEECH_MODELS: Readonly<Record<Exclude<SpeechProviderId, "local">, readonly SpeechModel[]>> = {
  assemblyai: [
    // $0.21 an hour, plus $0.05 with key terms, which every call sends.
    { id: "assemblyai-stt-3-7", label: "Universal 3.7", nanoUsdPerHour: 0.26 * USD },
    { id: "universal-2", label: "Universal 2", nanoUsdPerHour: 0.2 * USD },
  ],
  elevenlabs: [
    // $0.20 an hour, plus the 20% key terms add.
    { id: "scribe_v3", label: "Scribe v3", nanoUsdPerHour: 0.24 * USD },
    { id: "scribe_v2", label: "Scribe v2", nanoUsdPerHour: 0.24 * USD },
  ],
  soniox: [{ id: "stt-async-v6", nanoUsdPerHour: 0.1 * USD }],
  groq: [
    { id: "whisper-large-v3-turbo", nanoUsdPerHour: 0.04 * USD },
    { id: "whisper-large-v3", nanoUsdPerHour: 0.111 * USD },
  ],
  openai: [{ id: "gpt-transcribe", nanoUsdPerHour: 0.27 * USD }],
  deepinfra: [
    { id: "openai/whisper-large-v3-turbo", nanoUsdPerHour: 0.012 * USD },
    { id: "openai/whisper-large-v3", nanoUsdPerHour: 0.027 * USD },
  ],
  deepgram: [
    // Pay as you go, $0.0048 a minute.
    { id: "nova-3-general", label: "Nova-3", nanoUsdPerHour: 0.288 * USD },
    { id: "nova-2-general", label: "Nova-2", nanoUsdPerHour: 0.258 * USD },
  ],
  // OpenRouter tells each call's cost in its answer; the table's price is only what the screen shows before.
  openrouter: [{ id: "openai/whisper-large-v3-turbo", nanoUsdPerHour: 0.012 * USD }],
};

/** The provider's line for `model` in the table, else its default model's. */
const lineOf = (provider: Exclude<SpeechProviderId, "local">, model: string | undefined) =>
  SPEECH_MODELS[provider].find((m) => m.id === model) ?? SPEECH_MODELS[provider][0];

/** What an hour costs on `model`: its line in the table, else the provider's default model's. */
export const speechModelPrice = (provider: SpeechProviderId, model: string | undefined): number =>
  provider === "local" ? 0 : (lineOf(provider, model)?.nanoUsdPerHour ?? 0);

/** The highest version of the ids `pattern` matches (its first group, a number). */
const newest = (ids: readonly string[], pattern: RegExp): string | undefined =>
  ids
    .map((id) => ({ id, n: Number(pattern.exec(id)?.[1]) }))
    .filter((m) => Number.isFinite(m.n))
    .sort((a, b) => b.n - a.n)[0]?.id;

/**
 * What "Automático" runs on `provider`, given the models it lists now: the newest of the family it recommends, or its
 * recommended model while it is still there. Undefined for AssemblyAI, which picks its own when the call names none,
 * and for a server of one's own, whose model is typed in.
 */
export function autoSpeechModel(provider: SpeechProviderId, models: readonly SpeechModel[]): string | undefined {
  if (provider === "assemblyai" || provider === "local") return undefined;
  const ids = models.map((m) => m.id);
  const recommended = SPEECH_MODELS[provider][0]?.id;
  const family =
    provider === "soniox"
      ? newest(ids, /^stt-async-v(\d+)$/)
      : provider === "elevenlabs"
        ? newest(ids, /^scribe_v(\d+)$/)
        : provider === "deepgram"
          ? newest(ids, /^nova-(\d+)-general$/)
          : undefined;
  if (family) return family;
  if (recommended && (ids.length === 0 || ids.includes(recommended))) return recommended;
  return ids[0] ?? recommended;
}

const LIST_TIMEOUT_MS = 10_000;

/** Ids of real-time, streaming or diarizing models: they don't take a finished recording as one file. */
const NOT_A_FILE = /realtime|real-time|streaming|live|diariz/i;

async function getJson(http: SpeechFetch, url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await http(url, { headers, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status} for its models`);
  return res.json();
}

/** A model with our table's name and price, where the table knows it. */
const withTable = (provider: Exclude<SpeechProviderId, "local">, id: string, own?: SpeechModel): SpeechModel => {
  const line = SPEECH_MODELS[provider].find((m) => m.id === id);
  return { id, ...(line?.label ? { label: line.label } : {}), ...line, ...own };
};

/**
 * The models `provider` lists for transcribing a recording, read now; null where it lists none (AssemblyAI, a server
 * of one's own). Throws when the list can't be read.
 */
export async function fetchSpeechModels(
  provider: SpeechProviderId,
  credentials: SpeechCredentials,
  options: { fetch?: SpeechFetch } = {},
): Promise<SpeechModel[] | null> {
  const http = options.fetch ?? fetch;
  const bearer: Record<string, string> = credentials.apiKey ? { authorization: `Bearer ${credentials.apiKey}` } : {};
  switch (provider) {
    case "groq":
    case "openai": {
      const base = provider === "groq" ? "https://api.groq.com/openai/v1" : "https://api.openai.com/v1";
      const { data } = (await getJson(http, `${base}/models`, bearer)) as { data?: { id: string }[] };
      // Neither says which model transcribes: their names do.
      const transcribes = provider === "groq" ? /whisper/ : /transcribe|^whisper/;
      return (data ?? [])
        .map((m) => m.id)
        .filter((id) => transcribes.test(id) && !/distil/.test(id) && !NOT_A_FILE.test(id))
        .sort()
        .map((id) => withTable(provider, id));
    }
    case "deepinfra": {
      const list = (await getJson(http, "https://api.deepinfra.com/models/list", {})) as {
        model_name: string;
        type?: string;
        deprecated?: unknown;
        private?: number;
        pricing?: { type?: string; cents_per_input_sec?: number };
      }[];
      return list
        .filter(
          (m) =>
            m.type === "automatic-speech-recognition" && !m.deprecated && !m.private && !NOT_A_FILE.test(m.model_name),
        )
        .map((m) => {
          const cents = m.pricing?.type === "input_length" ? m.pricing.cents_per_input_sec : undefined;
          // Cents a second, × 3600 seconds ÷ 100 cents: dollars an hour.
          return withTable("deepinfra", m.model_name, {
            id: m.model_name,
            ...(cents ? { nanoUsdPerHour: Math.round(cents * 36 * USD) } : {}),
          });
        });
    }
    case "deepgram": {
      const { stt } = (await getJson(http, "https://api.deepgram.com/v1/models", {})) as {
        stt?: { canonical_name?: string; batch?: boolean }[];
      };
      // One entry per version and language set: one line per model. Only Nova's numbered versions and Whisper: the
      // rest are its older Base and Enhanced lines and custom models.
      const ids = new Set(
        (stt ?? []).flatMap((m) =>
          m.batch && m.canonical_name && /^(nova-\d+|whisper)-/.test(m.canonical_name) ? [m.canonical_name] : [],
        ),
      );
      return [...ids].sort().map((id) => withTable("deepgram", id));
    }
    case "openrouter": {
      const { data } = (await getJson(
        http,
        "https://openrouter.ai/api/v1/models?output_modalities=transcription",
        {},
      )) as { data?: { id: string; name?: string }[] };
      return (data ?? [])
        .filter((m) => !NOT_A_FILE.test(m.id))
        .map((m) => withTable("openrouter", m.id, { id: m.id, ...(m.name ? { label: m.name } : {}) }));
    }
    case "soniox": {
      const { models } = (await getJson(http, "https://api.soniox.com/v1/models", bearer)) as {
        models?: { id: string; transcription_mode?: string; aliased_model_id?: string | null }[];
      };
      return (models ?? [])
        .filter((m) => m.transcription_mode === "async" && !m.aliased_model_id)
        .map((m) => withTable("soniox", m.id, { id: m.id, nanoUsdPerHour: speechModelPrice("soniox", m.id) }));
    }
    case "elevenlabs": {
      const list = (await getJson(
        http,
        "https://api.elevenlabs.io/v1/models",
        credentials.apiKey ? { "xi-api-key": credentials.apiKey } : {},
      )) as { model_id: string; name?: string }[];
      // Its list is made for its voices and says nothing of transcribing: Scribe goes by its name.
      const scribe = list.filter((m) => /^scribe_/.test(m.model_id) && !NOT_A_FILE.test(m.model_id));
      return scribe.length > 0
        ? scribe.map((m) =>
            withTable("elevenlabs", m.model_id, {
              id: m.model_id,
              ...(m.name ? { label: m.name } : {}),
              nanoUsdPerHour: speechModelPrice("elevenlabs", m.model_id),
            }),
          )
        : null;
    }
    default:
      return null;
  }
}

/** A provider's models as the screen and "Automático" read them: `live` when they came from its own list. */
export interface SpeechModelList {
  models: SpeechModel[];
  live: boolean;
}

/**
 * Lists read from the providers, kept an hour per provider and key (5 minutes after a failure, answered meanwhile
 * by the last list read or `SPEECH_MODELS`), never two reads of one at once.
 */
export function createSpeechModelCatalog(
  options: { fetch?: SpeechFetch; now?: () => number; ttlMs?: number; retryMs?: number } = {},
) {
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? 60 * 60_000;
  const retry = options.retryMs ?? 5 * 60_000;
  const kept = new Map<string, { list: SpeechModelList; until: number }>();
  const reading = new Map<string, Promise<SpeechModelList>>();
  const table = (provider: SpeechProviderId): SpeechModelList => ({
    models: provider === "local" ? [] : [...SPEECH_MODELS[provider]],
    live: false,
  });
  // The key's tail tells two keys apart without the whole key kept as a map's key.
  const keyOf = (provider: SpeechProviderId, c: SpeechCredentials) =>
    `${provider}|${c.baseUrl ?? ""}|${c.apiKey?.length ?? 0}|${c.apiKey?.slice(-6) ?? ""}`;
  return {
    async list(provider: SpeechProviderId, credentials: SpeechCredentials): Promise<SpeechModelList> {
      const key = keyOf(provider, credentials);
      const hit = kept.get(key);
      if (hit && hit.until > now()) return hit.list;
      const pending = reading.get(key);
      if (pending) return pending;
      const read = fetchSpeechModels(provider, credentials, { fetch: options.fetch })
        .then((models) => {
          const list = models && models.length > 0 ? { models, live: true } : table(provider);
          kept.set(key, { list, until: now() + ttl });
          return list;
        })
        .catch(() => {
          const list = hit?.list ?? table(provider);
          kept.set(key, { list, until: now() + retry });
          return list;
        })
        .finally(() => reading.delete(key));
      reading.set(key, read);
      return read;
    },
  };
}

export type SpeechModelCatalog = ReturnType<typeof createSpeechModelCatalog>;
