import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import {
  ApiError,
  type MeetingSettingsInput,
  type MeetingSettingsView,
  type MeetingTtsProvider,
} from "@agenteschat/client";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => cleanup());

const MANY = Array.from({ length: 500 }, (_, i) => ({ id: `voice-${i}`, language: i % 2 ? "pt" : "en" }));

/** The settings of an OpenRouter whose saved voice came with another model. */
async function open(model: string) {
  const saved: MeetingSettingsInput[] = [];
  const kept = {
    provider: "openrouter",
    way: "provider",
    tail: "2754",
    baseUrl: null,
    model,
    voice: "aai-ann",
  } as const;
  const view: MeetingSettingsView = {
    enabled: true,
    fallbackToLocal: false,
    livekitConfigured: true,
    stt: { active: null, keys: [], speechProviders: [] },
    tts: { active: kept, keys: [kept] },
  };
  const api = createFakeApi(seedState());
  api.system.meetingSettings = async () => view;
  api.system.saveMeetingSettings = async (input) => {
    saved.push(input);
    return view;
  };
  api.system.meetingModels = async (stage, provider) => ({
    stage,
    provider: provider as MeetingTtsProvider,
    live: true,
    models: [
      { id: "maker/no-voices", voices: [] },
      { id: "maker/many", languages: ["en", "pt"], voices: MANY },
    ],
    voices: [{ id: "aai-ann" }],
  });
  await renderApp(`/org/${ORG_ID}/settings/meetings`, { api });
  await settle(6);
  return saved;
}
const voice = () => screen.getByLabelText("Voz do agente") as HTMLButtonElement;
const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(3);
};

test("a model with no voices offers only the default, and saving drops the voice of another model", async () => {
  const saved = await open("maker/no-voices");
  expect(voice().textContent).toBe("Voz padrão");
  expect(voice().disabled).toBe(true);
  await click(screen.getByRole("button", { name: "Salvar TTS" }));
  expect(saved[0]?.tts).toMatchObject({ model: "maker/no-voices", voice: "" });
});

test("a model's own voices are the only ones listed, and a word finds one among hundreds", async () => {
  await open("maker/many");
  await click(voice());
  const list = screen.getByRole("listbox");
  expect(within(list).getAllByRole("option")).toHaveLength(MANY.length + 1);
  expect(list.textContent).not.toContain("aai-ann");
  await act(async () => fireEvent.change(screen.getByPlaceholderText("Buscar"), { target: { value: "voice-137" } }));
  expect(
    within(list)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["voice-137Português"]);
});

test("a language narrows the voices and is saved, and a model with no voices says so", async () => {
  const saved = await open("maker/many");
  await click(screen.getByLabelText("Idioma"));
  expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Todos os idiomas", "Inglês", "Português"]);
  await click(screen.getByRole("option", { name: "Português" }));
  await click(voice());
  expect(screen.getAllByRole("option")).toHaveLength(MANY.length / 2 + 1);
  await click(screen.getByRole("option", { name: /voice-137/ }));
  await click(screen.getByRole("button", { name: "Salvar TTS" }));
  expect(saved[0]?.tts).toMatchObject({ model: "maker/many", voice: "voice-137", language: "pt" });
  cleanup();

  await open("maker/no-voices");
  expect(screen.getByText(/Este modelo não tem vozes para escolher/)).toBeTruthy();
});

test("a refused speech-to-text says so, also while it uses the key of voice messages", async () => {
  const groq = {
    provider: "groq",
    way: "provider",
    tail: "wvic",
    baseUrl: null,
    model: null,
    reuseSpeechKey: true,
  } as const;
  const api = createFakeApi(seedState());
  api.system.meetingSettings = async () => ({
    enabled: true,
    fallbackToLocal: false,
    livekitConfigured: true,
    stt: { active: groq, keys: [groq], speechProviders: ["groq"] },
    tts: { active: null, keys: [] },
  });
  api.system.saveMeetingSettings = async () => {
    throw new ApiError(422, "meeting_model_refused", "refused");
  };
  await renderApp(`/org/${ORG_ID}/settings/meetings`, { api });
  await settle(6);
  await click(screen.getByRole("button", { name: "Salvar STT" }));
  expect(screen.getByText(/O provedor não aceitou este modelo/)).toBeTruthy();
});
