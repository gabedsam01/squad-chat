import {
  type AudioInput,
  ProviderHttpError,
  type StreamWsConfig,
  type SttOptions,
  type SttProvider,
  type SttProviderId,
  type SttResult,
  type SttStreamSession,
  type SttStreamTranscriptEvent,
  type VoiceFetch,
} from "../types";
import { audioFileOf, mergeSignals, normalizeBaseUrl, normalizeIso6391Language, throwIfNotOk } from "./http";

export { ProviderHttpError };

export interface SttProviderConfig {
  provider: SttProviderId;
  apiKey?: string;
  baseUrl?: string;
  localUrl?: string;
  model?: string;
  language?: string;
}

export interface SttProviderFactoryOptions {
  fetch?: VoiceFetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function openWsStreamSession(
  provider: SttProviderId,
  wsConfig: StreamWsConfig,
  options?: SttOptions,
): Promise<SttStreamSession> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      wsConfig.url,
      wsConfig.headers ? ({ headers: wsConfig.headers } as unknown as string[]) : undefined,
    );
    const listeners = new Set<(event: SttStreamTranscriptEvent) => void>();
    const finals: string[] = [];
    let latestPartial = "";
    let closed = false;
    let opened = false;

    const cleanup = () => {
      if (!closed) {
        closed = true;
        try {
          ws.close();
        } catch {
          // ignore close errors
        }
      }
    };

    options?.signal?.addEventListener("abort", cleanup, { once: true });

    ws.onopen = () => {
      opened = true;
      if (wsConfig.initMessage) {
        ws.send(JSON.stringify(wsConfig.initMessage));
      }
      resolve({
        sendAudio(chunk) {
          if (!closed && ws.readyState === WebSocket.OPEN) {
            ws.send(chunk);
          }
        },
        finish() {
          if (!closed) {
            try {
              ws.send(JSON.stringify({ type: "CloseStream" }));
            } catch {
              // ignore send error on closing socket
            }
            cleanup();
          }
          return Promise.resolve({
            text: [...finals, latestPartial].filter(Boolean).join(" ").trim(),
            provider,
            model: options?.model,
            language: options?.language,
          });
        },
        close() {
          cleanup();
        },
        onTranscript(cb) {
          listeners.add(cb);
        },
      });
    };

    ws.onmessage = (msg) => {
      if (typeof msg.data !== "string") return;
      try {
        const parsed = JSON.parse(msg.data) as {
          text?: string;
          transcript?: string;
          is_final?: boolean;
          channel?: { alternatives?: { transcript?: string }[] };
        };
        const text = parsed.text ?? parsed.transcript ?? parsed.channel?.alternatives?.[0]?.transcript ?? "";
        if (!text) return;
        const isFinal = parsed.is_final ?? true;
        if (isFinal) {
          finals.push(text);
          latestPartial = "";
        } else {
          latestPartial = text;
        }
        const event: SttStreamTranscriptEvent = {
          text,
          isFinal,
          language: options?.language,
          timestampMs: Date.now(),
        };
        for (const cb of listeners) cb(event);
      } catch {
        // ignore non-JSON messages
      }
    };

    ws.onerror = (err) => {
      if (!opened) reject(new Error(`${provider} WebSocket error: ${String(err)}`));
    };

    ws.onclose = () => {
      closed = true;
    };
  });
}

abstract class OpenAiCompatibleSttProvider implements SttProvider {
  abstract readonly id: SttProviderId;
  readonly supportsStreaming: boolean = false;
  protected readonly fetchFn: VoiceFetch;
  protected readonly baseUrl: string;
  protected readonly apiKey?: string;
  protected readonly defaultModel: string;
  protected readonly defaultLanguage?: string;
  protected readonly timeoutMs?: number;

  constructor(opts: {
    baseUrl: string;
    apiKey?: string;
    model: string;
    language?: string;
    fetch?: VoiceFetch;
    timeoutMs?: number;
  }) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.apiKey = opts.apiKey;
    this.defaultModel = opts.model;
    this.defaultLanguage = opts.language;
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs;
  }

  async transcribe(audio: AudioInput, options?: SttOptions): Promise<SttResult> {
    const model = options?.model ?? this.defaultModel;
    const language = normalizeIso6391Language(options?.language ?? audio.language ?? this.defaultLanguage);
    const form = new FormData();
    form.set("file", audioFileOf(audio));
    form.set("model", model);
    form.set("response_format", "json");
    if (language) form.set("language", language);

    const headers: Record<string, string> = {};
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const res = await this.fetchFn(`${this.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers,
      body: form,
      signal: mergeSignals(options?.signal, this.timeoutMs),
    });
    await throwIfNotOk(res, this.id);
    const body = (await res.json()) as { text?: string; language?: string; duration?: number };
    return {
      text: body.text ?? "",
      provider: this.id,
      model,
      language: body.language ?? language,
      ...(typeof body.duration === "number" ? { durationMs: Math.round(body.duration * 1000) } : {}),
    };
  }
}

export class LocalSttProvider extends OpenAiCompatibleSttProvider {
  readonly id = "local" as const;

  constructor(
    config: { apiKey?: string; baseUrl?: string; model?: string; language?: string } = {},
    opts: SttProviderFactoryOptions = {},
  ) {
    super({
      baseUrl: config.baseUrl ?? "http://localhost:8000/v1",
      apiKey: config.apiKey,
      model: config.model ?? "faster-whisper-tiny",
      language: config.language ?? "pt",
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs,
    });
  }
}

export class OpenRouterSttProvider extends OpenAiCompatibleSttProvider {
  readonly id = "openrouter" as const;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; language?: string },
    opts: SttProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("OpenRouter STT provider requires apiKey");
    super({
      baseUrl: config.baseUrl ?? "https://openrouter.ai/api/v1",
      apiKey: config.apiKey,
      model: config.model ?? "openai/whisper-large-v3-turbo",
      language: config.language,
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs,
    });
  }
}

export class GroqSttProvider extends OpenAiCompatibleSttProvider {
  readonly id = "groq" as const;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; language?: string },
    opts: SttProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("Groq STT provider requires apiKey");
    super({
      baseUrl: config.baseUrl ?? "https://api.groq.com/openai/v1",
      apiKey: config.apiKey,
      model: config.model ?? "whisper-large-v3-turbo",
      language: config.language,
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs,
    });
  }
}

export class OpenAiSttProvider extends OpenAiCompatibleSttProvider {
  readonly id = "openai" as const;
  override readonly supportsStreaming = true;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; language?: string },
    opts: SttProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("OpenAI STT provider requires apiKey");
    super({
      baseUrl: config.baseUrl ?? "https://api.openai.com/v1",
      apiKey: config.apiKey,
      model: config.model ?? "gpt-4o-transcribe",
      language: config.language,
      fetch: opts.fetch,
      timeoutMs: opts.timeoutMs,
    });
  }

  getStreamWsConfig(options?: SttOptions): StreamWsConfig {
    const model = options?.model ?? this.defaultModel;
    const language = normalizeIso6391Language(options?.language ?? this.defaultLanguage);
    return {
      url: "wss://api.openai.com/v1/realtime?intent=transcription",
      headers: {
        authorization: `Bearer ${this.apiKey ?? ""}`,
        "openai-beta": "realtime=v1",
      },
      initMessage: {
        type: "transcription_session.update",
        input_audio_transcription: {
          model,
          ...(language ? { language } : {}),
        },
      },
    };
  }

  createStreamSession(options?: SttOptions): Promise<SttStreamSession> {
    return openWsStreamSession(this.id, this.getStreamWsConfig(options), options);
  }
}

export class DeepgramSttProvider implements SttProvider {
  readonly id = "deepgram" as const;
  readonly supportsStreaming = true;
  private readonly fetchFn: VoiceFetch;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly defaultLanguage?: string;
  private readonly timeoutMs?: number;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; language?: string },
    opts: SttProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("Deepgram STT provider requires apiKey");
    this.apiKey = config.apiKey;
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? "https://api.deepgram.com/v1");
    this.defaultModel = config.model ?? "nova-3";
    this.defaultLanguage = config.language;
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs;
  }

  async transcribe(audio: AudioInput, options?: SttOptions): Promise<SttResult> {
    const model = options?.model ?? this.defaultModel;
    const language = options?.language ?? audio.language ?? this.defaultLanguage;
    const query = new URLSearchParams({ model, smart_format: "true" });
    if (language) query.set("language", language);
    else query.set("detect_language", "true");

    const res = await this.fetchFn(`${this.baseUrl}/listen?${query}`, {
      method: "POST",
      headers: {
        authorization: `Token ${this.apiKey}`,
        "content-type": audio.mimeType ?? "audio/wav",
      },
      body: audio.data as Uint8Array<ArrayBuffer>,
      signal: mergeSignals(options?.signal, this.timeoutMs),
    });
    await throwIfNotOk(res, this.id);
    const body = (await res.json()) as {
      results?: { channels?: { detected_language?: string; alternatives?: { transcript?: string }[] }[] };
    };
    const channel = body.results?.channels?.[0];
    return {
      text: channel?.alternatives?.[0]?.transcript ?? "",
      provider: this.id,
      model,
      language: channel?.detected_language ?? language,
    };
  }

  getStreamWsConfig(options?: SttOptions): StreamWsConfig {
    const model = options?.model ?? this.defaultModel;
    const language = options?.language ?? this.defaultLanguage;
    const query = new URLSearchParams({
      model,
      smart_format: "true",
      interim_results: "true",
      encoding: "linear16",
      sample_rate: "16000",
    });
    if (language) query.set("language", language);
    return {
      url: `wss://api.deepgram.com/v1/listen?${query}`,
      headers: { authorization: `Token ${this.apiKey}` },
    };
  }

  createStreamSession(options?: SttOptions): Promise<SttStreamSession> {
    return openWsStreamSession(this.id, this.getStreamWsConfig(options), options);
  }
}

export class AssemblyAiSttProvider implements SttProvider {
  readonly id = "assemblyai" as const;
  readonly supportsStreaming = true;
  private readonly fetchFn: VoiceFetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultModel?: string;
  private readonly defaultLanguage?: string;
  private readonly timeoutMs?: number;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; language?: string },
    opts: SttProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("AssemblyAI STT provider requires apiKey");
    this.apiKey = config.apiKey;
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? "https://api.assemblyai.com/v2");
    this.defaultModel = config.model;
    this.defaultLanguage = config.language;
    this.fetchFn = opts.fetch ?? fetch;
    this.sleepFn = opts.sleep ?? defaultSleep;
    this.timeoutMs = opts.timeoutMs;
  }

  async transcribe(audio: AudioInput, options?: SttOptions): Promise<SttResult> {
    const headers = { authorization: this.apiKey };
    const signal = mergeSignals(options?.signal, this.timeoutMs);
    const model = options?.model ?? this.defaultModel;
    const language = normalizeIso6391Language(options?.language ?? audio.language ?? this.defaultLanguage);

    const upload = await this.fetchFn(`${this.baseUrl}/upload`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/octet-stream" },
      body: audio.data as Uint8Array<ArrayBuffer>,
      signal,
    });
    await throwIfNotOk(upload, this.id);
    const { upload_url: audioUrl } = (await upload.json()) as { upload_url: string };

    const created = await this.fetchFn(`${this.baseUrl}/transcript`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        audio_url: audioUrl,
        ...(model ? { speech_models: [model] } : {}),
        ...(language ? { language_code: language } : { language_detection: true }),
      }),
      signal,
    });
    await throwIfNotOk(created, this.id);
    const { id } = (await created.json()) as { id: string };

    const deadline = Date.now() + (this.timeoutMs ?? 120_000);
    for (;;) {
      const res = await this.fetchFn(`${this.baseUrl}/transcript/${id}`, { headers, signal });
      await throwIfNotOk(res, this.id);
      const job = (await res.json()) as {
        status: string;
        text?: string | null;
        error?: string;
        language_code?: string;
      };
      if (job.status === "completed") {
        return {
          text: job.text ?? "",
          provider: this.id,
          model: model ?? "universal-streaming",
          language: job.language_code ?? language,
        };
      }
      if (job.status === "error") {
        if (/no spoken audio/i.test(job.error ?? "")) {
          return { text: "", provider: this.id, model: model ?? "universal-streaming", language };
        }
        throw new ProviderHttpError(422, `AssemblyAI failed: ${job.error ?? "unknown error"}`, this.id);
      }
      if (Date.now() > deadline) {
        throw new ProviderHttpError(504, "AssemblyAI transcription timed out", this.id);
      }
      await this.sleepFn(200);
    }
  }

  getStreamWsConfig(options?: SttOptions): StreamWsConfig {
    const model = options?.model ?? this.defaultModel ?? "universal-streaming";
    const query = new URLSearchParams({ sample_rate: "16000", speech_model: model });
    return {
      url: `wss://streaming.assemblyai.com/v3/ws?${query}`,
      headers: { authorization: this.apiKey },
    };
  }

  createStreamSession(options?: SttOptions): Promise<SttStreamSession> {
    return openWsStreamSession(this.id, this.getStreamWsConfig(options), options);
  }
}

export class ElevenLabsSttProvider implements SttProvider {
  readonly id = "elevenlabs" as const;
  readonly supportsStreaming = true;
  private readonly fetchFn: VoiceFetch;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly defaultLanguage?: string;
  private readonly timeoutMs?: number;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; language?: string },
    opts: SttProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("ElevenLabs STT provider requires apiKey");
    this.apiKey = config.apiKey;
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? "https://api.elevenlabs.io/v1");
    this.defaultModel = config.model ?? "scribe_v2";
    this.defaultLanguage = config.language;
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs;
  }

  async transcribe(audio: AudioInput, options?: SttOptions): Promise<SttResult> {
    const model = options?.model ?? this.defaultModel;
    const language = normalizeIso6391Language(options?.language ?? audio.language ?? this.defaultLanguage);
    const form = new FormData();
    form.set("model_id", model);
    form.set("file", audioFileOf(audio));
    if (language) form.set("language_code", language);

    const res = await this.fetchFn(`${this.baseUrl}/speech-to-text`, {
      method: "POST",
      headers: { "xi-api-key": this.apiKey },
      body: form,
      signal: mergeSignals(options?.signal, this.timeoutMs),
    });
    await throwIfNotOk(res, this.id);
    const body = (await res.json()) as { text?: string; language_code?: string };
    return {
      text: body.text ?? "",
      provider: this.id,
      model,
      language: body.language_code ?? language,
    };
  }

  getStreamWsConfig(options?: SttOptions): StreamWsConfig {
    const model = options?.model ?? this.defaultModel;
    const language = normalizeIso6391Language(options?.language ?? this.defaultLanguage);
    const query = new URLSearchParams({ model_id: model });
    if (language) query.set("language_code", language);
    return {
      url: `wss://api.elevenlabs.io/v1/speech-to-text/realtime?${query}`,
      headers: { "xi-api-key": this.apiKey },
    };
  }

  createStreamSession(options?: SttOptions): Promise<SttStreamSession> {
    return openWsStreamSession(this.id, this.getStreamWsConfig(options), options);
  }
}

export class SonioxSttProvider implements SttProvider {
  readonly id = "soniox" as const;
  readonly supportsStreaming = true;
  private readonly fetchFn: VoiceFetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly defaultLanguage?: string;
  private readonly timeoutMs?: number;

  constructor(
    config: { apiKey: string; baseUrl?: string; model?: string; language?: string },
    opts: SttProviderFactoryOptions = {},
  ) {
    if (!config.apiKey) throw new Error("Soniox STT provider requires apiKey");
    this.apiKey = config.apiKey;
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? "https://api.soniox.com/v1");
    this.defaultModel = config.model ?? "stt-rt-preview";
    this.defaultLanguage = config.language;
    this.fetchFn = opts.fetch ?? fetch;
    this.sleepFn = opts.sleep ?? defaultSleep;
    this.timeoutMs = opts.timeoutMs;
  }

  async transcribe(audio: AudioInput, options?: SttOptions): Promise<SttResult> {
    const headers = { authorization: `Bearer ${this.apiKey}` };
    const signal = mergeSignals(options?.signal, this.timeoutMs);
    const model = options?.model ?? this.defaultModel;
    const language = normalizeIso6391Language(options?.language ?? audio.language ?? this.defaultLanguage);

    const form = new FormData();
    form.set("file", audioFileOf(audio));
    const upload = await this.fetchFn(`${this.baseUrl}/files`, { method: "POST", headers, body: form, signal });
    await throwIfNotOk(upload, this.id);
    const { id: fileId } = (await upload.json()) as { id: string };

    try {
      const created = await this.fetchFn(`${this.baseUrl}/transcriptions`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          model,
          file_id: fileId,
          ...(language ? { language_hints: [language] } : {}),
        }),
        signal,
      });
      await throwIfNotOk(created, this.id);
      const { id } = (await created.json()) as { id: string };

      try {
        const deadline = Date.now() + (this.timeoutMs ?? 120_000);
        for (;;) {
          const res = await this.fetchFn(`${this.baseUrl}/transcriptions/${id}`, { headers, signal });
          await throwIfNotOk(res, this.id);
          const job = (await res.json()) as { status: string; error_message?: string | null };
          if (job.status === "error") {
            throw new ProviderHttpError(422, `Soniox failed: ${job.error_message ?? "unknown error"}`, this.id);
          }
          if (job.status === "completed") {
            const transcript = await this.fetchFn(`${this.baseUrl}/transcriptions/${id}/transcript`, {
              headers,
              signal,
            });
            await throwIfNotOk(transcript, this.id);
            const body = (await transcript.json()) as { text?: string };
            return { text: body.text ?? "", provider: this.id, model, language };
          }
          if (Date.now() > deadline) {
            throw new ProviderHttpError(504, "Soniox transcription timed out", this.id);
          }
          await this.sleepFn(200);
        }
      } finally {
        await this.fetchFn(`${this.baseUrl}/transcriptions/${id}`, { method: "DELETE", headers }).catch(
          () => undefined,
        );
      }
    } finally {
      await this.fetchFn(`${this.baseUrl}/files/${fileId}`, { method: "DELETE", headers }).catch(() => undefined);
    }
  }

  getStreamWsConfig(options?: SttOptions): StreamWsConfig {
    const model = options?.model ?? this.defaultModel;
    const language = normalizeIso6391Language(options?.language ?? this.defaultLanguage);
    return {
      url: "wss://stt-rt.soniox.com/transcribe-websocket",
      initMessage: {
        api_key: this.apiKey,
        model,
        audio_format: "pcm_s16le",
        sample_rate: 16000,
        num_channels: 1,
        ...(language ? { language_hints: [language] } : {}),
      },
    };
  }

  createStreamSession(options?: SttOptions): Promise<SttStreamSession> {
    return openWsStreamSession(this.id, this.getStreamWsConfig(options), options);
  }
}

export function createSttProvider(config: SttProviderConfig, opts: SttProviderFactoryOptions = {}): SttProvider {
  const baseUrl = config.baseUrl ?? config.localUrl;
  switch (config.provider) {
    case "local":
      return new LocalSttProvider(
        { apiKey: config.apiKey, baseUrl, model: config.model, language: config.language },
        opts,
      );
    case "openrouter":
      return new OpenRouterSttProvider(
        { apiKey: config.apiKey ?? "", baseUrl, model: config.model, language: config.language },
        opts,
      );
    case "groq":
      return new GroqSttProvider(
        { apiKey: config.apiKey ?? "", baseUrl, model: config.model, language: config.language },
        opts,
      );
    case "openai":
      return new OpenAiSttProvider(
        { apiKey: config.apiKey ?? "", baseUrl, model: config.model, language: config.language },
        opts,
      );
    case "deepgram":
      return new DeepgramSttProvider(
        { apiKey: config.apiKey ?? "", baseUrl, model: config.model, language: config.language },
        opts,
      );
    case "assemblyai":
      return new AssemblyAiSttProvider(
        { apiKey: config.apiKey ?? "", baseUrl, model: config.model, language: config.language },
        opts,
      );
    case "elevenlabs":
      return new ElevenLabsSttProvider(
        { apiKey: config.apiKey ?? "", baseUrl, model: config.model, language: config.language },
        opts,
      );
    case "soniox":
      return new SonioxSttProvider(
        { apiKey: config.apiKey ?? "", baseUrl, model: config.model, language: config.language },
        opts,
      );
    default: {
      const exhaustive: never = config.provider;
      throw new Error(`Unsupported STT provider: ${String(exhaustive)}`);
    }
  }
}
