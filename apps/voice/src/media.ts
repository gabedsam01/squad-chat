import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  type RemoteTrack,
  type RemoteTrackPublication,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
} from "@livekit/rtc-node";
import type { Pcm } from "./bridge";
import { type Aloud, EchoCanceller } from "./echo";
import { HEARD_RATE } from "./segments";

/** An agent in the room: its voice, and the small things its tile draws. */
export interface Mouth {
  /** Plays one piece of speech, waiting in its place while `held`; false when it was cut short. */
  play(pcm: Pcm, signal: AbortSignal, held: () => boolean): Promise<boolean>;
  data(topic: "face" | "captions", value: unknown): void;
  show(attributes: Record<string, string>): void;
  close(): Promise<void>;
}

export interface Ears {
  close(): Promise<void>;
}

export interface Media {
  /** `aloud`: kept up with what it plays, for `listen` to take out of the mics. */
  speakAs(join: { url: string; token: string }, aloud: Aloud): Promise<Mouth>;
  /** Hears every person's mic in the room, never an agent, also not through someone's loudspeaker. */
  listen(
    join: { url: string; token: string },
    on: { audio(identity: string, pcm: Int16Array): void; gone(identity: string): void; lost(): void },
    aloud: Aloud,
  ): Promise<Ears>;
}

const VOICE_RATE = 24_000;
/** Sound already on its way can't be held back: little of it, so an agent stops as someone talks over it. */
const AHEAD_MS = 200;

/** To the rate the agent's track runs at. shortcut: linear, plain speech only; most providers already send 24 kHz. */
export function resample(samples: Int16Array, from: number, to: number): Int16Array {
  if (from === to) return samples;
  const out = new Int16Array(Math.floor((samples.length * to) / from));
  for (let i = 0; i < out.length; i++) {
    const at = (i * from) / to;
    const a = samples[Math.floor(at)] ?? 0;
    const b = samples[Math.min(samples.length - 1, Math.floor(at) + 1)] ?? a;
    out[i] = a + (b - a) * (at % 1);
  }
  return out;
}

/** A room over LiveKit's own client (WebRTC in native code). */
export function createLiveKitMedia(): Media {
  return {
    async speakAs(join, aloud) {
      const room = new Room();
      await room.connect(join.url, join.token, { autoSubscribe: false, dynacast: false });
      const me = room.localParticipant;
      if (!me) throw new Error("The agent's room has no local participant");
      const source = new AudioSource(VOICE_RATE, 1, AHEAD_MS);
      const track = LocalAudioTrack.createAudioTrack("voice", source);
      await me.publishTrack(track, new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
      return {
        async play(pcm, signal, held) {
          const samples = resample(pcm.samples, pcm.rate, VOICE_RATE);
          const stop = () => {
            source.clearQueue();
            aloud.cut(Date.now());
          };
          signal.addEventListener("abort", stop, { once: true });
          try {
            for (let at = 0; at < samples.length; at += VOICE_RATE / 20) {
              while (held() && !signal.aborted) await new Promise((r) => setTimeout(r, 20));
              if (signal.aborted) return false;
              const part = samples.slice(at, at + VOICE_RATE / 20);
              aloud.add(resample(part, VOICE_RATE, HEARD_RATE), Date.now());
              await source.captureFrame(new AudioFrame(part, VOICE_RATE, 1, part.length));
            }
            if (!signal.aborted) await source.waitForPlayout();
            return !signal.aborted;
          } finally {
            signal.removeEventListener("abort", stop);
          }
        },
        data(topic, value) {
          void me
            .publishData(new TextEncoder().encode(JSON.stringify(value)), { reliable: true, topic })
            .catch(() => undefined);
        },
        show(attributes) {
          void me.setAttributes(attributes).catch(() => undefined);
        },
        async close() {
          await track.close().catch(() => undefined);
          await room.disconnect().catch(() => undefined);
        },
      };
    },
    async listen(join, on, aloud) {
      const room = new Room();
      const hear = (pub: RemoteTrackPublication, identity: string) => {
        if (identity.startsWith("u:") && pub.source === TrackSource.SOURCE_MICROPHONE) pub.setSubscribed(true);
      };
      room
        .on(RoomEvent.TrackPublished, (pub, who) => hear(pub, who.identity))
        .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _pub, who) => {
          if (track.kind !== TrackKind.KIND_AUDIO) return;
          void (async () => {
            const mic = new EchoCanceller(aloud);
            for await (const frame of new AudioStream(track, { sampleRate: HEARD_RATE, numChannels: 1 }))
              on.audio(who.identity, mic.hear(frame.data, Date.now()));
          })().catch(() => undefined);
        })
        .on(RoomEvent.ParticipantDisconnected, (who) => on.gone(who.identity))
        .on(RoomEvent.Disconnected, () => on.lost());
      await room.connect(join.url, join.token, { autoSubscribe: false, dynacast: false });
      for (const who of room.remoteParticipants.values())
        for (const pub of who.trackPublications.values()) hear(pub, who.identity);
      return { close: () => room.disconnect() };
    },
  };
}
