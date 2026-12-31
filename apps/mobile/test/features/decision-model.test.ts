import { describe, expect, test } from "bun:test";
import type { DecisionModel, JevKey } from "@agenteschat/client";
import type { TFunction } from "i18next";
import {
  activeDecisionChoice,
  DECISION_CHOICES,
  DECISION_CLOUD,
  DECISION_DEFAULTS,
  decisionSummaryLabel,
  isDecisionInstalling,
  JEV_KEY_MIN,
  OPENROUTER_DECISION_DEFAULT,
  resolveDecisionModelId,
} from "../../src/features/ai/decision-logic";

const t = ((key: string) => key) as unknown as TFunction;

const baseModel: DecisionModel = {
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

const baseJev: JevKey = {
  source: null,
  state: "off",
  hint: null,
  month: { decisions: 0, costUsd: 0 },
};

describe("decision model helpers", () => {
  test("constants match the server decision slot contract across all providers", () => {
    expect(DECISION_CHOICES).toEqual(["jev", "openrouter", "openai", "gemini", "local"]);
    expect(DECISION_CLOUD).toEqual({ openai: "gpt-6-luna", gemini: "gemini-decision-1" });
    expect(OPENROUTER_DECISION_DEFAULT).toBe("~typesafe/jev-latest");
    expect(DECISION_DEFAULTS).toEqual({
      openrouter: "~typesafe/jev-latest",
      openai: "gpt-6-luna",
      gemini: "gemini-decision-1",
      local: "laya",
    });
    expect(JEV_KEY_MIN).toBe(8);
  });

  test("activeDecisionChoice defaults to jev when disabled or missing", () => {
    expect(activeDecisionChoice(null)).toBe("jev");
    expect(activeDecisionChoice(baseModel)).toBe("jev");
    expect(activeDecisionChoice({ ...baseModel, provider: "openrouter", enabled: false })).toBe("jev");
    expect(activeDecisionChoice({ ...baseModel, provider: "openrouter", enabled: true })).toBe("openrouter");
    expect(activeDecisionChoice({ ...baseModel, provider: "local", enabled: true })).toBe("local");
  });

  test("resolveDecisionModelId tracks each provider separately and falls back safely", () => {
    const orListed = [{ id: "liquid/d1.3-ultra" }, { id: "~typesafe/jev-latest" }, { id: "google/gemini-decision-1" }];
    expect(resolveDecisionModelId("openrouter", baseModel, orListed, {})).toBe("~typesafe/jev-latest");
    expect(resolveDecisionModelId("openrouter", baseModel, orListed, { openrouter: "liquid/d1.3-ultra" })).toBe(
      "liquid/d1.3-ultra",
    );
    expect(
      resolveDecisionModelId(
        "openrouter",
        { ...baseModel, provider: "openrouter", model: "google/gemini-decision-1" },
        orListed,
        {},
      ),
    ).toBe("google/gemini-decision-1");
    // Retired draft/current falls back to default if listed, else first listed model.
    expect(
      resolveDecisionModelId(
        "openrouter",
        { ...baseModel, provider: "openrouter", model: "retired/model" },
        [{ id: "liquid/d1.3-ultra" }],
        { openrouter: "gone/model" },
      ),
    ).toBe("liquid/d1.3-ultra");
    // Per-provider draft picks never leak across providers.
    expect(
      resolveDecisionModelId("openai", baseModel, [{ id: "gpt-6-luna" }], { openrouter: "liquid/d1.3-ultra" }),
    ).toBe("gpt-6-luna");
    expect(resolveDecisionModelId("gemini", baseModel, undefined, {})).toBe("gemini-decision-1");
    expect(resolveDecisionModelId("local", baseModel, [{ id: "laya" }], {})).toBe("laya");
  });

  test("isDecisionInstalling identifies active installation states only", () => {
    expect(isDecisionInstalling(null)).toBe(false);
    expect(isDecisionInstalling(baseModel)).toBe(false);
    for (const state of ["queued", "checking", "deleting", "downloading", "configuring"] as const) {
      expect(
        isDecisionInstalling({
          ...baseModel,
          install: { state, model: null, progress: 0, detail: null, error: null },
        }),
      ).toBe(true);
    }
    for (const state of ["idle", "failed"] as const) {
      expect(
        isDecisionInstalling({
          ...baseModel,
          install: { state, model: null, progress: 0, detail: null, error: null },
        }),
      ).toBe(false);
    }
  });

  test("decisionSummaryLabel shows offHint when nothing is active and names provider, model, and state", () => {
    expect(decisionSummaryLabel(t, baseModel, { ...baseJev, state: "off" })).toBe("decision.offHint");
    expect(decisionSummaryLabel(t, baseModel, { ...baseJev, state: "ok" })).toBe("jev.title · jev.state.on");
    expect(decisionSummaryLabel(t, baseModel, { ...baseJev, state: "no_credit" })).toBe(
      "jev.title · jev.state.no_credit",
    );
    expect(
      decisionSummaryLabel(
        t,
        { ...baseModel, enabled: true, provider: "gemini", model: "gemini-decision-1", state: "ok" },
        baseJev,
      ),
    ).toBe("decision.providers.gemini · gemini-decision-1 · decision.state.ok");
    expect(
      decisionSummaryLabel(
        t,
        { ...baseModel, enabled: true, provider: "openrouter", model: "liquid/d1.3-ultra", state: "ok" },
        baseJev,
      ),
    ).toBe("decision.providers.openrouter · liquid/d1.3-ultra · decision.state.ok");
  });
});
