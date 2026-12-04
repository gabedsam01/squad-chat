import { usdToNanoUsd } from "../catalog";
import { baseOf, requestJson } from "./http";
import { answersOf } from "./systemone";
import {
  type DecisionCall,
  DecisionError,
  type DecisionModality,
  type DecisionModelInfo,
  type DecisionResult,
} from "./types";

/**
 * OpenRouter's Decisions API (ADR 9008, on ADR 9001): POST /api/alpha/decisions with the typed questions as they are,
 * and the state as a list of parts (text, then each picture's name and its data URL). The model list is OpenRouter's
 * own, read live. https://openrouter.ai/docs
 */

const ATTRIBUTION = { "HTTP-Referer": "https://agentes.chat", "X-OpenRouter-Title": "squadchat" };

const stateOf = (call: DecisionCall) => {
  const parts: unknown[] = [typeof call.state === "string" ? call.state : JSON.stringify(call.state)];
  for (const [name, asset] of Object.entries(call.assets ?? {})) {
    if (!asset.mediaType.startsWith("image/"))
      throw new DecisionError("OpenRouter's decisions read text and pictures only", "unchecked");
    parts.push(name, { type: "image_url", image_url: { url: `data:${asset.mediaType};base64,${asset.data}` } });
  }
  return parts;
};

export interface OpenRouterOptions {
  baseURL?: string;
  apiKey: string;
  timeoutMs?: number;
  http?: typeof fetch;
}

/** One POST /api/alpha/decisions: its typed answers, normalized, and the cost OpenRouter reports. */
export async function openRouterDecision(options: OpenRouterOptions, call: DecisionCall): Promise<DecisionResult> {
  const base = baseOf(options.baseURL, "https://openrouter.ai");
  const reply = await requestJson(
    "openrouter",
    `${base}/api/alpha/decisions`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.apiKey}`,
        ...ATTRIBUTION,
      },
      body: JSON.stringify({ model: call.model, state: stateOf(call), questions: call.questions }),
    },
    options.timeoutMs ?? 3000,
    options.apiKey,
    options.http,
  );
  const json = (reply.body ?? {}) as {
    model?: unknown;
    answers?: Record<string, unknown>;
    usage?: { input_tokens?: unknown; prompt_tokens?: unknown; cost?: unknown };
  };
  if (!json.answers || typeof json.answers !== "object")
    throw new DecisionError("the decision model answered without answers", "down", reply.status);
  const input = json.usage?.input_tokens ?? json.usage?.prompt_tokens;
  const cost = json.usage?.cost;
  return {
    model: typeof json.model === "string" ? json.model : call.model,
    answers: answersOf(call.questions, json.answers),
    usage: {
      inputTokens: typeof input === "number" ? input : 0,
      outputTokens: 0,
      ...(typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? { costNanoUsd: usdToNanoUsd(cost) } : {}),
    },
  };
}

/** The decision models OpenRouter lists now. Throws when the list can't be read. */
export async function listOpenRouterDecisionModels(http: typeof fetch = fetch): Promise<DecisionModelInfo[]> {
  const res = await http("https://openrouter.ai/api/v1/models?output_modalities=decisions", {
    headers: ATTRIBUTION,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`OpenRouter answered ${res.status}`);
  const rows = ((await res.json()) as { data?: unknown }).data;
  if (!Array.isArray(rows)) throw new Error("OpenRouter's model list has no data");
  const out: DecisionModelInfo[] = [];
  for (const row of rows) {
    const r = (row ?? {}) as { id?: unknown; name?: unknown; architecture?: { input_modalities?: unknown } };
    if (typeof r.id !== "string" || !r.id) continue;
    const given = Array.isArray(r.architecture?.input_modalities) ? r.architecture.input_modalities : [];
    const inputs = (["text", "image"] as DecisionModality[]).filter((m) => given.includes(m));
    out.push({
      provider: "openrouter",
      id: r.id,
      label: typeof r.name === "string" && r.name ? r.name : r.id,
      inputs: inputs.length ? inputs : ["text"],
      site: `https://openrouter.ai/${r.id.replace(/^~/, "").replace(/:free$/, "")}`,
    });
  }
  return out;
}
