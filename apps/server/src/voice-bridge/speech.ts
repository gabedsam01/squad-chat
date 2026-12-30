import type { SpeechMeetingSettings } from "@agenteschat/engine";
import type { TtsResult, VoiceOption } from "@agenteschat/voice";
import { Hono } from "hono";
import { z } from "zod";
import { apiError } from "../http/errors";
import type { Logger } from "../logger";

/** Half a minute of one person's speech at 16 kHz, and room to spare. */
const MAX_WAV = 2 * 1024 * 1024;
const Synthesize = z.object({ text: z.string().min(1).max(4000), voiceId: z.string().max(200).nullable() });

const SAMPLES: Record<string, string> = {
  de: "Hallo! So klingt meine Stimme.",
  en: "Hi! This is what my voice sounds like.",
  es: "¡Hola! Así suena mi voz.",
  fr: "Bonjour ! Voici à quoi ressemble ma voix.",
  it: "Ciao! Ecco come suona la mia voce.",
  pt: "Oi! É assim que a minha voz soa.",
};

/** Mono 16-bit samples, out of a WAV when that is what the provider sent; null for anything compressed. */
export function samplesOf(result: Pick<TtsResult, "audio" | "mimeType" | "sampleRate">) {
  const { audio } = result;
  const v = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  // Some models answer at a rate of their own ("audio/pcm;rate=44100"): played at the one asked for, the voice drags.
  const said = Number(/rate=(\d+)/.exec(result.mimeType)?.[1]) || result.sampleRate;
  if (audio.byteLength < 44 || v.getUint32(0) !== 0x52494646)
    return /mpeg|mp3|ogg|opus|webm|aac|flac/i.test(result.mimeType) ? null : { pcm: audio, rate: said };
  let rate = said;
  for (let at = 12; at + 8 <= audio.byteLength; ) {
    const name = v.getUint32(at);
    const left = audio.byteLength - at - 8;
    const length = v.getUint32(at + 4, true);
    // A WAV written as it is made says 0 or the largest size: its samples go to the end of the file.
    const size = name === 0x64617461 && length === 0 ? left : Math.min(length, left);
    if (name === 0x666d7420) {
      if (v.getUint16(at + 8, true) !== 1 || v.getUint16(at + 10, true) !== 1 || v.getUint16(at + 22, true) !== 16)
        return null;
      rate = v.getUint32(at + 12, true);
    }
    if (name === 0x64617461) return { pcm: audio.subarray(at + 8, at + 8 + size), rate };
    at += 8 + size + (size % 2);
  }
  return null;
}

const genderOf = (v: VoiceOption) =>
  /^(f|female|feminine|woman)$/i.test(v.gender ?? "")
    ? "feminine"
    : /^(m|male|masculine|man)$/i.test(v.gender ?? "")
      ? "masculine"
      : null;

/**
 * Speech for the voice service of one's own (ADR 9010), behind the same token as the rest of the bridge: the keys in
 * Settings › Calls & meetings stay on this server, and only words and sound cross.
 */
export function speechRoutes(settings: Pick<SpeechMeetingSettings, "resolveProviders">, log?: Logger) {
  const app = new Hono();
  const failed = (what: string, error: unknown) => log?.warn(`voice bridge ${what} failed`, { error });

  app.post("/transcribe", async (c) => {
    if (Number(c.req.header("content-length") ?? 0) > MAX_WAV)
      return apiError(c, 413, "payload_too_large", "The audio is too long");
    const data = new Uint8Array(await c.req.arrayBuffer());
    if (data.byteLength === 0 || data.byteLength > MAX_WAV)
      return apiError(c, 400, "invalid_request", "Send one phrase as a WAV file");
    const { enabled, stt, language } = await settings.resolveProviders();
    if (!enabled || !stt) return apiError(c, 409, "speech.off", "No speech-to-text is set up");
    try {
      const said = await stt.transcribe(
        { data, mimeType: "audio/wav", sampleRate: 16_000, filename: "phrase.wav" },
        { language, signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(25_000)]) },
      );
      return c.json({ text: said.text, lang: said.language ?? null });
    } catch (error) {
      failed("transcription", error);
      return apiError(c, 502, "speech.failed", "Speech-to-text did not answer");
    }
  });

  app.post("/synthesize", async (c) => {
    const input = Synthesize.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return apiError(c, 400, "invalid_request", "Send `text` and `voiceId`");
    const { enabled, tts, voiceFor } = await settings.resolveProviders();
    if (!enabled || !tts) return apiError(c, 409, "speech.off", "No text-to-speech is set up");
    try {
      const spoken = await tts.synthesize(input.data.text, voiceFor(input.data.voiceId) ?? "", {
        format: "pcm",
        signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(25_000)]),
      });
      const sound = samplesOf(spoken);
      if (!sound) throw new Error(`The text-to-speech answered ${spoken.mimeType}, not PCM or WAV`);
      return c.body(new Uint8Array(sound.pcm), 200, {
        "content-type": "application/octet-stream",
        "x-sample-rate": String(sound.rate),
      });
    } catch (error) {
      if (!c.req.raw.signal.aborted) failed("speech", error);
      return apiError(c, 502, "speech.failed", "Text-to-speech did not answer");
    }
  });

  app.get("/voices", async (c) => {
    const { enabled, stt, tts, ttsVoices } = await settings.resolveProviders();
    if (!enabled || !stt || !tts) return c.json({ ready: false, voices: [] });
    return c.json({
      ready: true,
      voices: ttsVoices.map((v: VoiceOption) => ({ id: v.id, word: v.label ?? v.id, gender: genderOf(v) })),
    });
  });

  app.get("/voices/:id/sample", async (c) => {
    const { enabled, tts, voiceFor } = await settings.resolveProviders();
    if (!enabled || !tts) return apiError(c, 404, "not_found", "No text-to-speech is set up");
    const words = SAMPLES[(c.req.query("lang") ?? "en").slice(0, 2)] ?? (SAMPLES.en as string);
    try {
      const spoken = await tts.synthesize(words, voiceFor(c.req.param("id")) ?? "", {
        format: "mp3",
        signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(15_000)]),
      });
      return c.body(new Uint8Array(spoken.audio), 200, { "content-type": spoken.mimeType });
    } catch (error) {
      failed("voice sample", error);
      return apiError(c, 502, "speech.failed", "Text-to-speech did not answer");
    }
  });

  return app;
}
