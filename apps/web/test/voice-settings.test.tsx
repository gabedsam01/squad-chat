import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { SpeechKey } from "@agenteschat/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, type FakeState, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

const OFF: SpeechKey = { provider: null, hint: null, state: "off", envProviders: [], keys: [] };

const go = async (patch: Partial<FakeState> = {}) => {
  const state = seedState(patch);
  await renderApp(`/org/${ORG_ID}/settings/voice`, { api: createFakeApi(state) });
  await settle(6);
  return state;
};
const card = () => screen().getByRole("region", { name: "Mensagens de voz" });
const field = () => within(card()).getByLabelText("Chave da AssemblyAI") as HTMLInputElement;
const test_ = () => within(field().parentElement as HTMLElement).getByRole("button", { name: "Testar" });

describe("voice messages in Configurações (ADR 0100)", () => {
  test("nobody but the server's owner picks a provider, and no cost shows", async () => {
    await go({ media: { voiceAvailable: true } });
    expect(within(card()).queryByRole("button", { name: "Testar" })).toBeNull();
    expect(card().textContent).not.toMatch(/US\$|R\$|minutos/);
  });

  test("no engine: anyone else is told who turns voice on, the server's owner that the choice below does", async () => {
    await go({ media: { voiceAvailable: false } });
    expect(card().textContent).toContain(
      "Nada transforma a voz em texto neste servidor ainda. Quem cuida dele escolhe o que faz isso, nesta mesma página.",
    );
    cleanup();
    await go({ speechKey: OFF, media: { voiceAvailable: false } });
    expect(card().textContent).toContain("Nada transforma a voz em texto neste servidor ainda. Escolha abaixo.");
    expect(card().textContent).not.toContain("Quem cuida deste servidor");
  });

  test("with no engine the switch still works on a server that records anyway", async () => {
    await go({ media: { voiceAvailable: false, speechState: "none" } });
    expect(screen().getByRole("switch", { name: "Mensagens de voz" }).hasAttribute("disabled")).toBe(false);
    expect(screen().getByRole("switch", { name: "Mensagens de voz" }).getAttribute("aria-checked")).toBe("true");
  });

  test("a key is tried, kept, and never shown", async () => {
    const state = await go({ speechKey: OFF, media: { voiceAvailable: false } });
    await act(async () => fireEvent.change(field(), { target: { value: "aai_key_7a1e" } }));
    await act(async () => fireEvent.click(test_()));
    await settle(6);
    expect(state.calls.some((c) => c.method === "system.saveSpeechKey")).toBe(true);
    expect(card().textContent).toContain("Funcionou. Agora as mensagens de voz chegam aos agentes como texto.");
    expect(document.body.innerHTML).not.toContain("aai_key_7a1e");
    expect(screen().getByRole("switch", { name: "Mensagens de voz" }).hasAttribute("disabled")).toBe(false);
  });

  test("the line under the switch follows it", async () => {
    await go({ media: { voiceAvailable: true } });
    expect(card().textContent).toContain("Quem está aqui pode mandar áudio, e os agentes leem como texto.");
    cleanup();
    await go({ media: { voiceAvailable: true, voiceMessages: false } });
    expect(screen().getByRole("switch", { name: "Mensagens de voz" }).getAttribute("aria-checked")).toBe("false");
    expect(card().textContent).toContain("Ninguém aqui pode mandar áudio.");
    expect(card().textContent).not.toContain("leem como texto");
  });

  test("a saved key opens its provider, chosen, with the key's end and a way to remove it", async () => {
    await go({
      speechKey: {
        provider: "openai",
        hint: "9z9z",
        state: "ok",
        envProviders: [],
        keys: [{ provider: "openai", hint: "9z9z", model: null }],
      },
      media: { voiceAvailable: true },
    });
    expect(
      within(card())
        .getByRole("radio", { name: /^Um provedor/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(within(card()).getByRole("combobox", { name: "Provedor" }).textContent).toBe("OpenAI");
    const note = within(card()).getByText("Em uso. A chave termina em 9z9z.");
    expect(note.closest("[inert]")).toBeNull();
    expect(within(card()).getByLabelText("Chave da OpenAI")).toBeTruthy();
  });

  test("worst case: a long address, a long failure, both kept within the page", async () => {
    const address = "http://speech-to-text-on-the-machine-under-the-desk.internal.example.com:8000/v1/audio";
    await go({
      speechKey: {
        provider: "local",
        hint: address,
        state: "ok",
        envProviders: [],
        keys: [{ provider: "local", hint: address, model: null }],
      },
      speechLocal: {
        fit: "fits",
        memoryBytes: 16 * 2 ** 30,
        freeDiskBytes: 100 * 2 ** 30,
        needDiskBytes: 2 * 2 ** 30,
        sizeBytes: 773369957,
        status: {
          state: "failed",
          reason: "start",
          detail:
            "speech-helper exited with code 134: Illegal instruction (core dumped) while loading /var/lib/agentes/speech/parakeet-tdt-0.6b-v3-int8/encoder.onnx",
        },
      },
      media: { voiceAvailable: true },
    });
    // What runs first in the server's chain is the one shown: the model on this computer, with what stopped it.
    expect(
      within(card())
        .getByRole("radio", { name: /^Seu próprio servidor/ })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(card().textContent).toContain("O modelo de voz não ligou: speech-helper exited with code 134");
    expect(within(card()).getByRole("button", { name: "Copiar detalhes" })).toBeTruthy();
    await act(async () => fireEvent.click(within(card()).getByRole("radio", { name: /^Outro servidor seu/ })));
    expect(within(card()).getByText(`Em uso: ${address}`).closest("[inert]")).toBeNull();
  });

  test("a tab of Workspace only on a self-hosted server: squadchat Cloud has no Voz, and its link opens Sua conta", async () => {
    const nav = () => within(screen().getByRole("navigation", { name: "Seções das configurações" }));
    await go({ authConfig: { cloud: false }, media: { voiceAvailable: true } });
    expect(nav().getByRole("link", { name: "Workspace" }).getAttribute("aria-current")).toBe("page");
    expect(screen().getByRole("tab", { name: "Voz" }).getAttribute("aria-selected")).toBe("true");
    expect(card()).toBeTruthy();
    cleanup();

    await go({ authConfig: { cloud: true }, media: { voiceAvailable: true } });
    expect(screen().queryByRole("tab", { name: "Voz" })).toBeNull();
    expect(screen().queryByRole("region", { name: "Mensagens de voz" })).toBeNull();
    expect(screen().getByRole("heading", { level: 2, name: "Sua conta" })).toBeTruthy();
    // Nothing about the person's role: no one has Voz on the Cloud.
    expect(screen().queryByText(/não abre com o seu cargo/)).toBeNull();
  });

  test("another provider keeps the first one's key: its option says so, and Usar puts it back without pasting", async () => {
    const state = await go({
      speechKey: {
        provider: "assemblyai",
        hint: "9134",
        state: "ok",
        envProviders: [],
        keys: [
          { provider: "assemblyai", hint: "9134", model: null },
          { provider: "groq", hint: "4321", model: null },
        ],
      },
      speechModels: { assemblyai: [{ id: "assemblyai-stt-3-7", label: "Universal 3.7", nanoUsdPerHour: 0.26e9 }] },
      media: { voiceAvailable: true },
    });
    const provider = () => within(card()).getByRole("combobox", { name: "Provedor" });
    provider().focus();
    await act(async () => fireEvent.keyDown(provider(), { key: "Enter" }));
    await settle(3);
    const option = (name: string) =>
      screen()
        .getAllByRole("option")
        .find((o) => (o.textContent ?? "").startsWith(name));
    expect(option("AssemblyAI")?.textContent).toContain("Em uso");
    expect(option("Groq")?.textContent).toContain("Termina em 4321");
    await act(async () => fireEvent.click(option("Groq") as Element));
    await settle(3);
    // The one in use has its model: Automático, which AssemblyAI picks itself; Groq's is kept, not in use, so none yet.
    expect(within(card()).queryByRole("combobox", { name: "Modelo" })).toBeNull();
    await act(async () => fireEvent.click(within(card()).getByRole("button", { name: "Usar a Groq" })));
    await settle(6);
    expect(state.calls.filter((c) => c.method === "system.saveSpeechKey").map((c) => c.args[0])).toEqual([
      { provider: "groq" },
    ]);
    expect(state.speechKey?.keys.map((k) => k.provider)).toEqual(["assemblyai", "groq"]);
    expect(within(card()).getByText("Em uso. A chave termina em 4321.")).toBeTruthy();
    expect(within(card()).getByRole("combobox", { name: "Modelo" })).toBeTruthy();
  });

  test("Modelo: Automático names what runs now; a model picked is saved for the provider in use, its price beside it", async () => {
    const state = await go({
      speechKey: {
        provider: "groq",
        hint: "4321",
        state: "ok",
        envProviders: [],
        keys: [{ provider: "groq", hint: "4321", model: null }],
      },
      speechModels: {
        groq: [
          { id: "whisper-large-v3-turbo", nanoUsdPerHour: 0.04e9 },
          { id: "whisper-large-v3", nanoUsdPerHour: 0.111e9 },
        ],
      },
      media: { voiceAvailable: true },
    });
    const select = within(card()).getByRole("combobox", { name: "Modelo" });
    select.focus();
    await act(async () => fireEvent.keyDown(select, { key: "Enter" }));
    await settle(3);
    const options = screen().getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      "AutomáticoAgora: whisper-large-v3-turbo",
      "whisper-large-v3-turboUS$\u00a00,04 por hora",
      "whisper-large-v3US$\u00a00,111 por hora",
    ]);
    await act(async () => fireEvent.click(options[2] as Element));
    await settle(6);
    expect(state.calls.filter((c) => c.method === "system.saveSpeechKey").map((c) => c.args[0])).toEqual([
      { provider: "groq", model: "whisper-large-v3" },
    ]);
  });

  test("a key the provider refuses: said under the field, nothing kept", async () => {
    const state = await go({ speechKey: OFF, speechKeyRefused: ["wrong_key_0000"], media: { voiceAvailable: false } });
    await act(async () => fireEvent.change(field(), { target: { value: "wrong_key_0000" } }));
    await act(async () => fireEvent.click(test_()));
    await settle(6);
    expect(state.speechKey?.provider).toBeNull();
    expect(field().getAttribute("aria-invalid")).toBe("true");
  });
});
