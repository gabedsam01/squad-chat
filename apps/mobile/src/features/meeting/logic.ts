import type { ChannelMeetingView, MeetingParticipantView, MeetingSettingsView } from "@agenteschat/client";

export type MeetingSetupState = "ready" | "disabled" | "incomplete";

const AUDIO_EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/pcm": "wav",
  "audio/ogg": "ogg",
  "audio/opus": "ogg",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/aac": "aac",
  "audio/webm": "webm",
  "audio/flac": "flac",
};

/** Whether workspace meeting settings allow starting or joining a call. */
export function meetingSetupState(settings: MeetingSettingsView | null | undefined): MeetingSetupState {
  if (!settings) return "ready";
  if (!settings.enabled) return "disabled";
  if (!settings.livekitConfigured || !settings.tts.active) return "incomplete";
  return "ready";
}

/** Agent IDs currently participating in an active channel meeting. */
export function activeMeetingAgentIds(meeting: ChannelMeetingView | null | undefined): string[] {
  return (meeting?.participants ?? []).filter((p) => p.isAgent && p.agentId).map((p) => p.agentId as string);
}

/** Adds or removes an agent ID from the selected list without mutating the input array. */
export function toggleAgentSelection(selectedIds: readonly string[], agentId: string): string[] {
  return selectedIds.includes(agentId) ? selectedIds.filter((id) => id !== agentId) : [...selectedIds, agentId];
}

/** Keeps the selected list aligned with active meeting participants and current channel agents. */
export function reconcileSelectedAgents(
  selectedIds: readonly string[],
  validAgentIds: readonly string[],
  meeting: ChannelMeetingView | null | undefined,
): string[] {
  const valid = new Set(validAgentIds);
  if (meeting?.status === "active") {
    return activeMeetingAgentIds(meeting).filter((id) => valid.has(id));
  }
  return selectedIds.filter((id) => valid.has(id));
}

/** Translation key for a participant's live meeting state. */
export function participantStateKey(state: MeetingParticipantView["state"]) {
  return `meeting.state.${state}` as const;
}

/** Extracts the user or agent ID from a meeting transcript speakerId (`user:...` or `agent:...`). */
export function speakerEntityId(speakerId: string): string {
  return speakerId.replace(/^(?:agent|user):/, "");
}

/** Subtitle for an agent toggle row showing its role and active call membership. */
export function agentToggleSub(
  role: string | null | undefined,
  inCall: boolean,
  inCallLabel: string,
): string | undefined {
  const parts = [role?.trim() || null, inCall ? inCallLabel : null].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** File extension for a reply audio MIME type (raw PCM is wrapped as WAV before playback). */
export function audioExtensionOf(mimeType: string | undefined): string {
  const base = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  return AUDIO_EXTENSIONS[base] ?? "mp3";
}

export function isRawPcmMime(mimeType: string | undefined): boolean {
  const base = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  return base === "audio/pcm";
}

/** Wraps raw 16-bit mono little-endian PCM base64 audio in a 44-byte RIFF/WAV container. */
export function pcmBase64ToWavBytes(audioBase64: string, sampleRate: number): Uint8Array {
  const raw = atob(audioBase64);
  const dataLen = raw.length;
  const out = new Uint8Array(44 + dataLen);
  const view = new DataView(out.buffer);
  const writeAscii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) out[offset + i] = value.charCodeAt(i);
  };
  const rate = Math.max(8_000, Math.round(sampleRate || 24_000));
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataLen, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataLen, true);
  for (let i = 0; i < dataLen; i++) out[44 + i] = raw.charCodeAt(i);
  return out;
}

/** Web settings URL for configuring voice meetings when disabled or incomplete. */
export function meetingSettingsUrl(serverBaseUrl: string, orgId: string): string {
  const base = serverBaseUrl.replace(/\/+$/, "");
  return `${base}/org/${encodeURIComponent(orgId)}/settings/meetings`;
}
