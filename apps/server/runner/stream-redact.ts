import { turnZoneEnv } from "./turn-zone";

/**
 * Sliding-window secret redactor for streamed CLI text (`brain.ts`, `brain-opencode.ts`, `brain-devin.ts`): holds the
 * last `hold` characters back until more text arrives or `flush()` runs, so a secret split across two chunks never
 * leaks to the stream unmasked.
 */
export interface TextRedactor {
  push(chunk: string): string;
  flush(): string;
}

export function createTextRedactor(redact?: (text: string) => string, redactHold = 0): TextRedactor {
  const hold = redact ? Math.max(0, redactHold) : 0;
  let tail = "";
  const take = (buf: string, whole: boolean): string => {
    if (!buf && !(whole && tail)) return "";
    const combined = tail + buf;
    if (!redact) {
      tail = "";
      return combined;
    }
    const masked = redact(combined);
    const at = whole ? masked.length : Math.max(0, masked.length - hold);
    tail = masked.slice(at);
    return masked.slice(0, at);
  };
  return {
    push: (chunk) => take(chunk, false),
    flush: () => take("", true),
  };
}

/** Per-turn environment combining agent secrets and the caller's time zone (`TZ`), shared by Turn and Warm. */
export function turnEnv(
  secrets: { env: Record<string, string> } | null | undefined,
  timeZone?: unknown,
): Record<string, string> {
  return { ...(secrets?.env ?? {}), ...turnZoneEnv(timeZone) };
}
