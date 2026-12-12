import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { UsageOverviewPeriod } from "@agenteschat/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, fakeUsageOverview, meWithRole, ORG_ID, seedState } from "./fake-api";
import { manyUsageRows } from "./fakes/usage-overview";
import { renderApp, screen, settle } from "./render";

/*
 * Configurações › IA e uso › Uso (ADR 0296): the first tab answers whether the agents' AI lasts until it renews, then
 * how much was used in a period (the one choice on it), by model and agent; what bills per use stays under it.
 */

afterEach(() => cleanup());

/** Text with Intl's no-break spaces as plain ones ("US$ 77,00"). */
const text = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s/g, " ");

test("Uso comes first: the answer, the window's chart, how much was used by model and agent", async () => {
  await renderApp(`/org/${ORG_ID}/settings/usage`, { api: createFakeApi(seedState()) });
  await settle(6);
  const tabs = within(screen().getByRole("tablist", { name: "IA e uso" })).getAllByRole("tab");
  expect(tabs.map((t) => t.textContent)).toEqual(["Uso", "Contas de IA", "Pessoas"]);
  expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");

  const answer = screen().getByRole("region", { name: "Situação" });
  expect(text(answer)).toContain("Tudo certo");
  expect(within(answer).getByRole("heading", { level: 2 }).textContent).toMatch(/aguenta até renovar\.$/);
  expect(within(answer).getByRole("img", { name: /até agora e no ritmo de hoje$/ })).toBeTruthy();
  // Nothing runs out: no way to connect another account here.
  expect(within(answer).queryByRole("button", { name: "Conectar outra conta" })).toBeNull();

  const used = screen().getByRole("region", { name: "Quanto foi usado" });
  expect(text(used)).toMatch(/tokens em \S+/);
  expect(text(used)).toContain("≈ US$ 77,00 pelo preço da API: US$ 1,00 pagos pela chave, o resto já vem nos planos.");
  const lists = within(used).getAllByRole("list");
  expect(lists.map((l) => [...l.querySelectorAll(".uso-parts__name")].map((n) => n.textContent))).toEqual([
    ["Opus 5.5", "Sonnet 5.5"],
    ["Ada", "Atlas"],
  ]);
  expect(within(used).getByRole("img", { name: "Tokens por dia e por modelo" })).toBeTruthy();
  expect(within(used).queryByRole("button", { name: /Ver mais/ })).toBeNull();
  expect(text(used)).toContain("Lido do cache");
});

test("each summary stops at five rows and opens its own list, with the chart's other models separated", async () => {
  await renderApp(`/org/${ORG_ID}/settings/usage`, { api: createFakeApi(manyUsageRows(seedState())) });
  await settle(6);
  const models = within(screen().getByRole("region", { name: "Por modelo" }));
  const agents = within(screen().getByRole("region", { name: "Por agente" }));
  expect(models.getAllByRole("listitem")).toHaveLength(5);
  expect(models.getByText("Outros 2 modelos")).toBeTruthy();
  expect(agents.getAllByRole("listitem")).toHaveLength(5);
  expect(agents.getByText("Dara")).toBeTruthy();
  expect(agents.queryByText("Eli")).toBeNull();

  const byModel = models.getByRole("button", { name: /Ver mais.*Por modelo/ });
  byModel.focus();
  await act(async () => fireEvent.click(byModel));
  await settle();
  const everyModel = screen().getByRole("dialog", { name: "Por modelo" });
  expect(within(everyModel).getAllByRole("listitem")).toHaveLength(6);
  expect(within(everyModel).queryByRole("searchbox")).toBeNull();
  expect(text(everyModel)).not.toContain("Outros");
  expect(text(everyModel)).toContain("Gemini 3 Pro");
  expect(text(within(everyModel).getByText("MiniMax M3").closest("li"))).toContain("1% · ≈ US$ 0,77");
  await act(async () => fireEvent.keyDown(everyModel, { key: "Escape" }));
  await settle();
  expect(screen().queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(byModel);

  const byAgent = agents.getByRole("button", { name: /Ver mais.*Por agente/ });
  await act(async () => fireEvent.click(byAgent));
  await settle();
  const everyAgent = within(screen().getByRole("dialog", { name: "Por agente" }));
  expect(everyAgent.getAllByRole("listitem")).toHaveLength(11);
  expect(everyAgent.getByRole("region", { name: "Por agente" }).tabIndex).toBe(0);
  const search = everyAgent.getByRole("searchbox", { name: "Buscar agente" });
  await act(async () => fireEvent.change(search, { target: { value: "JADE" } }));
  expect(everyAgent.getAllByRole("listitem")).toHaveLength(1);
  expect(text(everyAgent.getByText("Jade").closest("li"))).toContain("1% · ≈ US$ 0,77");
  await act(async () => fireEvent.change(search, { target: { value: "zzzz" } }));
  expect(everyAgent.getByText("Nada com esse nome.")).toBeTruthy();
  await act(async () => fireEvent.click(everyAgent.getByRole("button", { name: "Fechar" })));
  await settle();
  expect(screen().queryByRole("dialog")).toBeNull();
  await act(async () => fireEvent.click(byAgent));
  await settle();
  expect(within(screen().getByRole("dialog")).getAllByRole("listitem")).toHaveLength(11);
});

test("only the longer list offers more, and a member still sees shares without amounts", async () => {
  const state = manyUsageRows(seedState());
  meWithRole(state, []);
  const usage = state.usageOverview;
  state.usageOverview = (money, period) => {
    const view = (usage ?? fakeUsageOverview)(money, period);
    return { ...view, models: view.models.slice(0, 5) };
  };
  await renderApp(`/org/${ORG_ID}/settings/usage`, { api: createFakeApi(state) });
  await settle(6);
  const more = screen().getByRole("button", { name: /Ver mais/ });
  expect(within(screen().getByRole("region", { name: "Por agente" })).getByRole("button")).toBe(more);
  await act(async () => fireEvent.click(more));
  await settle();
  const dialog = screen().getByRole("dialog", { name: "Por agente" });
  expect(text(dialog)).toContain("43%");
  expect(text(dialog)).not.toContain("$");
});

test("a member with no visible agents can still search a long model list, including uncatalogued ids", async () => {
  const state = seedState();
  meWithRole(state, []);
  const long = `custom-${"ab".repeat(30)}`;
  state.usageOverview = (money, period) => {
    const view = fakeUsageOverview(money, period);
    const models = Array.from({ length: 40 }, (_, i) => ({
      key: i === 0 ? long : `model-${i}`,
      label: null,
      provider: "openai",
      tokens: view.tokens / 40,
    }));
    return { ...view, models, agents: [] };
  };
  await renderApp(`/org/${ORG_ID}/settings/usage`, { api: createFakeApi(state) });
  await settle(6);
  expect(screen().queryByRole("region", { name: "Por agente" })).toBeNull();
  expect(screen().getByText(long)).toBeTruthy();
  await act(async () => fireEvent.click(screen().getByRole("button", { name: /Ver mais.*Por modelo/ })));
  await settle();
  const dialog = within(screen().getByRole("dialog", { name: "Por modelo" }));
  expect(dialog.getAllByRole("listitem")).toHaveLength(40);
  const search = dialog.getByRole("searchbox", { name: "Buscar modelos" });
  await act(async () => fireEvent.change(search, { target: { value: "model-39" } }));
  expect(text(dialog.getByRole("listitem"))).toContain("2,5%");
});

test("a plan that runs out says when, and offers another account", async () => {
  const state = seedState();
  state.usageOverview = (money, period) => {
    const view = fakeUsageOverview(money, period);
    const outlook = view.outlook;
    if (!outlook) return view;
    return {
      ...view,
      billedUsd: 0,
      outlook: {
        ...outlook,
        short: true,
        used: 80,
        ends: 140,
        full: new Date(Date.now() + 26 * 3_600_000).toISOString(),
      },
    };
  };
  await renderApp(`/org/${ORG_ID}/settings/usage`, { api: createFakeApi(state) });
  await settle(6);
  const answer = screen().getByRole("region", { name: "Situação" });
  expect(text(answer)).toContain("Vai faltar");
  expect(within(answer).getByRole("heading", { level: 2 }).textContent).toMatch(/chega ao limite .+, por volta das/);
  expect(within(answer).getByRole("button", { name: "Conectar outra conta" })).toBeTruthy();
  const used = screen().getByRole("region", { name: "Quanto foi usado" });
  expect(text(used)).toContain("≈ US$ 77,00 pelo preço da API, que os planos já cobrem.");
});

test("the period is the one choice: another one asks for its own numbers", async () => {
  const state = manyUsageRows(seedState());
  const asked: UsageOverviewPeriod[] = [];
  const api = createFakeApi(state);
  const overview = api.orgs.usageOverview;
  api.orgs.usageOverview = async (orgId, period) => {
    asked.push(period ?? "month");
    return overview(orgId, period);
  };
  await renderApp(`/org/${ORG_ID}/settings/usage`, { api });
  await settle(6);
  const used = screen().getByRole("region", { name: "Quanto foi usado" });
  expect(within(used).queryAllByRole("radiogroup")).toHaveLength(0);
  const period = within(used).getByRole("combobox", { name: "Período" });
  expect(period.textContent).toBe("Este mês");
  period.focus();
  await act(async () => fireEvent.keyDown(period, { key: "Enter" }));
  await act(async () => fireEvent.click(screen().getByRole("option", { name: "Últimos 7 dias" })));
  await settle(6);
  const week = screen().getByRole("region", { name: "Quanto foi usado" });
  expect(text(week)).toContain("tokens nos últimos 7 dias");
  expect(week.querySelectorAll(".uso-days__col")).toHaveLength(7);
  expect(week.querySelector(".uso-days__ghost")).toBeNull();
  await act(async () => fireEvent.click(screen().getByRole("button", { name: /Ver mais.*Por modelo/ })));
  await settle();
  expect(text(screen().getByRole("dialog", { name: "Por modelo" }))).toContain("tokens nos últimos 7 dias");
  expect(asked).toEqual(["month", "last7"]);
});
