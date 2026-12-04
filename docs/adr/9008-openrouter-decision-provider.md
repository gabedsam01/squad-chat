# 9008. OpenRouter is a decision model provider, and Jev is TypeSafe only

- Status: Accepted
- Date: 2026-12-04
- Builds on: ADR 9001 (the decision model slot), ADR 9006 (production decisions)
- Changes: ADR 0073 §9 (withdrawn), ADR 9001 §2 and §3
- Code: `packages/providers/src/decision/openrouter.ts`, `packages/providers/src/decision/index.ts` (`DECISION_PROVIDERS.openrouter`, `listDecisionModels`), `packages/engine/src/jev-key.ts`, `apps/server/src/routes/app/decision-model.ts`, `apps/web/src/components/ai/DecisionModel.tsx`

## Context

ADR 0073 §9 let Jev's key be an OpenRouter key: the same Jev, called through OpenRouter's Decisions route. ADR 9001
left OpenRouter out of the decision model slot because, when it was written, OpenRouter listed no decision models of
its own. It now lists dozens (`GET https://openrouter.ai/api/v1/models?output_modalities=decisions`: Jev, LiquidAI,
Perplexity, Baseten, Microsoft, Gemini and others), all answering the same typed questions on
`POST https://openrouter.ai/api/alpha/decisions`.

Two places for one key confused the settings screen: an owner with only an OpenRouter key pasted it in the OpenAI row,
which OpenAI refused, and the list looked stuck on the provider it fell back to.

## Decision

1. **OpenRouter is a provider of the decision model slot**, beside OpenAI, Gemini and the local runtime. Its key is
   sealed in `instance_decision_model` like the others (migration `decision-model-openrouter` widens the provider
   check). The owner may also turn it on with the workspace's own OpenRouter key (`PUT /api/app/decision-model` with
   `orgId` and `credentialId`): a copy, under the same rule Jev's copy had (`manage_credentials`, OpenRouter's, no
   endpoint, not revoked).
2. **Its models are read live** from OpenRouter's list filtered by `output_modalities=decisions`, never hard-coded.
   `~typesafe/jev-latest` is the default and the only entry kept when the list can't be read. What a model reads
   (text, pictures) comes from the list's `input_modalities`.
3. **The wire.** The state goes as a list of parts: the text, then each picture's name and its data URL
   (`image_url`). The questions and the answers are TypeSafe's shapes. Cost is OpenRouter's own `usage.cost` per call,
   else the slot's fallback price.
4. **Jev is TypeSafe only.** Jev's key is a TypeSafe key: an `sk-or-` key is refused when saved and never called with
   when it is already stored or set in `TYPESAFE_API_KEY`, so Jev reads as off-with-a-refused-key and the next step
   decides. The setup's `--typesafe-key` takes TypeSafe keys only.
5. **The list on the screen** reads Jev (TypeSafe), OpenRouter, OpenAI, Gemini, then this server (local). A provider
   that is being prepared, or whose preparation failed, stays open with its progress or its error and a retry, instead
   of the list falling back to Jev.

## Consequences

- A server whose Jev key was an OpenRouter key loses Jev until its owner turns that key on in the OpenRouter row (one
  press when the workspace has the key) or adds a TypeSafe key.
- Box questions are unaffected: ADR 9006 already answers screen targets by choice, never box.
- Any decision model OpenRouter adds shows up without a release.
