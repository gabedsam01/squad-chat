import type { KeyWrapper } from "@agenteschat/adapters";
import { type Database, eq, schema } from "@agenteschat/db";
import {
  createStreamingSttCatalog,
  createSttProvider,
  createTtsModelCatalog,
  createTtsProvider,
  defaultTtsModel,
  FallbackSttProvider,
  FallbackTtsProvider,
  languageTag,
  type ProviderCredentials,
  ProviderHttpError,
  pickTtsVoice,
  STT_PROVIDERS,
  type SttProvider,
  type SttProviderId,
  TTS_PROVIDERS,
  type TtsProvider,
  type TtsProviderId,
  ttsVoicesOf,
  type VoiceConfig,
  type VoiceFetch,
  type VoiceKeys,
  type VoiceModelInfo,
  type VoiceOption,
  voiceKeyForProvider,
} from "@agenteschat/voice";
import { openSecret, sealSecret } from "./crypto";
import { ValidationError } from "./errors";

const { instanceSecrets } = schema;

const NAME = "meetings";
const AAD = `instance-secret|${NAME}`;
const SPEECH_NAME = "speech";
const SPEECH_AAD = `instance-secret|${SPEECH_NAME}`;
const REREAD_MS = 60_000;

export type MeetingSttWay = "here" | "server" | "provider";
export type MeetingTtsWay = "here" | "server" | "provider";
export type MeetingSttProvider = SttProviderId;
export type MeetingTtsProvider = TtsProviderId;

export interface MeetingStageKeyView<P extends string = string> {
  provider: P;
  way: "here" | "server" | "provider";
  tail: string | null;
  baseUrl: string | null;
  model: string | null;
  voice?: string | null;
  /** The language its voices are picked from ("pt-BR"); none: any. */
  language?: string | null;
  reuseSpeechKey?: boolean;
}

export interface MeetingSettingsView {
  enabled: boolean;
  fallbackToLocal: boolean;
  livekitConfigured: boolean;
  stt: {
    active: MeetingStageKeyView<MeetingSttProvider> | null;
    keys: MeetingStageKeyView<MeetingSttProvider>[];
    speechProviders: MeetingSttProvider[];
  };
  tts: {
    active: MeetingStageKeyView<MeetingTtsProvider> | null;
    keys: MeetingStageKeyView<MeetingTtsProvider>[];
  };
}

export interface MeetingStageInput<P extends string = string> {
  way: "here" | "server" | "provider";
  provider?: P;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  voice?: string;
  language?: string;
  reuseSpeechKey?: boolean;
}

export interface MeetingSettingsInput {
  enabled?: boolean;
  fallbackToLocal?: boolean;
  stt?: MeetingStageInput<MeetingSttProvider>;
  tts?: MeetingStageInput<MeetingTtsProvider>;
}

export interface MeetingModelsView {
  stage: "stt" | "tts";
  provider: MeetingSttProvider | MeetingTtsProvider;
  models: VoiceModelInfo[];
  voices: VoiceOption[];
  live: boolean;
}

export interface ResolvedMeetingProviders {
  enabled: boolean;
  fallbackToLocal: boolean;
  stt: SttProvider | null;
  tts: TtsProvider | null;
  sttProvider: MeetingSttProvider | null;
  ttsProvider: MeetingTtsProvider | null;
  ttsVoice?: string;
  /** The language chosen for the calls, heard as well as spoken: a guess at a short phrase is often wrong. */
  language?: string;
  /** The voices the model in use speaks with. Empty where it has no list. */
  ttsVoices: VoiceOption[];
  /** What to ask the speech for: the voice wanted when the model has it, else the one it would use. */
  voiceFor(asked?: string | null): string | undefined;
}

export interface SpeechMeetingSettings {
  ready(): Promise<void>;
  view(): Promise<MeetingSettingsView>;
  save(input: MeetingSettingsInput, userId?: string | null): Promise<MeetingSettingsView>;
  remove(opts?: { stage?: "stt" | "tts"; provider?: string }, userId?: string | null): Promise<MeetingSettingsView>;
  models(stage: "stt" | "tts", provider: string): Promise<MeetingModelsView>;
  resolveProviders(): Promise<ResolvedMeetingProviders>;
}

interface KeptStage {
  way: "here" | "server" | "provider";
  provider: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  voice?: string;
  language?: string;
  reuseSpeechKey?: boolean;
  tail?: string | null;
}

interface StoredMeetings {
  enabled: boolean;
  fallbackToLocal: boolean;
  stt: {
    active: string | null;
    keys: Record<string, KeptStage>;
  };
  tts: {
    active: string | null;
    keys: Record<string, KeptStage>;
  };
}

interface SpeechCredentials {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

interface StoredSpeech {
  active?: string | null;
  keys?: Record<string, SpeechCredentials>;
  provider?: string;
}

const STT_SET = new Set<string>(STT_PROVIDERS);
const TTS_SET = new Set<string>(TTS_PROVIDERS);
const invalid = (message: string) => new ValidationError(message, "meeting_settings_invalid");
const keyRefused = () => new ValidationError("The provider didn't accept this key.", "provider_key_invalid");
const modelRefused = () =>
  new ValidationError(
    "The provider didn't take this model or voice. Pick another, or leave it automatic.",
    "meeting_model_refused",
  );

function tailOf(apiKey?: string | null): string | null {
  const clean = apiKey?.trim();
  return clean ? clean.slice(-4) : null;
}

function validateServerUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) throw invalid("Server URL is required for self-hosted server mode.");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw invalid("Server URL must be a valid http or https URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw invalid("Server URL must use http or https.");
  }
  return trimmed.replace(/\/+$/, "");
}

function emptyStored(fallbackToLocal: boolean): StoredMeetings {
  return {
    enabled: false,
    fallbackToLocal,
    stt: { active: null, keys: {} },
    tts: { active: null, keys: {} },
  };
}

function parseStoredMeetings(raw: string, defaultFallbackToLocal: boolean): StoredMeetings {
  const parsed = JSON.parse(raw) as Partial<StoredMeetings>;
  return {
    enabled: Boolean(parsed.enabled),
    fallbackToLocal: parsed.fallbackToLocal ?? defaultFallbackToLocal,
    stt: {
      active: parsed.stt?.active ?? null,
      keys: parsed.stt?.keys ?? {},
    },
    tts: {
      active: parsed.tts?.active ?? null,
      keys: parsed.tts?.keys ?? {},
    },
  };
}

function parseSpeechKeys(raw: string): Record<string, SpeechCredentials> {
  const parsed = JSON.parse(raw) as StoredSpeech & SpeechCredentials;
  if (parsed.keys) return parsed.keys;
  if (parsed.provider) {
    const { provider, ...credentials } = parsed;
    return { [provider]: credentials };
  }
  return {};
}

/** 50 ms of 16 kHz mono 16-bit PCM silence wrapped in a 44-byte WAV header for provider credential checks. */
/** Half a second: AssemblyAI refuses less than 160 ms, whatever the model. */
function silentTestWav(): Uint8Array {
  const dataBytes = 16_000;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  return new Uint8Array(buf);
}

export interface MeetingSettingsDeps {
  db: Database;
  keyWrapper: KeyWrapper;
  keyWrappers: KeyWrapper[];
  envOnly?: boolean;
  livekitConfigured?: boolean;
  defaultFallbackToLocal?: boolean;
  localSttUrl?: string;
  localTtsUrl?: string;
  envConfig?: Partial<VoiceConfig> & { keys?: VoiceKeys };
  fetch?: VoiceFetch;
  now?: () => number;
}

export function createMeetingSettings(deps: MeetingSettingsDeps): SpeechMeetingSettings {
  const now = deps.now ?? Date.now;
  const defaultFallback = deps.defaultFallbackToLocal ?? deps.envConfig?.fallbackToLocal ?? true;
  const sttCatalog = createStreamingSttCatalog({ fetch: deps.fetch, now });
  const ttsCatalog = createTtsModelCatalog({ fetch: deps.fetch, now });

  let cached: StoredMeetings | null = null;
  let speechKeysCache: Record<string, SpeechCredentials> = {};
  let readAt = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> | null = null;

  async function loadSpeechKeys(): Promise<Record<string, SpeechCredentials>> {
    const [row] = await deps.db.select().from(instanceSecrets).where(eq(instanceSecrets.name, SPEECH_NAME));
    if (!row) return {};
    return openSecret(deps.keyWrappers, row, SPEECH_AAD)
      .then(parseSpeechKeys)
      .catch(() => ({}));
  }

  async function loadMeetings(): Promise<StoredMeetings | null> {
    const [row] = await deps.db.select().from(instanceSecrets).where(eq(instanceSecrets.name, NAME));
    if (!row) return null;
    return openSecret(deps.keyWrappers, row, AAD)
      .then((text) => parseStoredMeetings(text, defaultFallback))
      .catch(() => null);
  }

  async function read() {
    const [stored, speech] = await Promise.all([loadMeetings(), loadSpeechKeys()]);
    cached = stored;
    speechKeysCache = speech;
    readAt = now();
  }

  const refresh = () => {
    if (deps.envOnly) {
      readAt = now();
      return Promise.resolve();
    }
    if (now() - readAt < REREAD_MS) return Promise.resolve();
    reading ??= read().finally(() => {
      reading = null;
    });
    return reading;
  };

  const initial = refresh();
  initial.catch(() => {});

  const envKeyFor = (provider: string): string | undefined => {
    const keys = deps.envConfig?.keys;
    if (!keys || provider === "local") return undefined;
    return voiceKeyForProvider(keys, provider as MeetingSttProvider | MeetingTtsProvider);
  };

  function speechProvidersFrom(speech: Record<string, SpeechCredentials>): MeetingSttProvider[] {
    return STT_PROVIDERS.filter((provider) => {
      const creds = speech[provider];
      if (!creds) return false;
      return provider === "local" ? Boolean(creds.baseUrl) : Boolean(creds.apiKey);
    });
  }

  function toKeyView<P extends string>(
    kept: KeptStage,
    speech: Record<string, SpeechCredentials>,
  ): MeetingStageKeyView<P> {
    const reusedCreds = kept.reuseSpeechKey ? speech[kept.provider] : undefined;
    const tail = kept.reuseSpeechKey ? tailOf(reusedCreds?.apiKey) : (kept.tail ?? tailOf(kept.apiKey));
    const baseUrl = kept.reuseSpeechKey ? (reusedCreds?.baseUrl ?? kept.baseUrl ?? null) : (kept.baseUrl ?? null);
    return {
      provider: kept.provider as P,
      way: kept.way,
      tail,
      baseUrl,
      model: kept.model ?? null,
      ...(kept.voice !== undefined ? { voice: kept.voice ?? null } : {}),
      ...(kept.language ? { language: kept.language } : {}),
      ...(kept.reuseSpeechKey ? { reuseSpeechKey: true } : {}),
    };
  }

  function buildView(stored: StoredMeetings | null, speech: Record<string, SpeechCredentials>): MeetingSettingsView {
    const activeStt =
      stored?.stt.active && stored.stt.keys[stored.stt.active]
        ? toKeyView<MeetingSttProvider>(stored.stt.keys[stored.stt.active]!, speech)
        : null;
    const activeTts =
      stored?.tts.active && stored.tts.keys[stored.tts.active]
        ? toKeyView<MeetingTtsProvider>(stored.tts.keys[stored.tts.active]!, speech)
        : null;

    return {
      enabled: stored?.enabled ?? false,
      fallbackToLocal: stored?.fallbackToLocal ?? defaultFallback,
      livekitConfigured: Boolean(deps.livekitConfigured),
      stt: {
        active: activeStt,
        keys: stored
          ? STT_PROVIDERS.flatMap((provider) => {
              const kept = stored.stt.keys[provider];
              return kept ? [toKeyView<MeetingSttProvider>(kept, speech)] : [];
            })
          : [],
        speechProviders: speechProvidersFrom(speech),
      },
      tts: {
        active: activeTts,
        keys: stored
          ? TTS_PROVIDERS.flatMap((provider) => {
              const kept = stored.tts.keys[provider];
              return kept ? [toKeyView<MeetingTtsProvider>(kept, speech)] : [];
            })
          : [],
      },
    };
  }

  async function writeStored(stored: StoredMeetings, userId: string | null) {
    const hasKeys = Object.keys(stored.stt.keys).length > 0 || Object.keys(stored.tts.keys).length > 0;
    if (!hasKeys && !stored.enabled && stored.fallbackToLocal === defaultFallback) {
      await deps.db.delete(instanceSecrets).where(eq(instanceSecrets.name, NAME));
      cached = null;
      readAt = now();
      return;
    }
    const [existing] = await deps.db
      .select({ updatedBy: instanceSecrets.updatedBy })
      .from(instanceSecrets)
      .where(eq(instanceSecrets.name, NAME));
    const activeTail =
      (stored.stt.active ? stored.stt.keys[stored.stt.active]?.tail : null) ??
      (stored.tts.active ? stored.tts.keys[stored.tts.active]?.tail : null) ??
      "";
    const values = {
      ...(await sealSecret(deps.keyWrapper, JSON.stringify(stored), AAD)),
      keyHint: activeTail,
      updatedBy: userId ?? existing?.updatedBy ?? null,
      updatedAt: new Date(),
    };
    await deps.db
      .insert(instanceSecrets)
      .values({ name: NAME, ...values })
      .onConflictDoUpdate({ target: instanceSecrets.name, set: values });
    cached = stored;
    readAt = now();
  }

  async function probeServerUrl(baseUrl: string, apiKey?: string) {
    const http = deps.fetch ?? fetch;
    const headers: Record<string, string> = {};
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    try {
      const res = await http(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(5_000) });
      if (res.status === 401 || res.status === 403) throw keyRefused();
      if (!res.ok) throw invalid("Couldn't reach this server.");
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      throw invalid("Couldn't reach this server.");
    }
  }

  /** The model and the voices a speech provider answers with now: one that stopped existing is never asked for. */
  async function ttsChoice(
    provider: MeetingTtsProvider,
    credentials: ProviderCredentials,
    chosen: { model?: string; voice?: string; language?: string },
  ) {
    const catalog = await ttsCatalog.list(provider, credentials);
    const model = chosen.model ?? defaultTtsModel(provider, catalog.models);
    const voiceFor = (asked?: string | null) =>
      pickTtsVoice(provider, catalog, model, asked, chosen.voice, chosen.language);
    return { model, voice: voiceFor(), voiceFor, voices: ttsVoicesOf(catalog, model, chosen.language) ?? [] };
  }

  async function verifySttCredentials(
    stage: KeptStage,
    speech: Record<string, SpeechCredentials>,
    was: KeptStage | undefined,
    hasNewSecret: boolean,
  ) {
    if (stage.way === "here") return;
    if (stage.way === "server") {
      if (!was || stage.baseUrl !== was.baseUrl || hasNewSecret) {
        await probeServerUrl(stage.baseUrl!, stage.apiKey);
      }
      return;
    }
    const apiKey = stage.reuseSpeechKey ? speech[stage.provider]?.apiKey : stage.apiKey;
    if (!hasNewSecret && was && stage.model === was.model) return;
    if (!apiKey) return;
    try {
      const provider = createSttProvider(
        {
          provider: stage.provider as MeetingSttProvider,
          apiKey,
          baseUrl: stage.baseUrl,
          model: stage.model,
        },
        { fetch: deps.fetch, timeoutMs: 5_000 },
      );
      await provider.transcribe({
        data: silentTestWav(),
        mimeType: "audio/wav",
        filename: "silence.wav",
        language: "pt",
      });
    } catch (error) {
      if (error instanceof ProviderHttpError) {
        // A 403 on a model just chosen is about the model: Deepgram says so of one the account's plan leaves out.
        if ([400, 403, 404, 422].includes(error.status) && stage.model && stage.model !== was?.model) {
          throw modelRefused();
        }
        if (error.status === 401 || error.status === 403) throw keyRefused();
      }
    }
  }

  async function verifyTtsCredentials(
    stage: KeptStage,
    speech: Record<string, SpeechCredentials>,
    was: KeptStage | undefined,
    hasNewSecret: boolean,
  ) {
    if (stage.way === "here") return;
    if (stage.way === "server") {
      if (!was || stage.baseUrl !== was.baseUrl || hasNewSecret) {
        await probeServerUrl(stage.baseUrl!, stage.apiKey);
      }
      return;
    }
    const apiKey = stage.reuseSpeechKey ? speech[stage.provider]?.apiKey : stage.apiKey;
    if (
      !hasNewSecret &&
      was &&
      was.way === stage.way &&
      Boolean(stage.reuseSpeechKey) === Boolean(was.reuseSpeechKey) &&
      stage.model === was.model &&
      stage.voice === was.voice &&
      stage.language === was.language
    ) {
      return;
    }
    if (!apiKey) return;
    try {
      const providerId = stage.provider as MeetingTtsProvider;
      const { model, voice } = await ttsChoice(providerId, { apiKey, baseUrl: stage.baseUrl }, stage);
      const provider = createTtsProvider(
        {
          provider: providerId,
          apiKey,
          baseUrl: stage.baseUrl,
          model,
          voice,
          language: stage.language,
        },
        { fetch: deps.fetch, timeoutMs: 5_000 },
      );
      await provider.synthesize("ok", voice ?? "");
    } catch (error) {
      if (error instanceof ProviderHttpError) {
        if (error.status === 401 || error.status === 403) throw keyRefused();
        if (
          (error.status === 400 || error.status === 404 || error.status === 422) &&
          ((stage.model && stage.model !== was?.model) || (stage.voice && stage.voice !== was?.voice))
        ) {
          throw modelRefused();
        }
      }
    }
  }

  function buildSttProviderFromStage(
    stage: KeptStage,
    speech: Record<string, SpeechCredentials>,
    fallbackToLocal: boolean,
  ): { provider: SttProvider | null; id: MeetingSttProvider | null } {
    const localUrl = deps.localSttUrl ?? deps.envConfig?.stt?.localUrl;
    if (stage.way === "here") {
      return {
        id: "local",
        provider: createSttProvider(
          { provider: "local", localUrl, model: stage.model ?? deps.envConfig?.stt?.model },
          { fetch: deps.fetch },
        ),
      };
    }
    if (stage.way === "server") {
      return {
        id: "local",
        provider: createSttProvider(
          {
            provider: "local",
            baseUrl: stage.baseUrl,
            apiKey: stage.apiKey,
            model: stage.model,
          },
          { fetch: deps.fetch },
        ),
      };
    }
    const providerId = stage.provider as MeetingSttProvider;
    const apiKey = (stage.reuseSpeechKey ? speech[providerId]?.apiKey : stage.apiKey) ?? envKeyFor(providerId);
    if (!apiKey) return { id: providerId, provider: null };
    const primary = createSttProvider(
      { provider: providerId, apiKey, baseUrl: stage.baseUrl, model: stage.model },
      { fetch: deps.fetch },
    );
    if (!fallbackToLocal) return { id: providerId, provider: primary };
    const localFallback = createSttProvider({ provider: "local", localUrl }, { fetch: deps.fetch });
    return { id: providerId, provider: new FallbackSttProvider(primary, localFallback) };
  }

  function buildTtsProviderFromStage(
    stage: KeptStage,
    speech: Record<string, SpeechCredentials>,
    fallbackToLocal: boolean,
  ): { provider: TtsProvider | null; id: MeetingTtsProvider | null; voice?: string } {
    const localUrl = deps.localTtsUrl ?? deps.envConfig?.tts?.localUrl;
    if (stage.way === "here") {
      return {
        id: "local",
        provider: createTtsProvider(
          { provider: "local", localUrl, model: stage.model ?? deps.envConfig?.tts?.model, voice: stage.voice },
          { fetch: deps.fetch },
        ),
        voice: stage.voice,
      };
    }
    if (stage.way === "server") {
      return {
        id: "local",
        provider: createTtsProvider(
          {
            provider: "local",
            baseUrl: stage.baseUrl,
            apiKey: stage.apiKey,
            model: stage.model,
            voice: stage.voice,
          },
          { fetch: deps.fetch },
        ),
        voice: stage.voice,
      };
    }
    const providerId = stage.provider as MeetingTtsProvider;
    const apiKey = (stage.reuseSpeechKey ? speech[providerId]?.apiKey : stage.apiKey) ?? envKeyFor(providerId);
    if (!apiKey) return { id: providerId, provider: null, voice: stage.voice };
    const primary = createTtsProvider(
      {
        provider: providerId,
        apiKey,
        baseUrl: stage.baseUrl,
        model: stage.model,
        voice: stage.voice,
        language: stage.language,
      },
      { fetch: deps.fetch },
    );
    if (!fallbackToLocal) return { id: providerId, provider: primary, voice: stage.voice };
    const localFallback = createTtsProvider({ provider: "local", localUrl }, { fetch: deps.fetch });
    return { id: providerId, provider: new FallbackTtsProvider(primary, localFallback), voice: stage.voice };
  }

  return {
    ready: () => initial,

    async view() {
      await refresh();
      return buildView(cached, speechKeysCache);
    },

    async save(input, userId = null) {
      const [currentStored, speech] = await Promise.all([loadMeetings(), loadSpeechKeys()]);
      speechKeysCache = speech;
      const stored: StoredMeetings = currentStored
        ? {
            enabled: currentStored.enabled,
            fallbackToLocal: currentStored.fallbackToLocal,
            stt: { active: currentStored.stt.active, keys: { ...currentStored.stt.keys } },
            tts: { active: currentStored.tts.active, keys: { ...currentStored.tts.keys } },
          }
        : emptyStored(defaultFallback);

      if (input.fallbackToLocal !== undefined) stored.fallbackToLocal = input.fallbackToLocal;
      if (input.enabled !== undefined) stored.enabled = input.enabled;
      else if ((input.stt || input.tts) && deps.livekitConfigured) stored.enabled = true;

      if (input.stt) {
        const s = input.stt;
        const way = s.way;
        const provider = way === "here" ? "local" : (s.provider ?? (way === "server" ? "local" : ""));
        if (!provider || !STT_SET.has(provider)) throw invalid("Unsupported STT provider.");
        if (way === "here" && s.provider && s.provider !== "local") {
          throw invalid("This server mode uses the local engine.");
        }
        if (way === "provider" && provider === "local") {
          throw invalid("Choose a remote provider or switch to server mode.");
        }
        const was = stored.stt.keys[provider];
        const newApiKey = s.apiKey?.trim() || undefined;
        const newBaseUrl = s.baseUrl !== undefined ? validateServerUrl(s.baseUrl) : undefined;
        const reuseSpeechKey = Boolean(s.reuseSpeechKey && way === "provider");

        let apiKey: string | undefined;
        let baseUrl: string | undefined;
        if (way === "server") {
          baseUrl = newBaseUrl ?? (was?.way === "server" ? was.baseUrl : undefined);
          if (!baseUrl) throw invalid("Server URL is required for self-hosted server mode.");
          apiKey = newApiKey ?? (newBaseUrl && newBaseUrl !== was?.baseUrl ? undefined : was?.apiKey);
        } else if (way === "provider") {
          if (reuseSpeechKey) {
            if (!speech[provider]?.apiKey) throw invalid("No saved Voice key found for this provider.");
            apiKey = undefined;
          } else {
            apiKey = newApiKey ?? was?.apiKey;
            if (!apiKey && !envKeyFor(provider)) throw invalid("API key is required for this provider.");
          }
        }

        const model = s.model !== undefined ? s.model.trim() || undefined : was?.model;
        const nextStage: KeptStage = {
          way,
          provider,
          ...(apiKey ? { apiKey } : {}),
          ...(baseUrl ? { baseUrl } : {}),
          ...(model ? { model } : {}),
          ...(reuseSpeechKey ? { reuseSpeechKey: true } : {}),
          tail: way === "here" ? null : reuseSpeechKey ? tailOf(speech[provider]?.apiKey) : tailOf(apiKey),
        };
        await verifySttCredentials(nextStage, speech, was, Boolean(newApiKey));
        stored.stt.keys[provider] = nextStage;
        stored.stt.active = provider;
      }

      if (input.tts) {
        const t = input.tts;
        if ((t.provider as string) === "groq") {
          throw invalid("Groq does not support Text-to-Speech (TTS).");
        }
        const way = t.way;
        const provider = way === "here" ? "local" : (t.provider ?? (way === "server" ? "local" : ""));
        if (!provider || !TTS_SET.has(provider)) throw invalid("Unsupported TTS provider.");
        if (way === "here" && t.provider && t.provider !== "local") {
          throw invalid("This server mode uses the local engine.");
        }
        if (way === "provider" && provider === "local") {
          throw invalid("Choose a remote provider or switch to server mode.");
        }
        const was = stored.tts.keys[provider];
        const newApiKey = t.apiKey?.trim() || undefined;
        const newBaseUrl = t.baseUrl !== undefined ? validateServerUrl(t.baseUrl) : undefined;
        const reuseSpeechKey = Boolean(t.reuseSpeechKey && way === "provider");

        let apiKey: string | undefined;
        let baseUrl: string | undefined;
        if (way === "server") {
          baseUrl = newBaseUrl ?? (was?.way === "server" ? was.baseUrl : undefined);
          if (!baseUrl) throw invalid("Server URL is required for self-hosted server mode.");
          apiKey = newApiKey ?? (newBaseUrl && newBaseUrl !== was?.baseUrl ? undefined : was?.apiKey);
        } else if (way === "provider") {
          if (reuseSpeechKey) {
            if (!speech[provider]?.apiKey) throw invalid("No saved Voice key found for this provider.");
            apiKey = undefined;
          } else {
            apiKey = newApiKey ?? was?.apiKey;
            if (!apiKey && !envKeyFor(provider)) throw invalid("API key is required for this provider.");
          }
        }

        const model = t.model !== undefined ? t.model.trim() || undefined : was?.model;
        const voice = t.voice !== undefined ? t.voice.trim() || undefined : was?.voice;
        const language = t.language !== undefined ? languageTag(t.language) : was?.language;
        const nextStage: KeptStage = {
          way,
          provider,
          ...(apiKey ? { apiKey } : {}),
          ...(baseUrl ? { baseUrl } : {}),
          ...(model ? { model } : {}),
          ...(voice ? { voice } : {}),
          ...(language ? { language } : {}),
          ...(reuseSpeechKey ? { reuseSpeechKey: true } : {}),
          tail: way === "here" ? null : reuseSpeechKey ? tailOf(speech[provider]?.apiKey) : tailOf(apiKey),
        };
        await verifyTtsCredentials(nextStage, speech, was, Boolean(newApiKey));
        stored.tts.keys[provider] = nextStage;
        stored.tts.active = provider;
      }

      await writeStored(stored, userId);
      return buildView(stored, speech);
    },

    async remove(opts, userId = null) {
      const [currentStored, speech] = await Promise.all([loadMeetings(), loadSpeechKeys()]);
      speechKeysCache = speech;
      if (!currentStored) return buildView(null, speech);

      const stored: StoredMeetings = {
        enabled: currentStored.enabled,
        fallbackToLocal: currentStored.fallbackToLocal,
        stt: { active: currentStored.stt.active, keys: { ...currentStored.stt.keys } },
        tts: { active: currentStored.tts.active, keys: { ...currentStored.tts.keys } },
      };

      const { stage, provider } = opts ?? {};
      if (!stage && !provider) {
        await deps.db.delete(instanceSecrets).where(eq(instanceSecrets.name, NAME));
        cached = null;
        readAt = now();
        return buildView(null, speech);
      }

      if (!stage || stage === "stt") {
        if (provider) {
          delete stored.stt.keys[provider];
          if (stored.stt.active === provider) stored.stt.active = null;
        } else {
          stored.stt.keys = {};
          stored.stt.active = null;
        }
      }

      if (!stage || stage === "tts") {
        if (provider) {
          delete stored.tts.keys[provider];
          if (stored.tts.active === provider) stored.tts.active = null;
        } else {
          stored.tts.keys = {};
          stored.tts.active = null;
        }
      }

      await writeStored(stored, userId);
      return buildView(cached, speech);
    },

    async models(stage, provider) {
      if (stage === "tts") {
        if (provider === "groq") throw invalid("Groq does not support Text-to-Speech (TTS).");
        if (!TTS_SET.has(provider)) throw invalid("Unsupported TTS provider.");
      } else if (!STT_SET.has(provider)) {
        throw invalid("Unsupported STT provider.");
      }

      const [stored, speech] = await Promise.all([loadMeetings(), loadSpeechKeys()]);
      speechKeysCache = speech;

      if (stage === "stt") {
        const kept = stored?.stt.keys[provider];
        const speechCreds = speech[provider];
        const credentials: ProviderCredentials = {
          apiKey:
            (kept?.reuseSpeechKey ? speechCreds?.apiKey : kept?.apiKey) ?? speechCreds?.apiKey ?? envKeyFor(provider),
          baseUrl:
            kept?.baseUrl ??
            speechCreds?.baseUrl ??
            (provider === "local" ? (deps.localSttUrl ?? deps.envConfig?.stt?.localUrl) : undefined),
          model: kept?.model,
        };
        const result = await sttCatalog.list(provider as MeetingSttProvider, credentials);
        return { stage, provider: provider as MeetingSttProvider, ...result };
      }

      const kept = stored?.tts.keys[provider];
      const speechCreds = speech[provider];
      const credentials: ProviderCredentials = {
        apiKey:
          (kept?.reuseSpeechKey ? speechCreds?.apiKey : kept?.apiKey) ?? speechCreds?.apiKey ?? envKeyFor(provider),
        baseUrl:
          kept?.baseUrl ?? (provider === "local" ? (deps.localTtsUrl ?? deps.envConfig?.tts?.localUrl) : undefined),
        model: kept?.model,
      };
      const result = await ttsCatalog.list(provider as MeetingTtsProvider, credentials);
      return { stage, provider: provider as MeetingTtsProvider, ...result };
    },

    async resolveProviders() {
      await refresh();
      const stored = cached;
      const speech = speechKeysCache;
      const fallbackToLocal = stored?.fallbackToLocal ?? defaultFallback;

      if (stored) {
        const sttStage = stored.stt.active ? stored.stt.keys[stored.stt.active] : undefined;
        const ttsStage = stored.tts.active ? stored.tts.keys[stored.tts.active] : undefined;
        const sttResolved = sttStage
          ? buildSttProviderFromStage(sttStage, speech, fallbackToLocal)
          : { id: null, provider: null };
        const ttsCreds = ttsStage && {
          apiKey:
            ttsStage.way === "provider"
              ? ((ttsStage.reuseSpeechKey ? speech[ttsStage.provider]?.apiKey : ttsStage.apiKey) ??
                envKeyFor(ttsStage.provider))
              : ttsStage.apiKey,
          baseUrl: ttsStage.way === "here" ? (deps.localTtsUrl ?? deps.envConfig?.tts?.localUrl) : ttsStage.baseUrl,
        };
        const choice =
          ttsStage && ttsCreds
            ? await ttsChoice(ttsStage.provider as MeetingTtsProvider, ttsCreds, {
                model: ttsStage.model ?? (ttsStage.way === "here" ? deps.envConfig?.tts?.model : undefined),
                voice: ttsStage.voice,
                language: ttsStage.language,
              })
            : undefined;
        const ttsResolved =
          ttsStage && choice
            ? buildTtsProviderFromStage(
                { ...ttsStage, model: choice.model, voice: choice.voice },
                speech,
                fallbackToLocal,
              )
            : { id: null, provider: null, voice: undefined };
        return {
          enabled: stored.enabled,
          fallbackToLocal,
          stt: sttResolved.provider,
          tts: ttsResolved.provider,
          sttProvider: sttResolved.id,
          ttsProvider: ttsResolved.id,
          ttsVoice: ttsResolved.voice,
          language: ttsStage?.language,
          ttsVoices: choice?.voices ?? [],
          voiceFor: choice?.voiceFor ?? (() => undefined),
        };
      }

      const envStt = deps.envConfig?.stt;
      const envTts = deps.envConfig?.tts;
      let stt: SttProvider | null = null;
      let tts: TtsProvider | null = null;
      const sttId = envStt?.provider ?? null;
      const ttsId = envTts?.provider ?? null;

      if (sttId) {
        const apiKey = sttId === "local" ? undefined : envKeyFor(sttId);
        if (sttId === "local" && (envStt?.localUrl || deps.localSttUrl)) {
          stt = createSttProvider(
            { provider: "local", localUrl: envStt?.localUrl ?? deps.localSttUrl, model: envStt?.model },
            { fetch: deps.fetch },
          );
        } else if (apiKey) {
          const primary = createSttProvider({ provider: sttId, apiKey, model: envStt?.model }, { fetch: deps.fetch });
          stt = fallbackToLocal
            ? new FallbackSttProvider(
                primary,
                createSttProvider(
                  { provider: "local", localUrl: envStt?.localUrl ?? deps.localSttUrl },
                  { fetch: deps.fetch },
                ),
              )
            : primary;
        }
      }

      let choice: Awaited<ReturnType<typeof ttsChoice>> | undefined;
      if (ttsId) {
        const apiKey = ttsId === "local" ? undefined : envKeyFor(ttsId);
        const baseUrl = ttsId === "local" ? (envTts?.localUrl ?? deps.localTtsUrl) : undefined;
        if (apiKey || baseUrl) {
          choice = await ttsChoice(ttsId, { apiKey, baseUrl }, { model: envTts?.model, voice: envTts?.voice });
        }
        if (ttsId === "local" && (envTts?.localUrl || deps.localTtsUrl)) {
          tts = createTtsProvider(
            {
              provider: "local",
              localUrl: envTts?.localUrl ?? deps.localTtsUrl,
              model: choice?.model,
              voice: choice?.voice,
            },
            { fetch: deps.fetch },
          );
        } else if (apiKey) {
          const primary = createTtsProvider(
            { provider: ttsId, apiKey, model: choice?.model, voice: choice?.voice },
            { fetch: deps.fetch },
          );
          tts = fallbackToLocal
            ? new FallbackTtsProvider(
                primary,
                createTtsProvider(
                  { provider: "local", localUrl: envTts?.localUrl ?? deps.localTtsUrl },
                  { fetch: deps.fetch },
                ),
              )
            : primary;
        }
      }

      return {
        enabled: Boolean(stt || tts || deps.livekitConfigured),
        fallbackToLocal,
        stt,
        tts,
        sttProvider: stt ? sttId : null,
        ttsProvider: tts ? ttsId : null,
        ttsVoice: choice?.voice,
        ttsVoices: choice?.voices ?? [],
        voiceFor: choice?.voiceFor ?? (() => undefined),
      };
    },
  };
}
