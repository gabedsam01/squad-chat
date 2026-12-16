import type { StreamWsConfig, TtsOptions, TtsProvider, TtsProviderId, TtsResult, VoiceFetch } from "../types";
import { mergeSignals, mimeTypeOfFormat, normalizeBaseUrl, streamResponseBody, throwIfNotOk } from "./http";

export interface TtsProviderConfig {
  provider: TtsProviderId;
  apiKey?: string;
  baseUrl?: string;
  localUrl?: string;
  model?: string;
  voice?: string;
  language?: string;
}

export interface TtsProviderFactoryOptions {
  fetch?: VoiceFetch;
  timeoutMs?: number;
}

abstract class OpenAiCompatibleTtsProvider implements TtsProvider {
  abstract readonly id: TtsProviderId;
  readonly supportsStreaming = true;
  protected readonly fetchFn: VoiceFetch;
  protected readonly baseUrl: string;
  protected readonly apiKey?: string;
  protected readonly defaultModel: string;
  protected readonly defaultVoice?: string;
  protected readonly timeoutMs?: number;

  constructor(opts: {
    baseUrl: string;
    apiKey?: string;
    model: string;
    voice?: string;
    fetch?: VoiceFetch;
    timeoutMs?: number;
  }) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.apiKey = opts.apiKey;
    this.defaultModel = opts.model;
    this.defaultVoice = opts.voice?.trim() || undefined;
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs;
  }

  protected async requestSpeech(
    text: string,
    voice: string,
    options?: TtsOptions,
  ): Promise<{
    res: Response;
    model: string;
    voice?: string;
    format: NonNullable<TtsOptions["format"]>;
    sampleRate: number;
  }> {
    const model = options?.model ?? this.defaultModel;
    const chosenVoice = voice?.trim() || options?.voice?.trim() || this.defaultVoice?.trim() || undefined;
    const format = options?.format ?? "mp3";
    const sampleRate = options?.sampleRate ?? 24_000;

    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const res = await this.fetchFn(`${this.baseUrl}/audio/speech`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        input: text,
        ...(chosenVoice ? { voice: chosenVoice } : {}),
        response_format: format,
        ...(options?.sampleRate ? { sample_rate: options.sampleRate } : {}),
        ...(options?.language ? { language: options.language } : {}),
      }),
      signal: mergeSignals(options?.signal, this.timeoutMs),
    });
    await throwIfNotOk(res, this.id);
    return { res, model, voice: chosenVoice, format, sampleRate };
  }

  async synthesize(text: string, voice: string, options?: TtsOptions): Promise<TtsResult> {
    const { res, model, voice: chosenVoice, format, sampleRate } = await this.requestSpeech(text, voice, options);
    const audio = new Uint8Array(await res.arrayBuffer());
    return {
      audio,
      mimeType: res.headers.get("content-type") ?? mimeTypeOfFormat(format),
      sampleRate,
      provider: this.id,
      model,
      voice: chosenVoice,
    };
  }

  async *synthesizeStream(text: string, voice: string, options?: TtsOptions): AsyncIterable<Uint8Array> {
    const { res } = await this.requestSpeech(text, voice, options);
    yield* streamResponseBody(res);
  }
}

export class LocalTtsProvider extends OpenAiCompatibleTtsProvider {
  readonly id = "local" as const;

  constructor(
    config: { apiKey?: string; baseUrl?: string; model?: string; voice?: string } = {},
    opts: TtsProviderFactoryOptions = {},
  ) {
    super({
      baseUrl: config.baseUrl ?? "http://localhost:8880/v1",
      apiKey: config.apiKey,
      model: config.model ?? "kokoro-82m",
      voice: config.voice ?? "af_heart",
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs,
    });
  }
}

export class OpenRouterTtsProvider extends OpenAiCompatibleTtsProvider {
  readonly id = "openrouter" as const;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; voice?: string },
    opts: TtsProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("OpenRouter TTS provider requires apiKey");
    super({
      baseUrl: config.baseUrl ?? "https://openrouter.ai/api/v1",
      apiKey: config.apiKey,
      model: config.model ?? "openai/gpt-4o-mini-tts",
      voice: config.voice,
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs,
    });
  }
}

export class OpenAiTtsProvider extends OpenAiCompatibleTtsProvider {
  readonly id = "openai" as const;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; voice?: string },
    opts: TtsProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("OpenAI TTS provider requires apiKey");
    super({
      baseUrl: config.baseUrl ?? "https://api.openai.com/v1",
      apiKey: config.apiKey,
      model: config.model ?? "gpt-4o-mini-tts",
      voice: config.voice ?? "alloy",
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs,
    });
  }
}

export class AssemblyAiTtsProvider implements TtsProvider {
  readonly id = "assemblyai" as const;
  readonly supportsStreaming = true;
  private readonly fetchFn: VoiceFetch;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly defaultVoice?: string;
  private readonly defaultLanguage?: string;
  private readonly timeoutMs?: number;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; voice?: string; language?: string },
    opts: TtsProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("AssemblyAI TTS provider requires apiKey");
    this.apiKey = config.apiKey;
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? "https://tts.us.assemblyai.com/v1/openai");
    this.defaultModel = config.model ?? "assemblyai-tts-1-1";
    this.defaultVoice = config.voice?.trim() || undefined;
    this.defaultLanguage = config.language;
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs;
  }

  private async requestSpeech(text: string, voice: string, options?: TtsOptions) {
    const model = options?.model ?? this.defaultModel;
    const chosenVoice = voice?.trim() || options?.voice?.trim() || this.defaultVoice?.trim() || undefined;
    const language = options?.language ?? this.defaultLanguage;
    const sampleRate = options?.sampleRate ?? 24_000;
    const format = options?.format ?? "pcm";

    const res = await this.fetchFn(`${this.baseUrl}/audio/speech`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        input: text,
        ...(chosenVoice ? { voice: chosenVoice } : {}),
        sample_rate: sampleRate,
        response_format: format,
        ...(language ? { language } : {}),
        ...(options?.wordTimestamps !== undefined ? { word_timestamps: options.wordTimestamps } : {}),
      }),
      signal: mergeSignals(options?.signal, this.timeoutMs),
    });
    await throwIfNotOk(res, this.id);
    return { res, model, voice: chosenVoice, sampleRate, format };
  }

  async synthesize(text: string, voice: string, options?: TtsOptions): Promise<TtsResult> {
    const { res, model, voice: chosenVoice, sampleRate, format } = await this.requestSpeech(text, voice, options);
    const audio = new Uint8Array(await res.arrayBuffer());
    return {
      audio,
      mimeType: res.headers.get("content-type") ?? mimeTypeOfFormat(format),
      sampleRate,
      provider: this.id,
      model,
      voice: chosenVoice,
    };
  }

  async *synthesizeStream(text: string, voice: string, options?: TtsOptions): AsyncIterable<Uint8Array> {
    const { res } = await this.requestSpeech(text, voice, options);
    yield* streamResponseBody(res);
  }

  getStreamWsConfig(voice: string, options?: TtsOptions): StreamWsConfig {
    const model = options?.model ?? this.defaultModel;
    const chosenVoice = voice?.trim() || options?.voice?.trim() || this.defaultVoice?.trim() || undefined;
    const language = options?.language ?? this.defaultLanguage;
    const sampleRate = options?.sampleRate ?? 24_000;
    return {
      url: "wss://tts.us.assemblyai.com/v1/ws",
      headers: { authorization: this.apiKey },
      initMessage: {
        model,
        ...(chosenVoice ? { voice: chosenVoice } : {}),
        sample_rate: sampleRate,
        ...(language ? { language } : {}),
        ...(options?.wordTimestamps !== undefined ? { word_timestamps: options.wordTimestamps } : {}),
      },
    };
  }
}

export class ElevenLabsTtsProvider implements TtsProvider {
  readonly id = "elevenlabs" as const;
  readonly supportsStreaming = true;
  private readonly fetchFn: VoiceFetch;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly defaultVoice: string;
  private readonly timeoutMs?: number;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; voice?: string },
    opts: TtsProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("ElevenLabs TTS provider requires apiKey");
    this.apiKey = config.apiKey;
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? "https://api.elevenlabs.io/v1");
    this.defaultModel = config.model ?? "eleven_flash_v2_5";
    this.defaultVoice = config.voice ?? "21m00Tcm4TlvDq8ikWAM";
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs;
  }

  private outputFormat(options?: TtsOptions): {
    outputFormat: string;
    sampleRate: number;
    format: NonNullable<TtsOptions["format"]>;
  } {
    const format = options?.format ?? "mp3";
    const sampleRate = options?.sampleRate ?? (format === "pcm" ? 24_000 : 44_100);
    if (format === "pcm") {
      return { outputFormat: `pcm_${sampleRate}`, sampleRate, format };
    }
    if (format === "opus") {
      return { outputFormat: "opus_48000_64", sampleRate: 48_000, format };
    }
    return { outputFormat: "mp3_44100_128", sampleRate, format: "mp3" };
  }

  private async requestSpeech(text: string, voice: string, options?: TtsOptions) {
    const model = options?.model ?? this.defaultModel;
    const chosenVoice = voice || options?.voice || this.defaultVoice;
    const { outputFormat, sampleRate, format } = this.outputFormat(options);

    const res = await this.fetchFn(
      `${this.baseUrl}/text-to-speech/${encodeURIComponent(chosenVoice)}/stream?output_format=${outputFormat}`,
      {
        method: "POST",
        headers: {
          "xi-api-key": this.apiKey,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          text,
          model_id: model,
          ...(options?.language ? { language_code: options.language } : {}),
        }),
        signal: mergeSignals(options?.signal, this.timeoutMs),
      },
    );
    await throwIfNotOk(res, this.id);
    return { res, model, voice: chosenVoice, sampleRate, format };
  }

  async synthesize(text: string, voice: string, options?: TtsOptions): Promise<TtsResult> {
    const { res, model, voice: chosenVoice, sampleRate, format } = await this.requestSpeech(text, voice, options);
    const audio = new Uint8Array(await res.arrayBuffer());
    return {
      audio,
      mimeType: res.headers.get("content-type") ?? mimeTypeOfFormat(format),
      sampleRate,
      provider: this.id,
      model,
      voice: chosenVoice,
    };
  }

  async *synthesizeStream(text: string, voice: string, options?: TtsOptions): AsyncIterable<Uint8Array> {
    const { res } = await this.requestSpeech(text, voice, options);
    yield* streamResponseBody(res);
  }

  getStreamWsConfig(voice: string, options?: TtsOptions): StreamWsConfig {
    const model = options?.model ?? this.defaultModel;
    const chosenVoice = voice || options?.voice || this.defaultVoice;
    const { outputFormat } = this.outputFormat(options);
    const query = new URLSearchParams({ model_id: model, output_format: outputFormat });
    return {
      url: `wss://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(chosenVoice)}/stream-input?${query}`,
      headers: { "xi-api-key": this.apiKey },
      initMessage: { text: " ", xi_api_key: this.apiKey },
    };
  }
}

export class DeepgramTtsProvider implements TtsProvider {
  readonly id = "deepgram" as const;
  readonly supportsStreaming = true;
  private readonly fetchFn: VoiceFetch;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly timeoutMs?: number;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; voice?: string },
    opts: TtsProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("Deepgram TTS provider requires apiKey");
    this.apiKey = config.apiKey;
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? "https://api.deepgram.com/v1");
    this.defaultModel = config.voice ?? config.model ?? "aura-2-thalia-en";
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs;
  }

  private async requestSpeech(text: string, voice: string, options?: TtsOptions) {
    const auraModel = voice || options?.voice || options?.model || this.defaultModel;
    const format = options?.format ?? "mp3";
    const sampleRate = options?.sampleRate ?? 24_000;
    const encoding = format === "pcm" ? "linear16" : format === "opus" ? "opus" : "mp3";
    const query = new URLSearchParams({ model: auraModel, encoding });
    if (format === "pcm") query.set("sample_rate", String(sampleRate));

    const res = await this.fetchFn(`${this.baseUrl}/speak?${query}`, {
      method: "POST",
      headers: {
        authorization: `Token ${this.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text }),
      signal: mergeSignals(options?.signal, this.timeoutMs),
    });
    await throwIfNotOk(res, this.id);
    return { res, model: auraModel, voice: auraModel, sampleRate, format };
  }

  async synthesize(text: string, voice: string, options?: TtsOptions): Promise<TtsResult> {
    const { res, model, voice: chosenVoice, sampleRate, format } = await this.requestSpeech(text, voice, options);
    const audio = new Uint8Array(await res.arrayBuffer());
    return {
      audio,
      mimeType: res.headers.get("content-type") ?? mimeTypeOfFormat(format),
      sampleRate,
      provider: this.id,
      model,
      voice: chosenVoice,
    };
  }

  async *synthesizeStream(text: string, voice: string, options?: TtsOptions): AsyncIterable<Uint8Array> {
    const { res } = await this.requestSpeech(text, voice, options);
    yield* streamResponseBody(res);
  }

  getStreamWsConfig(voice: string, options?: TtsOptions): StreamWsConfig {
    const auraModel = voice || options?.voice || options?.model || this.defaultModel;
    const sampleRate = options?.sampleRate ?? 24_000;
    const query = new URLSearchParams({
      model: auraModel,
      encoding: "linear16",
      sample_rate: String(sampleRate),
    });
    return {
      url: `wss://api.deepgram.com/v1/speak?${query}`,
      headers: { authorization: `Token ${this.apiKey}` },
    };
  }
}

export function createTtsProvider(config: TtsProviderConfig, opts: TtsProviderFactoryOptions = {}): TtsProvider {
  if ((config.provider as string) === "groq") {
    throw new Error(
      "Groq does not support Text-to-Speech (TTS). " +
        "Supported TTS providers: local, assemblyai, elevenlabs, openai, deepgram, openrouter.",
    );
  }
  const baseUrl = config.baseUrl ?? config.localUrl;
  switch (config.provider) {
    case "local":
      return new LocalTtsProvider({ apiKey: config.apiKey, baseUrl, model: config.model, voice: config.voice }, opts);
    case "assemblyai":
      return new AssemblyAiTtsProvider(
        {
          apiKey: config.apiKey ?? "",
          baseUrl,
          model: config.model,
          voice: config.voice,
          // It never detects the language, and takes "pt", not "pt-BR".
          language: config.language?.split("-")[0],
        },
        opts,
      );
    case "openrouter":
      return new OpenRouterTtsProvider(
        { apiKey: config.apiKey ?? "", baseUrl, model: config.model, voice: config.voice },
        opts,
      );
    case "elevenlabs":
      return new ElevenLabsTtsProvider(
        { apiKey: config.apiKey ?? "", baseUrl, model: config.model, voice: config.voice },
        opts,
      );
    case "openai":
      return new OpenAiTtsProvider(
        { apiKey: config.apiKey ?? "", baseUrl, model: config.model, voice: config.voice },
        opts,
      );
    case "deepgram":
      return new DeepgramTtsProvider(
        { apiKey: config.apiKey ?? "", baseUrl, model: config.model, voice: config.voice },
        opts,
      );
    default: {
      const exhaustive: never = config.provider;
      throw new Error(`Unsupported TTS provider: ${String(exhaustive)}`);
    }
  }
}
