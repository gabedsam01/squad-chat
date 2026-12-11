import type {
  MeetingModelsResponse,
  MeetingSettingsView,
  MeetingSttProvider,
  MeetingTtsProvider,
} from "@agenteschat/client";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { ORG_ID } from "../app";
import { settingsScreen } from "../settings/page";

const meta = {
  title: "Web/Settings/Meetings",
  parameters: {
    covers: {
      route: "/org/$orgId/settings/$section",
      files: ["components/MeetingSettings.tsx"],
    },
  },
} satisfies Meta;
export default meta;

function sampleSettings(): MeetingSettingsView {
  return {
    enabled: true,
    fallbackToLocal: true,
    livekitConfigured: true,
    stt: {
      active: {
        provider: "assemblyai",
        way: "provider",
        tail: "a1b2",
        baseUrl: null,
        model: "assemblyai-stt-3-7",
        reuseSpeechKey: true,
      },
      keys: [
        {
          provider: "assemblyai",
          way: "provider",
          tail: "a1b2",
          baseUrl: null,
          model: "assemblyai-stt-3-7",
          reuseSpeechKey: true,
        },
      ],
      speechProviders: ["assemblyai", "openai"],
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
      keys: [
        {
          provider: "openai",
          way: "provider",
          tail: "9c8d",
          baseUrl: null,
          model: "gpt-4o-mini-tts",
          voice: "nova",
        },
      ],
    },
  };
}

function sampleModels(stage: "stt" | "tts", provider: string): MeetingModelsResponse {
  if (stage === "stt") {
    return {
      stage: "stt",
      provider: provider as MeetingSttProvider,
      live: true,
      models: [
        { id: "assemblyai-stt-3-7", label: "Universal 3.7", supportsStreaming: true },
        { id: "universal-streaming", label: "Universal Streaming", supportsStreaming: true },
      ],
      voices: [],
    };
  }
  return {
    stage: "tts",
    provider: provider as MeetingTtsProvider,
    live: true,
    models: [
      { id: "gpt-4o-mini-tts", label: "GPT-4o Mini TTS", supportsStreaming: true },
      { id: "tts-1", label: "TTS-1", supportsStreaming: true },
    ],
    voices: [
      { id: "nova", label: "Nova", language: "en", gender: "female" },
      { id: "alloy", label: "Alloy", language: "en", gender: "neutral" },
    ],
  };
}

/** Settings › Calls & meetings, as the workspace's owner sees it. */
export const Meetings: StoryObj = {
  ...settingsScreen(`/org/${ORG_ID}/settings/meetings`, {
    prepare: (api) => {
      let current = sampleSettings();
      api.system.meetingSettings = async () => current;
      api.system.saveMeetingSettings = async (input) => {
        current = {
          ...current,
          enabled: input.enabled ?? current.enabled,
          fallbackToLocal: input.fallbackToLocal ?? current.fallbackToLocal,
        };
        return current;
      };
      api.system.removeMeetingSettings = async () => current;
      api.system.meetingModels = async (stage, provider) => sampleModels(stage, provider);
    },
  }),
  tags: ["long-text"],
};
