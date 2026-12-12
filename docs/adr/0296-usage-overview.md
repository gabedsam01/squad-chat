# 0296. Usage overview: will the AI last, and how much was used

- Status: Proposed
- Date: 2026-12-11
- Amends: 0063 (Settings › AI and usage opens on Usage, which gains an overview of its own)
- Code: `packages/engine/src/usage-overview.ts` (`orgUsageOverview`, `overviewSpan`, `forecastOf`), what it reads the
  way the usage views do from `plan-usage.ts`; route `GET /api/app/organizations/{orgId}/usage/overview?period=`
  (`apps/server/src/routes/app/plan-usage.ts`); words and chart data shared by the apps in
  `packages/client/src/lib/usage-overview.ts`; web `apps/web/src/components/usage/UsageOverview.tsx` (first tab of
  `UsageTabs`); phone `apps/mobile/src/features/usage/overview.tsx` (Resumo of `UsageScreen`)

## Context

The usage views (ADR 0063) show each account's windows and each agent's month, and the API per agent. Nothing in
them answers what a person opening "AI and usage" wants to know first: will the agents still have AI until it
renews? The plan accounts sit in AI accounts, each in its own detail; what the period cost and which models it went
to show nowhere. A screen holding every number at once was tried and read as noise: the overview has to say one
thing first and keep the rest short.

## Decision

**Usage is the first tab of AI and usage** (web, open by default) and the phone's Summary, for everyone. What bills per
use (the API per agent, the report by kind, Composio's calls, the default budget) stays under the overview.

**First, the answer.** For each plan account a non-archived agent thinks with now, every weekly or monthly window
(five hours renew before anyone needs to plan for them) goes on at the pace it had since it started (`forecastOf`:
percent per hour since the window's start, nothing under an hour in): when it reaches 100% before it renews, else where
it ends. On the API, the month's spend of the agents on it (or that spent on it this month) against the sum of their
budgets. The answer is whichever reaches its limit first; if none does, the plan that ends fullest; else the API's.

- In words: "Will run out" or "All good", then when ("The team's Claude reaches its limit Saturday, around 23:00", to
  the hour: a pace is no more exact), how long before it renews and which agents think with it; or that it lasts,
  where it ends; on the API, what the month ends at. "Connect another account" only when a plan runs short and the
  person may connect one.
- Its chart: the window so far, from 0 at its start to its percent now, shaped by the account's use hour by hour
  priced at the API's list price (as each agent's part of a window, ADR 0063); then a dashed line at this pace to the
  limit or to when it renews, the limit's line, "now" and where it ends. The chat charts' dithered area and line.
- The workspace's other accounts, one line each with the kit's compact meter (its week's and month's percent): the
  ones agents think with now first, then those none does (their limits still matter to whoever moves an agent onto
  one), as Uso's list by account has them; and the API key's spend against its budgets. With several accounts the
  answer above is the one that runs out first, so the screen still answers in one sentence.
- The API's month is UTC's, as its budgets count it (`budgetPeriodOf`): its name and its chart's days are written in
  UTC, so behind UTC its month never reads as the one before, nor its chart starts on that one's last day.

**Then how much was used, over one period** (this month, the last 7 or 30 days, last month: the people view's
periods), the screen's one choice, in a menu:

- the period's tokens, its answers (runs that called a model) and the change against the span before it (this month:
  the same days and hours of the last one);
- for who sees money: everything at the API's price (an estimate for the plans, said with "≈"), and what the keys
  charged;
- the tokens by day, stacked by model (the four biggest, the rest as one), in the usage chart's stripes; this month's
  days still to come dotted up to the usual of a weekday or a weekend day so far, and a weekday's average as a line;
- by model and by agent, a card each, side by side (one under the other on a phone, inside its card there). Each
  summary has up to five rows with tokens, a coloured bar, share and cost. The model summary is the chart's legend.
  A longer list opens in full from “See more” (a dialog on the web, a sheet on the phone), with each model named
  separately. Searching the list keeps each share relative to the whole period.
  A model's mark and name come from the catalog, else from the coding plan's list that sells it
  (MiniMax M3 through Claude Code is MiniMax's, though the row's provider is the account's kind); a computer brain
  that named no model shows as its program ("OpenCode");
- the tokens by kind: input, read from the cache (with its part of everything the models read), written to the cache,
  output.

No switch between tokens and cost or between models and agents: both show at once.

**What it counts and who sees what.** The rows the usage views read: plans' rows and the agents' own calls, never the
web tools' usage or Jev's and the router's calls for an agent. Everyone sees tokens and percentages; money only with
`view_usage`, and without it only the agents whose details the person sees. Days are UTC, as the other usage views.

## Consequences

- One request draws the screen; the server works out the outlook and its points, the apps only words and pixels.
- The forecast is a straight pace since the window started: a busy morning early in a week reads as a short week until
  the pace settles. It says "around" and rounds to the hour for that reason.
- Tests: engine `packages/engine/test/usage-overview.test.ts`, the shared words `packages/client/test/usage-overview-lib.test.ts`,
  web `apps/web/test/usage-overview.test.tsx`.
