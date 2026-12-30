import { randomBytes } from "node:crypto";
import { isGitHubLogin } from "@agenteschat/client/lib/github-app";
import { escapeHtml } from "@agenteschat/client/lib/text";
import { connectorOAuthApps, githubAppConfig } from "@agenteschat/config";
import { asc, eq, schema } from "@agenteschat/db";
import {
  answerGitHubNotice,
  appOAuthRedirect,
  can,
  completeDedicatedGitHubAppInstall,
  completeGitHubAppInstall,
  convertGitHubAppManifest,
  desktopBackPage,
  desktopGitHubAppRedirect,
  desktopReturnPath,
  emailLocale,
  type GitHubAppConfig,
  type GitHubAppInstallDeps,
  type GitHubAppSettings,
  getMembership,
  githubAppCallbacks,
  githubAppCallbackUri,
  githubAppFacts,
  githubAppInstallable,
  githubAppInstallationView,
  githubAppManifest,
  githubLinkAuthorizeUrl,
  githubOrgAccess,
  githubPolls,
  handleGitHubAppWebhook,
  isAgentesCloud,
  isAppReturn,
  isDesktopReturn,
  issueGitHubLinkState,
  issueManifestState,
  linkedGitHub,
  linkGitHubAccount,
  linkRedirectUri,
  listGitHubAppInstallations,
  listOrgRepositories,
  manifestTarget,
  NotFoundError,
  oauthReturnTo,
  orgInPath,
  peekOAuthState,
  queueGitHubAppEvent,
  queueGitHubAppRoutineEvent,
  reachableFromInternet,
  readGitHubLinkState,
  readManifestState,
  reconcileGitHubAppInstallations,
  removeGitHubAppInstallation,
  requirePermission,
  settleConnectCards,
  startGitHubAppInstall,
  undoGitHubLink,
  uninstallInstallation,
  validGitHubAppSignature,
} from "@agenteschat/engine";
import { serverText } from "@agenteschat/i18n";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { mintBrowserSignIn, sessionOf, sessionUser } from "../auth";
import { requestLimitIp } from "../http/client-ip";
import { apiError, errorResponse, isExpectedError } from "../http/errors";
import { trustedLoopbackOrigin } from "../http/native-hosts";
import {
  type AppDeps,
  body,
  createAppRouter,
  errors,
  json,
  noContent,
  OrgParams,
  oauthFailedUrl,
  oauthFailure,
  requireSession,
  security,
  signInFirst,
  signInPage,
} from "./app/context";
import { readWebhookText } from "./webhook-body";

const tags = ["Connectors"];

const Installation = z
  .object({
    id: z.uuid(),
    installationId: z.number().int(),
    accountLogin: z.string(),
    accountType: z.string(),
    repositorySelection: z.string(),
    suspended: z.boolean(),
    manageUrl: z
      .string()
      .openapi({ description: "GitHub's page where that account's admins choose its repositories." }),
    createdAt: z.string(),
  })
  .openapi("GitHubAppInstallation");

const Setup = z
  .object({
    source: z.enum(["env", "settings"]).nullable().openapi({
      description: "`env`: `GITHUB_APP_*`, read-only here. `settings`: made from Settings. Null: none.",
    }),
    slug: z.string().nullable(),
    htmlUrl: z.string().nullable().openapi({ description: "The app's page on GitHub." }),
    state: z.enum(["off", "ok", "invalid"]).openapi({
      description: "`invalid`: a saved app that doesn't open on this server (another `AGENTES_SECRET`).",
    }),
    canCreate: z.boolean().openapi({ description: "No app yet: `POST /github-app/manifest` makes one." }),
    owner: z.object({ login: z.string(), type: z.string() }).nullable().optional().openapi({
      description:
        "The GitHub account that owns the app (`type` `User` or `Organization`). Absent when GitHub didn't answer.",
    }),
    settingsUrl: z.string().optional().openapi({
      description:
        "The app's settings on GitHub: its logo is uploaded there (Display information), and a person's app moves to an organization from its Advanced page. Absent when GitHub didn't answer.",
    }),
    callback: z.object({ url: z.string(), reachable: z.boolean() }).optional().openapi({
      description:
        "This server's callback URL, absent from the app's on GitHub as far as the server knows (its address changed since the app was made): its owner adds it in the app's settings, then says so (`POST /github-app/settings/callback`). `reachable`: one it has on this host name at another port still leads here, so linking a GitHub account works meanwhile. Absent when it has it, or nobody knows.",
    }),
    events: z
      .object({ missing: z.array(z.string()), url: z.string() })
      .optional()
      .openapi({
        description:
          "The events agents hear that the app isn't subscribed to on GitHub (an app made before them, or by hand), by GitHub's names, and its page there where they're ticked. Absent when it has them all, GitHub didn't answer, or the server reads GitHub every minute instead (`polled`).",
      }),
  })
  .openapi("GitHubAppSetup");

/** A workspace's GitHub App now: env, else the one made for `orgId` from Settings (ADR 0156). */
export const githubAppOf = (deps: AppDeps, orgId: string): Promise<GitHubAppConfig | null> =>
  deps.extras?.githubApp ? deps.extras.githubApp.forOrg(orgId) : Promise.resolve(githubAppConfig(deps.config));

/** What reaches the workspace's GitHub from the server: our app, its REST API, and the workspace's GitHub connection. */
export function githubAccess(deps: AppDeps) {
  const http = { fetch: deps.extras?.http ?? fetch, apiUrl: "https://api.github.com" };
  const app = (orgId: string) => githubAppOf(deps, orgId);
  return {
    app,
    githubApp: { app, http },
    http,
    connectors: {
      db: deps.db,
      keyWrappers: [deps.adapters.keyWrapper],
      oauthApps: connectorOAuthApps(deps.config),
      publicUrl: deps.config.PUBLIC_URL,
      http: deps.extras?.http,
    },
  };
}

export async function githubAppInstallDeps(deps: AppDeps, orgId: string): Promise<GitHubAppInstallDeps> {
  return {
    db: deps.db,
    keyWrappers: [deps.adapters.keyWrapper],
    app: await githubAppOf(deps, orgId),
    oauthApps: connectorOAuthApps(deps.config),
    http: deps.extras?.http ? { fetch: deps.extras.http, apiUrl: "https://api.github.com" } : undefined,
    dedicatedApp: deps.extras?.githubApp ? await deps.extras.githubApp.isDedicatedToOrg(orgId) : false,
    onConnected: (connection) => void settleConnectCards({ db: deps.db, pubsub: deps.adapters.pubsub }, connection),
  };
}

/** Limits starting the manifest flow and linking a GitHub account, like the installation's other keys. */
const MANIFEST_STARTS = { limit: 10, windowMs: 60_000 };
/** "This wasn't me" from one address: room for a few retries, never for guessing a link's token. */
const UNDO_PER_IP = { limit: 10, windowMs: 10 * 60_000 };

const adminOnly = "404 for everyone without `manage_connectors` in the workspace, and on squadchat itself.";

/**
 * Our public GitHub App (ADR 0033, 0156): organizations install it from the app, which binds the installation to them;
 * GitHub redirects back to `/api/app/github-app/callback` (user authorization during installation). Without
 * `GITHUB_APP_*`, each workspace's admins make one from Settings with GitHub's manifest flow.
 */
export function githubAppRoutes(deps: AppDeps) {
  const app = createAppRouter(deps);
  const session = requireSession(deps.auth);
  // GitHub's returns are browser navigations: the sign-in page first where there's no session. The install return
  // started on the phone needs none: it only hands what GitHub sent back to the app.
  const navigation = signInFirst(deps.auth);
  const base = deps.config.PUBLIC_URL.replace(/\/$/, "");
  app.use("/organizations/*", session);
  app.use("/github-app/*", async (c, next) => {
    if (c.req.path.endsWith("/github-app/callback")) return next();
    // Opened by the desktop app or the phone in the system browser, with their one-time sign-in in the fragment:
    // the web app's handover page trades it, whatever session this browser has, then comes back here. Browsers
    // keep the fragment across a redirect that names none, so the token never reaches a server or a log.
    if (/\/github-app\/(manifest|link)\/start$/.test(c.req.path) && c.req.query("handover") === "1") {
      const back = `${c.req.path}?${new URLSearchParams({ state: c.req.query("state") ?? "" })}`;
      return c.redirect(`${base}/desktop/handover?${new URLSearchParams({ to: back })}`, 302);
    }
    return /\/github-app\/(manifest\/(start|callback)|link\/start)$/.test(c.req.path)
      ? navigation(c, next)
      : session(c, next);
  });
  const settings = deps.extras?.githubApp;
  const installHttp = deps.extras?.http ? { fetch: deps.extras.http, apiUrl: "https://api.github.com" } : undefined;
  const access = githubAccess(deps);

  /**
   * Back from GitHub with how it went (`github_app=` or `github_app_error=`): the web app's page that started it, or,
   * started in the desktop app's window, the browser's page that hands it to the app, which lands on Conectores there.
   */
  const backFromGitHub = (
    returnTo: string,
    param: "github_app" | "github_app_error",
    value: string,
    org = orgInPath(desktopReturnPath(returnTo)),
  ) =>
    isDesktopReturn(returnTo)
      ? desktopBackPage(
          base,
          desktopGitHubAppRedirect(org, param === "github_app" ? { code: value } : { error: value }),
        )
      : oauthFailedUrl(base, returnTo, param, value);

  /** The settings holder for a workspace admin who manages connectors, off squadchat; null for anyone else. */
  const workspaceSettings = async (userId: string, orgId: string): Promise<GitHubAppSettings | null> => {
    if (!settings || isAgentesCloud(deps.config.PUBLIC_URL)) return null;
    const membership = await getMembership(deps.db, userId, orgId);
    return membership && can(membership, "manage_connectors") ? settings : null;
  };
  /** Resolves the workspace for legacy unscoped manifest/settings endpoints. */
  const legacyOrgForUser = async (userId: string, returnTo?: string): Promise<string | null> => {
    const fromPath = returnTo ? orgInPath(desktopReturnPath(returnTo)) : undefined;
    if (fromPath) return fromPath;
    const rows = await deps.db
      .select({ orgId: schema.organizationMembers.orgId })
      .from(schema.organizationMembers)
      .where(eq(schema.organizationMembers.userId, userId))
      .orderBy(asc(schema.organizationMembers.createdAt));
    for (const row of rows) {
      if (await workspaceSettings(userId, row.orgId)) return row.orgId;
    }
    return null;
  };
  /** Where GitHub sends a person back from linking; null: nowhere it would take (`linkRedirectUri`). */
  const linkReturn = async (orgId: string) =>
    linkRedirectUri(
      deps.config.PUBLIC_URL,
      await githubAppCallbacks(settings, orgId, access.http),
      // Native mode (it trusts its loopback origin): its guard sends PUBLIC_URL's name at another port here.
      trustedLoopbackOrigin(deps.config) !== null,
    );
  const setupOf = async (holder: GitHubAppSettings, orgId: string) => {
    const view = await holder.view(orgId);
    const app = view.state === "ok" ? await holder.forOrg(orgId) : null;
    const facts = app ? await githubAppFacts(app, access.http) : null;
    // Where the server reads GitHub instead, events ticked on the app would change nothing: nothing to tell.
    const events = (await githubPolls(app, deps.config.PUBLIC_URL)) ? undefined : facts?.events;
    const registered = app ? await githubAppCallbacks(holder, orgId, access.http) : null;
    const url = githubAppCallbackUri(deps.config.PUBLIC_URL);
    return {
      ...view,
      canCreate: view.source === null,
      ...(registered && !registered.includes(url)
        ? { callback: { url, reachable: (await linkReturn(orgId)) !== null } }
        : {}),
      ...(facts ? { owner: facts.owner, settingsUrl: facts.settingsUrl } : {}),
      ...(events ? { events } : {}),
    };
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/github-app",
      tags,
      security,
      summary: "The GitHub App: whether it can be installed here, this organization's installations, its app setup",
      description: `Installations are checked with GitHub first, at most once a minute per organization: one uninstalled there is gone here. \`setup\`: this workspace's own app, for admins with \`manage_connectors\` only (null for anyone else, and on squadchat). \`ownerCreates\`: this workspace has no app and its admins can make one in Settings (false on squadchat).`,
      request: { params: OrgParams },
      responses: {
        200: json(
          z.object({
            installable: z.boolean(),
            installations: z.array(Installation),
            setup: Setup.nullable(),
            ownerCreates: z.boolean(),
            polled: z.boolean().openapi({
              description:
                "GitHub's webhook doesn't reach this server (or the app has no webhook secret), so agents read GitHub every minute instead, on the repositories they worked on.",
            }),
            me: z.object({ linked: z.boolean(), login: z.string().nullable() }).openapi({
              description:
                "This person's GitHub account: only a linked one's comments on GitHub wake agents (`POST /github-app/link`). `login` null when GitHub didn't say.",
            }),
          }),
        ),
        ...errors,
      },
    }),
    async (c) => {
      const userId = c.get("user").id;
      const { orgId } = c.req.valid("param");
      await requirePermission(deps.db, userId, orgId, "read");
      const install = await githubAppInstallDeps(deps, orgId);
      await reconcileGitHubAppInstallations(install, orgId).catch((error: unknown) =>
        deps.log?.warn("github app reconcile failed", { error }),
      );
      const rows = await listGitHubAppInstallations(deps.db, userId, orgId);
      const holder = await workspaceSettings(userId, orgId);
      const ownerCreates =
        settings !== undefined &&
        !isAgentesCloud(deps.config.PUBLIC_URL) &&
        !holder &&
        (await settings.view(orgId)).source === null;
      return c.json(
        {
          installable: githubAppInstallable(install.app),
          installations: rows.map(githubAppInstallationView),
          setup: holder ? await setupOf(holder, orgId) : null,
          ownerCreates,
          polled: await githubPolls(install.app, deps.config.PUBLIC_URL),
          me: await linkedGitHub(deps.db, access.http, userId),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/github-app/install",
      tags,
      security,
      summary: "Start installing the GitHub App (admins); open the returned URL",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            returnTo: z.string().max(500).optional().openapi({
              description:
                'Path to land on afterwards; "app:connectors" from the phone app (the callback hands the return back to the app, which finishes with `…/github-app/complete`); `"desktop:"` + the path from the desktop app\'s window (the callback finishes in the browser, then hands how it went to the app).',
            }),
          }),
        ),
      },
      responses: { 200: json(z.object({ installUrl: z.string() })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const install = await githubAppInstallDeps(deps, orgId);
      const { installUrl } = await startGitHubAppInstall(install, c.get("user").id, orgId, c.req.valid("json"));
      return c.json({ installUrl }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/github-app/complete",
      tags,
      security,
      summary: "Finish installing the GitHub App the phone app started (admins)",
      description:
        "The phone app opened the install link in the system browser (`returnTo: \"app:connectors\"`); the callback handed `state`, `code` and `installation_id` back to the app, which sends them here with its own session. The state must be this person's and this organization's, unused and not expired. Refusals as on the web: `github_app.not_visible`, `github_app.other_workspace` (409), `github_app.installed_outside`, `github_app.owner_required` (an organization's installation, by someone who doesn't own it on GitHub), `github_app.owner_unknown` (GitHub refused to say who owns it, a 403: most likely the server's app lacks Members: read), `oauth.other_account`, and `github_app.misconfigured` (500: GitHub refused this server's app, reported as an error).",
      request: {
        params: OrgParams,
        body: body(
          z.object({
            state: z.string().min(1).max(200),
            code: z.string().min(1).max(2000),
            installationId: z.number().int().positive(),
          }),
        ),
      },
      responses: { 200: json(z.object({ installation: Installation })), ...errors },
    }),
    async (c) => {
      const { orgId } = c.req.valid("param");
      const input = c.req.valid("json");
      const started = await peekOAuthState(deps, input.state);
      // Another organization's, the web's or an unknown state reads as not found: nothing about it leaks.
      if (!started || started.orgId !== orgId || !isAppReturn(started.returnTo)) {
        throw new NotFoundError("This install link is invalid or expired", "oauth.link_expired");
      }
      const install = await githubAppInstallDeps(deps, orgId);
      const { installation } = await completeGitHubAppInstall(install, c.get("user"), input);
      return c.json({ installation: githubAppInstallationView(installation) }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/github-app/installations/{installationId}",
      tags,
      security,
      summary: "Remove an installation from this organization, and uninstall the app from that GitHub account",
      description:
        "Removed here whatever GitHub answers. `uninstalled`: false when GitHub refused or didn't answer, so the person can uninstall it on GitHub. The organization's last installation ends GitHub through the app alone.",
      request: { params: OrgParams.extend({ installationId: z.uuid() }) },
      responses: { 200: json(z.object({ uninstalled: z.boolean() })), ...errors },
    }),
    async (c) => {
      const { orgId, installationId } = c.req.valid("param");
      const install = await githubAppInstallDeps(deps, orgId);
      return c.json(await removeGitHubAppInstallation(install, c.get("user").id, orgId, installationId), 200);
    },
  );

  const Repository = z.object({
    fullName: z.string(),
    owner: z.string(),
    name: z.string(),
    private: z.boolean(),
    updatedAt: z.string().nullable(),
  });
  const Account = z.object({
    host: z.string(),
    hostLabel: z.string(),
    prefix: z.string(),
    login: z.string(),
    type: z.string(),
    repositories: z.array(Repository),
  });
  const listing = {
    db: deps.db,
    connectors: access.connectors,
    githubApp: access.githubApp,
    github: access.http,
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/github/repositories",
      tags,
      security,
      summary:
        "Repositories the organization's GitHub reaches (its connection and the app's installations), by account",
      request: { params: OrgParams },
      responses: {
        200: json(
          z
            .object({
              connected: z.boolean(),
              accounts: z.array(Account),
              elsewhere: z
                .array(Account)
                .openapi({ description: "What the organization's other git hosts reach (GitLab, Bitbucket)" }),
              truncated: z.boolean(),
            })
            .openapi("GitHubRepositories"),
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await listOrgRepositories(listing, c.get("user").id, c.req.valid("param").orgId), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/organizations/{orgId}/github/access",
      tags,
      security,
      summary: "The GitHub organizations the connection reaches now, and GitHub's page to grant more (admins)",
      description:
        "GitHub's sign-in asks about organizations only the first time, so more of them are granted on `manageUrl`, null on an API key. `orgs` is null when GitHub didn't answer.",
      request: { params: OrgParams },
      responses: {
        200: json(
          z
            .object({ orgs: z.array(z.string()).nullable(), manageUrl: z.string().nullable() })
            .openapi("GitHubOrgAccess"),
        ),
        ...errors,
      },
    }),
    async (c) => c.json(await githubOrgAccess(listing, c.get("user").id, c.req.valid("param").orgId), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/github-app/callback",
      tags,
      security,
      summary: "GitHub's redirect after installing (browser navigation)",
      description:
        "Also the return of linking a person's GitHub account (`POST /github-app/link`): back to its page with `github_link=linked`, or `github_link_error=` `cancelled`, `callback` (GitHub refused the callback URL: `redirect_uri_mismatch`), `other_account`, `other_user` (that GitHub account is another person's here), `misconfigured` or `failed`. Otherwise checks the state and that the person's GitHub account can see the installation, binds it to the organization (its GitHub when it had none), then redirects to the web app with `github_app=installed`, or `github_app_error=` `requested`, `cancelled`, `expired`, `used`, `other_account`, `not_visible`, `other_workspace`, `installed_outside`, `owner_required`, `owner_unknown`, `not_allowed`, `misconfigured` (GitHub refused this server's app: its client id or secret is wrong, which is logged as an error) or `failed`. A new binding needs an installation GitHub made after the state was issued (`installed_outside` otherwise, also for `setup_action=update` of one not bound here, and for `setup_action=install` without a state: installed from GitHub's own page). `setup_action=update` without a state (repositories changed on GitHub's own page) lands on the web app with nothing to finish. Started by the phone app: no session needed, it redirects to `agenteschat://connectors/oauth` with `state`, `code` and `installation_id` (or `error`). Started in the desktop app's window (`returnTo: \"desktop:\"` + a path): finished here the same way, then to the browser page `/desktop/back`, whose fragment carries the app's link `agenteschat://desktop/connectors/oauth` with `org`, `state=github_app` and `code=installed` (or `error=` the reason above).",
      request: {
        query: z.object({
          state: z.string().optional(),
          code: z.string().optional(),
          installation_id: z.coerce.number().int().positive().optional(),
          setup_action: z.string().optional(),
          error: z.string().optional(),
        }),
      },
      responses: { 302: { description: "Back to the web app, or to the phone app" }, ...errors },
    }),
    async (c) => {
      const q = c.req.valid("query");
      const linking = q.state ? readGitHubLinkState(deps.config.AGENTES_SECRET, q.state) : null;
      if (linking) {
        const user = c.get("user") ?? (await sessionUser(deps.auth, c.req.raw.headers));
        if (!user && !q.error) return c.redirect(signInPage(c.req.url), 302);
        return c.redirect(await finishLink(linking, q, user?.id ?? null), 302);
      }
      // Back where it started (its state's page) while the state can still be read, else the start.
      const started = q.state ? await peekOAuthState(deps, q.state) : null;
      // `request`: someone without rights on that GitHub account asked its owner to install; nothing to bind yet.
      const refused = q.setup_action === "request" ? "requested" : q.error ? "cancelled" : null;
      if (started && isAppReturn(started.returnTo)) {
        if (refused || !q.code || !q.installation_id) {
          return c.redirect(appOAuthRedirect({ error: refused ?? "failed" }), 302);
        }
        return c.redirect(appOAuthRedirect({ state: q.state, code: q.code, installationId: q.installation_id }), 302);
      }
      if (
        !q.state &&
        q.code &&
        q.installation_id &&
        !refused &&
        settings &&
        !isAgentesCloud(deps.config.PUBLIC_URL) &&
        !githubAppConfig(deps.config)
      ) {
        const user = c.get("user") ?? (await sessionUser(deps.auth, c.req.raw.headers));
        if (!user) return c.redirect(signInPage(c.req.url), 302);
        const dedicated = await settings.findDedicatedOrgForInstallation(
          q.installation_id,
          installHttp ?? access.http,
          user.id,
        );
        if (dedicated) {
          const dedicatedBack = `/org/${dedicated.orgId}/settings/connectors`;
          try {
            const install = await githubAppInstallDeps(deps, dedicated.orgId);
            await completeDedicatedGitHubAppInstall(install, user, dedicated.orgId, {
              code: q.code,
              installationId: q.installation_id,
              setupAction: q.setup_action,
            });
            return c.redirect(backFromGitHub(dedicatedBack, "github_app", "installed", dedicated.orgId), 302);
          } catch (error) {
            const reason = oauthFailure(error);
            if (reason === "failed" || reason === "misconfigured") {
              const log = isExpectedError(error) ? deps.log?.warn : deps.log?.error;
              log?.("github app install failed", { error });
            }
            return c.redirect(backFromGitHub(dedicatedBack, "github_app_error", reason, dedicated.orgId), 302);
          }
        }
      }
      // Repositories changed on GitHub's own page (the app redirects on update): nothing of ours to finish or to fail.
      if (!q.state && q.setup_action === "update" && !q.error) return c.redirect(`${base}/`, 302);
      const fail = (reason: string) =>
        c.redirect(backFromGitHub(started?.returnTo ?? "/", "github_app_error", reason, started?.orgId), 302);
      if (refused) return fail(refused);
      // Installed from GitHub's own page, or approved there from a request: no install of ours started it.
      if (!q.state && q.installation_id && q.setup_action === "install") return fail("installed_outside");
      if (!q.state || !q.code || !q.installation_id) return fail("failed");
      const user = c.get("user") ?? (await sessionUser(deps.auth, c.req.raw.headers));
      if (!user) return c.redirect(signInPage(c.req.url), 302);
      try {
        const install = await githubAppInstallDeps(deps, started?.orgId ?? "");
        const { returnTo } = await completeGitHubAppInstall(install, user, {
          state: q.state,
          code: q.code,
          installationId: q.installation_id,
          setupAction: q.setup_action,
        });
        return c.redirect(backFromGitHub(returnTo, "github_app", "installed", started?.orgId), 302);
      } catch (error) {
        const reason = oauthFailure(error);
        if (reason === "failed" || reason === "misconfigured") {
          const log = isExpectedError(error) ? deps.log?.warn : deps.log?.error;
          log?.("github app install failed", { error });
        }
        return fail(reason);
      }
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/messages/{messageId}/github-answer",
      tags,
      security,
      summary: "Ask the agent to answer what someone it doesn't answer wrote on GitHub, from its notice",
      description:
        "The id is the notice's (`meta.notice.kind` `github_event` with `refs.outside`). Anyone who reads the conversation and may talk to the agent, once: the notice changes in place (`message.created` with the same id, `refs.answeredBy`), and a new notice with that person behind it wakes the agent. 409 `github_event.answered` when someone already asked, `github_event.agent_not_here` when the agent was taken out of the conversation since; 403 `audience.*` when the agent doesn't answer this person.",
      request: { params: OrgParams.extend({ messageId: z.uuid() }) },
      responses: { 204: noContent[204], ...errors },
    }),
    async (c) => {
      const { orgId, messageId } = c.req.valid("param");
      await answerGitHubNotice({ db: deps.db, pubsub: deps.adapters.pubsub }, c.get("user").id, orgId, messageId);
      deps.wakeWorkers?.();
      return c.body(null, 204);
    },
  );

  // ── Each workspace's own app, made with GitHub's manifest flow (ADR 0156) ──

  const ManifestBody = z.object({
    orgId: z.uuid().optional().openapi({ description: "Workspace ID (legacy unscoped endpoint)." }),
    returnTo: z.string().max(500).optional().openapi({
      description: 'Path to land on; `"desktop:"` + the path from the desktop app\'s window (handed back to it).',
    }),
    handover: z.boolean().optional().openapi({ description: "Sign the system browser in on the way." }),
    org: z.string().refine(isGitHubLogin, "Not a GitHub login").optional().openapi({
      description:
        "The GitHub organization that will own the app (the person must own it there). None: their own GitHub account.",
    }),
    name: z.string().trim().min(1).max(34).optional().openapi({
      description: "The app's name on GitHub (GitHub asks again, and says when it's taken). None: from the host.",
    }),
  });

  const handleStartManifest = async (
    c: Parameters<Parameters<typeof app.openapi>[1]>[0],
    user: { id: string },
    input: z.infer<typeof ManifestBody>,
    routeOrgId?: string,
  ) => {
    if (!settings || isAgentesCloud(deps.config.PUBLIC_URL)) throw new NotFoundError();
    if ((await settings.view(routeOrgId ?? "")).source === "env") {
      return apiError(c, 409, "github_app_env", "The GitHub App is set in this server's settings (GITHUB_APP_ID).");
    }
    const asked = oauthReturnTo(input.returnTo);
    const targetOrgId = routeOrgId ?? input.orgId ?? (await legacyOrgForUser(user.id, asked));
    const holder = targetOrgId ? await workspaceSettings(user.id, targetOrgId) : null;
    if (!holder || !targetOrgId) throw new NotFoundError();
    if (!(await deps.adapters.rateLimiter.consume(`github-app-manifest:${user.id}`, MANIFEST_STARTS)).allowed) {
      return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
    }
    const returnTo = isDesktopReturn(asked) || asked.startsWith("/") ? asked : "/";
    const state = issueManifestState(deps.config.AGENTES_SECRET, {
      userId: user.id,
      orgId: targetOrgId,
      returnTo,
      org: input.org,
      name: input.name,
    });
    const startUrl = `${base}/api/app/github-app/manifest/start?state=${encodeURIComponent(state)}`;
    if (!input.handover) return c.json({ startUrl }, 200);
    const current = await sessionOf(deps.auth, c.req.raw.headers);
    if (!current) return apiError(c, 401, "unauthorized", "Sign in to continue");
    const { token } = await mintBrowserSignIn(deps.auth, current.session.token);
    return c.json({ startUrl: `${startUrl}&handover=1#token=${token}` }, 200);
  };

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/github-app/manifest",
      tags,
      security,
      summary: "Start creating this workspace's GitHub App on GitHub; open `startUrl`",
      description: `${adminOnly} 409 \`github_app_env\` while \`GITHUB_APP_ID\` is set. \`startUrl\` posts the manifest to GitHub for this workspace, valid for an hour and only for this person.`,
      request: { params: OrgParams, body: body(ManifestBody.omit({ orgId: true })) },
      responses: {
        200: json(z.object({ startUrl: z.string() })),
        ...errors,
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) =>
      handleStartManifest(
        c as unknown as Parameters<typeof handleStartManifest>[0],
        c.get("user"),
        c.req.valid("json"),
        c.req.valid("param").orgId,
      ) as never,
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/github-app/manifest",
      tags,
      security,
      summary: "Start creating a workspace's GitHub App on GitHub (legacy unscoped endpoint)",
      description: `${adminOnly} 409 \`github_app_env\` while \`GITHUB_APP_ID\` is set. Prefer \`POST /organizations/{orgId}/github-app/manifest\`.`,
      request: { body: body(ManifestBody) },
      responses: {
        200: json(z.object({ startUrl: z.string() })),
        ...errors,
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) =>
      handleStartManifest(
        c as unknown as Parameters<typeof handleStartManifest>[0],
        c.get("user"),
        c.req.valid("json"),
      ) as never,
  );

  /** A manifest state this person may still use: theirs, unexpired, and they manage connectors in that workspace. */
  const manifestState = async (state: string | undefined, userId: string) => {
    const claims = state ? readManifestState(deps.config.AGENTES_SECRET, state) : null;
    if (!claims) return { refused: "expired" as const, returnTo: "/", orgId: undefined };
    if (claims.userId !== userId) {
      return { refused: "other_account" as const, returnTo: claims.returnTo, orgId: claims.orgId };
    }
    const holder = await workspaceSettings(userId, claims.orgId);
    if (!holder || (await holder.view(claims.orgId)).source === "env") {
      return { refused: "not_allowed" as const, returnTo: claims.returnTo, orgId: claims.orgId };
    }
    return { holder, ...claims };
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/github-app/manifest/start",
      tags,
      security,
      summary: "The page that sends this workspace's GitHub App manifest to GitHub (browser navigation)",
      description:
        "Posts the manifest to `https://github.com/settings/apps/new` by itself (an organization's: `https://github.com/organizations/{org}/settings/apps/new`). Its state must be this person's (`POST /organizations/{orgId}/github-app/manifest`); otherwise back to the web app with `github_app_error=`.",
      request: { query: z.object({ state: z.string().max(1000).optional() }) },
      responses: {
        200: { description: "The page", content: { "text/html": { schema: z.string() } } },
        302: { description: "Back to the web app" },
        ...errors,
      },
    }),
    async (c) => {
      const user = c.get("user");
      const { state } = c.req.valid("query");
      const checked = await manifestState(state, user.id);
      if (checked.refused) {
        return c.redirect(backFromGitHub(checked.returnTo, "github_app_error", checked.refused, checked.orgId), 302);
      }
      const [row] = await deps.db
        .select({ locale: schema.users.locale })
        .from(schema.users)
        .where(eq(schema.users.id, user.id));
      const locale = emailLocale(row?.locale);
      const nonce = randomBytes(16).toString("base64");
      const target = manifestTarget(state ?? "", checked.org);
      const webhook = await reachableFromInternet(deps.config.PUBLIC_URL);
      const manifest = JSON.stringify(githubAppManifest(deps.config.PUBLIC_URL, checked.name, webhook, checked.orgId));
      const page = `<!doctype html>
<html lang="${escapeHtml(locale)}" translate="no"><head><meta charset="utf-8"><meta name="google" content="notranslate"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(serverText(locale, "githubApp.manifestPage.title"))}</title></head>
<body><form id="manifest" method="post" action="${escapeHtml(target)}"><input type="hidden" name="manifest" value="${escapeHtml(manifest)}"><button type="submit">${escapeHtml(serverText(locale, "githubApp.manifestPage.continue"))}</button></form>
<script nonce="${nonce}">document.getElementById("manifest").submit();</script></body></html>`;
      return c.html(page, 200, {
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; form-action https://github.com; base-uri 'none'; frame-ancestors 'none'`,
        "referrer-policy": "no-referrer",
      });
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/github-app/manifest/callback",
      tags,
      security,
      summary: "GitHub's redirect after creating this workspace's GitHub App (browser navigation)",
      description:
        "Same person and still managing connectors in that workspace: GitHub's app for the code (`POST /app-manifests/{code}/conversions`) is kept sealed for that workspace, then back to the web app with `github_app=created`, or `github_app_error=` `expired`, `other_account`, `not_allowed` or `failed`.",
      request: { query: z.object({ code: z.string().max(200).optional(), state: z.string().max(1000).optional() }) },
      responses: { 302: { description: "Back to the web app" }, ...errors },
    }),
    async (c) => {
      const user = c.get("user");
      const q = c.req.valid("query");
      const checked = await manifestState(q.state, user.id);
      const back = (returnTo: string, param: "github_app" | "github_app_error", value: string) =>
        c.redirect(backFromGitHub(returnTo, param, value, checked.orgId), 302);
      if (checked.refused) return back(checked.returnTo, "github_app_error", checked.refused);
      if (!q.code) return back(checked.returnTo, "github_app_error", "failed");
      try {
        const made = await convertGitHubAppManifest(installHttp ?? { fetch, apiUrl: "https://api.github.com" }, q.code);
        // The manifest's callback, from this `PUBLIC_URL` (`/github-app/manifest/start`).
        await checked.holder.save(
          checked.orgId,
          { ...made, callbackUrls: [githubAppCallbackUri(deps.config.PUBLIC_URL)] },
          user.id,
        );
        return back(checked.returnTo, "github_app", "created");
      } catch (error) {
        deps.log?.warn("github app manifest failed", { error });
        return back(checked.returnTo, "github_app_error", "failed");
      }
    },
  );

  const handleRemoveSettings = async (user: { id: string }, routeOrgId?: string) => {
    if (!settings || isAgentesCloud(deps.config.PUBLIC_URL)) throw new NotFoundError();
    const targetOrgId = routeOrgId ?? (await legacyOrgForUser(user.id));
    const holder = targetOrgId ? await workspaceSettings(user.id, targetOrgId) : null;
    if (!holder || !targetOrgId) throw new NotFoundError();
    const existingApp = (await holder.view(targetOrgId)).source === "env" ? null : await holder.forOrg(targetOrgId);
    if (existingApp) {
      const bound = await listGitHubAppInstallations(deps.db, user.id, targetOrgId);
      for (const i of bound) {
        await uninstallInstallation(existingApp, access.http, i.installationId).catch(() => false);
      }
    }
    await holder.remove(targetOrgId, user.id);
    return setupOf(holder, targetOrgId);
  };

  app.openapi(
    createRoute({
      method: "delete",
      path: "/organizations/{orgId}/github-app/settings",
      tags,
      security,
      summary: "Remove this workspace's GitHub App made from Settings",
      description: `${adminOnly} 409 \`github_app_env\` while \`GITHUB_APP_ID\` is set. Only this workspace stops reaching GitHub through it; the app stays on GitHub.`,
      request: { params: OrgParams },
      responses: { 200: json(Setup), 401: errors[401], 403: errors[403], 404: errors[404], 409: errors[409] },
    }),
    async (c) => c.json(await handleRemoveSettings(c.get("user"), c.req.valid("param").orgId), 200),
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/github-app/settings",
      tags,
      security,
      summary: "Remove a workspace's GitHub App made from Settings (legacy unscoped endpoint)",
      description: `${adminOnly} 409 \`github_app_env\` while \`GITHUB_APP_ID\` is set. Prefer \`DELETE /organizations/{orgId}/github-app/settings\`.`,
      responses: { 200: json(Setup), 401: errors[401], 404: errors[404], 409: errors[409] },
    }),
    async (c) => c.json(await handleRemoveSettings(c.get("user")), 200),
  );

  const handleAddCallback = async (user: { id: string }, routeOrgId?: string) => {
    if (!settings || isAgentesCloud(deps.config.PUBLIC_URL)) throw new NotFoundError();
    const targetOrgId = routeOrgId ?? (await legacyOrgForUser(user.id));
    const holder = targetOrgId ? await workspaceSettings(user.id, targetOrgId) : null;
    if (!holder || !targetOrgId) throw new NotFoundError();
    if (!(await holder.addCallbacks(targetOrgId, [githubAppCallbackUri(deps.config.PUBLIC_URL)], user.id))) {
      throw new NotFoundError();
    }
    return setupOf(holder, targetOrgId);
  };

  app.openapi(
    createRoute({
      method: "post",
      path: "/organizations/{orgId}/github-app/settings/callback",
      tags,
      security,
      summary: "Say this server's callback URL was added in the workspace's GitHub App settings",
      description: `${adminOnly} 409 \`github_app_env\` while \`GITHUB_APP_ID\` is set. GitHub has no way to read an app's callback URLs, so an admin says it.`,
      request: { params: OrgParams },
      responses: { 200: json(Setup), 401: errors[401], 403: errors[403], 404: errors[404], 409: errors[409] },
    }),
    async (c) => c.json(await handleAddCallback(c.get("user"), c.req.valid("param").orgId), 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/github-app/settings/callback",
      tags,
      security,
      summary: "Say this server's callback URL was added in the GitHub App settings (legacy unscoped endpoint)",
      description: `${adminOnly} 409 \`github_app_env\` while \`GITHUB_APP_ID\` is set. Prefer \`POST /organizations/{orgId}/github-app/settings/callback\`.`,
      responses: { 200: json(Setup), 401: errors[401], 404: errors[404], 409: errors[409] },
    }),
    async (c) => c.json(await handleAddCallback(c.get("user")), 200),
  );

  // ── A person's GitHub account, linked through the app's own sign-in ──

  const resolveLinkTarget = async (
    userId: string,
    preferredOrgId?: string,
  ): Promise<{ orgId: string | null; app: GitHubAppConfig | null }> => {
    if (preferredOrgId) {
      const membership = await getMembership(deps.db, userId, preferredOrgId);
      if (membership) return { orgId: preferredOrgId, app: await githubAppOf(deps, preferredOrgId) };
    }
    if (settings) return (await settings.anyForUser(userId)) ?? { orgId: null, app: null };
    return { orgId: null, app: githubAppConfig(deps.config) };
  };

  /** Where GitHub's return of a link lands: the same person, then that GitHub account is theirs here. */
  const finishLink = async (
    claims: { userId: string; returnTo: string; orgId?: string },
    q: { code?: string; error?: string },
    userId: string | null,
  ) => {
    const back = (param: "github_link" | "github_link_error", value: string) =>
      oauthFailedUrl(base, claims.returnTo, param, value);
    // GitHub refused the address it was to send the person back to (a callback the app doesn't have).
    if (q.error === "redirect_uri_mismatch") return back("github_link_error", "callback");
    if (q.error) return back("github_link_error", "cancelled");
    if (userId !== claims.userId) return back("github_link_error", "other_account");
    const app = claims.orgId
      ? await githubAppOf(deps, claims.orgId)
      : settings && userId
        ? ((await settings.anyForUser(userId))?.app ?? null)
        : githubAppConfig(deps.config);
    if (!q.code || !githubAppInstallable(app)) return back("github_link_error", "failed");
    try {
      const notice = {
        publicUrl: deps.adapters.email.delivers === true ? deps.config.PUBLIC_URL : null,
        pubsub: deps.adapters.pubsub,
      };
      await linkGitHubAccount({ db: deps.db, http: installHttp, notice }, app, userId, q.code);
      return back("github_link", "linked");
    } catch (error) {
      const reason = oauthFailure(error, ["github_link.other_user"]);
      if (reason === "failed" || reason === "misconfigured") deps.log?.warn("github link failed", { error });
      return back("github_link_error", reason === "github_link.other_user" ? "other_user" : reason);
    }
  };

  app.openapi(
    createRoute({
      method: "post",
      path: "/github-app/link",
      tags,
      security,
      summary: "Start linking your GitHub account through a workspace's GitHub App; open `startUrl`",
      description:
        "A comment on GitHub wakes an agent only from a member whose GitHub account is linked. GitHub asks the person to authorize the app (its own sign-in: no OAuth app needed), then `/github-app/callback` links that account and lands on `returnTo` with `github_link=linked` or `github_link_error=`. 400 `github_app.not_configured` without an app that has its client id and secret. 409 `github_app.callback_missing` (`params.url`: this server's callback URL) when the app has no callback URL GitHub would send the person back to.",
      request: {
        body: body(
          z.object({
            orgId: z.uuid().optional().openapi({ description: "Workspace whose GitHub App signs the link." }),
            returnTo: z.string().max(500).optional().openapi({ description: "A path of the web app to land on." }),
            handover: z.boolean().optional().openapi({ description: "Sign the system browser in on the way." }),
          }),
        ),
      },
      responses: {
        200: json(z.object({ startUrl: z.string() })),
        ...errors,
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      const user = c.get("user");
      const { orgId, returnTo, handover } = c.req.valid("json");
      // Always a page of the web app: the desktop app's window and the phone hand this flow to the system browser.
      const asked = oauthReturnTo(returnTo);
      const preferred = orgId ?? orgInPath(desktopReturnPath(asked));
      const target = await resolveLinkTarget(user.id, preferred);
      if (!githubAppInstallable(target.app)) {
        return apiError(c, 400, "github_app.not_configured", "The GitHub App is not configured on this server");
      }
      if (!(await deps.adapters.rateLimiter.consume(`github-link:${user.id}`, MANIFEST_STARTS)).allowed) {
        return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      }
      if (target.orgId && (await linkReturn(target.orgId)) === null) {
        const url = githubAppCallbackUri(deps.config.PUBLIC_URL);
        return apiError(
          c,
          409,
          "github_app.callback_missing",
          `Add ${url} as a callback URL in the GitHub App's settings first`,
          { url },
        );
      }
      const state = issueGitHubLinkState(deps.config.AGENTES_SECRET, {
        userId: user.id,
        returnTo: asked.startsWith("/") ? asked : "/",
        ...(target.orgId ? { orgId: target.orgId } : {}),
      });
      const startUrl = `${base}/api/app/github-app/link/start?state=${encodeURIComponent(state)}`;
      if (!handover) return c.json({ startUrl }, 200);
      const current = await sessionOf(deps.auth, c.req.raw.headers);
      if (!current) return apiError(c, 401, "unauthorized", "Sign in to continue");
      const { token } = await mintBrowserSignIn(deps.auth, current.session.token);
      return c.json({ startUrl: `${startUrl}&handover=1#token=${token}` }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/github-link-undo",
      tags,
      summary: "“This wasn't me”: unlink the GitHub account the email told about",
      description:
        'Public, from the undo page the "linked" email links to (`/email-undo?kind=github&token=`, or `kind=google` for a Google account connected for meetings), never from the link itself: mail scanners open links. Once, within 7 days: unlinks that GitHub account (the one the person had before comes back, unless another person has it now) and ends every session of the person. `unlinked` false when it was already unlinked; `login` names it. 404 `github_link.undo_gone` once used, run out or unknown. 10 tries per 10 minutes per IP address (429 `rate_limited`).',
      request: { body: body(z.object({ token: z.string().min(16).max(200) })) },
      responses: {
        ...errors,
        200: json(z.object({ unlinked: z.boolean(), login: z.string() })),
        404: errorResponse("Used, run out or unknown (`github_link.undo_gone`)"),
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      const ip = requestLimitIp(c.req.raw.headers, deps.config.TRUSTED_PROXIES);
      if (!(await deps.adapters.rateLimiter.consume(`github-link-undo:${ip}`, UNDO_PER_IP)).allowed) {
        return apiError(c, 429, "rate_limited", "Too many requests. Try again later.");
      }
      return c.json(await undoGitHubLink(deps.db, c.req.valid("json").token), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/github-app/link/start",
      tags,
      security,
      summary: "Sends the person to GitHub to link their account (browser navigation)",
      description:
        "Its state must be this person's (`POST /github-app/link`); otherwise back with `github_link_error=`, `callback` when the app has no callback URL GitHub would send the person back to.",
      request: { query: z.object({ state: z.string().max(1000).optional() }) },
      responses: { 302: { description: "To GitHub, or back to the web app" }, ...errors },
    }),
    async (c) => {
      const { state } = c.req.valid("query");
      const claims = state ? readGitHubLinkState(deps.config.AGENTES_SECRET, state) : null;
      if (!state || !claims) return c.redirect(`${base}/?github_link_error=expired`, 302);
      const userId = c.get("user").id;
      if (claims.userId !== userId) {
        return c.redirect(oauthFailedUrl(base, claims.returnTo, "github_link_error", "other_account"), 302);
      }
      const target = await resolveLinkTarget(userId, claims.orgId);
      if (!githubAppInstallable(target.app)) {
        return c.redirect(oauthFailedUrl(base, claims.returnTo, "github_link_error", "failed"), 302);
      }
      const redirectUri = target.orgId ? await linkReturn(target.orgId) : githubAppCallbackUri(deps.config.PUBLIC_URL);
      if (!redirectUri) return c.redirect(oauthFailedUrl(base, claims.returnTo, "github_link_error", "callback"), 302);
      return c.redirect(githubLinkAuthorizeUrl(target.app.clientId, redirectUri, state), 302);
    },
  );
  return app;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `POST /api/github-app/webhook` and `POST /api/github-app/webhook/:orgId`: GitHub's events for a workspace's app
 * (public). Nothing is read from the payload before its signature checks out.
 */
export function registerGitHubAppWebhook(api: OpenAPIHono, deps: AppDeps) {
  const handleHook = async (c: Context, routeOrgId?: string) => {
    let raw: string | null = null;
    let matched: { orgId: string | null; app: GitHubAppConfig } | null = null;
    const signature = c.req.header("x-hub-signature-256") ?? null;
    if (routeOrgId !== undefined) {
      if (!UUID_RE.test(routeOrgId)) return c.json({ error: "not configured" }, 404);
      const app = await githubAppOf(deps, routeOrgId);
      const secret = app?.webhookSecret;
      if (!app || !secret) return c.json({ error: "not configured" }, 404);
      raw = await readWebhookText(c.req.raw, 5_000_000);
      if (raw === null) return c.json({ error: "too large" }, 413);
      if (!validGitHubAppSignature(secret, raw, signature)) {
        return c.json({ error: "invalid signature" }, 401);
      }
      matched = { orgId: routeOrgId, app };
    } else {
      const configured = deps.extras?.githubApp
        ? await deps.extras.githubApp.hasWebhook()
        : Boolean(githubAppConfig(deps.config)?.webhookSecret);
      if (!configured) return c.json({ error: "not configured" }, 404);
      raw = await readWebhookText(c.req.raw, 5_000_000);
      if (raw === null) return c.json({ error: "too large" }, 413);
      if (deps.extras?.githubApp) {
        matched = await deps.extras.githubApp.matchWebhook(
          raw,
          signature,
          c.req.header("x-github-hook-installation-target-id") ?? null,
        );
      } else {
        const envApp = githubAppConfig(deps.config);
        if (envApp?.webhookSecret && validGitHubAppSignature(envApp.webhookSecret, raw, signature)) {
          matched = { orgId: null, app: envApp };
        }
      }
      if (!matched) return c.json({ error: "invalid signature" }, 401);
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    const event = c.req.header("x-github-event") ?? null;
    if (event === "installation" || event === "installation_repositories") {
      const github = { app: matched.app, http: githubAccess(deps).http };
      const result = await handleGitHubAppWebhook(deps.db, event, payload, { orgId: matched.orgId, github });
      return c.json({ ok: true, result }, 202);
    }
    // What happens on the items: queued once per delivery, so GitHub hears back at once and a redelivery adds nothing.
    const delivery = c.req.header("x-github-delivery") ?? null;
    const notice = await queueGitHubAppEvent(deps.db, {
      event,
      delivery,
      payload,
      slug: matched.app.slug,
      orgId: matched.orgId,
    });
    const routine = await queueGitHubAppRoutineEvent(deps.db, event, payload, matched.orgId);
    const queued = notice || routine;
    if (queued) deps.wakeWorkers?.();
    return c.json({ ok: true, result: queued ? "queued" : "ignored" }, 202);
  };
  api.post("/github-app/webhook", (c) => handleHook(c));
  api.post("/github-app/webhook/:orgId", (c) => handleHook(c, c.req.param("orgId")));
}
