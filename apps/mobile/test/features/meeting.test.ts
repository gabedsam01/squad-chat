import { describe, expect, test } from "bun:test";
import type { ChannelMeetingView, MeetingSettingsView } from "@agenteschat/client";
import {
  activeMeetingAgentIds,
  agentToggleSub,
  audioExtensionOf,
  isRawPcmMime,
  meetingSettingsUrl,
  meetingSetupState,
  participantStateKey,
  pcmBase64ToWavBytes,
  reconcileSelectedAgents,
  speakerEntityId,
  toggleAgentSelection,
} from "../../src/features/meeting/logic";

function settings(over: Partial<MeetingSettingsView> = {}): MeetingSettingsView {
  return {
    enabled: true,
    fallbackToLocal: false,
    livekitConfigured: true,
    stt: {
      active: { provider: "openai", way: "provider", tail: "1234", baseUrl: null, model: null },
      keys: [],
      speechProviders: [],
    },
    tts: {
      active: { provider: "openai", way: "provider", tail: "1234", baseUrl: null, model: null },
      keys: [],
    },
    ...over,
  };
}

function meeting(over: Partial<ChannelMeetingView> = {}): ChannelMeetingView {
  return {
    meetingId: "m1",
    orgId: "o1",
    channelId: "c1",
    status: "active",
    roomName: "meeting-o1-c1",
    startedAt: "2026-12-11T00:00:00.000Z",
    participants: [
      { identity: "user:u1", name: "Pat", isAgent: false, state: "listening" },
      { identity: "agent:a1", agentId: "a1", name: "Ada", isAgent: true, state: "listening" },
      { identity: "agent:a2", agentId: "a2", name: "Theo", isAgent: true, state: "thinking" },
    ],
    transcript: [],
    ...over,
  };
}

describe("meeting setup state", () => {
  test("treats missing owner settings as ready so members can join", () => {
    expect(meetingSetupState(null)).toBe("ready");
    expect(meetingSetupState(undefined)).toBe("ready");
  });

  test("distinguishes disabled, incomplete, and ready settings", () => {
    expect(meetingSetupState(settings({ enabled: false }))).toBe("disabled");
    expect(meetingSetupState(settings({ livekitConfigured: false }))).toBe("incomplete");
    expect(meetingSetupState(settings({ tts: { active: null, keys: [] } }))).toBe("incomplete");
    expect(meetingSetupState(settings())).toBe("ready");
  });
});

describe("agent selection and participant helpers", () => {
  test("toggles agents without mutating the current array", () => {
    const start = ["a1", "a2"];
    expect(toggleAgentSelection(start, "a3")).toEqual(["a1", "a2", "a3"]);
    expect(toggleAgentSelection(start, "a1")).toEqual(["a2"]);
    expect(start).toEqual(["a1", "a2"]);
  });

  test("reconciles selected agents from active meeting or valid channel agents", () => {
    const active = meeting();
    expect(activeMeetingAgentIds(active)).toEqual(["a1", "a2"]);
    expect(reconcileSelectedAgents(["a3"], ["a1", "a2", "a3"], active)).toEqual(["a1", "a2"]);
    expect(reconcileSelectedAgents(["a1", "a3"], ["a1", "a2"], null)).toEqual(["a1"]);
  });

  test("formats state keys, speaker IDs, and agent toggle subtitles", () => {
    expect(participantStateKey("speaking")).toBe("meeting.state.speaking");
    expect(speakerEntityId("agent:a1")).toBe("a1");
    expect(speakerEntityId("user:u1")).toBe("u1");
    expect(agentToggleSub("Engineer", true, "In call")).toBe("Engineer · In call");
    expect(agentToggleSub("Engineer", false, "In call")).toBe("Engineer");
    expect(agentToggleSub(undefined, true, "In call")).toBe("In call");
    expect(agentToggleSub(undefined, false, "In call")).toBeUndefined();
  });
});

describe("meeting audio and settings URL helpers", () => {
  test("maps audio MIME types and wraps raw PCM into a WAV buffer", () => {
    expect(audioExtensionOf("audio/mpeg")).toBe("mp3");
    expect(audioExtensionOf("audio/wav; codecs=1")).toBe("wav");
    expect(audioExtensionOf("audio/pcm")).toBe("wav");
    expect(isRawPcmMime("audio/pcm; rate=24000")).toBe(true);
    expect(isRawPcmMime("audio/mpeg")).toBe(false);

    const pcm = Buffer.from([1, 0, 2, 0]).toString("base64");
    const wav = pcmBase64ToWavBytes(pcm, 24_000);
    expect(wav.byteLength).toBe(48);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
    const view = new DataView(wav.buffer);
    expect(view.getUint32(24, true)).toBe(24_000);
    expect(view.getUint32(40, true)).toBe(4);
    expect(wav[44]).toBe(1);
    expect(wav[46]).toBe(2);
  });

  test("builds the workspace meeting settings URL without double slashes", () => {
    expect(meetingSettingsUrl("https://chat.example.com/", "org 1")).toBe(
      "https://chat.example.com/org/org%201/settings/meetings",
    );
  });
});
