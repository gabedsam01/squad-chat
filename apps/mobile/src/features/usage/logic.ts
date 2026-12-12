import type { PeopleUsage, PersonUsage, UsageOutlook } from "@agenteschat/client";
import {
  capitalize,
  formatMonth,
  formatPercent,
  formatShortDate,
  formatTime,
  formatUsd,
} from "@agenteschat/client/lib/format";
import { personAmount } from "@agenteschat/client/lib/person-usage";
import { burnValue, type OverviewDay } from "@agenteschat/client/lib/usage-overview";
import { chartSlices, seriesTone } from "@agenteschat/ui/sky/chart";
import type { TFunction } from "i18next";
import { type AgentColor, isSafeId } from "../shared/logic";

/**
 * Uso por pessoa's month, as the web's line under its title: on plans only every amount is what the same use would
 * cost at the API's list price, said once on this line ("≈ US$ 12,51 pelo preço da API", why behind its ⓘ), so a
 * person's row reads "≈ US$ 3,10".
 */
export function peopleMonthLine(
  t: TFunction,
  locale: string,
  data: Pick<PeopleUsage, "month" | "totalUsd" | "plansOnly"> & { people: readonly unknown[] },
) {
  const month = capitalize(formatMonth(locale, new Date(`${data.month}-15T12:00:00`)), locale);
  const total = formatUsd(locale, data.totalUsd);
  return data.plansOnly
    ? t("peopleUsage.subPlans", {
        month,
        count: data.people.length,
        amount: t("peopleUsage.meter.estimate", { amount: total }),
      })
    : t("peopleUsage.sub", { month, count: data.people.length, amount: total });
}

/** A member can open their own chart. Only a usage viewer may request someone else's. */
export const visiblePerson = (id: string, me: string | null, money: boolean) =>
  isSafeId(id) && (money || id === me) ? id : null;

export type UsageDay = Pick<OverviewDay, "date" | "total" | "parts" | "ahead" | "today">;
export type UsageSeries = { key: string; name: string; color: string };

/** Agents often share the default blue. Use separate chart shades within each agent color. */
export function agentTones(colors: AgentColor[], dark: boolean) {
  const groups = new Map<AgentColor, { count: number; next: number; shades: string[] }>();
  const series = colors.map((color) => {
    const group = groups.get(color) ?? { count: 0, next: 0, shades: chartSlices(color, dark) };
    group.count++;
    groups.set(color, group);
    return group;
  });
  return series.map((group) => seriesTone(group.shades, group.next++, group.count));
}

/** A person's report is sparse. Keep unused days in place and only dot the days still to come, in UTC. */
export function monthDays(month: string, through: string, amounts: Map<string, Record<string, number>>): UsageDay[] {
  const count = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  return Array.from({ length: count }, (_, i) => {
    const date = `${month}-${String(i + 1).padStart(2, "0")}`;
    const ahead = date > through;
    const parts = ahead ? {} : (amounts.get(date) ?? {});
    return { date, parts, total: Object.values(parts).reduce((a, b) => a + b, 0), ahead, today: date === through };
  });
}

/** The server sends either dollars or percentages (of the person's own month when there is no limit). */
export function personValue(
  t: TFunction,
  locale: string,
  data: Pick<PersonUsage, "money" | "estimated">,
  amount: number,
) {
  return data.money ? personAmount(t, locale, data.estimated, amount) : formatPercent(locale, amount);
}

/** The plot and its touch targets use the same step. Half a gap on either side belongs to the nearer day. */
export const DAY_GAP = 3;
export function dayAt(x: number, width: number, count: number, actual: number) {
  if (count === 0 || width <= 0 || x < 0 || x > width) return null;
  const i = Math.floor(((x + DAY_GAP / 2) * count) / (width + DAY_GAP));
  return i >= 0 && i < actual ? i : null;
}

/** The entire day and its three biggest contributors, like the web's tip. Never present a projection as usage. */
export function dayReading(
  t: TFunction,
  locale: string,
  day: UsageDay,
  series: readonly UsageSeries[],
  amount: (n: number) => string,
) {
  if (day.ahead) return null;
  const date = formatShortDate(locale, day.date, false, "UTC");
  const when = day.today ? `${date} · ${t("usageOverview.days.soFar")}` : date;
  const title = `${when}: ${amount(day.total)}`;
  const parts = series
    .map((s) => ({ ...s, value: day.parts[s.key] ?? 0 }))
    .filter((s) => s.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 3)
    .map((s) => ({ ...s, text: `${s.name} · ${amount(s.value)}` }));
  return { title, parts, spoken: [title, ...parts.map((s) => s.text)].join(", ") };
}

/** The API chart's dates, like its monthly budget and axis, are UTC. Plan windows use the device's clock. */
export function outlookReading(
  locale: string,
  outlook: Pick<UsageOutlook, "kind" | "budgetUsd">,
  point: UsageOutlook["points"][number],
) {
  const zone = outlook.kind === "api" ? "UTC" : undefined;
  return `${formatShortDate(locale, point.at, false, zone)} ${formatTime(locale, point.at, zone)} · ${burnValue(locale, outlook, point.percent)}`;
}

/** VoiceOver and TalkBack start at the latest actual value, and step only through recorded values. */
export function stepReading(i: number | null, count: number, by: number) {
  return count ? Math.max(0, Math.min(count - 1, (i ?? count - 1) + by)) : null;
}

export type AxisTick = { x: number; label: string; today?: boolean };

/** Keep the actual label widths inside the plot. Where two would meet, today's label wins. */
export function axisOffsets(ticks: readonly AxisTick[], sizes: Record<string, number>, width: number) {
  const taken: { left: number; right: number }[] = [];
  const offsets = new Map<AxisTick, number>();
  for (const tick of [...ticks].sort((a, b) => Number(!!b.today) - Number(!!a.today))) {
    const w = sizes[tick.label];
    if (!w || w > width) continue;
    const left = Math.max(0, Math.min(tick.x - w / 2, width - w));
    const right = left + w;
    if (taken.some((box) => box.right + 4 > left && box.left < right + 4)) continue;
    taken.push({ left, right });
    offsets.set(tick, left);
  }
  return offsets;
}
