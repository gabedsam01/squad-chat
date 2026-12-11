import type { ChannelMeetingView, MeetingSettingsView } from "@agenteschat/client";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { ADA_ID, ATLAS_ID, ENG_ID, NOW, ORG_ID, screen } from "../app";
import { press } from "../plays";

const meta = {
  title: "Web/Meetings/MeetingStage",
  parameters: {
    covers: {
      route: "/org/$orgId/c/$channelId",
      files: [
        "components/meeting/MeetingStage.tsx",
        "components/meeting/MeetingParticipants.tsx",
        "components/meeting/ChannelMeetingPanel.tsx",
        "components/ChannelHeader.tsx",
      ],
    },
  },
} satisfies Meta;
export default meta;

const ENG = `/org/${ORG_ID}/c/${ENG_ID}`;
const page = () => within(document.body);

const READY_SETTINGS: MeetingSettingsView = {
  enabled: true,
  fallbackToLocal: true,
  livekitConfigured: true,
  stt: {
    active: { provider: "assemblyai", way: "provider", tail: "a1b2", baseUrl: null, model: "assemblyai-stt-3-7" },
    keys: [],
    speechProviders: [],
  },
  tts: {
    active: {
      provider: "openai",
      way: "provider",
      tail: "9c8d",
      baseUrl: null,
      model: "gpt-4o-mini-tts",
      voice: "nova",
    },
    keys: [],
  },
};

function activeMeeting(): ChannelMeetingView {
  return {
    meetingId: "mtg-1",
    orgId: ORG_ID,
    channelId: ENG_ID,
    status: "active",
    roomName: `org-${ORG_ID}-ch-${ENG_ID}`,
    startedAt: new Date(NOW.getTime() - 90_000).toISOString(),
    participants: [
      { identity: "user:u-walter", name: "Walter", isAgent: false, state: "listening" },
      { identity: `agent:${ADA_ID}`, agentId: ADA_ID, name: "Ada", isAgent: true, state: "speaking" },
      { identity: `agent:${ATLAS_ID}`, agentId: ATLAS_ID, name: "Atlas", isAgent: true, state: "listening" },
    ],
    transcript: [
      {
        speakerId: "u-walter",
        speakerName: "Walter",
        isAgent: false,
        text: "Can you walk me through the checkout retry fix?",
        timestampMs: NOW.getTime() - 45_000,
      },
      {
        speakerId: ADA_ID,
        speakerName: "Ada",
        isAgent: true,
        text: "The token refresh retry was missing jitter on 429 responses. Patch is ready to merge.",
        timestampMs: NOW.getTime() - 20_000,
      },
    ],
  };
}

/** #eng with an active real-time voice meeting stage, live transcript, and dynamic N-agent sidebar open. */
export const ActiveMeeting: StoryObj = {
  ...screen(ENG, {
    prepare: (api) => {
      let current: ChannelMeetingView | null = activeMeeting();
      api.system.meetingSettings = async () => READY_SETTINGS;
      api.meetings = {
        get: async () => current,
        join: async (orgId, channelId, input) => {
          current = { ...activeMeeting(), orgId, channelId };
          if (input?.agentIds) {
            current.participants = [
              { identity: "user:u-walter", name: "Walter", isAgent: false, state: "listening" },
              ...input.agentIds.map((id) => ({
                identity: `agent:${id}`,
                agentId: id,
                name: id === ADA_ID ? "Ada" : "Atlas",
                isAgent: true,
                state: "listening" as const,
              })),
            ];
          }
          return current;
        },
        setParticipants: async (_orgId, _channelId, agentIds) => {
          current = current ?? activeMeeting();
          current = {
            ...current,
            participants: [
              { identity: "user:u-walter", name: "Walter", isAgent: false, state: "listening" },
              ...agentIds.map((id) => ({
                identity: `agent:${id}`,
                agentId: id,
                name: id === ADA_ID ? "Ada" : "Atlas",
                isAgent: true,
                state: "listening" as const,
              })),
            ],
          };
          return current;
        },
        end: async () => {
          const ended = { ...(current ?? activeMeeting()), status: "ended" as const };
          current = null;
          return ended;
        },
      };
    },
    play: async () => {
      await press("Voice meeting active");
      const heading = await page().findByRole("heading", { name: "Voice meeting in #eng" }, { timeout: 5000 });
      await expect(heading).toBeVisible();
    },
  }),
  tags: ["mid-width"],
};
