import { type AudioInput, ProviderHttpError, type TtsOptions } from "../types";

const AUDIO_EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/webm": "webm",
  "audio/pcm": "pcm",
};

const FORMAT_MIME_TYPES: Readonly<Record<NonNullable<TtsOptions["format"]>, string>> = {
  mp3: "audio/mpeg",
  pcm: "audio/pcm",
  wav: "audio/wav",
  opus: "audio/opus",
};

export function mimeTypeOfFormat(format: TtsOptions["format"]): string {
  return FORMAT_MIME_TYPES[format ?? "mp3"];
}

export function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Extracts the lowercase 2-3 letter primary ISO-639 subtag from a BCP-47 or locale tag. */
export function normalizeIso6391Language(language?: string): string | undefined {
  const primary = language?.trim().split(/[-_]/)[0]?.toLowerCase();
  return primary && /^[a-z]{2,3}$/.test(primary) ? primary : undefined;
}

export function mergeSignals(signal?: AbortSignal, timeoutMs?: number): AbortSignal | undefined {
  if (signal && timeoutMs !== undefined) {
    return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  }
  if (timeoutMs !== undefined) {
    return AbortSignal.timeout(timeoutMs);
  }
  return signal;
}

export function audioFileOf(input: AudioInput): File {
  const mimeType = input.mimeType ?? "audio/wav";
  const baseMime = mimeType.split(";")[0]?.trim().toLowerCase() || "audio/wav";
  const ext = AUDIO_EXTENSIONS[baseMime] ?? "wav";
  const filename = input.filename ?? `audio.${ext}`;
  return new File([input.data as Uint8Array<ArrayBuffer>], filename, { type: baseMime });
}

export async function throwIfNotOk(res: Response, provider: string): Promise<Response> {
  if (res.ok) return res;
  const detail = (await res.text().catch(() => "")).slice(0, 200);
  throw new ProviderHttpError(res.status, `${provider} HTTP ${res.status}${detail ? `: ${detail}` : ""}`, provider);
}

export async function* streamResponseBody(res: Response): AsyncIterable<Uint8Array> {
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > 0) yield bytes;
    return;
  }
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}
