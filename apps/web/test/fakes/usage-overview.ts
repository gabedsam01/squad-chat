import { type FakeState, fakeUsageOverview } from "../fake-api";

/** Both usage lists run past the chart's legend. Shares add up to the period's total in each list. */
export function manyUsageRows(state: FakeState) {
  const first = state.agents[0];
  if (!first) throw new Error("Expected the seeded team");
  const team = [
    ["Ada", "violet", 43],
    ["Atlas", "sky", 21],
    ["Bea", "rose", 12],
    ["Caio", "teal", 6],
    ["Dara", "amber", 5],
    ["Eli", "sky", 4],
    ["Fabi", "rose", 3],
    ["Gus", "teal", 2],
    ["Hana", "violet", 2],
    ["Ivo", "amber", 1],
    ["Jade", "sky", 1],
  ] as const;
  state.agents = team.map(([name, color], i) => ({
    ...(state.agents[i] ?? first),
    id: state.agents[i]?.id ?? `00000000-0000-4000-8000-00000000c${String(i).padStart(3, "0")}`,
    name,
    handle: name.toLowerCase(),
    appearance: { color, eyes: "round" },
  }));
  state.usageOverview = (money, period) => {
    const view = fakeUsageOverview(money, period);
    const part = (percent: number) => ({
      tokens: (view.tokens * percent) / 100,
      ...(money ? { usd: ((view.usd ?? 0) * percent) / 100, estimate: true } : {}),
    });
    const models = [
      ["claude-opus-5-5", "Claude Opus 5.5", "anthropic", 58],
      ["gpt-5.5", "GPT-5.5", "openai", 23],
      ["claude-sonnet-5-5", "Claude Sonnet 5.5", "anthropic", 11],
      ["grok-4.7", "Grok 4.7", "xai", 5],
      ["gemini-3-pro", "Gemini 3 Pro", "gemini", 2],
      ["minimax-m3", "MiniMax M3", "minimax", 1],
    ] as const;
    return {
      ...view,
      models: models.map(([key, label, provider, percent]) => ({ key, label, provider, ...part(percent) })),
      days: view.days.map(({ date, tokens }) => {
        const total = Object.values(tokens).reduce((sum, n) => sum + n, 0);
        return { date, tokens: Object.fromEntries(models.map(([key, , , p]) => [key, (total * p) / 100])) };
      }),
      agents: state.agents.map(({ id, name }, i) => ({ agentId: id, name, ...part(team[i]?.[2] ?? 0) })),
    };
  };
  return state;
}
