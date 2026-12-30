import { createHmac, timingSafeEqual } from "node:crypto";
import type { KeyWrapper } from "@agenteschat/adapters";
import { and, type Database, type Executor, eq, inArray, schema } from "@agenteschat/db";
import { type AuditEntry, auditEveryOrg, recordAudit } from "../audit";
import { syncGitHubAppConnection } from "../connectors/connections";
import { deriveSecret, type KeyPurpose, openSecret, sealSecret } from "../crypto";
import { ConflictError, ValidationError } from "../errors";
import {
  appRegistration,
  forgetOrgInstallationTokens,
  type GitHubAppConfig,
  type GitHubHttp,
  githubAppCallbackUri,
  installationOrigin,
} from "./github-app";
import { githubAppInstallable, validGitHubAppSignature } from "./github-app-installs";
import { forgetOrgRepositories } from "./repo-listing";

const { githubAppInstallations, instanceSecrets, organizationMembers, organizations, orgGithubApps } = schema;

/**
 * Each workspace's GitHub App (ADR 0156): `GITHUB_APP_*` when set, else the one an admin of that workspace made from
 * Settings with GitHub's manifest flow, kept per `org_id` in `org_github_apps`, sealed with AAD
 * `org-github-app|${orgId}`, never returned (only its public slug and page), and read again a minute after the last
 * read so another server process sees changes too.
 */

/** `invalid`: a saved app that doesn't open on this server (another `AGENTES_SECRET`). */
export interface GitHubAppSetupView {
  source: "env" | "settings" | null;
  slug: string | null;
  htmlUrl: string | null;
  state: "off" | "ok" | "invalid";
}

export interface GitHubAppSettings {
  /** Resolves once the legacy row (if any) was migrated and saved apps were read. */
  ready(): Promise<void>;
  /**
   * The app for `orgId` now; null when none or when `orgId` is omitted off env. Synchronous: apps read over a minute
   * ago are refreshed behind the call.
   */
  current(orgId?: string): GitHubAppConfig | null;
  /** The app for `orgId`, refreshing first if older than a minute. */
  forOrg(orgId: string): Promise<GitHubAppConfig | null>;
  view(orgId: string): Promise<GitHubAppSetupView>;
  /** Keeps the app GitHub made from the manifest for `orgId` (`github_app_env` while env vars are set). */
  save(orgId: string, app: GitHubAppConfig, userId: string): Promise<GitHubAppSetupView>;
  remove(orgId: string, userId: string): Promise<GitHubAppSetupView>;
  /**
   * Keeps callback URLs `orgId`'s saved app has on GitHub (`callbackUrls`): GitHub can't be asked, so an admin says
   * they added one. False without a saved app that opens here.
   */
  addCallbacks(orgId: string, urls: string[], userId: string | null): Promise<boolean>;
  /** Whether env or any saved workspace app has a webhook secret configured. */
  hasWebhook(): Promise<boolean>;
  /** Matches an un-scoped webhook delivery against env or each saved workspace app by signature. */
  matchWebhook(
    raw: string,
    signature: string | null,
    targetAppId?: string | null,
  ): Promise<{ orgId: string | null; app: GitHubAppConfig } | null>;
  /** Returns env or the first installable saved workspace app for a workspace `userId` belongs to. */
  anyForUser(userId: string): Promise<{ orgId: string | null; app: GitHubAppConfig } | null>;
  /** True when `orgId`'s saved app belongs exclusively to that workspace (not env and not shared with another org). */
  isDedicatedToOrg(orgId: string): Promise<boolean>;
  /** Finds the unique workspace whose dedicated app owns `installationId` among workspaces `userId` belongs to. */
  findDedicatedOrgForInstallation(
    installationId: number,
    http: GitHubHttp,
    userId: string,
  ): Promise<{ orgId: string; app: GitHubAppConfig } | null>;
}

const NAME = "github_app";
const LEGACY_AAD = `instance-secret|${NAME}`;
const orgAad = (orgId: string) => `org-github-app|${orgId}`;
const REREAD_MS = 60_000;

const envError = () =>
  new ConflictError("The GitHub App is set in this server's settings (GITHUB_APP_ID).", "github_app_env");

/** Deletes the legacy installation-wide app row (account deletion cleanup for older servers). */
export async function deleteGitHubAppSettings(tx: Executor, actor: AuditEntry["actor"]) {
  const [gone] = await tx
    .delete(instanceSecrets)
    .where(eq(instanceSecrets.name, NAME))
    .returning({ slug: instanceSecrets.keyHint });
  if (gone) await auditEveryOrg(tx, NAME, actor, "github_app.settings_removed", { slug: gone.slug });
}

function parseSaved(json: string): GitHubAppConfig | null {
  const v = JSON.parse(json) as Partial<GitHubAppConfig>;
  return typeof v.appId === "string" && typeof v.privateKey === "string" ? (v as GitHubAppConfig) : null;
}

type SavedEntry = { app: GitHubAppConfig | null; appId: string; slug: string; at: number };

export function createGitHubAppSettings(deps: {
  db: Database;
  keyWrapper: KeyWrapper;
  keyWrappers: KeyWrapper[];
  /** `githubAppConfig(config)`: wins over per-workspace saved apps. */
  env: GitHubAppConfig | null;
  now?: () => number;
}): GitHubAppSettings {
  const now = deps.now ?? Date.now;
  const env = deps.env;
  const saved = new Map<string, SavedEntry>();
  let readAt = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> | null = null;
  let migrated = false;
  /** Saves and removals made here: a read that began before one of them is older than what it changed. */
  let changes = 0;

  async function migrateLegacy() {
    if (env || migrated) return;
    migrated = true;
    await deps.db.transaction(async (tx) => {
      const [legacy] = await tx.select().from(instanceSecrets).where(eq(instanceSecrets.name, NAME)).for("update");
      if (!legacy) return;
      const opened = await openSecret(deps.keyWrappers, legacy, LEGACY_AAD)
        .then(parseSaved)
        .catch(() => null);
      if (!opened) return;
      const installed = await tx.selectDistinct({ orgId: githubAppInstallations.orgId }).from(githubAppInstallations);
      let targets = installed.map((r) => r.orgId);
      if (targets.length === 0) {
        const orgs = await tx.select({ id: organizations.id }).from(organizations).limit(2);
        if (orgs.length === 1 && orgs[0]) targets = [orgs[0].id];
      }
      const at = new Date(now());
      for (const orgId of targets) {
        const sealed = await sealSecret(deps.keyWrapper, JSON.stringify(opened), orgAad(orgId));
        await tx
          .insert(orgGithubApps)
          .values({
            orgId,
            appId: opened.appId,
            slug: opened.slug ?? legacy.keyHint,
            ...sealed,
            updatedBy: legacy.updatedBy,
            createdAt: at,
            updatedAt: at,
          })
          .onConflictDoNothing({ target: orgGithubApps.orgId });
      }
      await tx.delete(instanceSecrets).where(eq(instanceSecrets.name, NAME));
    });
  }

  async function read() {
    const before = changes;
    const rows = await deps.db.select().from(orgGithubApps);
    const next = new Map<string, SavedEntry>();
    const changedOrgs: string[] = [];
    for (const row of rows) {
      const at = row.updatedAt.getTime();
      const prev = saved.get(row.orgId);
      if (prev && prev.at === at) {
        next.set(row.orgId, prev);
        continue;
      }
      const opened = await openSecret(deps.keyWrappers, row, orgAad(row.orgId))
        .then(parseSaved)
        .catch(() => null);
      next.set(row.orgId, { app: opened, appId: row.appId, slug: row.slug, at });
      changedOrgs.push(row.orgId);
    }
    if (before !== changes) return;
    for (const orgId of saved.keys()) {
      if (!next.has(orgId)) changedOrgs.push(orgId);
    }
    for (const orgId of changedOrgs) {
      forgetOrgInstallationTokens(orgId);
      forgetOrgRepositories(orgId);
    }
    saved.clear();
    for (const [orgId, entry] of next) saved.set(orgId, entry);
    readAt = now();
  }

  const refresh = () => {
    if (env || now() - readAt < REREAD_MS) return Promise.resolve();
    reading ??= migrateLegacy()
      .then(() => read())
      .finally(() => {
        reading = null;
      });
    return reading;
  };
  const initial = refresh();
  initial.catch(() => {});

  const snapshot = (orgId: string): GitHubAppSetupView => {
    if (env) return { source: "env", slug: env.slug ?? null, htmlUrl: env.htmlUrl ?? null, state: "ok" };
    const entry = saved.get(orgId);
    if (!entry) return { source: null, slug: null, htmlUrl: null, state: "off" };
    return {
      source: "settings",
      slug: entry.slug,
      htmlUrl: entry.app?.htmlUrl ?? null,
      state: entry.app ? "ok" : "invalid",
    };
  };

  return {
    ready: () => initial,
    current(orgId) {
      if (env) return env;
      refresh().catch(() => {});
      if (!orgId) return null;
      return saved.get(orgId)?.app ?? null;
    },
    async forOrg(orgId) {
      if (env) return env;
      await refresh();
      return saved.get(orgId)?.app ?? null;
    },
    async view(orgId) {
      await refresh();
      return snapshot(orgId);
    },
    async save(orgId, app, userId) {
      if (env) throw envError();
      const slug = app.slug ?? app.appId;
      const at = new Date(now());
      const sealed = await sealSecret(deps.keyWrapper, JSON.stringify(app), orgAad(orgId));
      await deps.db.transaction(async (tx) => {
        await tx
          .insert(orgGithubApps)
          .values({ orgId, appId: app.appId, slug, ...sealed, updatedBy: userId, createdAt: at, updatedAt: at })
          .onConflictDoUpdate({
            target: orgGithubApps.orgId,
            set: { appId: app.appId, slug, ...sealed, updatedBy: userId, updatedAt: at },
          });
        await recordAudit(tx, {
          orgId,
          actor: { type: "person", id: userId },
          action: "github_app.settings_saved",
          target: { type: "github_app", id: NAME },
          details: { slug },
        });
      });
      forgetOrgInstallationTokens(orgId);
      forgetOrgRepositories(orgId);
      saved.set(orgId, { app, appId: app.appId, slug, at: at.getTime() });
      readAt = now();
      changes++;
      return snapshot(orgId);
    },
    async addCallbacks(orgId, urls, userId) {
      if (env) throw envError();
      await refresh();
      const entry = saved.get(orgId);
      const app = entry?.app;
      if (!entry || !app) return false;
      const next = { ...app, callbackUrls: [...new Set([...(app.callbackUrls ?? []), ...urls])] };
      const updatedAt = new Date(now());
      const sealed = await sealSecret(deps.keyWrapper, JSON.stringify(next), orgAad(orgId));
      await deps.db
        .update(orgGithubApps)
        .set({ ...sealed, ...(userId ? { updatedBy: userId } : {}), updatedAt })
        .where(eq(orgGithubApps.orgId, orgId));
      // The same app: its installation tokens stay good.
      saved.set(orgId, { ...entry, app: next, at: updatedAt.getTime() });
      readAt = now();
      changes++;
      return true;
    },
    async remove(orgId, userId) {
      if (env) throw envError();
      const actor = { type: "person" as const, id: userId };
      await deps.db.transaction(async (tx) => {
        const [gone] = await tx
          .delete(orgGithubApps)
          .where(eq(orgGithubApps.orgId, orgId))
          .returning({ slug: orgGithubApps.slug });
        const unbound = await tx
          .delete(githubAppInstallations)
          .where(eq(githubAppInstallations.orgId, orgId))
          .returning({ id: githubAppInstallations.id, installationId: githubAppInstallations.installationId });
        for (const i of unbound) {
          await recordAudit(tx, {
            orgId,
            actor,
            action: "github_app.removed",
            target: { type: "github_app_installation", id: i.id },
            details: { installationId: i.installationId },
          });
        }
        if (unbound.length > 0) await syncGitHubAppConnection(tx, orgId, actor);
        if (gone) {
          await recordAudit(tx, {
            orgId,
            actor,
            action: "github_app.settings_removed",
            target: { type: "github_app", id: NAME },
            details: { slug: gone.slug },
          });
        }
      });
      forgetOrgInstallationTokens(orgId);
      forgetOrgRepositories(orgId);
      saved.delete(orgId);
      readAt = now();
      changes++;
      return snapshot(orgId);
    },
    async hasWebhook() {
      if (env) return Boolean(env.webhookSecret);
      await refresh();
      return [...saved.values()].some((e) => Boolean(e.app?.webhookSecret));
    },
    async matchWebhook(raw, signature, targetAppId) {
      if (env) {
        return env.webhookSecret && validGitHubAppSignature(env.webhookSecret, raw, signature)
          ? { orgId: null, app: env }
          : null;
      }
      await refresh();
      const entries = [...saved.entries()];
      const ordered = targetAppId
        ? [...entries.filter(([, e]) => e.appId === targetAppId), ...entries.filter(([, e]) => e.appId !== targetAppId)]
        : entries;
      for (const [orgId, entry] of ordered) {
        if (entry.app?.webhookSecret && validGitHubAppSignature(entry.app.webhookSecret, raw, signature)) {
          return { orgId, app: entry.app };
        }
      }
      return null;
    },
    async anyForUser(userId) {
      if (env) return githubAppInstallable(env) ? { orgId: null, app: env } : null;
      await refresh();
      if (saved.size === 0) return null;
      const memberships = await deps.db
        .select({ orgId: organizationMembers.orgId })
        .from(organizationMembers)
        .where(and(eq(organizationMembers.userId, userId), inArray(organizationMembers.orgId, [...saved.keys()])));
      for (const { orgId } of memberships) {
        const app = saved.get(orgId)?.app ?? null;
        if (githubAppInstallable(app)) return { orgId, app };
      }
      return null;
    },
    async isDedicatedToOrg(orgId) {
      if (env) return false;
      await refresh();
      const entry = saved.get(orgId);
      if (!entry?.app) return false;
      return [...saved.values()].filter((e) => e.appId === entry.appId).length === 1;
    },
    async findDedicatedOrgForInstallation(installationId, http, userId) {
      if (env) return null;
      await refresh();
      if (saved.size === 0) return null;
      const memberships = await deps.db
        .select({ orgId: organizationMembers.orgId })
        .from(organizationMembers)
        .where(and(eq(organizationMembers.userId, userId), inArray(organizationMembers.orgId, [...saved.keys()])));
      const matches: { orgId: string; app: GitHubAppConfig }[] = [];
      for (const { orgId } of memberships) {
        const entry = saved.get(orgId);
        if (!entry?.app || !githubAppInstallable(entry.app)) continue;
        if ([...saved.values()].filter((e) => e.appId === entry.appId).length !== 1) continue;
        const origin = await installationOrigin(entry.app, http, installationId).catch(() => null);
        if (origin && origin !== "gone") matches.push({ orgId, app: entry.app });
      }
      return matches.length === 1 ? (matches[0] ?? null) : null;
    },
  };
}

// ── Manifest flow (https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) ──

const APP_NAME_MAX = 34;

export const githubAppManifestCallbackUri = (publicUrl: string) =>
  `${publicUrl.replace(/\/$/, "")}/api/app/github-app/manifest/callback`;

/**
 * squadchat's own app's permissions (ADR 0156), by GitHub's manifest names (Variables is `actions_variables`).
 * Never Codespaces (agents have their own computers, and Codespaces bill the organization) nor an organization's
 * administration, secrets, variables, runners or webhooks. Each call's token asks only what its tool needs
 * (`github-call.ts`).
 */
const APP_PERMISSIONS = {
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
} as const;

/**
 * What happens on GitHub that agents hear (`github-events.ts`), by GitHub's event names: comments, reviews and new
 * items that name the app, items being merged or closed, and checks that fail on an agent's own branch (a code
 * session's, ADR 0215; the Checks permission covers it). squadchat's own app subscribes to the same.
 */
export const GITHUB_APP_EVENTS = [
  "issues",
  "issue_comment",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
  "discussion",
  "discussion_comment",
  "check_run",
] as const;

/** The app's settings page on GitHub, under the account that owns it (a person's, or an organization's). */
export const githubAppSettingsUrl = (slug: string, owner: { login: string; type: string } | null) =>
  owner?.type === "Organization"
    ? `https://github.com/organizations/${encodeURIComponent(owner.login)}/settings/apps/${encodeURIComponent(slug)}`
    : `https://github.com/settings/apps/${encodeURIComponent(slug)}`;

/**
 * What GitHub says of the app (`GET /app`): the account that owns it, its settings page, and the events it lacks
 * (GitHub keeps the events an app was made with: one made from an older manifest, or by hand, has none) with the page
 * where they're ticked, null when it has them all. Null when GitHub didn't answer.
 */
export async function githubAppFacts(app: GitHubAppConfig, http: GitHubHttp) {
  const registered = await appRegistration(app, http);
  if (!registered) return null;
  const settingsUrl = githubAppSettingsUrl(registered.slug, registered.owner);
  const missing = GITHUB_APP_EVENTS.filter((e) => !registered.events.includes(e));
  return {
    owner: registered.owner,
    settingsUrl,
    events: missing.length > 0 ? { missing: [...missing], url: `${settingsUrl}/permissions` } : null,
  };
}

/** The events an app lacks and the page where they're ticked; null when it has them all, or GitHub didn't answer. */
export const missingGitHubAppEvents = async (app: GitHubAppConfig, http: GitHubHttp) =>
  (await githubAppFacts(app, http))?.events ?? null;

/**
 * The app a server's owner creates on GitHub: the permissions, events and addresses squadchat's own app is
 * registered with, at this server's `PUBLIC_URL`. Without `webhook` (GitHub can't reach that address:
 * `reachableFromInternet`) it asks for no webhook and no events: GitHub refuses the whole app over a local webhook
 * address, even an inactive one, and events without a webhook address. Such a server reads GitHub instead
 * (`github-poll.ts`), and reading the GitHub panel reconciles installations.
 */
export function githubAppManifest(publicUrl: string, name?: string, webhook = true, orgId?: string) {
  const base = publicUrl.replace(/\/$/, "");
  const host = new URL(base).host;
  const room = APP_NAME_MAX - "squadchat ()".length;
  return {
    name: name?.trim().slice(0, APP_NAME_MAX) || `squadchat (${host.slice(0, room)})`,
    url: base,
    redirect_url: githubAppManifestCallbackUri(base),
    callback_urls: [githubAppCallbackUri(base)],
    request_oauth_on_install: true,
    setup_on_update: true,
    public: true,
    default_permissions: APP_PERMISSIONS,
    ...(webhook && {
      hook_attributes: {
        url: orgId ? `${base}/api/github-app/webhook/${encodeURIComponent(orgId)}` : `${base}/api/github-app/webhook`,
        active: true,
      },
      default_events: [...GITHUB_APP_EVENTS],
    }),
  };
}

/** GitHub's manifest code lasts an hour: so does the state that comes back with it. */
const MANIFEST_STATE_SECONDS = 3600;
/** Linking a GitHub account is one trip to GitHub's authorize page and back. */
const LINK_STATE_SECONDS = 600;

const stateMac = (secret: string, purpose: KeyPurpose, body: string) =>
  createHmac("sha256", Buffer.from(deriveSecret(secret, purpose), "hex"))
    .update(body)
    .digest();

function issueState(
  secret: string,
  purpose: KeyPurpose,
  claims: Record<string, unknown>,
  seconds: number,
  now: number,
) {
  const body = Buffer.from(JSON.stringify({ ...claims, e: Math.floor(now / 1000) + seconds })).toString("base64url");
  return `${body}.${stateMac(secret, purpose, body).toString("base64url")}`;
}

function readState(secret: string, purpose: KeyPurpose, state: string, now: number) {
  const [body = "", mac = "", ...rest] = state.split(".");
  const given = Buffer.from(mac, "base64url");
  const expected = stateMac(secret, purpose, body);
  if (rest.length > 0 || given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const c = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof c.u !== "string" || typeof c.r !== "string" || typeof c.e !== "number") return null;
    return c.e * 1000 > now ? c : null;
  } catch {
    return null;
  }
}

/** Where the manifest goes: the person's own GitHub account, or an organization they own there. */
export const manifestTarget = (state: string, org?: string) =>
  `${org ? `https://github.com/organizations/${encodeURIComponent(org)}` : "https://github.com"}/settings/apps/new?state=${encodeURIComponent(state)}`;

/**
 * The manifest flow's `state`: who started it, which workspace it belongs to, where they land, the GitHub
 * organization that will own the app (none: their own account) and its name, signed (HMAC of `AGENTES_SECRET`), one
 * hour. The callback needs the same person's session: a leaked state with someone else's code can't plant their app.
 */
export function issueManifestState(
  secret: string,
  claims: { userId: string; orgId: string; returnTo: string; org?: string; name?: string },
  now = Date.now(),
) {
  const { userId: u, orgId: g, returnTo: r, org: o, name: n } = claims;
  return issueState(secret, "github-app-manifest", { u, g, r, o, n }, MANIFEST_STATE_SECONDS, now);
}

/** The claims of a valid, unexpired state; null otherwise. */
export function readManifestState(secret: string, state: string, now = Date.now()) {
  const c = readState(secret, "github-app-manifest", state, now);
  if (!c || typeof c.g !== "string") return null;
  return {
    userId: c.u as string,
    orgId: c.g,
    returnTo: c.r as string,
    ...(typeof c.o === "string" ? { org: c.o } : {}),
    ...(typeof c.n === "string" ? { name: c.n } : {}),
  };
}

/** The `state` of linking a person's GitHub account through an app's own sign-in: who, optional workspace, and return. */
export const issueGitHubLinkState = (
  secret: string,
  claims: { userId: string; returnTo: string; orgId?: string },
  now = Date.now(),
) =>
  issueState(
    secret,
    "github-account-link",
    { u: claims.userId, r: claims.returnTo, ...(claims.orgId ? { g: claims.orgId } : {}) },
    LINK_STATE_SECONDS,
    now,
  );

export function readGitHubLinkState(secret: string, state: string, now = Date.now()) {
  const c = readState(secret, "github-account-link", state, now);
  return c
    ? { userId: c.u as string, returnTo: c.r as string, ...(typeof c.g === "string" ? { orgId: c.g } : {}) }
    : null;
}

/** GitHub's app for a manifest code (`POST /app-manifests/{code}/conversions`): its id, keys and secrets. */
export async function convertGitHubAppManifest(http: GitHubHttp, code: string): Promise<GitHubAppConfig> {
  const res = await http
    .fetch(`${http.apiUrl}/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "user-agent": "squadchat" },
    })
    .catch(() => null);
  const body = (res?.ok ? await res.json().catch(() => null) : null) as {
    id?: unknown;
    slug?: unknown;
    client_id?: unknown;
    client_secret?: unknown;
    webhook_secret?: unknown;
    pem?: unknown;
    html_url?: unknown;
  } | null;
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  if (!body || typeof body.id !== "number" || !text(body.pem) || !text(body.slug)) {
    throw new ValidationError(
      `GitHub didn't create the app (${res ? res.status : "no answer"})`,
      "github_app.manifest_failed",
    );
  }
  return {
    appId: String(body.id),
    privateKey: text(body.pem) as string,
    slug: text(body.slug),
    clientId: text(body.client_id),
    clientSecret: text(body.client_secret),
    webhookSecret: text(body.webhook_secret),
    htmlUrl: text(body.html_url),
  };
}
