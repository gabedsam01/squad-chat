import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { sealSecret } from "@agenteschat/engine";
import { browser, createTestServer, signUp, type TestServer } from "./harness";

let t: TestServer | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** A provider key sealed as Provider keys keeps it, written straight to its table. */
async function providerKey(t: TestServer, orgId: string, provider: string, apiKey: string) {
  const id = crypto.randomUUID();
  const sealed = await sealSecret(t.adapters.keyWrapper, apiKey, `provider-credential|${orgId}|${id}`);
  await t.db.insert(schema.providerCredentials).values({
    id,
    orgId,
    provider,
    label: provider,
    secretCiphertext: sealed.ciphertext,
    wrappedDataKey: sealed.wrappedDataKey,
    kekId: sealed.kekId,
    keyHint: apiKey.slice(-4),
  });
  return id;
}

async function server() {
  // OpenRouter answers every call with an empty decision: enough for the key to be saved.
  const decisionFetch = (async () => Response.json({ answers: {} })) as unknown as typeof fetch;
  t = await createTestServer({ env: { ALLOW_SIGNUP: "true" }, decisionFetch });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const other = browser(t);
  await signUp(other, "other@example.com");
  const acme = (
    (await (await owner("/api/app/organizations", { json: { name: "Acme" } })).json()) as {
      organization: { id: string };
    }
  ).organization.id;
  const beta = (
    (await (await other("/api/app/organizations", { json: { name: "Beta" } })).json()) as {
      organization: { id: string };
    }
  ).organization.id;
  return { t, owner, other, acme, beta };
}

const save = (b: ReturnType<typeof browser>, json: Record<string, unknown>) =>
  b("/api/app/decision-model", { method: "PUT", json });

test("OpenRouter is saved as the decision provider with a pasted key, which is never returned", async () => {
  const { owner } = await server();
  const res = await save(owner, { enabled: true, provider: "openrouter", apiKey: "sk-or-v1-pasted_do_not_leak_1a2b" });
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain("do_not_leak");
  expect(JSON.parse(text)).toMatchObject({ provider: "openrouter", model: "~typesafe/jev-latest", hint: "1a2b" });
});

test("the workspace's own OpenRouter key is copied; another provider's is a 404, no permission a 403", async () => {
  const { t, owner, acme, beta } = await server();
  const own = await providerKey(t, acme, "openrouter", "sk-or-v1-workspace_do_not_leak_3c4d");
  const ok = await save(owner, { enabled: true, provider: "openrouter", orgId: acme, credentialId: own });
  expect(ok.status).toBe(200);
  const text = await ok.text();
  expect(text).not.toContain("do_not_leak");
  expect(JSON.parse(text)).toMatchObject({ provider: "openrouter", hint: "3c4d" });
  const audit = await t.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "decision_model.saved"));
  expect(audit.find((r) => r.orgId === acme)?.details).toMatchObject({ fromOrgId: acme, fromCredentialId: own });

  const anthropic = await providerKey(t, acme, "anthropic", "sk-ant-api03-not_openrouter_5e6f");
  expect((await save(owner, { provider: "openrouter", orgId: acme, credentialId: anthropic })).status).toBe(404);
  // A workspace the owner isn't in: its keys aren't theirs to hand over.
  const betaKey = await providerKey(t, beta, "openrouter", "sk-or-v1-other_workspace_9c0d");
  expect((await save(owner, { provider: "openrouter", orgId: beta, credentialId: betaKey })).status).toBe(403);
  // Both or neither.
  expect((await save(owner, { provider: "openrouter", orgId: acme })).status).toBe(400);
});
