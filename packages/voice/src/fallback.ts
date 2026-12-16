import {
  type AudioInput,
  ProviderHttpError,
  type SttOptions,
  type SttProvider,
  type SttResult,
  type SttStreamSession,
  type TtsOptions,
  type TtsProvider,
  type TtsResult,
} from "./types";

export interface FallbackHookOptions {
  onFallback?: (reason: string, error: unknown) => void;
}

function formatFallbackReason(error: unknown): string {
  if (error instanceof ProviderHttpError) {
    return `${error.provider} HTTP ${error.status}: ${error.message}`;
  }
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

function combineFallbackFailure(primaryError: unknown, primaryReason: string, fallbackError: unknown): Error {
  const fallbackReason = formatFallbackReason(fallbackError);
  if (primaryError instanceof ProviderHttpError) {
    return new ProviderHttpError(
      primaryError.status,
      `${primaryError.message} (local fallback also failed: ${fallbackReason})`,
      primaryError.provider,
    );
  }
  return new Error(`${primaryReason} (local fallback also failed: ${fallbackReason})`, { cause: primaryError });
}

/** The primary's model and voice mean nothing to the local server: it speaks with its own. */
const localOptions = (options?: TtsOptions): TtsOptions | undefined =>
  options && { ...options, model: undefined, voice: undefined };

function shouldFallback(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (error instanceof ProviderHttpError) return true;
  if (error instanceof Error) return true;
  return true;
}

/**
 * Wraps a primary STT provider with automatic fallback to a local STT provider on HTTP 429/5xx,
 * cloud provider errors, timeouts, or network errors.
 */
export class FallbackSttProvider implements SttProvider {
  readonly id: SttProvider["id"];
  readonly supportsStreaming: boolean;

  constructor(
    private readonly primary: SttProvider,
    private readonly fallback: SttProvider,
    private readonly hookOptions: FallbackHookOptions = {},
  ) {
    this.id = primary.id;
    this.supportsStreaming = primary.supportsStreaming;
  }

  async transcribe(audio: AudioInput, options?: SttOptions): Promise<SttResult> {
    try {
      return await this.primary.transcribe(audio, options);
    } catch (error) {
      if (!shouldFallback(error, options?.signal)) throw error;
      const reason = formatFallbackReason(error);
      this.hookOptions.onFallback?.(reason, error);
      try {
        const fallbackResult = await this.fallback.transcribe(audio, options);
        return {
          ...fallbackResult,
          usedFallback: true,
          fallbackReason: reason,
        };
      } catch (fallbackError) {
        throw combineFallbackFailure(error, reason, fallbackError);
      }
    }
  }

  async createStreamSession(options?: SttOptions): Promise<SttStreamSession> {
    if (this.primary.createStreamSession) {
      try {
        return await this.primary.createStreamSession(options);
      } catch (error) {
        if (!shouldFallback(error, options?.signal) || !this.fallback.createStreamSession) throw error;
        this.hookOptions.onFallback?.(formatFallbackReason(error), error);
        return await this.fallback.createStreamSession(options);
      }
    }
    if (this.fallback.createStreamSession) {
      return this.fallback.createStreamSession(options);
    }
    throw new Error(`Provider ${this.primary.id} does not support streaming STT sessions`);
  }
}

/**
 * Wraps a primary TTS provider with automatic fallback to a local TTS provider on HTTP 429/5xx,
 * cloud provider errors, timeouts, or network errors.
 */
export class FallbackTtsProvider implements TtsProvider {
  readonly id: TtsProvider["id"];
  readonly supportsStreaming: boolean;

  constructor(
    private readonly primary: TtsProvider,
    private readonly fallback: TtsProvider,
    private readonly hookOptions: FallbackHookOptions = {},
  ) {
    this.id = primary.id;
    this.supportsStreaming = primary.supportsStreaming || fallback.supportsStreaming;
  }

  async synthesize(text: string, voice: string, options?: TtsOptions): Promise<TtsResult> {
    try {
      return await this.primary.synthesize(text, voice, options);
    } catch (error) {
      if (!shouldFallback(error, options?.signal)) throw error;
      const reason = formatFallbackReason(error);
      this.hookOptions.onFallback?.(reason, error);
      try {
        const fallbackResult = await this.fallback.synthesize(text, "", localOptions(options));
        return {
          ...fallbackResult,
          usedFallback: true,
          fallbackReason: reason,
        };
      } catch (fallbackError) {
        throw combineFallbackFailure(error, reason, fallbackError);
      }
    }
  }

  async *synthesizeStream(text: string, voice: string, options?: TtsOptions): AsyncIterable<Uint8Array> {
    let yieldedAny = false;
    try {
      if (this.primary.synthesizeStream) {
        for await (const chunk of this.primary.synthesizeStream(text, voice, options)) {
          yieldedAny = true;
          yield chunk;
        }
        return;
      }
      const result = await this.primary.synthesize(text, voice, options);
      yieldedAny = true;
      yield result.audio;
    } catch (error) {
      if (yieldedAny || !shouldFallback(error, options?.signal)) throw error;
      const reason = formatFallbackReason(error);
      this.hookOptions.onFallback?.(reason, error);
      try {
        if (this.fallback.synthesizeStream) {
          yield* this.fallback.synthesizeStream(text, "", localOptions(options));
          return;
        }
        const result = await this.fallback.synthesize(text, "", localOptions(options));
        yield result.audio;
      } catch (fallbackError) {
        throw combineFallbackFailure(error, reason, fallbackError);
      }
    }
  }
}
