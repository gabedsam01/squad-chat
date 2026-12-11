import type {
  AudioFrame,
  RoomParticipant,
  RoomTransport,
  SttProvider,
  TranscriptEntry,
  TtsOptions,
  TtsProvider,
  TtsResult,
} from "./types";

export interface AgentVoiceWorkerContext {
  agentId: string;
  identity: string;
  roomName: string;
  transcript: readonly TranscriptEntry[];
  say: (text: string, options?: TtsOptions) => Promise<TtsResult>;
}

export type UserUtteranceHandler =
  | ((transcript: TranscriptEntry, ctx: AgentVoiceWorkerContext) => string | undefined | Promise<string | undefined>)
  | ((transcript: TranscriptEntry, ctx: AgentVoiceWorkerContext) => void | Promise<void>);

export interface AgentVoiceWorkerOptions {
  agentId: string;
  agentName?: string;
  transport: RoomTransport;
  stt: SttProvider;
  tts: TtsProvider;
  voice?: string;
  language?: string;
  onUserUtterance: UserUtteranceHandler;
  onTranscript?: (entry: TranscriptEntry) => void;
  onError?: (error: unknown) => void;
  acquireFloor?: () => Promise<() => void>;
  getTranscript?: () => readonly TranscriptEntry[];
  streamTts?: boolean;
  now?: () => number;
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1 && chunks[0]) return chunks[0];
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Joins a voice room as an AI agent participant (`agent:<agentId>`), transcribes finalized user speech,
 * invokes `onUserUtterance`, and synthesizes/streams TTS replies back into the room transport.
 */
export class AgentVoiceWorker {
  readonly agentId: string;
  readonly identity: string;
  readonly name: string;
  readonly voice: string;

  private readonly transport: RoomTransport;
  private readonly stt: SttProvider;
  private readonly tts: TtsProvider;
  private readonly language?: string;
  private readonly onUserUtterance: UserUtteranceHandler;
  private readonly onTranscriptListeners = new Set<(entry: TranscriptEntry) => void>();
  private readonly onError?: (error: unknown) => void;
  private readonly acquireFloor?: () => Promise<() => void>;
  private readonly externalTranscript?: () => readonly TranscriptEntry[];
  private readonly streamTts: boolean;
  private readonly now: () => number;

  private readonly partialBuffers = new Map<string, Uint8Array[]>();
  private readonly localTranscript: TranscriptEntry[] = [];
  private unsubscribeAudio: (() => void) | null = null;
  private started = false;
  private frameQueue: Promise<void> = Promise.resolve();
  private speechQueue: Promise<void> = Promise.resolve();

  constructor(options: AgentVoiceWorkerOptions) {
    this.agentId = options.agentId;
    this.identity = `agent:${options.agentId}`;
    this.name = options.agentName ?? options.agentId;
    this.voice = options.voice ?? "default";
    this.transport = options.transport;
    this.stt = options.stt;
    this.tts = options.tts;
    this.language = options.language;
    this.onUserUtterance = options.onUserUtterance;
    if (options.onTranscript) this.onTranscriptListeners.add(options.onTranscript);
    this.onError = options.onError;
    this.acquireFloor = options.acquireFloor;
    this.externalTranscript = options.getTranscript;
    this.streamTts = options.streamTts ?? true;
    this.now = options.now ?? Date.now;
  }

  onTranscript(handler: (entry: TranscriptEntry) => void): () => void {
    this.onTranscriptListeners.add(handler);
    return () => {
      this.onTranscriptListeners.delete(handler);
    };
  }

  getTranscript(): readonly TranscriptEntry[] {
    return this.externalTranscript ? this.externalTranscript() : this.localTranscript;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.transport.join({
      identity: this.identity,
      name: this.name,
      agentId: this.agentId,
      isAgent: true,
    });
    const subscribe = this.transport.onAudioFrame
      ? this.transport.onAudioFrame.bind(this.transport)
      : this.transport.subscribeAudio.bind(this.transport);
    this.unsubscribeAudio = subscribe((frame) => {
      const next = this.frameQueue.then(() => this.handleAudioFrame(frame));
      this.frameQueue = next.catch((error) => {
        this.onError?.(error);
      });
      return next.catch((error) => {
        this.onError?.(error);
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.unsubscribeAudio?.();
    this.unsubscribeAudio = null;
    this.partialBuffers.clear();
    await this.frameQueue.catch(() => undefined);
    await this.speechQueue.catch(() => undefined);
    await this.transport.leave();
  }

  async speak(text: string, options?: TtsOptions): Promise<TtsResult> {
    const trimmed = text.trim();
    if (!trimmed) {
      return {
        audio: new Uint8Array(0),
        mimeType: "audio/pcm",
        sampleRate: options?.sampleRate ?? 24_000,
        provider: this.tts.id,
        voice: options?.voice ?? this.voice,
      };
    }

    const run = async (): Promise<TtsResult> => {
      const release = this.acquireFloor ? await this.acquireFloor() : undefined;
      try {
        const ttsOpts: TtsOptions = {
          ...(this.language ? { language: this.language } : {}),
          ...options,
          voice: options?.voice ?? this.voice,
        };
        const voice = ttsOpts.voice ?? this.voice;
        const sampleRate = ttsOpts.sampleRate ?? 24_000;
        const format = ttsOpts.format ?? "pcm";
        const mimeType =
          format === "mp3"
            ? "audio/mpeg"
            : format === "wav"
              ? "audio/wav"
              : format === "opus"
                ? "audio/opus"
                : "audio/pcm";

        let result: TtsResult;
        if (this.streamTts && this.tts.synthesizeStream) {
          const chunks: Uint8Array[] = [];
          for await (const chunk of this.tts.synthesizeStream(trimmed, voice, ttsOpts)) {
            if (chunk.byteLength === 0) continue;
            chunks.push(chunk);
            await this.transport.publishAudio(chunk, { sampleRate, mimeType, channels: 1 });
          }
          result = {
            audio: concatChunks(chunks),
            mimeType,
            sampleRate,
            provider: this.tts.id,
            model: ttsOpts.model,
            voice,
          };
        } else {
          result = await this.tts.synthesize(trimmed, voice, ttsOpts);
          if (result.audio.byteLength > 0) {
            await this.transport.publishAudio(result.audio, {
              sampleRate: result.sampleRate,
              mimeType: result.mimeType,
              channels: 1,
            });
          }
        }

        this.emitTranscript({
          speakerId: this.identity,
          speakerName: this.name,
          isAgent: true,
          text: trimmed,
          timestampMs: this.now(),
        });
        return result;
      } finally {
        release?.();
      }
    };

    const task = this.speechQueue.then(run);
    this.speechQueue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private emitTranscript(entry: TranscriptEntry): void {
    this.localTranscript.push(entry);
    for (const listener of this.onTranscriptListeners) {
      listener(entry);
    }
  }

  private async isAgentParticipant(identity: string): Promise<boolean> {
    if (identity === this.identity || identity.startsWith("agent:")) return true;
    const list = await this.transport.participants();
    return list.some((p) => p.identity === identity && p.isAgent);
  }

  private async speakerNameOf(identity: string): Promise<string> {
    const list = await this.transport.participants();
    return list.find((p) => p.identity === identity)?.name ?? identity;
  }

  private async handleAudioFrame(frame: AudioFrame): Promise<void> {
    if (!this.started) return;
    if (await this.isAgentParticipant(frame.participantIdentity)) return;

    if (frame.isFinal === false) {
      const existing = this.partialBuffers.get(frame.participantIdentity) ?? [];
      existing.push(frame.data);
      this.partialBuffers.set(frame.participantIdentity, existing);
      return;
    }

    const buffered = this.partialBuffers.get(frame.participantIdentity);
    this.partialBuffers.delete(frame.participantIdentity);
    const data = buffered ? concatChunks([...buffered, frame.data]) : frame.data;
    if (data.byteLength === 0) return;

    const sttResult = await this.stt.transcribe({
      data,
      mimeType: frame.mimeType,
      sampleRate: frame.sampleRate,
      language: frame.language ?? this.language,
    });
    const text = sttResult.text.trim();
    if (!text) return;

    const entry: TranscriptEntry = {
      speakerId: frame.participantIdentity,
      speakerName: await this.speakerNameOf(frame.participantIdentity),
      isAgent: false,
      text,
      timestampMs: this.now(),
    };
    this.emitTranscript(entry);

    let spokeInCallback = false;
    const ctx: AgentVoiceWorkerContext = {
      agentId: this.agentId,
      identity: this.identity,
      roomName: this.transport.roomName,
      transcript: this.getTranscript(),
      say: (reply, ttsOptions) => {
        spokeInCallback = true;
        return this.speak(reply, ttsOptions);
      },
    };

    const reply = await this.onUserUtterance(entry, ctx);
    if (typeof reply === "string" && reply.trim() && !spokeInCallback) {
      await this.speak(reply);
    }
  }
}

export interface CoordinatorAgentConfig {
  agentId: string;
  agentName?: string;
  transport?: RoomTransport;
  stt?: SttProvider;
  tts?: TtsProvider;
  voice?: string;
  language?: string;
  onUserUtterance: UserUtteranceHandler;
  streamTts?: boolean;
}

export interface VoiceRoomCoordinatorOptions {
  roomName: string;
  createTransport?: (agentId: string) => RoomTransport;
  stt?: SttProvider;
  tts?: TtsProvider;
  onTranscript?: (entry: TranscriptEntry) => void;
  onError?: (error: unknown, agentId?: string) => void;
  now?: () => number;
}

/**
 * Coordinates a multi-agent voice meeting room with dynamic N-agent participation (no fixed agent limit),
 * serialized floor control so agents do not talk over each other, and a shared room transcript log.
 */
export class VoiceRoomCoordinator {
  readonly roomName: string;
  private readonly workers = new Map<string, AgentVoiceWorker>();
  private readonly transcriptLog: TranscriptEntry[] = [];
  private readonly options: VoiceRoomCoordinatorOptions;
  private floorTail: Promise<void> = Promise.resolve();

  constructor(options: VoiceRoomCoordinatorOptions) {
    this.roomName = options.roomName;
    this.options = options;
  }

  private acquireFloor(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waitFor = this.floorTail;
    this.floorTail = this.floorTail.then(() => next);
    return waitFor.then(() => release);
  }

  async addAgent(config: CoordinatorAgentConfig): Promise<AgentVoiceWorker> {
    if (this.workers.has(config.agentId)) {
      throw new Error(`Agent "${config.agentId}" is already in room "${this.roomName}"`);
    }
    const transport = config.transport ?? this.options.createTransport?.(config.agentId);
    if (!transport) {
      throw new Error(`No RoomTransport provided for agent "${config.agentId}"`);
    }
    const stt = config.stt ?? this.options.stt;
    if (!stt) {
      throw new Error(`No SttProvider provided for agent "${config.agentId}"`);
    }
    const tts = config.tts ?? this.options.tts;
    if (!tts) {
      throw new Error(`No TtsProvider provided for agent "${config.agentId}"`);
    }

    const worker = new AgentVoiceWorker({
      agentId: config.agentId,
      agentName: config.agentName,
      transport,
      stt,
      tts,
      voice: config.voice,
      language: config.language,
      onUserUtterance: config.onUserUtterance,
      streamTts: config.streamTts,
      acquireFloor: () => this.acquireFloor(),
      getTranscript: () => this.transcriptLog,
      now: this.options.now,
      onTranscript: (entry) => {
        this.transcriptLog.push(entry);
        this.options.onTranscript?.(entry);
      },
      onError: (error) => {
        this.options.onError?.(error, config.agentId);
      },
    });

    this.workers.set(config.agentId, worker);
    try {
      await worker.start();
    } catch (error) {
      this.workers.delete(config.agentId);
      throw error;
    }
    return worker;
  }

  async removeAgent(agentId: string): Promise<boolean> {
    const worker = this.workers.get(agentId);
    if (!worker) return false;
    this.workers.delete(agentId);
    await worker.stop();
    return true;
  }

  getAgent(agentId: string): AgentVoiceWorker | undefined {
    return this.workers.get(agentId);
  }

  listAgents(): RoomParticipant[] {
    return [...this.workers.values()].map((w) => ({
      identity: w.identity,
      name: w.name,
      agentId: w.agentId,
      isAgent: true,
    }));
  }

  getTranscript(): readonly TranscriptEntry[] {
    return this.transcriptLog;
  }

  async close(): Promise<void> {
    const active = [...this.workers.values()];
    this.workers.clear();
    await Promise.all(active.map((worker) => worker.stop()));
  }
}
