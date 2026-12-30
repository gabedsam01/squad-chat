import { CAMERA_TOPIC } from "@agenteschat/client/lib/call-faces";
import { handValue, marksOfAttributes } from "@agenteschat/client/lib/call-room";
import { registerGlobals } from "@livekit/react-native";
import { MediaStream } from "@livekit/react-native-webrtc";
import {
  DisconnectReason,
  type LocalParticipant,
  type LocalVideoTrack,
  type Participant,
  type RemoteParticipant,
  Room,
  RoomEvent,
  Track,
  type VideoTrack,
} from "livekit-client";
import { startCallAudioSession, stopCallAudioSession } from "./audio-route";
import type { RoomMember } from "./logic";
import type { CameraFacing, RoomControl, RoomHandlers, VideoName } from "./room-sfu";

/**
 * The call's room on the media server (ADR 0297), through its audio and video library. Loaded only when a call starts
 * (`session.ts` requires it then), so a phone that never calls never sets the library up. Everything the screens need
 * leaves here as plain values (`RoomMember`) and video stream URLs.
 */

registerGlobals();

/**
 * The media library's signal gone this long, its audio and video still flowing, shows Reconnecting: who joins, speaks
 * or raises a hand no longer arrives. A shorter blip heals unseen.
 */
const SIGNAL_GRACE_MS = 3_000;

/** A room participant as the screens take it. */
const roomMemberOf = (p: Participant): RoomMember => ({
  identity: p.identity,
  speaking: p.isSpeaking,
  mic: p.isMicrophoneEnabled,
  camera: p.isCameraEnabled,
  screen: p.isScreenShareEnabled,
  attributes: p.attributes,
  marks: marksOfAttributes(p.attributes),
});

export interface RoomOptions {
  muted?: boolean | undefined;
  speaker?: boolean | undefined;
  again?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

/** `mic`: whether this person allowed the microphone. Refused, the call is listen-only and never asks for it. */
export async function connectRoom(
  url: string,
  token: string,
  mic: boolean,
  h: RoomHandlers,
  options?: RoomOptions,
): Promise<RoomControl> {
  await startCallAudioSession({ speaker: options?.speaker, again: options?.again });
  if (options?.signal?.aborted) {
    if (!options.again) await stopCallAudioSession();
    throw new Error("Left while joining");
  }
  const room = new Room({ adaptiveStream: true, dynacast: true });
  const streams = new Map<string, MediaStream>();
  const streamURL = (track: VideoTrack) => {
    const mediaTrack = track.mediaStreamTrack;
    const key = track.sid ?? mediaTrack.id;
    let s = streams.get(key);
    if (!s) {
      s = new MediaStream([mediaTrack as never]);
      streams.set(key, s);
    }
    return s.toURL();
  };
  const dropStreams = () => {
    for (const s of streams.values()) s.release();
    streams.clear();
  };
  const all = (): Participant[] => [room.localParticipant, ...room.remoteParticipants.values()];
  const members = () => h.onMembers(all().map(roomMemberOf));
  let disconnecting = false;
  for (const event of [
    RoomEvent.ParticipantConnected,
    RoomEvent.ParticipantDisconnected,
    RoomEvent.ActiveSpeakersChanged,
    RoomEvent.ParticipantAttributesChanged,
    RoomEvent.TrackSubscribed,
    RoomEvent.TrackUnsubscribed,
    RoomEvent.TrackMuted,
    RoomEvent.TrackUnmuted,
    RoomEvent.LocalTrackPublished,
    RoomEvent.LocalTrackUnpublished,
  ])
    room.on(event, members);
  room.on(RoomEvent.TrackMuted, (pub: { source?: Track.Source }, p: Participant) => {
    if (p === room.localParticipant && pub.source === Track.Source.Microphone) h.onMicOff();
  });
  room.on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
    if (speakers.some((s) => s.identity === room.localParticipant.identity)) h.onLocalSpeech();
  });
  room.on(
    RoomEvent.DataReceived,
    (payload: Uint8Array, participant?: RemoteParticipant, _kind?: unknown, topic?: string) => {
      if (!participant || !topic) return;
      h.onData(topic, participant.identity, new TextDecoder().decode(payload));
    },
  );
  room.on(RoomEvent.TrackUnsubscribed, (track) => {
    const key = track.sid ?? track.mediaStreamTrack.id;
    streams.get(key)?.release();
    streams.delete(key);
  });
  // The signal gone a while, the media still flowing: who joins, speaks or raises a hand no longer arrives.
  let signalLost: ReturnType<typeof setTimeout> | undefined;
  const signalBack = () => {
    clearTimeout(signalLost);
    signalLost = undefined;
  };
  room.on(RoomEvent.SignalReconnecting, () => {
    signalLost ??= setTimeout(() => h.onStatus("reconnecting"), SIGNAL_GRACE_MS);
  });
  room.on(RoomEvent.Reconnecting, () => {
    signalBack();
    h.onStatus("reconnecting");
  });
  room.on(RoomEvent.Reconnected, () => {
    signalBack();
    h.onStatus("connected");
    members();
  });
  room.on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
    signalBack();
    dropStreams();
    if (disconnecting) return;
    void stopCallAudioSession();
    // Taken out or let go for this person's newer device: the session reads the call to tell which. A media server left
    // to itself swaps two sessions under one identity, which is always the other device.
    if (reason === DisconnectReason.PARTICIPANT_REMOVED) h.onStatus("removed");
    else if (reason === DisconnectReason.DUPLICATE_IDENTITY) h.onStatus("moved");
    else
      h.onStatus(reason === DisconnectReason.ROOM_DELETED || reason === DisconnectReason.ROOM_CLOSED ? "gone" : "lost");
  });
  try {
    await room.connect(url, token);
    if (options?.signal?.aborted) {
      disconnecting = true;
      await room.disconnect();
      if (!options.again) await stopCallAudioSession();
      throw new Error("Left while joining");
    }
    if (mic && !options?.muted) await room.localParticipant.setMicrophoneEnabled(true);
  } catch (error) {
    signalBack();
    dropStreams();
    disconnecting = true;
    await room.disconnect().catch(() => undefined);
    if (!options?.again) await stopCallAudioSession();
    throw error;
  }
  h.onStatus("connected");
  members();
  let facing: CameraFacing = "user";
  const videoOfParticipant = (p: LocalParticipant | RemoteParticipant | undefined, name: VideoName) =>
    (p?.getTrackPublication(name === "screen" ? Track.Source.ScreenShare : Track.Source.Camera)?.videoTrack as
      | VideoTrack
      | undefined) ?? null;
  return {
    setMic: async (on) => {
      await room.localParticipant.setMicrophoneEnabled(on);
      members();
    },
    setCamera: async (on) => {
      await room.localParticipant.setCameraEnabled(on, { facingMode: facing });
      members();
    },
    setFacing: async (next) => {
      facing = next;
      // Restarted, not applyConstraints: the library reopens a camera turned off and on with its own saved constraints.
      await (videoOfParticipant(room.localParticipant, "camera") as LocalVideoTrack | null)?.restartTrack({
        facingMode: next,
      });
    },
    videoOf: (identity, name = "camera") => {
      const track =
        identity === room.localParticipant.identity
          ? videoOfParticipant(room.localParticipant, name)
          : videoOfParticipant(room.remoteParticipants.get(identity), name);
      return track ? { streamURL: streamURL(track) } : null;
    },
    // The room subscribes to cameras by itself, sized by the views it sees.
    watch: () => () => undefined,
    setVolume: (identity, volume) => room.remoteParticipants.get(identity)?.setVolume(volume),
    setHand: async (up) => {
      await room.localParticipant.setAttributes({ hand: handValue(up, Date.now()) });
      members();
    },
    setAgentCamera: async (agentId, on) => {
      await room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ agentId, on })), {
        reliable: true,
        topic: CAMERA_TOPIC,
      });
    },
    disconnect: async (coming = false) => {
      disconnecting = true;
      signalBack();
      dropStreams();
      await room.disconnect();
      if (!coming) await stopCallAudioSession();
    },
  };
}
