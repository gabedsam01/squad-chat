import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { DecisionModel } from "@agenteschat/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, OPENROUTER_KEY, ORG_ID, seedState } from "./fake-api";
import { renderApp, settle } from "./render";

afterEach(() => cleanup());

const OFF: DecisionModel = {
  source: null,
  enabled: false,
  provider: null,
  model: null,
  baseURL: null,
  runtime: null,
  hint: null,
  saved: [],
  state: "off",
  capabilities: { inputs: ["text"] },
  timeoutMs: 3000,
  install: null,
};
const ON: DecisionModel = {
  ...OFF,
  source: "settings",
  enabled: true,
  provider: "local",
  model: "laya",
  runtime: "llamacpp",
  state: "ok",
};

const open = async (decisionModel?: DecisionModel, withKey = false) => {
  const state = seedState({ ...(decisionModel ? { decisionModel } : {}) });
  if (withKey) state.credentials = [...state.credentials, OPENROUTER_KEY];
  const r = await renderApp(`/org/${ORG_ID}/settings/keys`, { api: createFakeApi(state) });
  await settle(5);
  return { ...r, state };
};
const click = async (el: Element, rounds = 5) => {
  await act(async () => fireEvent.click(el));
  await settle(rounds);
};
const card = () => document.querySelector(".decision-model") as HTMLElement;
const calls = (state: ReturnType<typeof seedState>, method: string) =>
  state.calls.filter((c) => c.method === method).map((c) => c.args);

describe("who decides: one list of providers", () => {
  test("Jev is in use while the switch is off, and the five providers share one list", async () => {
    await open(OFF);
    const radios = within(card()).getAllByRole("radio");
    expect(radios.map((r) => r.textContent?.split("\n")[0])).toEqual([
      expect.stringContaining("Jev"),
      expect.stringContaining("OpenRouter"),
      expect.stringContaining("OpenAI"),
      expect.stringContaining("Gemini"),
      expect.stringContaining("Neste servidor"),
    ]);
    expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
    expect(within(card()).getByRole("switch", { name: "Modelo de decisão" }).getAttribute("aria-checked")).toBe(
      "false",
    );
  });

  test("choosing Laya opens its settings, and its action turns it on", async () => {
    const { state } = await open(OFF);
    await click(within(card()).getAllByRole("radio")[4] as Element);
    expect(card().textContent).toContain("O runtime local baixa e carrega o Laya");
    await click(within(card()).getByText("Ativar e baixar o Laya"));
    expect(calls(state, "system.saveDecisionModel")[0]?.[0]).toMatchObject({
      enabled: true,
      provider: "local",
      model: "laya",
    });
  });

  test("an OpenAI key is asked for before it can be turned on", async () => {
    const { state } = await open(OFF);
    await click(within(card()).getAllByRole("radio")[2] as Element);
    const on = within(card()).getByRole("button", { name: "Ativar" }) as HTMLButtonElement;
    expect(on.disabled).toBe(true);
    const key = within(card()).getByLabelText("Chave da API");
    await act(async () => fireEvent.change(key, { target: { value: "sk-test-123" } }));
    await settle(3);
    await click(on);
    expect(calls(state, "system.saveDecisionModel")[0]?.[0]).toMatchObject({
      enabled: true,
      provider: "openai",
      model: "gpt-6-luna",
      apiKey: "sk-test-123",
    });
  });

  test("a provider whose key is kept turns on again without one", async () => {
    const { state } = await open({ ...OFF, provider: "gemini", saved: [{ provider: "gemini", hint: "wxyz" }] });
    await click(within(card()).getAllByRole("radio")[3] as Element);
    expect((within(card()).getByLabelText("Chave da API") as HTMLInputElement).placeholder).toContain("wxyz");
    await click(within(card()).getByText("Ativar"));
    const sent = calls(state, "system.saveDecisionModel")[0]?.[0];
    expect(sent).toMatchObject({ enabled: true, provider: "gemini", model: "gemini-decision-1" });
    expect(sent).not.toHaveProperty("apiKey");
  });

  test("the switch turns the model off again, back to Jev", async () => {
    const { state } = await open(ON);
    await click(within(card()).getByRole("switch", { name: "Modelo de decisão" }));
    expect(calls(state, "system.saveDecisionModel")[0]?.[0]).toEqual({ enabled: false });
  });

  test("an enabled model can be removed, after asking", async () => {
    const { state } = await open(ON);
    await click(within(card()).getByText("Remover"));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("Remover o modelo de decisão?");
    await click(within(dialog).getByRole("button", { name: "Remover" }));
    expect(calls(state, "system.removeDecisionModel")).toHaveLength(1);
  });

  const radio = (name: string) =>
    within(card())
      .getAllByRole("radio")
      .find((r) => r.textContent?.includes(name)) as HTMLElement;

  test("a key typed on one provider is never sent to another", async () => {
    await open(OFF);
    await click(radio("OpenAI"));
    const key = within(card()).getByLabelText("Chave da API") as HTMLInputElement;
    await act(async () => fireEvent.change(key, { target: { value: "sk-test-123" } }));
    await settle(3);
    await click(radio("OpenRouter"));
    const next = within(card()).getByLabelText("Chave da API") as HTMLInputElement;
    expect(next.value).toBe("");
    expect((within(card()).getByRole("button", { name: "Ativar" }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("OpenRouter lists its models and turns on with the chosen one and a pasted key", async () => {
    const { state } = await open(OFF);
    await click(radio("OpenRouter"));
    expect(calls(state, "system.decisionModels")[0]).toEqual(["openrouter"]);
    const on = within(card()).getByRole("button", { name: "Ativar" }) as HTMLButtonElement;
    expect(on.disabled).toBe(true);
    await click(within(card()).getByRole("combobox", { name: "Modelo" }));
    await click(within(document.body).getByRole("option", { name: /LiquidAI/ }));
    const key = within(card()).getByLabelText("Chave da API") as HTMLInputElement;
    expect(key.placeholder).toBe("sk-or-v1-…");
    await act(async () => fireEvent.change(key, { target: { value: "sk-or-v1-abc" } }));
    await settle(3);
    await click(on);
    expect(calls(state, "system.saveDecisionModel")[0]?.[0]).toEqual({
      enabled: true,
      provider: "openrouter",
      model: "liquid/d1.3-ultra",
      apiKey: "sk-or-v1-abc",
    });
  });

  test("the workspace's OpenRouter key turns it on in one press, with the default model", async () => {
    const { state } = await open(OFF, true);
    await click(radio("OpenRouter"));
    expect(card().textContent).toContain("Chave já conectada, terminando em c0de");
    expect(within(card()).queryByLabelText("Chave da API")).toBeNull();
    await click(within(card()).getByRole("button", { name: "Ativar" }));
    expect(calls(state, "system.saveDecisionModel")[0]?.[0]).toEqual({
      enabled: true,
      provider: "openrouter",
      model: "~typesafe/jev-latest",
      orgId: ORG_ID,
      credentialId: OPENROUTER_KEY.id,
    });
    // Another key instead.
    await click(within(card()).getByRole("button", { name: "Usar outra chave" }));
    expect(within(card()).getByLabelText("Chave da API")).toBeTruthy();
  });

  test("a failed list shows its error quietly", async () => {
    const state = seedState({ decisionModel: OFF });
    state.decisionModelList = { models: [], error: "offline" };
    await renderApp(`/org/${ORG_ID}/settings/keys`, { api: createFakeApi(state) });
    await settle(5);
    await click(radio("OpenRouter"));
    expect(card().textContent).toContain("Não foi possível carregar os modelos do OpenRouter: offline");
  });

  test("an install in progress keeps its provider open, not Jev", async () => {
    await open({
      ...OFF,
      provider: "openrouter",
      model: "~typesafe/jev-latest",
      install: { state: "downloading", model: null, progress: 0.2, detail: null, error: null },
    });
    expect(radio("OpenRouter").getAttribute("aria-checked")).toBe("true");
    expect(radio("Jev").getAttribute("aria-checked")).toBe("false");
    expect((within(card()).getByRole("button", { name: "Ativar" }) as HTMLButtonElement).disabled).toBe(true);
  });

  test("a failed install keeps its provider open with the error, and Turn on retries", async () => {
    const { state } = await open({
      ...OFF,
      provider: "gemini",
      model: "gemini-decision-1",
      saved: [{ provider: "gemini", hint: "wxyz" }],
      install: { state: "failed", model: null, progress: 0, detail: null, error: "boom" },
    });
    expect(radio("Gemini").getAttribute("aria-checked")).toBe("true");
    expect(card().textContent).toContain("Não foi possível preparar o modelo: boom");
    await click(within(card()).getByRole("button", { name: "Ativar" }));
    expect(calls(state, "system.saveDecisionModel")[0]?.[0]).toMatchObject({ enabled: true, provider: "gemini" });
  });

  test("switching from Gemini to OpenRouter asks first, then turns it on", async () => {
    const { state } = await open(
      { ...OFF, enabled: true, provider: "gemini", model: "gemini-decision-1", state: "ok" },
      true,
    );
    await click(radio("OpenRouter"));
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    await click(within(dialog).getByRole("button", { name: "Trocar e preparar" }));
    expect(calls(state, "system.saveDecisionModel")[0]?.[0]).toMatchObject({
      enabled: true,
      provider: "openrouter",
      credentialId: OPENROUTER_KEY.id,
    });
  });
});
