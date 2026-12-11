import type { ChannelMeetingView } from "@agenteschat/client";
import { useEffect, useRef, useState } from "react";

type LiveKitModule = typeof import("livekit-client");
type LiveKitRoom = LiveKitModule["Room"]["prototype"];
type LiveKitRemoteTrack = LiveKitModule["RemoteTrack"]["prototype"];

export interface MeetingAudioReply {
  agentId: string;
  audioBase64: string;
  mimeType: string;
  sampleRate?: number;
}

export interface UseMeetingAudioOptions {
  meeting: ChannelMeetingView | null;
  muted: boolean;
  onTurn: (audioBase64: string, mimeType: string, sampleRate?: number) => Promise<readonly MeetingAudioReply[]>;
  onSpeaking?: (agentId: string | null) => void;
  onMicError?: () => void;
}

export interface UseMeetingAudioResult {
  micError: boolean;
}

const SPEECH_RMS_THRESHOLD = 0.018;
const SILENCE_ENDPOINT_MS = 700;
const MIN_CLIP_MS = 300;
const MAX_CLIP_MS = 60_000;
const VAD_TICK_MS = 40;
const ECHO_COOLDOWN_MS = 200;
const MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4;codecs=mp4a.40.2", "audio/mp4"] as const;

function pickRecorderMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return "";
  return MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type)) ?? "";
}

function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const ctor =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return typeof ctor === "function" ? ctor : null;
}

function stopMediaStream(stream: MediaStream | null) {
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
}

function computeRms(samples: Float32Array): number {
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i] ?? 0;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / samples.length);
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function isRawPcmMime(mimeType: string): boolean {
  return /^audio\/(?:pcm|l16)/i.test(mimeType.trim());
}

function pcmToWav(pcmBytes: Uint8Array, sampleRate: number): Uint8Array<ArrayBuffer> {
  const dataSize = pcmBytes.byteLength;
  const wav = new Uint8Array(44 + dataSize);
  const view = new DataView(wav.buffer);
  const writeTag = (offset: number, tag: string) => {
    for (let i = 0; i < 4; i++) view.setUint8(offset + i, tag.charCodeAt(i));
  };

  writeTag(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeTag(8, "WAVE");
  writeTag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeTag(36, "data");
  view.setUint32(40, dataSize, true);
  wav.set(pcmBytes, 44);
  return wav;
}

function base64ToBlobUrl(base64: string, mimeType: string, sampleRate?: number): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  if (isRawPcmMime(mimeType)) {
    const rateMatch = /rate=(\d+)/i.exec(mimeType);
    const parsedRate = rateMatch?.[1] ? Number.parseInt(rateMatch[1], 10) : 0;
    const resolvedRate = parsedRate > 0 ? parsedRate : sampleRate && sampleRate > 0 ? sampleRate : 24_000;
    return URL.createObjectURL(new Blob([pcmToWav(bytes, resolvedRate)], { type: "audio/wav" }));
  }
  return URL.createObjectURL(new Blob([bytes], { type: mimeType || "audio/mpeg" }));
}

/**
 * Coordinates live meeting audio while `meeting.status === "active"`:
 * lazily loads `livekit-client` when LiveKit credentials are present, runs energy VAD + MediaRecorder
 * turn capture when unmuted, and plays agent replies sequentially without echo loops.
 */
export function useMeetingAudio({
  meeting,
  muted,
  onTurn,
  onSpeaking,
  onMicError,
}: UseMeetingAudioOptions): UseMeetingAudioResult {
  const meetingId = meeting?.meetingId ?? null;
  const isActive = meeting?.status === "active";
  const livekitUrl = meeting?.livekitUrl ?? null;
  const token = meeting?.token ?? null;

  const [micErrorMeetingId, setMicErrorMeetingId] = useState<string | null>(null);

  const callbacksRef = useRef({ onTurn, onSpeaking, onMicError });
  const mutedRef = useRef(muted);
  const roomRef = useRef<LiveKitRoom | null>(null);
  const sessionActiveRef = useRef(false);
  const sessionGenRef = useRef(0);
  const playbackQueueRef = useRef<MeetingAudioReply[]>([]);
  const drainingPlaybackRef = useRef(false);
  const isPlayingRef = useRef(false);
  const echoGuardUntilRef = useRef(0);
  const stopCurrentAudioRef = useRef<(() => void) | null>(null);
  const objectUrlsRef = useRef(new Set<string>());
  const cancelVadRecordingRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    callbacksRef.current = { onTurn, onSpeaking, onMicError };
  }, [onTurn, onSpeaking, onMicError]);

  useEffect(() => {
    mutedRef.current = muted;
    const room = roomRef.current;
    if (!room) return;
    void room.localParticipant.setMicrophoneEnabled(!muted).catch(() => undefined);
  }, [muted]);

  // Manage session lifecycle and sequential agent audio playback cleanup.
  useEffect(() => {
    if (!isActive || !meetingId) {
      sessionActiveRef.current = false;
      return;
    }

    sessionActiveRef.current = true;
    sessionGenRef.current += 1;

    const objectUrls = objectUrlsRef.current;
    return () => {
      sessionActiveRef.current = false;
      sessionGenRef.current += 1;
      playbackQueueRef.current.length = 0;
      stopCurrentAudioRef.current?.();
      stopCurrentAudioRef.current = null;
      isPlayingRef.current = false;
      drainingPlaybackRef.current = false;
      for (const url of objectUrls) URL.revokeObjectURL(url);
      objectUrls.clear();
      callbacksRef.current.onSpeaking?.(null);
    };
  }, [isActive, meetingId]);

  // Lazily import and connect LiveKit Room when LiveKit room credentials are supplied.
  useEffect(() => {
    if (!isActive || !meetingId || !livekitUrl || !token) return;

    let cancelled = false;
    let room: LiveKitRoom | null = null;
    const attachedTracks = new Map<LiveKitRemoteTrack, HTMLMediaElement>();

    const cleanupLivekit = () => {
      cancelled = true;
      if (room && roomRef.current === room) roomRef.current = null;
      for (const [track, element] of attachedTracks) {
        track.detach(element);
        element.remove();
      }
      attachedTracks.clear();
      if (room) {
        const activeRoom = room;
        room = null;
        void activeRoom.disconnect(true).catch(() => undefined);
      }
    };

    const connectLivekit = async () => {
      try {
        const lk = await import("livekit-client");
        if (cancelled) return;

        const instance = new lk.Room({ adaptiveStream: true, dynacast: true });
        room = instance;

        instance.on(lk.RoomEvent.TrackSubscribed, (track) => {
          if (cancelled || track.kind !== lk.Track.Kind.Audio) return;
          const element = track.attach();
          element.hidden = true;
          element.setAttribute("aria-hidden", "true");
          document.body.appendChild(element);
          attachedTracks.set(track, element);
        });

        instance.on(lk.RoomEvent.TrackUnsubscribed, (track) => {
          const element = attachedTracks.get(track);
          if (element) {
            track.detach(element);
            element.remove();
            attachedTracks.delete(track);
          } else {
            track.detach();
          }
        });

        await instance.connect(livekitUrl, token);
        if (cancelled) {
          cleanupLivekit();
          return;
        }

        roomRef.current = instance;
        void instance.startAudio().catch(() => undefined);
        await instance.localParticipant.setMicrophoneEnabled(!mutedRef.current).catch(() => undefined);
      } catch {
        // Non-fatal fallback: turn loop continues even if LiveKit room connection fails.
        cleanupLivekit();
      }
    };

    void connectLivekit();
    return cleanupLivekit;
  }, [isActive, meetingId, livekitUrl, token]);

  // Energy VAD + MediaRecorder capture loop while meeting is active and mic is unmuted.
  useEffect(() => {
    if (!isActive || muted) return;

    let cancelled = false;
    let stream: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    let recorder: MediaRecorder | null = null;
    let stoppingRecorder = false;
    let discardClip = false;
    let chunks: Blob[] = [];
    let recordingStartMs = 0;
    let lastSpeechMs = 0;
    const turnGen = sessionGenRef.current;

    const cancelRecorder = () => {
      if (!recorder) return;
      const active = recorder;
      recorder = null;
      stoppingRecorder = false;
      discardClip = true;
      chunks = [];
      active.ondataavailable = null;
      active.onstop = null;
      if (active.state !== "inactive") {
        try {
          active.stop();
        } catch {
          // Ignore stop errors during teardown.
        }
      }
    };
    cancelVadRecordingRef.current = cancelRecorder;

    const cleanupVad = () => {
      cancelled = true;
      if (cancelVadRecordingRef.current === cancelRecorder) {
        cancelVadRecordingRef.current = null;
      }
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
      cancelRecorder();
      stopMediaStream(stream);
      stream = null;
      if (audioCtx) {
        const ctx = audioCtx;
        audioCtx = null;
        void ctx.close().catch(() => undefined);
      }
    };

    const playOneReply = (reply: MeetingAudioReply) =>
      new Promise<void>((resolve) => {
        if (typeof Audio !== "function") {
          resolve();
          return;
        }
        let url = "";
        try {
          url = base64ToBlobUrl(reply.audioBase64, reply.mimeType, reply.sampleRate);
        } catch {
          resolve();
          return;
        }
        objectUrlsRef.current.add(url);
        const audio = new Audio(url);
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          audio.onended = null;
          audio.onerror = null;
          if (stopCurrentAudioRef.current === finish) stopCurrentAudioRef.current = null;
          try {
            audio.pause();
            audio.removeAttribute("src");
            if (typeof audio.load === "function") audio.load();
          } catch {
            // Ignore cleanup errors on mocked audio elements.
          }
          if (objectUrlsRef.current.has(url)) {
            URL.revokeObjectURL(url);
            objectUrlsRef.current.delete(url);
          }
          resolve();
        };
        stopCurrentAudioRef.current = finish;
        audio.onended = finish;
        audio.onerror = finish;
        void audio.play().catch(finish);
      });

    const drainPlaybackQueue = async (gen: number) => {
      if (drainingPlaybackRef.current) return;
      drainingPlaybackRef.current = true;
      isPlayingRef.current = true;
      cancelVadRecordingRef.current?.();
      try {
        while (sessionActiveRef.current && sessionGenRef.current === gen && playbackQueueRef.current.length > 0) {
          const next = playbackQueueRef.current.shift();
          if (!next?.audioBase64) continue;
          callbacksRef.current.onSpeaking?.(next.agentId);
          await playOneReply(next);
        }
      } finally {
        drainingPlaybackRef.current = false;
        isPlayingRef.current = false;
        echoGuardUntilRef.current = performance.now() + ECHO_COOLDOWN_MS;
        callbacksRef.current.onSpeaking?.(null);
      }
    };

    const submitTurn = async (blob: Blob, mimeType: string, sampleRate: number, gen: number) => {
      try {
        const buffer = await blob.arrayBuffer();
        if (buffer.byteLength === 0 || !sessionActiveRef.current || sessionGenRef.current !== gen) return;
        const audioBase64 = bytesToBase64(new Uint8Array(buffer));
        const replies = await callbacksRef.current.onTurn(audioBase64, mimeType, sampleRate);
        if (!sessionActiveRef.current || sessionGenRef.current !== gen || replies.length === 0) return;
        for (const reply of replies) {
          if (reply.audioBase64) playbackQueueRef.current.push(reply);
        }
        if (playbackQueueRef.current.length > 0) {
          void drainPlaybackQueue(gen);
        }
      } catch {
        // Turn failures are handled by caller; keep VAD loop active for subsequent turns.
      }
    };

    const startVad = async () => {
      const AudioCtx = getAudioContextCtor();
      if (
        typeof window === "undefined" ||
        typeof navigator === "undefined" ||
        !navigator.mediaDevices?.getUserMedia ||
        typeof window.MediaRecorder !== "function" ||
        !AudioCtx
      ) {
        if (!cancelled) {
          setMicErrorMeetingId(meetingId);
          callbacksRef.current.onMicError?.();
        }
        return;
      }

      let micStream: MediaStream;
      try {
        micStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch {
        if (!cancelled) {
          setMicErrorMeetingId(meetingId);
          callbacksRef.current.onMicError?.();
        }
        return;
      }

      if (cancelled) {
        stopMediaStream(micStream);
        return;
      }
      stream = micStream;
      setMicErrorMeetingId(null);

      try {
        const ctx = new AudioCtx();
        audioCtx = ctx;
        await ctx.resume().catch(() => undefined);
        if (cancelled) {
          cleanupVad();
          return;
        }

        const source = ctx.createMediaStreamSource(micStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);

        const samples = new Float32Array(analyser.fftSize);
        const chosenMime = pickRecorderMimeType();
        const sampleRate = ctx.sampleRate;

        const stopRecorder = () => {
          if (!recorder || stoppingRecorder) return;
          stoppingRecorder = true;
          try {
            if (recorder.state !== "inactive") recorder.stop();
            else cancelRecorder();
          } catch {
            cancelRecorder();
          }
        };

        const startRecording = (now: number) => {
          if (cancelled || recorder || stoppingRecorder || !stream) return;
          discardClip = false;
          chunks = [];
          recordingStartMs = now;
          lastSpeechMs = now;

          let rec: MediaRecorder;
          try {
            rec = new MediaRecorder(stream, chosenMime ? { mimeType: chosenMime } : undefined);
          } catch {
            return;
          }
          recorder = rec;
          const mimeType = rec.mimeType || chosenMime || "audio/webm";

          rec.ondataavailable = (event) => {
            if (event.data.size > 0) chunks.push(event.data);
          };

          rec.onstop = () => {
            const stoppedAt = performance.now();
            const recordedChunks = chunks;
            const shouldDiscard = cancelled || discardClip;
            const totalMs = stoppedAt - recordingStartMs;
            const speechMs = lastSpeechMs - recordingStartMs + VAD_TICK_MS;
            if (recorder === rec) recorder = null;
            stoppingRecorder = false;
            chunks = [];

            if (shouldDiscard || totalMs < MIN_CLIP_MS || speechMs < MIN_CLIP_MS || recordedChunks.length === 0) {
              return;
            }
            const blob = new Blob(recordedChunks, { type: mimeType });
            if (blob.size > 0) void submitTurn(blob, mimeType, sampleRate, turnGen);
          };

          try {
            rec.start(100);
          } catch {
            if (recorder === rec) recorder = null;
            chunks = [];
          }
        };

        intervalId = setInterval(() => {
          if (cancelled) return;
          const now = performance.now();

          if (isPlayingRef.current || now < echoGuardUntilRef.current) {
            if (recorder && !stoppingRecorder) cancelRecorder();
            return;
          }
          if (stoppingRecorder) return;

          analyser.getFloatTimeDomainData(samples);
          const rms = computeRms(samples);

          if (rms >= SPEECH_RMS_THRESHOLD) {
            if (!recorder) startRecording(now);
            else lastSpeechMs = now;
            if (recorder && now - recordingStartMs >= MAX_CLIP_MS) stopRecorder();
            return;
          }

          if (recorder && now - lastSpeechMs >= SILENCE_ENDPOINT_MS) {
            stopRecorder();
          }
        }, VAD_TICK_MS);
      } catch {
        cleanupVad();
      }
    };

    void startVad();
    return cleanupVad;
  }, [isActive, meetingId, muted]);

  return { micError: isActive && meetingId !== null && micErrorMeetingId === meetingId };
}
