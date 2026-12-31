import type { DecisionModel, DecisionProvider, JevKey } from "@agenteschat/client";
import type { TFunction } from "i18next";

export type DecisionChoice = "jev" | DecisionProvider;

/** All decision choices in the order shown on Web and Mobile (ADR 9001 & 9008). */
export const DECISION_CHOICES: readonly DecisionChoice[] = ["jev", "openrouter", "openai", "gemini", "local"];

export const DECISION_CLOUD: Record<"openai" | "gemini", string> = {
  openai: "gpt-6-luna",
  gemini: "gemini-decision-1",
};

export const OPENROUTER_DECISION_DEFAULT = "~typesafe/jev-latest";

export const DECISION_DEFAULTS: Record<DecisionProvider, string> = {
  openrouter: OPENROUTER_DECISION_DEFAULT,
  openai: DECISION_CLOUD.openai,
  gemini: DECISION_CLOUD.gemini,
  local: "laya",
};

export const DECISION_INSTALL_ACTIVE = ["queued", "checking", "deleting", "downloading", "configuring"] as const;

export const JEV_KEY_MIN = 8;

export function isDecisionInstalling(model: DecisionModel | null | undefined): boolean {
  return Boolean(model?.install && (DECISION_INSTALL_ACTIVE as readonly string[]).includes(model.install.state));
}

export function activeDecisionChoice(model: DecisionModel | null | undefined): DecisionChoice {
  return model?.enabled && model.provider ? model.provider : "jev";
}

/**
 * Resolves which model ID is selected for a decision provider:
 * 1. Explicit draft pick for that provider (if still in `listed` when `listed` is non-empty)
 * 2. Saved `current.model` when `current.provider === provider` (if still in `listed` when `listed` is non-empty)
 * 3. For `openrouter`, `OPENROUTER_DECISION_DEFAULT` if present in `listed`, else `listed[0].id`
 * 4. First model returned by `POST /api/app/decision-model/models`, else `DECISION_DEFAULTS[provider]`.
 */
export function resolveDecisionModelId(
  provider: DecisionProvider,
  current: DecisionModel | null | undefined,
  listed: readonly { id: string }[] | undefined,
  pickedByProvider: Partial<Record<DecisionProvider, string>>,
): string {
  const has = (id: string) => !listed || listed.length === 0 || listed.some((m) => m.id === id);
  const picked = pickedByProvider[provider];
  if (picked && has(picked)) return picked;
  if (current?.provider === provider && current.model && has(current.model)) return current.model;
  if (provider === "openrouter" && has(OPENROUTER_DECISION_DEFAULT)) return OPENROUTER_DECISION_DEFAULT;
  return listed?.[0]?.id ?? DECISION_DEFAULTS[provider];
}

export function decisionSummaryLabel(
  t: TFunction,
  model: DecisionModel | null | undefined,
  jev: JevKey | null | undefined,
): string {
  const chosen = activeDecisionChoice(model);
  if (chosen === "jev") {
    const state = jev?.state ?? "off";
    if (state === "off") return t("decision.offHint");
    const word = state === "ok" ? "on" : state;
    return `${t("jev.title")} · ${t(`jev.state.${word}`)}`;
  }
  return [t(`decision.providers.${chosen}`), model?.model ?? null, t(`decision.state.${model?.state ?? "off"}`)]
    .filter(Boolean)
    .join(" · ");
}
