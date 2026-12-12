# 0297. Connector sign-in with a client ID metadata document

- Status: Proposed
- Date: 2026-12-12
- Amends: 0016 (MCP-native OAuth: how a client is made for an authorization server)
- Code: `packages/engine/src/connectors/oauth-mcp.ts` (`ensureOAuthClient`, `connectorClientUrl`, `cimdClientId`),
  `connections.ts` (`connectorClientDocument`, `issuerRefusal`), `custom.ts` (`beginMcpOAuth`), `presets.ts`
  (`prefersCimd`, `CLOSED_TO_GATEWAYS`); route `GET /oauth/connector-client` (`apps/server/src/routes/oauth.ts`);
  callback `iss` check (`apps/server/src/routes/app/connectors.ts`); migrations 0431 and 0432 (`oauth_states.issuer`,
  `issuer_required`)

## Context

A server added by address, or a one-click preset, signs in with MCP-native OAuth (ADR 0016): discovery, then Dynamic
Client Registration (RFC 7591). Some authorization servers offer no registration and instead take a client whose
`client_id` is the https URL of a JSON document describing it (OAuth Client ID Metadata Documents, the MCP
authorization spec's CIMD), and say so with `client_id_metadata_document_supported: true`. We read "no registration
endpoint" as "only takes clients it approved", so those servers showed "hasn't approved agentes.chat" though nothing
was ever asked of them. Hosted MCP clients sign in to them with a document on their own domain.

Others register us and then refuse us later, at their own page: their registration is open, but only clients they
listed get through. Some say outright that gateways can't sign in (HeyGen's MCP docs: "Apps where your users connect
their HeyGen accounts, MCP gateways, and automation tools can't sign in"); people then land on the vendor's error page
with no word from us.

## Decision

1. **Our document.** `GET /oauth/connector-client` answers, with no redirect, CORS `*` and an hour of cache:
   `client_id` (its own URL, `connectorClientUrl`: `PUBLIC_URL`'s origin, so the two are one string), `client_name`
   `agentes.chat`, `client_uri` `PUBLIC_URL`, `redirect_uris` with only the https callback, `grant_types`
   `authorization_code` and `refresh_token`, `response_types` `code`, `token_endpoint_auth_method` `none`. It is not
   our own authorization server's (ADR 0119) and has its own path. No env switch: self-hosts serve theirs.
2. **When it is used.** In `ensureOAuthClient`, after an admin's own client and a client in use (both unchanged): when
   the authorization server says it takes CIMD, and our document's URL is https at a public address
   (`assertPublicHttpsUrl`), and either it has no registration endpoint, or registration refused us (400, 401, 403),
   or the vendor's preset says `prefersCimd` (matched by `presetForServer`, so an address typed for it counts). A
   working registration stays first everywhere else, so servers that connect today don't change. The client is an
   ordinary `oauth_clients` row: `clientId` the document's URL, no secret, `tokenAuthMethod` `none`, `redirectUris`
   the https callback. The row is unique per (org, issuer); one an active connection uses is never replaced, so
   refresh tokens keep their client.
3. **Not approved** now means a refusal CIMD can't stand in for: no CIMD offered, or a `PUBLIC_URL` the vendor can't
   fetch (plain http, a private network). The honest message and the server's own words stay for those. The second
   comes back marked (`cimdUnreachable`), so the apps name its real cause and fix (a public https `PUBLIC_URL`), and
   the server logs why it skipped CIMD: the check resolves `PUBLIC_URL`'s host from this server, so a split-horizon
   DNS that answers with a private address shows up there rather than as a silent "not approved".
4. **`prefersCimd`** is set on a preset only after a real sign-in proves the vendor lets our document in. None has it
   yet.
5. **Known refusals.** `CLOSED_TO_GATEWAYS` names vendors whose own docs exclude gateways, with their words, by the
   host of the server or its sign-in. `beginMcpOAuth` refuses them first (`connector.closed_to_gateways`, with the
   name), before anything is asked of the vendor, from every entry point (by address, a preset, a connect card, the
   phone). The apps say it plainly: not available yet. No API key or own app is offered there: HeyGen's MCP takes
   only OAuth. This also covers a run-here install (ADR 0265 §5), which signs in with a loopback return and might
   have got through a vendor that lets loopback clients in: it is refused too, since the vendor's rule is about
   gateways, not return addresses.
6. **RFC 9207.** Every MCP sign-in's state keeps the issuer it started with (`oauth_states.issuer`): the one its
   metadata was fetched for, or the one that metadata names at the same origin (`expectedIssuer`), never one it names
   elsewhere. The callback refuses a code whose `iss` names another issuer (`connector.wrong_issuer`), whether or not
   the server said it sends `iss`: in a mix-up the attacker's server is the one that doesn't say, and the honest one
   it forwards to (which, with CIMD, knows our public `client_id` with no registration) does send it. A code with no
   `iss` is refused only from a server that says it always sends one (`issuer_required`, `connector.missing_issuer`,
   whose message points to the server's owner, since connecting again fails the same way). A return with no code (a
   cancel or an error) trades nothing and isn't checked. Both refusals come before the code is traded, whichever app
   finishes it.

## Consequences

- A vendor that approves clients by their document's URL knows the Cloud's
  (`https://app.agentes.chat/oauth/connector-client`). Every self-host is its own `client_id`: such a vendor won't
  know it. SELF_HOSTING says so.
- `client_name` is `agentes.chat` on every server, a self-host's included: the consent screen names the product, not
  the installation. Whether a self-host should name itself is left open.
- A self-host that changes `PUBLIC_URL` keeps the old URL in its CIMD rows, so those accounts stop renewing until
  they are disconnected and connected again. Rare, and said in SELF_HOSTING.
- Behind Cloudflare the document's path must never be challenged: the vendor's server fetches it.

## Considered

- **A relay through the desktop app** (a loopback return the app bounces to our callback) for vendors that refuse our
  https return address. It presents a hosted gateway as a local app, the case vendors such as HeyGen exclude, so it
  is held for the owner's decision and not built. If approved it would use DCR only: the document lists no loopback
  address, since a public client with one lets any local program start a sign-in that shows our name.
- **Probing the authorize page** after registration to detect a refused return address: dropped, it misses checks
  made in the vendor's page and sends automated hits to vendors.
