import type { TFunction } from "i18next";
import type { UsageOutlook, UsageOverview, UsageOverviewPeriod } from "../api/types";
import { CLI_OF_BRAIN, CLI_PROGRAMS } from "./activity";
import {
  dateFormat,
  daysBetween,
  formatMonth,
  formatPercent,
  formatShortDate,
  formatTime,
  formatUsd,
  joinNames,
  numberFormat,
  upcomingAt,
} from "./format";
import { accountName } from "./plan-usage";
import { norm } from "./tool-review";

/*
 * Configurações › IA e uso › Uso (ADR 0296), shared by the web and the phone: the outlook in words, the chart's days
 * and series, and the lines under the period's number. The server sends numbers; every word is here.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;

/**
 * A model as Uso names it: the catalog's or a plan's name without its maker's (the logo beside it says it), a computer
 * brain that reported none by its program's name ("OpenCode"), else as written.
 */
export const modelName = (m: { key: string; label: string | null }) =>
  m.label?.replace(/^Claude\s+/i, "") ?? CLI_PROGRAMS[CLI_OF_BRAIN[m.key] ?? m.key] ?? m.key;

/** The chart's series key for the models past the biggest ones. */
export const OTHER_MODELS = "other";
/** The two summaries show as many rows as the chart has room for series. */
const OVERVIEW_ROWS = 5;

export type OverviewModel = UsageOverview["models"][number] & { name: string };
export type OverviewPart = OverviewModel | UsageOverview["agents"][number];

/** The full model list keeps the chart legend's names, including those grouped under "Other". */
const namedModel = (m: UsageOverview["models"][number]): OverviewModel => ({ ...m, name: modelName(m) });

/** The models as the chart and its list show them: the biggest, then the rest as one ("Outros modelos"). */
export function overviewModels(t: TFunction, models: UsageOverview["models"]): OverviewModel[] {
  if (models.length <= OVERVIEW_ROWS) return models.map(namedModel);
  const rest = models.slice(OVERVIEW_ROWS - 1);
  const priced = rest.filter((m) => m.usd !== undefined && m.usd !== null);
  return [
    ...models.slice(0, OVERVIEW_ROWS - 1).map(namedModel),
    {
      key: OTHER_MODELS,
      label: null,
      name: t("usageOverview.otherModels", { count: rest.length }),
      provider: "",
      tokens: rest.reduce((s, m) => s + m.tokens, 0),
      ...(rest.some((m) => m.usd !== undefined)
        ? {
            usd: priced.length > 0 ? priced.reduce((s, m) => s + (m.usd ?? 0), 0) : null,
            estimate: rest.some((m) => m.estimate),
          }
        : {}),
    },
  ];
}

export interface OverviewList {
  kind: "model" | "agent";
  title: string;
  search: string;
  rows: OverviewPart[];
  all: OverviewPart[];
}

/** The chart keeps its legend. Opening a list shows each entry separately, in the server's order. */
export function overviewLists(t: TFunction, { models, agents }: Pick<UsageOverview, "models" | "agents">) {
  const legend = overviewModels(t, models);
  return {
    models: {
      kind: "model",
      title: t("usageOverview.byModel"),
      search: t("models.search"),
      rows: legend,
      all: models.length > legend.length ? models.map(namedModel) : legend,
    },
    agents: {
      kind: "agent",
      title: t("usageOverview.byAgent"),
      search: t("agentPicker.search"),
      rows: agents.slice(0, OVERVIEW_ROWS),
      all: agents,
    },
  } satisfies Record<"models" | "agents", OverviewList>;
}

/** Like the agent picker, offer search from seven entries on. Filtering never changes the period's shares. */
export function overviewMatches(list: OverviewList, query: string) {
  const searchable = list.all.length >= 7;
  const search = searchable ? norm(query.trim()) : "";
  if (!search) return { searchable, rows: list.all };
  const words = search.split(/\s+/);
  const rows = list.all.filter((part) => {
    const text = norm("key" in part ? `${part.label ?? part.name} ${part.key} ${part.provider}` : part.name);
    return words.every((word) => text.includes(word));
  });
  return { searchable, rows };
}

export interface OverviewDay {
  date: string;
  /** Tokens by series key. */
  parts: Record<string, number>;
  total: number;
  today: boolean;
  /** Still to come this month: `total` is the day's usual at this pace. */
  ahead: boolean;
  weekend: boolean;
}

const isWeekend = (date: string) => {
  const d = new Date(`${date}T12:00:00Z`).getUTCDay();
  return d === 0 || d === 6;
};
const mean = (values: number[]) => (values.length > 0 ? values.reduce((s, v) => s + v, 0) / values.length : null);

/**
 * The chart's days: each one's tokens by series (the models past the shown ones as `other`), then this month's days
 * still to come at the usual of a weekday or a weekend day so far. `average`: a whole weekday's, for its line (null
 * before the first one ends).
 */
export function overviewDays(view: Pick<UsageOverview, "period" | "days" | "to" | "today">, series: readonly string[]) {
  const shown = new Set(series);
  // The server caps `today` at the end of a finished period. Its last day is complete, too.
  const partial = view.period === "lastMonth" ? null : view.today;
  const days: OverviewDay[] = view.days.map((d) => {
    const parts: Record<string, number> = {};
    let total = 0;
    for (const [key, n] of Object.entries(d.tokens)) {
      const k = shown.has(key) ? key : OTHER_MODELS;
      parts[k] = (parts[k] ?? 0) + n;
      total += n;
    }
    return { date: d.date, parts, total, today: d.date === partial, ahead: false, weekend: isWeekend(d.date) };
  });
  // Today isn't over: it would pull the usual down.
  const whole = days.filter((d) => !d.today);
  const average = mean(whole.filter((d) => !d.weekend).map((d) => d.total));
  const weekendUsual = mean(whole.filter((d) => d.weekend).map((d) => d.total));
  const last = days.at(-1)?.date;
  if (last) {
    for (let t = Date.parse(`${last}T00:00:00Z`) + DAY; t <= Date.parse(`${view.to}T00:00:00Z`); t += DAY) {
      const date = new Date(t).toISOString().slice(0, 10);
      const weekend = isWeekend(date);
      const usual = (weekend ? weekendUsual : average) ?? 0;
      days.push({ date, parts: {}, total: usual, today: false, ahead: true, weekend });
    }
  }
  return { days, average };
}

/** Dollars as Uso writes them: whole from US$ 100 ("US$ 526"), with cents under it. */
export const usdText = (locale: string, usd: number) =>
  Math.abs(usd) >= 100
    ? numberFormat(locale, {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 0,
        minimumFractionDigits: 0,
      }).format(usd)
    : formatUsd(locale, usd);

/** A list row's line under its name: its share of the period, and what it cost ("≈" when part is a plan's estimate). */
export function partLine(
  locale: string,
  part: { tokens: number; usd?: number | null; estimate?: boolean },
  total: number,
) {
  const share = formatPercent(locale, total > 0 ? (part.tokens / total) * 100 : 0);
  if (part.usd === undefined || part.usd === null) return share;
  return `${share} · ${part.estimate ? "≈ " : ""}${usdText(locale, part.usd)}`;
}

/** The period's number in words after it: "tokens em dezembro", "tokens nos últimos 7 dias". */
export function totalUnit(t: TFunction, locale: string, view: Pick<UsageOverview, "period" | "from">) {
  const month = formatMonth(locale, new Date(`${view.from}T12:00:00Z`));
  return t(`usageOverview.total.${view.period}`, { month });
}

/** "1.284 respostas · 18% a mais que nos mesmos dias de novembro": the period's answers and how it compares. */
export function totalLine(t: TFunction, locale: string, view: UsageOverview) {
  const parts = [
    t("usageOverview.responses", { count: view.responses, n: numberFormat(locale).format(view.responses) }),
  ];
  if (view.before !== null && view.before > 0) {
    const change = ((view.tokens - view.before) / view.before) * 100;
    const than = compareWith(t, locale, view.period, view.from);
    parts.push(
      Math.abs(change) < 1
        ? t("usageOverview.change.same", { than })
        : t(change > 0 ? "usageOverview.change.more" : "usageOverview.change.less", {
            percent: formatPercent(locale, Math.abs(change)),
            than,
          }),
    );
  }
  return parts.join(" · ");
}

function compareWith(t: TFunction, locale: string, period: UsageOverviewPeriod, from: string) {
  const start = new Date(`${from}T12:00:00Z`);
  const before = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - 1, 15));
  return t(`usageOverview.than.${period}`, { month: formatMonth(locale, before) });
}

/** What the period cost, for who sees money: what the API keys charged, and the plans' use at the API's price. */
export function costLine(t: TFunction, locale: string, view: UsageOverview) {
  if (view.usd === undefined || view.usd === null) return null;
  const billed = view.billedUsd ?? 0;
  const onPlans = view.usd - billed;
  if (onPlans < 0.005) return billed > 0 ? t("usageOverview.cost.billed", { billed: usdText(locale, billed) }) : null;
  const total = `≈ ${usdText(locale, view.usd)}`;
  return billed > 0
    ? t("usageOverview.cost.mixed", { total, billed: usdText(locale, billed) })
    : t("usageOverview.cost.plans", { total });
}

/** Of everything the models read, the part that came from the cache (0–100); null when they read nothing. */
export function cacheShare(kinds: UsageOverview["kinds"]) {
  const read = kinds.input + kinds.cacheRead + kinds.cacheWrite;
  return read > 0 ? (kinds.cacheRead / read) * 100 : null;
}

// ── The outlook ──────────────────────────────────────────────────────────────

/** "hoje", "amanhã", "sábado", "em 24 de dez.": the day something happens, to say after a verb. */
export function dayWord(t: TFunction, locale: string, iso: string, now = new Date()) {
  const days = -daysBetween(iso, now);
  if (days <= 0) return t("usageOverview.day.today");
  if (days === 1) return t("usageOverview.day.tomorrow");
  if (days < 7)
    return t("usageOverview.day.weekday", { day: dateFormat(locale, { weekday: "long" }).format(new Date(iso)) });
  return t("usageOverview.day.date", { date: formatShortDate(locale, iso) });
}

/** The nearest hour, for "por volta das 23:00": a pace is no more exact than that. */
export const roundHour = (ms: number) => Math.round(ms / HOUR) * HOUR;

/** "2 dias e 15 h", "15 h", "40 min": how long before something. */
export function leftText(t: TFunction, ms: number) {
  if (ms < HOUR) return t("format.inMinutes", { count: Math.max(1, Math.round(ms / 60_000)) });
  const hours = Math.round(ms / HOUR);
  if (hours < 24) return t("format.inHours", { count: hours });
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0
    ? t("format.inDays", { count: days })
    : t("usageOverview.daysHours", {
        days: t("format.inDays", { count: days }),
        hours: t("format.inHours", { count: rest }),
      });
}

export interface OutlookWords {
  /** It reaches its limit before it renews. */
  short: boolean;
  state: string;
  verdict: string;
  why: string[];
}

/**
 * The outlook in words: the state ("Vai faltar", "Tudo certo"), the answer, and why. `plans`: how many plan accounts
 * the agents think with now ("Os planos aguentam" for more than one).
 */
export function outlookWords(
  t: TFunction,
  locale: string,
  o: UsageOutlook,
  plans: number,
  now = new Date(),
): OutlookWords {
  const state = t(o.short ? "usageOverview.state.short" : "usageOverview.state.ok");
  const renew = upcomingAt(t, locale, o.end, now);
  const names = o.agents.map((a) => a.name).filter(Boolean);
  if (o.kind === "plan" && o.account) {
    const name = accountName(t, o.account);
    const agents =
      names.length > 0 ? [t("usageOverview.why.agents", { count: names.length, names: joinNames(names, t) })] : [];
    if (o.short && o.full) {
      const full = Date.parse(o.full);
      if (full <= now.getTime() + 60_000)
        return { short: true, state, verdict: t("usageOverview.verdict.planAt", { name, renew }), why: agents };
      return {
        short: true,
        state,
        verdict: t("usageOverview.verdict.planShort", {
          name,
          day: dayWord(t, locale, o.full, now),
          time: formatTime(locale, new Date(roundHour(full)).toISOString()),
        }),
        why: [t("usageOverview.why.planShort", { left: leftText(t, Date.parse(o.end) - full), renew }), ...agents],
      };
    }
    return {
      short: false,
      state,
      verdict: plans > 1 ? t("usageOverview.verdict.plansOk") : t("usageOverview.verdict.planOk", { name }),
      why: [t("usageOverview.why.planOk", { name, percent: formatPercent(locale, Math.round(o.ends)), renew })],
    };
  }
  // The API's budget months are UTC's (`budgetPeriodOf`): behind UTC, 1 Dec 00:00 is still 30 Nov on the clock.
  const month = dateFormat(locale, { month: "long", timeZone: "UTC" }).format(new Date(o.start));
  const money = o.budgetUsd !== undefined && o.spentUsd !== undefined;
  if (o.short && o.full)
    return {
      short: true,
      state,
      verdict: t("usageOverview.verdict.apiShort", { day: dayWord(t, locale, o.full, now) }),
      why: [
        money
          ? t("usageOverview.why.apiSpent", {
              spent: usdText(locale, o.spentUsd ?? 0),
              budget: usdText(locale, o.budgetUsd ?? 0),
            })
          : t("usageOverview.why.apiPercent", { percent: formatPercent(locale, o.used) }),
      ],
    };
  return {
    short: false,
    state,
    verdict: money
      ? t("usageOverview.verdict.apiOkMoney", { month, amount: usdText(locale, ((o.budgetUsd ?? 0) * o.ends) / 100) })
      : t("usageOverview.verdict.apiOk", { month, percent: formatPercent(locale, Math.round(o.ends)) }),
    why: money ? [t("usageOverview.why.apiBudget", { budget: usdText(locale, o.budgetUsd ?? 0) })] : [],
  };
}

export interface BurnTick {
  at: number;
  label: string;
  /** The label sits between this tick and the next (a day's name), not on it. */
  center: boolean;
}

/**
 * The chart's marks along its time: each day's name over a week, else every seventh day ("1 dez.", "8", "15"). The
 * API's month in UTC's days, as its budget counts them; a plan's window on the reader's clock.
 */
export function burnTicks(locale: string, o: Pick<UsageOutlook, "start" | "end"> & { kind?: string }): BurnTick[] {
  const start = Date.parse(o.start);
  const end = Date.parse(o.end);
  const zone = o.kind === "api" ? "UTC" : undefined;
  if (end - start <= 8 * DAY) {
    const weekday = dateFormat(locale, { weekday: "short" });
    const ticks: BurnTick[] = [];
    for (let at = start; at < end - HOUR; at += DAY)
      ticks.push({ at, label: weekday.format(new Date(at)).replace(/\.$/, ""), center: true });
    return ticks;
  }
  const day = dateFormat(locale, { day: "numeric", ...(zone ? { timeZone: zone } : {}) });
  return [0, 7, 14, 21, 28]
    .map((n) => start + n * DAY)
    .filter((at) => at < end - DAY)
    .map((at, i) => ({
      at,
      label: i === 0 ? formatShortDate(locale, new Date(at).toISOString(), false, zone) : day.format(new Date(at)),
      center: false,
    }));
}

/** A value on the chart: a percent of the limit, or on the API with money the dollars of the budgets it stands for. */
export function burnValue(locale: string, o: Pick<UsageOutlook, "kind" | "budgetUsd">, percent: number) {
  if (o.kind === "api" && o.budgetUsd !== undefined) return usdText(locale, (o.budgetUsd * percent) / 100);
  return formatPercent(locale, Math.round(percent));
}

/** The labels of the chart's limit line, its "now" point and where the dashed line ends. */
export function burnLabels(t: TFunction, locale: string, o: UsageOutlook) {
  const limit =
    o.kind === "plan"
      ? t("usageOverview.chart.limit")
      : o.budgetUsd !== undefined
        ? t("usageOverview.chart.budgetMoney", { amount: usdText(locale, o.budgetUsd) })
        : t("usageOverview.chart.budget");
  const end =
    o.short && o.full
      ? `${dateFormat(locale, { weekday: "short" }).format(new Date(o.full)).replace(/\.$/, "")} ~${formatTime(locale, new Date(roundHour(Date.parse(o.full))).toISOString())}`
      : `~${burnValue(locale, o, o.ends)}`;
  return { limit, now: t("usageOverview.chart.now", { value: burnValue(locale, o, o.used) }), end };
}

/** A plan account's line under "Outras contas": its plan and who thinks with it. */
export function accountLine(t: TFunction, agents: readonly { name: string }[]) {
  const names = agents.map((a) => a.name).filter(Boolean);
  return names.length > 0 ? t("usageOverview.usedBy", { names: joinNames(names, t) }) : null;
}

/**
 * The day chart's labels, one per day ("" for none): each day's name over a week, else the first day, every seventh
 * after it and today ("hoje"), a day's number while the month stays the same, its date where it changes.
 */
export function dayAxis(t: TFunction, locale: string, days: readonly { date: string; today: boolean }[]) {
  const at = (date: string) => new Date(`${date}T12:00:00Z`);
  if (days.length <= 8) {
    const weekday = dateFormat(locale, { weekday: "short", timeZone: "UTC" });
    return days.map((d) => (d.today ? t("usageOverview.days.today") : weekday.format(at(d.date)).replace(/\.$/, "")));
  }
  const today = days.findIndex((d) => d.today);
  const number = dateFormat(locale, { day: "numeric", timeZone: "UTC" });
  let month = -1;
  return days.map((d, i) => {
    if (i === today) return t("usageOverview.days.today");
    // A seventh day too close to today's would run into it.
    if (i % 7 !== 0 || (today >= 0 && Math.abs(i - today) < 3)) return "";
    const date = at(d.date);
    const label = date.getUTCMonth() === month ? number.format(date) : formatShortDate(locale, d.date, false, "UTC");
    month = date.getUTCMonth();
    return label;
  });
}

/** A round step for a chart's lines: 2, 5 or 10 times a power of ten, about `lines` of them up to `max`. */
export function niceStep(max: number, lines: number) {
  if (max <= 0) return 1;
  const raw = max / lines;
  const power = 10 ** Math.floor(Math.log10(raw));
  const m = raw / power;
  return (m <= 2 ? 2 : m <= 5 ? 5 : 10) * power;
}
