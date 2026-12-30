import { SPEECH_MODELS, speechModelPrice } from "./speech-models";

/**
 * Speech to text behind one interface (ADR 0100): a provider is a small adapter that turns a stored recording into
 * words, so swapping one or chaining several touches nothing else. `file` works on the finished recording; an engine
 * for live audio would add its own method next to it.
 */
export interface SpeechFileInput {
  audio: Uint8Array;
  contentType: string;
  /**
   * The app's language (`pt`, `en`), not always the one spoken: only an engine that takes it as a hint gets it
   * (Soniox). The others detect the spoken language from the audio, and would take this as an order (Whisper does).
   */
  language: string | null;
  /** Names that must come out right: agents, people, channels. */
  terms: string[];
  /** The workspace it comes from: only a server of one's own is told, to route or count by it. */
  orgId?: string;
  /** How long the recording is: a server of the OpenAI format gets a time limit from it. */
  durationMs?: number;
}

export interface SpeechEngine {
  /** Provider id (`SPEECH_PROVIDERS`). */
  readonly id: SpeechProviderId;
  readonly model: string;
  /** What an hour of audio costs, in nano-USD. Zero on one's own server. */
  readonly nanoUsdPerHour: number;
  /** Seconds a provider bills at least, per request. */
  readonly minBilledSeconds: number;
  /** `costNanoUsd`: what the provider said this call cost, when it says (OpenRouter); else it is reckoned by the hour. */
  file(input: SpeechFileInput): Promise<{ text: string; costNanoUsd?: number }>;
  /**
   * Tells a server of one's own that someone started recording in `orgId`, so its model loads while they speak. Only
   * where asked for (`warm`); never throws.
   */
  warm?(orgId: string): void;
}

/** `auth`: the key was refused, and retrying can't help. `busy`: try again or use the next engine. */
export class SpeechError extends Error {
  constructor(
    readonly reason: "auth" | "busy" | "refused",
    message: string,
  ) {
    super(message);
    this.name = "SpeechError";
  }
}

/**
 * The words of audio from the first of `engines` that answers (`alone`: ms an engine works by itself before the next
 * starts beside it); null when every engine refused it, a throw when none could try.
 */
export function firstWords(
  engines: SpeechEngine[],
  input: SpeechFileInput,
  alone: number,
): Promise<{ engine: SpeechEngine; text: string; costNanoUsd?: number } | null> {
  return new Promise((resolve, reject) => {
    // The last failure that a retry may get past: one engine busy is worth a retry even when the others refused.
    let last: unknown = null;
    let refused = false;
    let next = 0;
    let working = 0;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      clearTimeout(timer);
      if (done) return;
      const engine = engines[next++];
      if (!engine) {
        if (working > 0) return;
        done = true;
        if (refused && !last) resolve(null);
        else reject(last ?? new Error("no speech engine on this server"));
        return;
      }
      working++;
      engine.file(input).then(
        ({ text, costNanoUsd }) => {
          working--;
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve({ engine, text: text.trim(), ...(costNanoUsd !== undefined ? { costNanoUsd } : {}) });
        },
        (error: unknown) => {
          working--;
          if (error instanceof SpeechError && error.reason === "refused") refused = true;
          else last = error;
          start();
        },
      );
      if (next < engines.length) timer = setTimeout(start, alone);
    };
    start();
  });
}

export type SpeechFetch = typeof fetch;

export const SPEECH_PROVIDERS = [
  "assemblyai",
  "elevenlabs",
  "soniox",
  "groq",
  "openai",
  "local",
  "deepinfra",
  "deepgram",
  "openrouter",
] as const;
export type SpeechProviderId = (typeof SPEECH_PROVIDERS)[number];

export interface SpeechCredentials {
  /** Optional only for `local`, whose server may take none. */
  apiKey?: string;
  /** `local`: the address of a server speaking the OpenAI format, like the speech profile's `http://speech:8000/v1`. */
  baseUrl?: string;
  /**
   * The model it transcribes with (`speech-models.ts`); none: the provider's default, or for AssemblyAI whatever it
   * picks itself. `local`: the model that server loads.
   */
  model?: string;
  /** `local`: whether the server is told when someone starts recording (`POST <baseUrl>/warm`). */
  warm?: boolean;
}

interface SpeechOptions {
  fetch?: SpeechFetch;
  /** Tests skip the wait between polls. */
  sleep?: (ms: number) => Promise<void>;
  /** How long a provider that works in the background may take. */
  timeoutMs?: number;
}

const USD = 1e9;
const POLL_MS = 700;
const TIMEOUT_MS = 5 * 60_000;
/** Terms sent at most: enough for a workspace's names, and below ElevenLabs' 100 where its minimum billing starts. */
const MAX_TERMS = 100;
/** Whisper's prompt holds about 224 tokens. */
const MAX_PROMPT_TERMS = 40;

const defaultSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** A failed answer as an error that says whether another try can work. Never carries the key. */
async function refuse(res: Response, name: string): Promise<SpeechError> {
  const detail = (await res.text().catch(() => "")).slice(0, 200);
  const text = `${name} answered ${res.status}: ${detail}`;
  if (res.status === 401 || res.status === 403) return new SpeechError("auth", text);
  if (res.status === 402 || res.status === 429 || res.status >= 500) return new SpeechError("busy", text);
  return new SpeechError("refused", text);
}

/** Up to `max` distinct terms of at most `words` words, without the characters providers refuse. */
export function cleanTerms(terms: string[], max: number, words: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms) {
    const term = raw
      .replace(/[<>{}[\]\\]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const key = term.toLowerCase();
    if (term.length < 2 || term.length >= 50 || term.split(" ").length > words || seen.has(key)) continue;
    seen.add(key);
    out.push(term);
    if (out.length === max) break;
  }
  return out;
}

const AUDIO_EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/ogg": "ogg",
  "application/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/webm": "webm",
  "audio/amr": "amr",
};

/** The file extension of an audio content type (parameters and case ignored); null when it isn't a known one. */
export const audioExtensionOf = (contentType: string): string | null =>
  AUDIO_EXTENSIONS[contentType.split(";")[0]?.trim().toLowerCase() ?? ""] ?? null;

/** The names speech providers take a recording under: they refuse a file by its name before reading it. */
const PROVIDER_EXTENSIONS = new Set(["ogg", "mp3", "m4a", "wav", "webm"]);

// Providers read the type from the name: any other recording is sent as m4a, the apps' usual one.
const extensionOf = (contentType: string) => {
  const extension = audioExtensionOf(contentType);
  return extension && PROVIDER_EXTENSIONS.has(extension) ? extension : "m4a";
};

const fileOf = (input: SpeechFileInput) =>
  new File([input.audio as Uint8Array<ArrayBuffer>], `voice.${extensionOf(input.contentType)}`, {
    type: input.contentType,
  });

/** Waits for a job a provider runs in the background; `read` answers null while it isn't done. */
async function poll<T>(read: () => Promise<T | null>, options: SpeechOptions): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  const deadline = Date.now() + (options.timeoutMs ?? TIMEOUT_MS);
  for (;;) {
    const done = await read();
    if (done !== null) return done;
    if (Date.now() > deadline) throw new SpeechError("busy", "the provider took too long");
    await sleep(POLL_MS);
  }
}

function assemblyAi(apiKey: string, model: string | undefined, options: SpeechOptions): SpeechEngine {
  const http = options.fetch ?? fetch;
  const base = "https://api.assemblyai.com/v2";
  const headers = { authorization: apiKey };
  return {
    id: "assemblyai",
    // None named: the account's own default, which AssemblyAI moves to its newest model itself.
    model: model ?? "assemblyai-stt-3-7",
    nanoUsdPerHour: speechModelPrice("assemblyai", model),
    minBilledSeconds: 0,
    async file(input) {
      const upload = await http(`${base}/upload`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/octet-stream" },
        body: input.audio as Uint8Array<ArrayBuffer>,
      });
      if (!upload.ok) throw await refuse(upload, "AssemblyAI");
      const { upload_url: audioUrl } = (await upload.json()) as { upload_url: string };
      const terms = cleanTerms(input.terms, MAX_TERMS, 6);
      const created = await http(`${base}/transcript`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          audio_url: audioUrl,
          // The chosen model, and Universal 2 for a language it doesn't take.
          ...(model ? { speech_models: model === "universal-2" ? [model] : [model, "universal-2"] } : {}),
          ...(terms.length > 0 ? { keyterms_prompt: terms } : {}),
        }),
      });
      if (!created.ok) throw await refuse(created, "AssemblyAI");
      const { id } = (await created.json()) as { id: string };
      return poll(async () => {
        const res = await http(`${base}/transcript/${id}`, { headers });
        if (!res.ok) throw await refuse(res, "AssemblyAI");
        const job = (await res.json()) as { status: string; text?: string | null; error?: string };
        if (job.status === "error") {
          // Nothing said at all is an answer, not a failure.
          if (/no spoken audio/i.test(job.error ?? "")) return { text: "" };
          throw new SpeechError("refused", `AssemblyAI: ${job.error ?? "failed"}`);
        }
        return job.status === "completed" ? { text: job.text ?? "" } : null;
      }, options);
    },
  };
}

function elevenLabs(apiKey: string, model: string, options: SpeechOptions): SpeechEngine {
  const http = options.fetch ?? fetch;
  return {
    id: "elevenlabs",
    model,
    nanoUsdPerHour: speechModelPrice("elevenlabs", model),
    minBilledSeconds: 0,
    async file(input) {
      const form = new FormData();
      form.set("model_id", model);
      form.set("file", fileOf(input));
      form.set("tag_audio_events", "false");
      for (const term of cleanTerms(input.terms, MAX_TERMS, 5)) form.append("keyterms", term);
      const res = await http("https://api.elevenlabs.io/v1/speech-to-text", {
        method: "POST",
        headers: { "xi-api-key": apiKey },
        body: form,
      });
      if (!res.ok) throw await refuse(res, "ElevenLabs");
      const { text } = (await res.json()) as { text?: string };
      return { text: text ?? "" };
    },
  };
}

function soniox(apiKey: string, model: string, options: SpeechOptions): SpeechEngine {
  const http = options.fetch ?? fetch;
  const base = "https://api.soniox.com/v1";
  const headers = { authorization: `Bearer ${apiKey}` };
  return {
    id: "soniox",
    model,
    nanoUsdPerHour: speechModelPrice("soniox", model),
    minBilledSeconds: 0,
    async file(input) {
      const form = new FormData();
      form.set("file", fileOf(input));
      const upload = await http(`${base}/files`, { method: "POST", headers, body: form });
      if (!upload.ok) throw await refuse(upload, "Soniox");
      const { id: fileId } = (await upload.json()) as { id: string };
      try {
        const terms = cleanTerms(input.terms, MAX_TERMS, 6);
        const created = await http(`${base}/transcriptions`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            model,
            file_id: fileId,
            ...(input.language ? { language_hints: [input.language] } : {}),
            ...(terms.length > 0 ? { context: { terms } } : {}),
          }),
        });
        if (!created.ok) throw await refuse(created, "Soniox");
        const { id } = (await created.json()) as { id: string };
        try {
          return await poll(async () => {
            const res = await http(`${base}/transcriptions/${id}`, { headers });
            if (!res.ok) throw await refuse(res, "Soniox");
            const job = (await res.json()) as { status: string; error_message?: string | null };
            if (job.status === "error") throw new SpeechError("refused", `Soniox: ${job.error_message ?? "failed"}`);
            if (job.status !== "completed") return null;
            const words = await http(`${base}/transcriptions/${id}/transcript`, { headers });
            if (!words.ok) throw await refuse(words, "Soniox");
            const { text } = (await words.json()) as { text?: string };
            return { text: text ?? "" };
          }, options);
        } finally {
          await http(`${base}/transcriptions/${id}`, { method: "DELETE", headers }).catch(() => undefined);
        }
      } finally {
        // People's voices don't stay at the provider longer than the answer takes.
        await http(`${base}/files/${fileId}`, { method: "DELETE", headers }).catch(() => undefined);
      }
    },
  };
}

/** The OpenAI format: OpenAI itself, Groq, DeepInfra, and a server of one's own (Speaches, a local Whisper or Parakeet). */
function openAiFormat(
  config: {
    id: SpeechProviderId;
    label: string;
    baseUrl: string;
    apiKey?: string;
    model: string;
    nanoUsdPerHour: number;
    minBilledSeconds: number;
    /** A server of one's own: told the workspace (`X-Agentes-Org`), never a provider. */
    ownServer?: boolean;
    warm?: boolean;
    /** OpenRouter: the answer's `usage.cost`, in dollars, is what the call cost. */
    readCost?: boolean;
  },
  options: SpeechOptions,
): SpeechEngine {
  const http = options.fetch ?? fetch;
  const base = config.baseUrl.replace(/\/+$/, "");
  const headers = (orgId: string | undefined): Record<string, string> => ({
    ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    ...(config.ownServer && orgId ? { "x-agentes-org": orgId } : {}),
  });
  return {
    id: config.id,
    model: config.model,
    nanoUsdPerHour: config.nanoUsdPerHour,
    minBilledSeconds: config.minBilledSeconds,
    async file(input) {
      const form = new FormData();
      form.set("model", config.model);
      form.set("file", fileOf(input));
      form.set("response_format", "json");
      const terms = cleanTerms(input.terms, MAX_PROMPT_TERMS, 6);
      if (terms.length > 0) form.set("prompt", terms.join(", "));
      // Twice the recording on top of half a minute: a server that takes longer is stuck, and the next engine tries.
      const limitMs = options.timeoutMs ?? 30_000 + 2 * (input.durationMs ?? TIMEOUT_MS);
      let res: Response;
      try {
        res = await http(`${base}/audio/transcriptions`, {
          method: "POST",
          headers: headers(input.orgId),
          body: form,
          signal: AbortSignal.timeout(limitMs),
        });
      } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError") {
          throw new SpeechError("busy", `${config.label} gave no answer within ${Math.round(limitMs / 1000)} s`);
        }
        throw error;
      }
      if (!res.ok) throw await refuse(res, config.label);
      const { text, usage } = (await res.json()) as { text?: string; usage?: { cost?: number } };
      const cost = config.readCost && typeof usage?.cost === "number" ? Math.round(usage.cost * USD) : undefined;
      return { text: text ?? "", ...(cost !== undefined ? { costNanoUsd: cost } : {}) };
    },
    ...(config.warm
      ? {
          warm(orgId: string) {
            void http(`${base}/warm`, {
              method: "POST",
              headers: headers(orgId),
              signal: AbortSignal.timeout(3000),
            }).catch(() => {});
          },
        }
      : {}),
  };
}

/**
 * Deepgram's recorded-audio endpoint: the bytes as they are, Nova-3's key terms, the language found by Deepgram
 * (the app's language may not be the one spoken).
 */
function deepgram(apiKey: string, model: string, options: SpeechOptions): SpeechEngine {
  const http = options.fetch ?? fetch;
  return {
    id: "deepgram",
    model,
    nanoUsdPerHour: speechModelPrice("deepgram", model),
    minBilledSeconds: 0,
    async file(input) {
      const query = new URLSearchParams({ model, smart_format: "true", detect_language: "true" });
      // Key terms are Nova-3's; older models would refuse them.
      if (model.startsWith("nova-3"))
        for (const term of cleanTerms(input.terms, MAX_TERMS, 6)) query.append("keyterm", term);
      const limitMs = options.timeoutMs ?? 30_000 + 2 * (input.durationMs ?? TIMEOUT_MS);
      const res = await http(`https://api.deepgram.com/v1/listen?${query}`, {
        method: "POST",
        headers: { authorization: `Token ${apiKey}`, "content-type": input.contentType },
        body: input.audio as Uint8Array<ArrayBuffer>,
        signal: AbortSignal.timeout(limitMs),
      });
      if (!res.ok) throw await refuse(res, "Deepgram");
      const body = (await res.json()) as {
        results?: { channels?: { alternatives?: { transcript?: string }[] }[] };
      };
      return { text: body.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "" };
    },
  };
}

/** The OpenAI format's providers: where they answer and what a model costs there. */
const OPENAI_FORMAT: Readonly<
  Partial<Record<SpeechProviderId, { label: string; baseUrl: string; minBilledSeconds: number; readCost?: boolean }>>
> = {
  groq: { label: "Groq", baseUrl: "https://api.groq.com/openai/v1", minBilledSeconds: 10 },
  deepinfra: { label: "DeepInfra", baseUrl: "https://api.deepinfra.com/v1/openai", minBilledSeconds: 0 },
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1", minBilledSeconds: 0 },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", minBilledSeconds: 0, readCost: true },
};

/**
 * The adapter of one provider on `credentials.model`, or its default (`SPEECH_MODELS`, the first); null when what it
 * needs is missing.
 */
export function createSpeechEngine(
  provider: SpeechProviderId,
  credentials: SpeechCredentials,
  options: SpeechOptions = {},
): SpeechEngine | null {
  const { apiKey, baseUrl } = credentials;
  const model = credentials.model?.trim() || undefined;
  if (provider === "local") {
    if (!baseUrl) return null;
    return openAiFormat(
      {
        id: "local",
        label: "The speech server",
        baseUrl,
        apiKey,
        model: model || "whisper-1",
        nanoUsdPerHour: 0,
        minBilledSeconds: 0,
        ownServer: true,
        warm: credentials.warm === true,
      },
      options,
    );
  }
  if (!apiKey) return null;
  const chosen = model ?? (SPEECH_MODELS[provider][0]?.id as string);
  if (provider === "assemblyai") return assemblyAi(apiKey, model, options);
  if (provider === "elevenlabs") return elevenLabs(apiKey, chosen, options);
  if (provider === "soniox") return soniox(apiKey, chosen, options);
  if (provider === "deepgram") return deepgram(apiKey, chosen, options);
  const format = OPENAI_FORMAT[provider];
  if (!format) return null;
  return openAiFormat(
    {
      id: provider,
      ...format,
      apiKey,
      model: chosen,
      nanoUsdPerHour: speechModelPrice(provider, chosen),
    },
    options,
  );
}

/** A second of silence in WAV: what a key is tried with before it is kept. */
export function silentWav(): Uint8Array {
  const rate = 16_000;
  const samples = rate;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  ascii(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples * 2, true);
  return bytes;
}
