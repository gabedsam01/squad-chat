import { describe, expect, test } from "bun:test";
import type { DecisionModel, JevKey } from "@agenteschat/client";
import { asked, press, pressable, seedState, show, type, until, words } from "../render";

const { DecisionModelScreen } = await import("../../src/features/ai/DecisionModelScreen");
const { AutoModelsRow } = await import("../../src/features/ai/AutoModelsRow");
const { SheetHostProvider } = await import("../../src/features/shared/SheetHost");

const OFF_MODEL: DecisionModel = {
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

const OFF_JEV: JevKey = {
  source: null,
  state: "off",
  hint: null,
  month: { decisions: 0, costUsd: 0 },
};

const DECISION_LISTS = {
  openrouter: {
    models: [
      { provider: "openrouter" as const, id: "~typesafe/jev-latest", label: "TypeSafe: Jev Latest", inputs: ["text"] },
      { provider: "openrouter" as const, id: "liquid/d1.3-ultra", label: "LiquidAI: d1.3-ultra", inputs: ["text"] },
      {
        provider: "openrouter" as const,
        id: "google/gemini-decision-1",
        label: "Google: Gemini Decision 1",
        inputs: ["text", "image"],
      },
    ],
  },
  openai: {
    models: [{ provider: "openai" as const, id: "gpt-6-luna", label: "GPT-6 Luna", inputs: ["text", "image"] }],
  },
  gemini: {
    models: [
      {
        provider: "gemini" as const,
        id: "gemini-decision-1",
        label: "Gemini Decision 1",
        inputs: ["text", "image", "audio", "video", "file"],
      },
    ],
  },
  local: {
    models: [{ provider: "local" as const, id: "laya", label: "Laya", inputs: ["text"] }],
  },
};

async function openDecision(decisionModel: DecisionModel = OFF_MODEL) {
  const state = seedState({ decisionModel, jev: OFF_JEV });
  await show(<DecisionModelScreen />, {
    state,
    server: (server) => {
      server.system = {
        ...server.system,
        decisionModels: async (provider) => {
          state.calls.push({ method: "system.decisionModels", args: [provider] });
          return DECISION_LISTS[provider];
        },
      };
    },
  });
  return { state };
}

describe("DecisionModelScreen multi-provider & multi-model support", () => {
  test("shows the Decision model switch and all five providers directly in one list", async () => {
    await openDecision();
    expect(pressable("Decision model")).toBeTruthy();
    for (const label of ["Jev", "OpenRouter", "OpenAI", "Gemini", "On this server"]) {
      expect(pressable(label)).toBeTruthy();
    }
  });

  test("OpenRouter lists live decision models, lets you choose one, and activates it", async () => {
    const { state } = await openDecision();
    await press("OpenRouter");
    await until(() => expect(asked(state, "system.decisionModels")).toEqual([["openrouter"]]));
    await press("TypeSafe: Jev Latest");
    await press("LiquidAI: d1.3-ultra");
    expect(words()).toContain("LiquidAI: d1.3-ultra");
    expect(pressable("Turn on")).toBeNull();
    await type("API key", "sk-or-v1-test-key");
    await press("Turn on");
    await until(() => expect(asked(state, "system.saveDecisionModel")).toHaveLength(1));
    expect(asked(state, "system.saveDecisionModel")[0]?.[0]).toEqual({
      enabled: true,
      provider: "openrouter",
      model: "liquid/d1.3-ultra",
      apiKey: "sk-or-v1-test-key",
    });
  });

  test("changing the model while OpenRouter is already active reveals Turn on and saves the new model", async () => {
    const { state } = await openDecision({
      ...OFF_MODEL,
      source: "settings",
      enabled: true,
      provider: "openrouter",
      model: "~typesafe/jev-latest",
      saved: [{ provider: "openrouter", hint: "1234" }],
      state: "ok",
    });
    await until(() => expect(words()).toContain("TypeSafe: Jev Latest"));
    await press("TypeSafe: Jev Latest");
    await press("Google: Gemini Decision 1");
    await press("Turn on");
    await until(() => expect(asked(state, "system.saveDecisionModel")).toHaveLength(1));
    expect(asked(state, "system.saveDecisionModel")[0]?.[0]).toEqual({
      enabled: true,
      provider: "openrouter",
      model: "google/gemini-decision-1",
    });
  });

  test("OpenAI, Gemini, and local Laya each display their model and activate with the right provider", async () => {
    const { state } = await openDecision();
    await press("OpenAI");
    await until(() => expect(words()).toContain("GPT-6 Luna"));
    await type("API key", "sk-openai-123");
    await press("Turn on");
    await until(() => expect(asked(state, "system.saveDecisionModel")).toHaveLength(1));
    expect(asked(state, "system.saveDecisionModel")[0]?.[0]).toEqual({
      enabled: true,
      provider: "openai",
      model: "gpt-6-luna",
      apiKey: "sk-openai-123",
    });

    const gemini = await openDecision();
    await press("Gemini");
    await until(() => expect(words()).toContain("Gemini Decision 1"));
    await type("API key", "AQ.gemini-123");
    await press("Turn on");
    await until(() => expect(asked(gemini.state, "system.saveDecisionModel")).toHaveLength(1));
    expect(asked(gemini.state, "system.saveDecisionModel")[0]?.[0]).toEqual({
      enabled: true,
      provider: "gemini",
      model: "gemini-decision-1",
      apiKey: "AQ.gemini-123",
    });

    const local = await openDecision();
    await press("On this server");
    await until(() => expect(words()).toContain("Laya"));
    await press("Turn on and download Laya");
    await until(() => expect(asked(local.state, "system.saveDecisionModel")).toHaveLength(1));
    expect(asked(local.state, "system.saveDecisionModel")[0]?.[0]).toEqual({
      enabled: true,
      provider: "local",
      model: "laya",
    });
  });
});

describe("AutoModelsRow multi-provider support", () => {
  test("shows Models for Automatic for a workspace without OpenRouter keys", async () => {
    const state = seedState();
    expect(state.credentials.some((c) => c.provider === "openrouter")).toBe(false);
    await show(
      <SheetHostProvider>
        <AutoModelsRow />
      </SheetHostProvider>,
      { state },
    );
    await until(() => expect(pressable("Models for Automatic")).toBeTruthy());
    await press("Models for Automatic");
    await until(() => expect(words()).toContain("Quick tasks"));
    expect(words()).toContain("Everyday work");
    expect(words()).toContain("Hard work");
  });
});
