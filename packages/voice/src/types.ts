export const STT_PROVIDERS = [
  "local",
  "assemblyai",
  "elevenlabs",
  "soniox",
  "deepgram",
  "openai",
  "groq",
  "openrouter",
] as const;

export type SttProviderId = (typeof STT_PROVIDERS)[number];

export const TTS_PROVIDERS = ["local", "assemblyai", "elevenlabs", "openai", "deepgram", "openrouter"] as const;

export type TtsProviderId = (typeof TTS_PROVIDERS)[number];

export type VoiceFetch = typeof fetch;

export interface ProviderCredentials {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

export interface AudioInput {
  data: Uint8Array;
  mimeType?: string;
  sampleRate?: number;
  language?: string;
  filename?: string;
}

export interface SttOptions {
  model?: string;
  language?: string;
  signal?: AbortSignal;
}

export interface SttResult {
  text: string;
  provider: SttProviderId;
  model?: string;
  language?: string;
  durationMs?: number;
  usedFallback?: boolean;
  fallbackReason?: string;
}

export interface SttStreamTranscriptEvent {
  text: string;
  isFinal: boolean;
  language?: string;
  timestampMs?: number;
}

export interface SttStreamSession {
  sendAudio(chunk: Uint8Array): void | Promise<void>;
  finish(): Promise<SttResult>;
  close(): void | Promise<void>;
  onTranscript?(cb: (event: SttStreamTranscriptEvent) => void): void;
}

export interface StreamWsConfig {
  url: string;
  headers?: Record<string, string>;
  initMessage?: Record<string, unknown>;
}

export interface SttProvider {
  readonly id: SttProviderId;
  readonly supportsStreaming: boolean;
  transcribe(audio: AudioInput, options?: SttOptions): Promise<SttResult>;
  createStreamSession?(options?: SttOptions): Promise<SttStreamSession>;
  getStreamWsConfig?(options?: SttOptions): StreamWsConfig;
}

export interface TtsOptions {
  model?: string;
  voice?: string;
  language?: string;
  sampleRate?: number;
  format?: "mp3" | "pcm" | "wav" | "opus";
  wordTimestamps?: boolean;
  signal?: AbortSignal;
}

export interface TtsResult {
  audio: Uint8Array;
  mimeType: string;
  sampleRate: number;
  provider: TtsProviderId;
  model?: string;
  voice?: string;
  usedFallback?: boolean;
  fallbackReason?: string;
}

export interface TtsProvider {
  readonly id: TtsProviderId;
  readonly supportsStreaming: boolean;
  synthesize(text: string, voice: string, options?: TtsOptions): Promise<TtsResult>;
  synthesizeStream?(text: string, voice: string, options?: TtsOptions): AsyncIterable<Uint8Array>;
  getStreamWsConfig?(voice: string, options?: TtsOptions): StreamWsConfig;
}

export interface VoiceOption {
  id: string;
  label?: string;
  language?: string;
  gender?: string;
}

export interface VoiceModelInfo {
  id: string;
  label?: string;
  supportsStreaming?: boolean;
  languages?: string[];
  voices?: VoiceOption[];
}

export interface VoiceCatalogResult {
  models: VoiceModelInfo[];
  voices: VoiceOption[];
  live: boolean;
}

export interface RoomParticipant {
  identity: string;
  name?: string;
  agentId?: string;
  isAgent: boolean;
}

export interface TranscriptEntry {
  speakerId: string;
  speakerName: string;
  isAgent: boolean;
  text: string;
  timestampMs: number;
}

export interface AudioFrame {
  participantIdentity: string;
  data: Uint8Array;
  sampleRate: number;
  channels?: number;
  mimeType?: string;
  isFinal?: boolean;
  language?: string;
}

export type AudioFrameHandler = (frame: AudioFrame) => void | Promise<void>;
export type ParticipantHandler = (participant: RoomParticipant) => void;

export interface RoomTransport {
  readonly roomName: string;
  readonly localIdentity: string;
  join(participant: RoomParticipant): Promise<void>;
  leave(): Promise<void>;
  publishAudio(
    audio: Uint8Array,
    options?: { sampleRate?: number; mimeType?: string; channels?: number },
  ): Promise<void>;
  subscribeAudio(handler: AudioFrameHandler): () => void;
  onAudioFrame?(handler: AudioFrameHandler): () => void;
  participants(): RoomParticipant[] | Promise<RoomParticipant[]>;
  onParticipantJoined?(handler: ParticipantHandler): () => void;
  onParticipantLeft?(handler: ParticipantHandler): () => void;
}

/** HTTP error returned by a voice provider API; never embeds secret credentials. */
export class ProviderHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly provider: string,
  ) {
    super(message);
    this.name = "ProviderHttpError";
  }

  get isRetryable(): boolean {
    return this.status === 402 || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}
