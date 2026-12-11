import { STT_PROVIDERS, type SttProviderId, TTS_PROVIDERS, type TtsProviderId } from "./types";

export interface VoiceKeys {
  assemblyai?: string;
  elevenlabs?: string;
  deepgram?: string;
  openai?: string;
  openrouter?: string;
  groq?: string;
  soniox?: string;
}

export interface VoiceConfig {
  livekit: {
    url?: string;
    apiKey?: string;
    apiSecret?: string;
  };
  stt: {
    provider: SttProviderId;
    model?: string;
    localUrl?: string;
    apiKey?: string;
  };
  tts: {
    provider: TtsProviderId;
    model?: string;
    voice?: string;
    localUrl?: string;
    apiKey?: string;
  };
  fallbackToLocal: boolean;
  keys: VoiceKeys;
}

const clean = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const STT_SET = new Set<string>(STT_PROVIDERS);
const TTS_SET = new Set<string>(TTS_PROVIDERS);

function parseSttProvider(raw: string | undefined): SttProviderId {
  const value = clean(raw)?.toLowerCase();
  if (!value) return "local";
  if (!STT_SET.has(value)) {
    throw new Error(`Invalid VOICE_STT_PROVIDER "${raw}". Supported: ${STT_PROVIDERS.join(", ")}.`);
  }
  return value as SttProviderId;
}

function parseTtsProvider(raw: string | undefined): TtsProviderId {
  const value = clean(raw)?.toLowerCase();
  if (!value) return "local";
  if (value === "groq") {
    throw new Error(
      `VOICE_TTS_PROVIDER cannot be "groq": Groq does not provide a TTS API. Supported: ${TTS_PROVIDERS.join(", ")}.`,
    );
  }
  if (!TTS_SET.has(value)) {
    throw new Error(`Invalid VOICE_TTS_PROVIDER "${raw}". Supported: ${TTS_PROVIDERS.join(", ")}.`);
  }
  return value as TtsProviderId;
}

/** Returns the configured voice API key for a cloud provider, or undefined for local / unset. */
export function voiceKeyForProvider(keys: VoiceKeys, provider: SttProviderId | TtsProviderId): string | undefined {
  if (provider === "local") return undefined;
  return keys[provider];
}

/**
 * Loads voice meeting configuration from environment variables without mutating or hardcoding secrets.
 */
export function loadVoiceConfig(env: Record<string, string | undefined> = process.env): VoiceConfig {
  const keys: VoiceKeys = {
    assemblyai: clean(env.ASSEMBLYAI_VOICE_API_KEY),
    elevenlabs: clean(env.ELEVENLABS_VOICE_API_KEY),
    deepgram: clean(env.DEEPGRAM_VOICE_API_KEY),
    openai: clean(env.OPENAI_VOICE_API_KEY),
    openrouter: clean(env.OPENROUTER_VOICE_API_KEY),
    groq: clean(env.GROQ_VOICE_API_KEY),
    soniox: clean(env.SONIOX_VOICE_API_KEY),
  };

  const sttProvider = parseSttProvider(env.VOICE_STT_PROVIDER);
  const ttsProvider = parseTtsProvider(env.VOICE_TTS_PROVIDER);

  return {
    livekit: {
      url: clean(env.LIVEKIT_URL),
      apiKey: clean(env.LIVEKIT_API_KEY),
      apiSecret: clean(env.LIVEKIT_API_SECRET),
    },
    stt: {
      provider: sttProvider,
      model: clean(env.VOICE_STT_MODEL),
      localUrl: clean(env.VOICE_STT_LOCAL_URL),
      apiKey: voiceKeyForProvider(keys, sttProvider),
    },
    tts: {
      provider: ttsProvider,
      model: clean(env.VOICE_TTS_MODEL),
      voice: clean(env.VOICE_TTS_VOICE),
      localUrl: clean(env.VOICE_TTS_LOCAL_URL),
      apiKey: voiceKeyForProvider(keys, ttsProvider),
    },
    fallbackToLocal: clean(env.VOICE_FALLBACK_TO_LOCAL)?.toLowerCase() !== "false",
    keys,
  };
}
