import { describe, expect, test } from "bun:test";
import { resources } from "@agenteschat/i18n";
import i18next from "i18next";
import type { PlanAccountInfo, UsageOutlook, UsageOverview } from "../src/api/types";
import { formatTokensShort } from "../src/lib/format";
import {
  burnTicks,
  cacheShare,
  costLine,
  dayAxis,
  modelName,
  niceStep,
  OTHER_MODELS,
  outlookWords,
  overviewDays,
  overviewLists,
  overviewMatches,
  overviewModels,
  partLine,
  totalLine,
  totalUnit,
} from "../src/lib/usage-overview";

/** Configurações › IA e uso › Uso (ADR 0296): the words and the chart's data the web and the phone share. */

const lang = (lng: string) => {
  const instance = i18next.createInstance();
  void instance.init({ lng, fallbackLng: "en", resources, initAsync: false, interpolation: { escapeValue: false } });
  return instance.t;
};
const pt = lang("pt-BR");
const en = lang("en");
const HOUR = 3_600_000;
/** Intl writes a no-break space between "US$" and the amount. */
const plain = (s: string | null) => s?.replace(/\u00a0/g, " ") ?? null;

const account: PlanAccountInfo = {
  key: "m1:claude_code:a1",
  machineId: "m1",
  machineName: "MacBook",
  kind: "claude_code",
  accountId: "a1",
  label: "Claude do time",
  plan: "max",
  provider: null,
  ownerName: "Ana",
  mine: false,
  email: null,
  signedOut: false,
} as PlanAccountInfo;

const view = (over: Partial<UsageOverview> = {}): UsageOverview => ({
  period: "month",
  from: "2026-12-01",
  to: "2026-12-31",
  today: "2026-12-11",
  money: true,
  days: [],
  tokens: 70_900_000,
  kinds: { input: 52_300_000, output: 6_100_000, cacheRead: 1_210_000_000, cacheWrite: 12_500_000 },
  responses: 1_284,
  before: 60_000_000,
  usd: 526,
  billedUsd: 38.49,
  models: [],
  agents: [],
  outlook: null,
  accounts: [],
  api: null,
  ...over,
});

test("a model by its catalog name without its maker's, else as the program wrote it", () => {
  expect(modelName({ key: "claude-opus-5-5", label: "Claude Opus 5.5" })).toBe("Opus 5.5");
  expect(modelName({ key: "gpt-5.5", label: "GPT-5.5" })).toBe("GPT-5.5");
  expect(modelName({ key: "some-model", label: null })).toBe("some-model");
  // A computer brain that named no model: its program.
  expect(modelName({ key: "opencode", label: null })).toBe("OpenCode");
});

test("past five models the four largest keep their own series and the rest are priced together", () => {
  const models = ["a", "b", "c", "d", "e", "f"].map((key, i) => ({
    key,
    label: null,
    provider: "anthropic",
    tokens: 100 - i,
    usd: 1,
    estimate: i === 5,
  }));
  const shown = overviewModels(pt, models);
  expect(shown.map((m) => [m.key, m.name, m.tokens])).toEqual([
    ["a", "a", 100],
    ["b", "b", 99],
    ["c", "c", 98],
    ["d", "d", 97],
    [OTHER_MODELS, "Outros 2 modelos", 96 + 95],
  ]);
  expect(shown.at(-1)).toMatchObject({ usd: 2, estimate: true });
  expect(overviewModels(pt, models.slice(0, 5)).map((m) => m.key)).toEqual(["a", "b", "c", "d", "e"]);
});

test("both summaries stop at five, but search covers each original model and visible agent in order", () => {
  const data = view({
    models: Array.from({ length: 7 }, (_, i) => ({
      key: `id-${i}`,
      label: `Claude Model ${i}`,
      provider: "anthropic",
      tokens: 100 - i,
    })),
    agents: ["Ada", "Atlas", "Bea", "Caio", "Dara", "Eli", "Júlia"].map((name, i) => ({
      agentId: `agent-${i}`,
      name,
      tokens: 100 - i,
    })),
  });
  const { models, agents } = overviewLists(pt, data);
  expect(models.rows.at(-1)?.name).toBe("Outros 3 modelos");
  expect(agents.rows).toEqual(data.agents.slice(0, 5));
  expect(overviewMatches(agents, "julia").rows).toEqual(data.agents.slice(-1));
  expect(overviewMatches(models, "claude 4").rows.map((m) => m.name)).toEqual(["Model 4"]);
  expect(overviewMatches(models, "anthropic 5").rows.map((m) => m.name)).toEqual(["Model 5"]);
  expect(overviewMatches(models, "  5  CLAUDE  anthropic ").rows.map((m) => m.name)).toEqual(["Model 5"]);
  expect(overviewMatches(models, "id-6").rows[0]).toMatchObject({ name: "Model 6", tokens: 94 });
  expect(overviewMatches(models, " ").rows.map((m) => m.tokens)).toEqual(data.models.map((m) => m.tokens));
  expect(overviewMatches(agents, "absent").rows).toEqual([]);
});

test("the chart's days: the models past the shown ones as one, this month's days to come at the usual of their kind", () => {
  // Mon 7 to Thu 10 Dec 2026 at 100 each, Sat 5 and Sun 6 at 10, Fri 11 (today, still going) at 40.
  const tokens: Record<string, number> = { "2026-12-05": 10, "2026-12-06": 10, "2026-12-11": 40 };
  const days = ["05", "06", "07", "08", "09", "10", "11"].map((d) => ({
    date: `2026-12-${d}`,
    tokens: { opus: (tokens[`2026-12-${d}`] ?? 100) - 1, haiku: 1 },
  }));
  const { days: shown, average } = overviewDays({ period: "month", days, to: "2026-12-14", today: "2026-12-11" }, [
    "opus",
  ]);
  // Today isn't over: the weekday's usual is of the whole ones.
  expect(average).toBe(100);
  expect(shown.find((d) => d.date === "2026-12-07")?.parts).toEqual({ opus: 99, [OTHER_MODELS]: 1 });
  expect(shown.find((d) => d.today)?.date).toBe("2026-12-11");
  expect(shown.filter((d) => d.ahead).map((d) => [d.date, d.total, d.weekend])).toEqual([
    ["2026-12-12", 10, true],
    ["2026-12-13", 10, true],
    ["2026-12-14", 100, false],
  ]);
});

test("the last weekday of a finished month counts in the average and is never today", () => {
  const days = [
    { date: "2026-12-30", tokens: { opus: 40 } },
    { date: "2026-12-31", tokens: { opus: 80 } },
  ];
  const view = { days, to: "2026-12-31", today: "2026-12-31" };
  const closed = overviewDays({ ...view, period: "lastMonth" }, ["opus"]);
  expect(closed.average).toBe(60);
  expect(closed.days.some((d) => d.today || d.ahead)).toBe(false);
  for (const period of ["month", "last7", "last30"] as const) {
    const open = overviewDays({ ...view, period }, ["opus"]);
    expect(open.average).toBe(40);
    expect(open.days.at(-1)?.today).toBe(true);
  }
});

test("the axis: the first day, every seventh and today; a week by its days' names", () => {
  const month = Array.from({ length: 31 }, (_, i) => ({
    date: `2026-12-${String(i + 1).padStart(2, "0")}`,
    today: i === 10,
  }));
  const labels = dayAxis(pt, "pt-BR", month);
  expect(labels[0]).toBe("1 dez");
  expect([labels[7], labels[10], labels[14], labels[21], labels[28]]).toEqual(["8", "hoje", "15", "22", "29"]);
  expect(labels.filter(Boolean)).toHaveLength(6);
  const week = dayAxis(en, "en", month.slice(4, 11));
  expect(week).toEqual(["Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "today"]);
});

test("the number's words, the change against the span before and the cost", () => {
  expect(totalUnit(pt, "pt-BR", view())).toBe("tokens em dezembro");
  expect(totalUnit(pt, "pt-BR", view({ period: "last7" }))).toBe("tokens nos últimos 7 dias");
  expect(totalLine(pt, "pt-BR", view())).toBe("1.284 respostas · 18% a mais que nos mesmos dias de novembro");
  expect(totalLine(pt, "pt-BR", view({ before: null }))).toBe("1.284 respostas");
  expect(totalLine(en, "en", view({ responses: 1, before: 80_000_000 }))).toBe(
    "1 response · 11% less than the same days of November",
  );
  expect(plain(costLine(pt, "pt-BR", view()))).toBe(
    "≈ US$ 526 pelo preço da API: US$ 38,49 pagos pela chave, o resto já vem nos planos.",
  );
  expect(plain(costLine(pt, "pt-BR", view({ usd: 38.49 })))).toBe("US$ 38,49 cobrados pela chave de API.");
  expect(plain(costLine(pt, "pt-BR", view({ billedUsd: 0 })))).toBe(
    "≈ US$ 526 pelo preço da API, que os planos já cobrem.",
  );
  // Without money, no cost at all.
  expect(costLine(pt, "pt-BR", view({ usd: undefined }))).toBeNull();
});

test("a list row's share and cost; the cache's part of what the models read; billions", () => {
  expect(plain(partLine("pt-BR", { tokens: 42, usd: 396, estimate: true }, 100))).toBe("42% · ≈ US$ 396");
  expect(plain(partLine("pt-BR", { tokens: 42, usd: 12.5 }, 100))).toBe("42% · US$ 12,50");
  expect(partLine("pt-BR", { tokens: 42 }, 100)).toBe("42%");
  expect(Math.round(cacheShare(view().kinds) ?? 0)).toBe(95);
  expect(cacheShare({ input: 0, output: 5, cacheRead: 0, cacheWrite: 0 })).toBeNull();
  expect(formatTokensShort(pt, "pt-BR", 1_210_000_000)).toBe("1,2 bi");
  expect(formatTokensShort(en, "en", 70_900_000)).toBe("70.9M");
});

test("grid steps are 2, 5 or 10 times a power of ten", () => {
  expect(niceStep(9_000_000, 3)).toBe(5_000_000);
  expect(niceStep(1_500, 3)).toBe(500);
  expect(niceStep(0, 3)).toBe(1);
});

describe("the answer in words", () => {
  const now = new Date("2026-12-11T15:00:00Z");
  const plan = (over: Partial<UsageOutlook> = {}): UsageOutlook => ({
    kind: "plan",
    short: false,
    account,
    window: "seven_day",
    start: new Date(now.getTime() - 96 * HOUR).toISOString(),
    end: new Date(now.getTime() + 72 * HOUR).toISOString(),
    used: 30,
    points: [],
    full: null,
    ends: 52.5,
    agents: [
      { agentId: "a", name: "Ada" },
      { agentId: "b", name: "Atlas" },
    ],
    ...over,
  });

  test("a plan that runs out: when, how long before it renews, and who thinks with it", () => {
    const full = new Date(now.getTime() + 24 * HOUR + 20 * 60_000).toISOString();
    const words = outlookWords(pt, "pt-BR", plan({ short: true, full, used: 80 }), 1, now);
    expect(words.short).toBe(true);
    expect(words.state).toBe("Vai faltar");
    expect(words.verdict).toMatch(/^Claude do time chega ao limite amanhã, por volta das \d\d:00\.$/);
    expect(words.why[0]).toMatch(/^2 dias antes de renovar, /);
    expect(words.why[1]).toBe("Ada e Atlas pensam com essa conta.");
  });

  test("a plan that lasts; several plans say so together", () => {
    const one = outlookWords(pt, "pt-BR", plan(), 1, now);
    expect(one).toMatchObject({ short: false, state: "Tudo certo", verdict: "Claude do time aguenta até renovar." });
    expect(one.why[0]).toMatch(/^No ritmo de agora, chega a cerca de 53% quando renovar, /);
    expect(outlookWords(pt, "pt-BR", plan(), 2, now).verdict).toBe("Os planos aguentam até renovar.");
  });

  test("the API's month: the amount it ends at with money, the budget's percent without", () => {
    const api = plan({
      kind: "api",
      account: null,
      window: null,
      start: "2026-12-01T00:00:00.000Z",
      end: "2027-01-01T00:00:00.000Z",
      used: 25,
      ends: 73,
    });
    const money = outlookWords(pt, "pt-BR", { ...api, spentUsd: 38.49, budgetUsd: 150 }, 0, now);
    expect(plain(money.verdict)).toBe("No ritmo de hoje, dezembro fecha em cerca de US$ 110.");
    expect(money.why.map(plain)).toEqual(["Os orçamentos dos agentes na API somam US$ 150 por mês."]);
    expect(outlookWords(pt, "pt-BR", api, 0, now).verdict).toBe(
      "No ritmo de hoje, dezembro fecha em cerca de 73% do orçamento.",
    );
  });

  test("the chart's marks: a week by its days, a month every seventh day", () => {
    expect(burnTicks("en", plan()).map((t) => t.center)).toEqual(Array(7).fill(true));
    const month = burnTicks("pt-BR", { start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" });
    expect(month).toHaveLength(5);
    expect(month.every((t) => !t.center)).toBe(true);
    // The API's month is UTC's: on any clock it starts on the 1st, never the evening before.
    const api = burnTicks("pt-BR", { kind: "api", start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" });
    expect(api.map((t) => t.label.split(" ")[0])).toEqual(["1", "8", "15", "22", "29"]);
  });
});
