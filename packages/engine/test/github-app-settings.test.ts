import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { eq, schema } from "@agenteschat/db";
import {
  appTokenForRepo,
  completeGitHubAppInstall,
  convertGitHubAppManifest,
  createGitHubAppSettings,
  createLocalKeyWrapper,
  GITHUB_APP_EVENTS,
  type GitHubAppConfig,
  githubAppManifest,
  issueGitHubLinkState,
  issueManifestState,
  linkRedirectUri,
  missingGitHubAppEvents,
  readGitHubLinkState,
  readManifestState,
  startGitHubAppInstall,
} from "../src";
import { type Fixture, SECRET, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  // The manifest tests use no database: close each fixture once.
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const SLUG = "agentes-chat-example";
const PAGE = "https://github.com/apps/agentes-chat-example";
const MADE: GitHubAppConfig = {
  appId: "777",
  privateKey: PEM,
  slug: SLUG,
  clientId: "Iv1.made",
  clientSecret: "made-client-secret-value",
  webhookSecret: "made-hook-secret-value",
  htmlUrl: PAGE,
};
const API = "https://api.github.test";

const settingsOf = (fx: Fixture, extra: { env?: GitHubAppConfig | null; now?: () => number } = {}) =>
  createGitHubAppSettings({
    db: fx.db,
    keyWrapper: createLocalKeyWrapper(SECRET),
    keyWrappers: [createLocalKeyWrapper(SECRET)],
    env: extra.env ?? null,
    now: extra.now,
  });

describe("each workspace's GitHub App (ADR 0156)", () => {
  test("its callback URLs: an admin's additions are kept beside the manifest's, and another process reads them", async () => {
    f = await setup();
    const settings = settingsOf(f);
    await settings.ready();
    expect(
      await settings.addCallbacks(f.org.id, ["https://chat.example.com/api/app/github-app/callback"], f.owner.id),
    ).toBe(false);
    const old = "https://agentes-mini.tail1234.ts.net:8443/api/app/github-app/callback";
    const now = "https://agentes-mini.tail1234.ts.net/api/app/github-app/callback";
    await settings.save(f.org.id, { ...MADE, callbackUrls: [old] }, f.owner.id);
    expect(await settings.addCallbacks(f.org.id, [now, old], f.owner.id)).toBe(true);
    expect(settings.current(f.org.id)?.callbackUrls).toEqual([old, now]);
    const elsewhere = settingsOf(f);
    await elsewhere.ready();
    expect(elsewhere.current(f.org.id)).toMatchObject({ appId: MADE.appId, callbackUrls: [old, now] });
    await expect(settingsOf(f, { env: MADE }).addCallbacks(f.org.id, [now], f.owner.id)).rejects.toMatchObject({
      code: "github_app_env",
    });
  });

  test("where linking sends a person back: here when GitHub has it or nobody knows, else another port of this name on a native server", () => {
    const site = "https://agentes-mini.tail1234.ts.net";
    const here = `${site}/api/app/github-app/callback`;
    const port = `${site}:8443/api/app/github-app/callback`;
    const native = (publicUrl: string, registered: string[] | null) => linkRedirectUri(publicUrl, registered, true);
    expect(native(site, null)).toBe(here);
    expect(native(`${site}/`, [port, here])).toBe(here);
    expect(native(site, [port])).toBe(port);
    expect(native(`${site}:8443`, [here])).toBe(here);
    expect(native(site, ["https://other.tail1234.ts.net/api/app/github-app/callback"])).toBeNull();
    expect(native(site, ["http://agentes-mini.tail1234.ts.net:3000/api/app/github-app/callback"])).toBeNull();
    expect(native("http://localhost:3001", ["http://localhost:3000/api/app/github-app/callback"])).toBeNull();
    expect(native(site, ["not a url"])).toBeNull();
    // Elsewhere nothing sends another port here: it may be another service, which would get the code.
    expect(linkRedirectUri(site, [port], false)).toBeNull();
    expect(linkRedirectUri(site, [port, here], false)).toBe(here);
    expect(linkRedirectUri(site, null, false)).toBe(here);
  });

  test("env wins: it is the app, and nothing is saved over it", async () => {
    f = await setup();
    const env = { ...MADE, appId: "1", slug: "env-app" };
    const settings = settingsOf(f, { env });
    await settings.ready();
    expect(settings.current(f.org.id)).toBe(env);
    expect(await settings.view(f.org.id)).toEqual({ source: "env", slug: "env-app", htmlUrl: PAGE, state: "ok" });
    await expect(settings.save(f.org.id, MADE, f.owner.id)).rejects.toMatchObject({ code: "github_app_env" });
    await expect(settings.remove(f.org.id, f.owner.id)).rejects.toMatchObject({ code: "github_app_env" });
    expect(await f.db.select().from(schema.orgGithubApps)).toEqual([]);
  });

  test("an app made from Settings is sealed per workspace, only its slug and page show, and its workspace's log has it", async () => {
    f = await setup();
    const [otherOrg] = await f.db.insert(schema.organizations).values({ name: "Globex" }).returning();
    const otherOrgId = otherOrg?.id ?? "";
    const settings = settingsOf(f);
    await settings.ready();
    expect(settings.current(f.org.id)).toBeNull();
    expect(await settings.view(f.org.id)).toEqual({ source: null, slug: null, htmlUrl: null, state: "off" });
    const view = await settings.save(f.org.id, MADE, f.owner.id);
    expect(view).toEqual({ source: "settings", slug: SLUG, htmlUrl: PAGE, state: "ok" });
    expect(settings.current(f.org.id)).toEqual(MADE);
    // The other workspace stays completely isolated.
    expect(settings.current(otherOrgId)).toBeNull();
    expect(await settings.view(otherOrgId)).toEqual({ source: null, slug: null, htmlUrl: null, state: "off" });

    const raw = JSON.stringify(await f.db.select().from(schema.orgGithubApps));
    for (const secret of [PEM.slice(40, 80), MADE.clientSecret, MADE.webhookSecret]) expect(raw).not.toContain(secret);
    expect(JSON.stringify(view)).not.toContain(MADE.clientSecret);
    const saved = await f.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "github_app.settings_saved"));
    expect(saved.map((a) => ({ orgId: a.orgId, details: a.details }))).toEqual([
      { orgId: f.org.id, details: { slug: MADE.slug } },
    ]);

    // A second workspace saves its own distinct app; removing the first never touches the second.
    const otherApp: GitHubAppConfig = {
      ...MADE,
      appId: "888",
      slug: "globex-agents",
      webhookSecret: "globex-hook-secret-val",
    };
    await settings.save(otherOrgId, otherApp, f.owner.id);
    expect(await settings.remove(f.org.id, f.owner.id)).toEqual({
      source: null,
      slug: null,
      htmlUrl: null,
      state: "off",
    });
    expect(settings.current(f.org.id)).toBeNull();
    expect(settings.current(otherOrgId)).toEqual(otherApp);
    expect((await f.db.select().from(schema.orgGithubApps)).map((r) => r.orgId)).toEqual([otherOrgId]);
  });

  test("migrates a legacy instance_secrets row only to workspaces with installations", async () => {
    f = await setup();
    const [otherOrg] = await f.db.insert(schema.organizations).values({ name: "Globex" }).returning();
    const otherOrgId = otherOrg?.id ?? "";
    const wrapper = createLocalKeyWrapper(SECRET);
    const { sealSecret } = await import("../src/crypto");
    const sealed = await sealSecret(wrapper, JSON.stringify(MADE), "instance-secret|github_app");
    await f.db.insert(schema.instanceSecrets).values({
      name: "github_app",
      keyHint: SLUG,
      ...sealed,
      updatedBy: f.owner.id,
    });
    await f.db
      .insert(schema.githubAppInstallations)
      .values({ orgId: f.org.id, installationId: 42, accountLogin: "acme", accountType: "Organization" });

    const settings = settingsOf(f);
    await settings.ready();
    expect(await settings.forOrg(f.org.id)).toEqual(MADE);
    expect(await settings.forOrg(otherOrgId)).toBeNull();
    expect(await f.db.select().from(schema.instanceSecrets)).toEqual([]);
  });

  test("matchWebhook selects only the workspace whose app signed the payload", async () => {
    f = await setup();
    const [otherOrg] = await f.db.insert(schema.organizations).values({ name: "Globex" }).returning();
    const otherOrgId = otherOrg?.id ?? "";
    const settings = settingsOf(f);
    const appA: GitHubAppConfig = { ...MADE, appId: "101", slug: "acme-app", webhookSecret: "secret-a" };
    const appB: GitHubAppConfig = { ...MADE, appId: "202", slug: "globex-app", webhookSecret: "secret-b" };
    await settings.save(f.org.id, appA, f.owner.id);
    await settings.save(otherOrgId, appB, f.owner.id);
    const { createHmac } = await import("node:crypto");
    const raw = JSON.stringify({ action: "ping" });
    const sig = (s: string) => `sha256=${createHmac("sha256", s).update(raw).digest("hex")}`;
    expect(await settings.hasWebhook()).toBe(true);
    expect(await settings.matchWebhook(raw, sig("secret-a"), "101")).toEqual({ orgId: f.org.id, app: appA });
    expect(await settings.matchWebhook(raw, sig("secret-b"), "202")).toEqual({ orgId: otherOrgId, app: appB });
    expect(await settings.matchWebhook(raw, sig("wrong"), "101")).toBeNull();
  });

  test("another server sees a save within its next read, a minute later; one that can't open it says so", async () => {
    f = await setup();
    let now = 1_000_000;
    const other = settingsOf(f, { now: () => now });
    await other.ready();
    await settingsOf(f).save(f.org.id, MADE, f.owner.id);
    expect(other.current(f.org.id)).toBeNull();
    now += 61_000;
    await other.view(f.org.id);
    expect(other.current(f.org.id)).toEqual(MADE);

    const elsewhere = createGitHubAppSettings({
      db: f.db,
      keyWrapper: createLocalKeyWrapper("another-secret".padEnd(48, "y")),
      keyWrappers: [createLocalKeyWrapper("another-secret".padEnd(48, "y"))],
      env: null,
    });
    expect(await elsewhere.view(f.org.id)).toMatchObject({ source: "settings", slug: MADE.slug, state: "invalid" });
    expect(elsewhere.current(f.org.id)).toBeNull();
  });

  test("a changed app forgets the tokens the last one minted", async () => {
    f = await setup();
    let minted = 0;
    const github = {
      apiUrl: API,
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        const acme = { id: 50, login: "acme", type: "Organization" };
        if (url.endsWith("/user/installations?per_page=100&page=1")) {
          return Response.json({ installations: [{ id: 5, account: acme }] });
        }
        if (url.endsWith("/user/memberships/orgs/acme")) return Response.json({ state: "active", role: "admin" });
        if (url.endsWith("/app/installations/5")) {
          return Response.json({ id: 5, account: acme, created_at: new Date().toISOString() });
        }
        if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "user-token" });
        if (url.endsWith("/repos/acme/app/installation")) return Response.json({ id: 5 });
        if (url.endsWith("/access_tokens")) {
          minted++;
          return Response.json({ token: `ghs_${minted}`, expires_at: new Date(Date.now() + 3600_000).toISOString() });
        }
        return new Response("unexpected", { status: 500 });
      }) as typeof fetch,
    };
    const settings = settingsOf(f);
    await settings.save(f.org.id, MADE, f.owner.id);
    const deps = {
      db: f.db,
      keyWrappers: [createLocalKeyWrapper(SECRET)],
      app: MADE,
      http: { ...github, webUrl: "https://github.test" },
    };
    const { state } = await startGitHubAppInstall(deps, f.owner.id, f.org.id);
    await completeGitHubAppInstall(deps, f.owner, { state, code: "c", installationId: 5 });
    const tenant = { db: f.db, orgId: f.org.id };
    expect(await appTokenForRepo(MADE, github, tenant, "acme", "app", { contents: "read" })).toBe("ghs_1");
    expect(await appTokenForRepo(MADE, github, tenant, "acme", "app", { contents: "read" })).toBe("ghs_1");
    await settings.save(f.org.id, { ...MADE, appId: "778" }, f.owner.id);
    expect(await appTokenForRepo(MADE, github, tenant, "acme", "app", { contents: "read" })).toBe("ghs_2");
  });
});

describe("GitHub's manifest flow", () => {
  test("the manifest asks what squadchat's own app has, at this server's addresses", () => {
    const manifest = githubAppManifest("https://chat.example.com/");
    expect(manifest).toMatchObject({
      name: "squadchat (chat.example.com)",
      url: "https://chat.example.com",
      redirect_url: "https://chat.example.com/api/app/github-app/manifest/callback",
      callback_urls: ["https://chat.example.com/api/app/github-app/callback"],
      request_oauth_on_install: true,
      public: true,
      hook_attributes: { url: "https://chat.example.com/api/github-app/webhook", active: true },
    });
    // Exactly squadchat's own app, by GitHub's manifest names: write on the repository permissions agents use,
    // metadata read; an organization's members read and Projects write. Never Codespaces, nor an organization's
    // administration, secrets, variables, runners or webhooks.
    expect(manifest.default_permissions).toEqual({
      actions: "write",
      administration: "write",
      attestations: "write",
      checks: "write",
      security_events: "write",
      statuses: "write",
      contents: "write",
      repository_custom_properties: "write",
      vulnerability_alerts: "write",
      dependabot_secrets: "write",
      deployments: "write",
      discussions: "write",
      environments: "write",
      issues: "write",
      merge_queues: "write",
      packages: "write",
      pages: "write",
      repository_projects: "write",
      pull_requests: "write",
      repository_advisories: "write",
      secret_scanning_alerts: "write",
      secrets: "write",
      actions_variables: "write",
      repository_hooks: "write",
      workflows: "write",
      metadata: "read",
      members: "read",
      organization_projects: "write",
    });
    // What agents hear on GitHub: comments, reviews and items on what they worked on, or naming the app, and checks
    // that fail on their own branches.
    expect(manifest.default_events).toEqual([
      "issues",
      "issue_comment",
      "pull_request",
      "pull_request_review",
      "pull_request_review_comment",
      "pull_request_review_thread",
      "discussion",
      "discussion_comment",
      "check_run",
    ]);
    // Where GitHub can't reach the server, no webhook and no events: GitHub refuses the app over either.
    const local = githubAppManifest("http://localhost:3000", undefined, false);
    expect(local).not.toHaveProperty("hook_attributes");
    expect(local).not.toHaveProperty("default_events");
    expect(local.default_permissions).toEqual(manifest.default_permissions);
    // A long host keeps the name within GitHub's 34 characters.
    expect(githubAppManifest("https://agents.a-very-long-company-name.example").name.length).toBeLessThanOrEqual(34);
  });

  test("an app made without the events agents hear says which to tick, and where on GitHub", async () => {
    const answers = (events: string[], owner = { login: "acme", type: "Organization" }) => ({
      fetch: (async () => Response.json({ slug: SLUG, events, owner })) as unknown as typeof fetch,
      apiUrl: API,
    });
    const all = [...GITHUB_APP_EVENTS];
    expect(await missingGitHubAppEvents(MADE, answers([]))).toEqual({
      missing: all,
      url: `https://github.com/organizations/acme/settings/apps/${SLUG}/permissions`,
    });
    expect(await missingGitHubAppEvents(MADE, answers([...all, "push"]))).toBeNull();
    const personal = await missingGitHubAppEvents(MADE, answers(["issues"], { login: "ana-gh", type: "User" }));
    expect(personal).toEqual({
      missing: all.filter((e) => e !== "issues"),
      url: `https://github.com/settings/apps/${SLUG}/permissions`,
    });
    // GitHub didn't answer: nothing to say.
    const down = { fetch: (async () => new Response("down", { status: 502 })) as unknown as typeof fetch, apiUrl: API };
    expect(await missingGitHubAppEvents(MADE, down)).toBeNull();
  });

  test("its state: the person, workspace and landing, signed, for an hour", () => {
    const now = Date.now();
    const state = issueManifestState(SECRET, { userId: "u1", orgId: "org-1", returnTo: "/settings/connectors" }, now);
    expect(readManifestState(SECRET, state, now)).toEqual({
      userId: "u1",
      orgId: "org-1",
      returnTo: "/settings/connectors",
    });
    expect(readManifestState(SECRET, state, now + 3601_000)).toBeNull();
    expect(readManifestState("another-secret".padEnd(48, "z"), state, now)).toBeNull();
    const [body = "", mac = ""] = state.split(".");
    const forged = Buffer.from(JSON.stringify({ u: "u2", g: "org-1", r: "/", e: now / 1000 + 60 })).toString(
      "base64url",
    );
    expect(readManifestState(SECRET, `${forged}.${mac}`, now)).toBeNull();
    expect(readManifestState(SECRET, `${body}.`, now)).toBeNull();
    expect(readManifestState(SECRET, "garbage", now)).toBeNull();
  });

  test("its state carries the organization that owns the app and its name; a link's state is never a manifest's", () => {
    const now = Date.now();
    const claims = {
      userId: "u1",
      orgId: "org-1",
      returnTo: "/settings/connectors",
      org: "acme-labs",
      name: "Acme agents",
    };
    expect(readManifestState(SECRET, issueManifestState(SECRET, claims, now), now)).toEqual(claims);
    expect(githubAppManifest("https://chat.example.com", "Acme agents").name).toBe("Acme agents");
    expect(githubAppManifest("https://chat.example.com", "Acme agents", true, "org-1").hook_attributes).toEqual({
      url: "https://chat.example.com/api/github-app/webhook/org-1",
      active: true,
    });
    const link = issueGitHubLinkState(SECRET, { userId: "u1", returnTo: "/", orgId: "org-1" }, now);
    expect(readGitHubLinkState(SECRET, link, now)).toEqual({ userId: "u1", returnTo: "/", orgId: "org-1" });
    expect(readGitHubLinkState(SECRET, link, now + 601_000)).toBeNull();
    expect(readManifestState(SECRET, link, now)).toBeNull();
    expect(readGitHubLinkState(SECRET, issueManifestState(SECRET, claims, now), now)).toBeNull();
  });

  test("GitHub's conversion gives the app; a refused code is a clear failure", async () => {
    const answer = {
      id: 777,
      slug: MADE.slug,
      client_id: MADE.clientId,
      client_secret: MADE.clientSecret,
      webhook_secret: MADE.webhookSecret,
      pem: PEM,
      html_url: MADE.htmlUrl,
    };
    const calls: string[] = [];
    const http = {
      apiUrl: API,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push(`${init?.method} ${String(input)}`);
        return String(input).includes("/good/")
          ? Response.json(answer, { status: 201 })
          : Response.json({ message: "Not Found" }, { status: 404 });
      }) as typeof fetch,
    };
    expect(await convertGitHubAppManifest(http, "good")).toEqual(MADE);
    expect(calls).toEqual([`POST ${API}/app-manifests/good/conversions`]);
    await expect(convertGitHubAppManifest(http, "used")).rejects.toMatchObject({ code: "github_app.manifest_failed" });
  });
});
