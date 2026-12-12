import type { UsageOverview as Overview, UsageOutlook, UsageOverviewPeriod } from "@agenteschat/client";
import { useUsageOverview } from "@agenteschat/client";
import { formatPercent, formatShortDate, formatTime, formatTokensShort } from "@agenteschat/client/lib/format";
import { USAGE_PERIODS } from "@agenteschat/client/lib/person-usage";
import { accountName, planMeterText } from "@agenteschat/client/lib/plan-usage";
import { planName } from "@agenteschat/client/lib/plans";
import {
  accountLine,
  burnLabels,
  burnTicks,
  burnValue,
  cacheShare,
  costLine,
  dayAxis,
  niceStep,
  OTHER_MODELS,
  type OverviewDay,
  type OverviewList,
  type OverviewPart,
  outlookWords,
  overviewDays,
  overviewLists,
  overviewMatches,
  partLine,
  totalLine,
  totalUnit,
  usdText,
} from "@agenteschat/client/lib/usage-overview";
import {
  agentGradient,
  Button,
  Card,
  CardHeader,
  ChartTip,
  type ChartTipAt,
  Dialog,
  DialogSearchList,
  Icon,
  lineAreaClip,
  Meter,
  PlanMeter,
  ProviderLogo,
  paintLineArea,
  Section,
  Select,
  SettingNote,
  useChartCursor,
  useElementWidth,
} from "@agenteschat/ui";
import { chartInk, chartSlices, nearestPoint, smoothPath } from "@agenteschat/ui/sky/chart";
import {
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar } from "@/components/AgentAvatar";
import { useConnectAi, useMayConnectAi } from "@/components/connect-ai-context";
import { ErrorState, LoadingPage } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { colorOf } from "@/components/Sky";
import { useDirectory } from "@/hooks/useDirectory";
import { useDarkTheme } from "@/lib/grow";
import "./usage-overview.css";

/*
 * Configurações › IA e uso › Uso (ADR 0296): first whether the agents' AI lasts until it renews, the chart of its window
 * so far and at this pace; the other accounts in use; then how much was used in a period, by day and model, by model
 * and agent, and by kind of token. Both summaries and their full lists follow the same period.
 */

const CHART_H = 220;
/** The chart's top, over the limit, so a line reaching it still shows above it (percent). */
const CEIL = 112;
const PAD_TOP = 18;

export function UsageOverview({ orgId, children }: { orgId: string; children?: ReactNode }) {
  const { t } = useTranslation();
  const [period, setPeriod] = useState<UsageOverviewPeriod>("month");
  const query = useUsageOverview(orgId, period);
  if (query.error && !query.data) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const view = query.data;
  if (!view) return <LoadingPage rows={3} />;
  return (
    <div className="uso">
      {view.outlook && <Outlook view={view} outlook={view.outlook} />}
      {(view.accounts.length > 0 || view.api) && <OtherAccounts view={view} />}
      <Section
        className="uso-sec"
        title={t("usageOverview.title")}
        action={
          <Select
            size="sm"
            align="end"
            aria-label={t("peopleUsage.periodLabel")}
            value={period}
            onValueChange={(v) => setPeriod(v as UsageOverviewPeriod)}
            options={USAGE_PERIODS.map((p) => ({ value: p, label: t(`peopleUsage.period.${p}`) }))}
          />
        }
      >
        <Used view={view} />
      </Section>
      {children}
    </div>
  );
}

// ── Will it last ─────────────────────────────────────────────────────────────

function Outlook({ view, outlook }: { view: Overview; outlook: UsageOutlook }) {
  const { t, i18n } = useTranslation();
  const connect = useConnectAi();
  const mayConnect = useMayConnectAi();
  const plans = 1 + view.accounts.length;
  const words = outlookWords(t, i18n.language, outlook, plans);
  const name = outlook.account ? accountName(t, outlook.account) : null;
  return (
    <section className="uso-top" aria-label={t("usageOverview.situation")}>
      <p className="uso-state" data-tone={words.short ? "warn" : "ok"}>
        {words.state}
      </p>
      <h2 className="uso-verdict">{words.verdict}</h2>
      {words.why.length > 0 && <p className="uso-why">{words.why.join(" ")}</p>}
      {words.short && connect && mayConnect && outlook.kind === "plan" && (
        <div className="uso-act">
          <Button size="sm" icon="plus" onClick={() => connect.open({ account: true })}>
            {t("usageOverview.connect")}
          </Button>
        </div>
      )}
      <BurnChart
        outlook={outlook}
        label={name ? t("usageOverview.chart.label", { name }) : t("usageOverview.chart.apiLabel")}
      />
    </section>
  );
}

function BurnChart({ outlook, label }: { outlook: UsageOutlook; label: string }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const dark = useDarkTheme();
  const [box, width] = useElementWidth<HTMLDivElement>();
  const area = useRef<HTMLCanvasElement>(null);
  const start = Date.parse(outlook.start);
  const end = Date.parse(outlook.end);
  const span = Math.max(1, end - start);
  const x = (at: number) => ((at - start) / span) * width;
  const y = (p: number) => PAD_TOP + (1 - Math.min(p, CEIL) / CEIL) * (CHART_H - PAD_TOP);
  const at = outlook.points.map((p) => ({ at: Date.parse(p.at), percent: p.percent }));
  const points = width > 10 ? at.map((p): [number, number] => [x(p.at), y(p.percent)]) : [];
  const key = points.map((p) => p.join(",")).join(" ");
  const cursor = useChartCursor(points.length, (px) => nearestPoint(points, px));
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the points it is made of.
  useLayoutEffect(() => {
    if (points.length < 2) return;
    paintLineArea(area.current, points, width, CHART_H, "sky", dark, false, 1);
  }, [key, width, dark]);
  const ink = chartInk("sky", dark);
  const now = points.at(-1);
  const full = outlook.full ? Date.parse(outlook.full) : null;
  const ahead: [number, number] = full ? [x(full), y(100)] : [x(end), y(outlook.ends)];
  const on = cursor.at !== null ? points[cursor.at] : undefined;
  const onPoint = cursor.at !== null ? at[cursor.at] : undefined;
  const near = full !== null;
  const ticks = burnTicks(locale, outlook);
  const labels = burnLabels(t, locale, outlook);
  return (
    <div className="uso-burn">
      <div
        className="uso-burn__plot"
        ref={box}
        style={{ height: CHART_H }}
        {...cursor.props}
        role="img"
        aria-label={label}
      >
        <canvas ref={area} className="uso-burn__area" style={lineAreaClip(points, width, CHART_H)} />
        {width > 10 && now && (
          <svg viewBox={`0 0 ${width} ${CHART_H}`} width={width} height={CHART_H} aria-hidden="true">
            {ticks.map((tick) => (
              <line key={tick.at} x1={x(tick.at)} x2={x(tick.at)} y1={PAD_TOP} y2={CHART_H} className="uso-burn__day" />
            ))}
            <line x1={0} x2={width} y1={CHART_H - 0.5} y2={CHART_H - 0.5} className="uso-burn__base" />
            <line x1={0} x2={width} y1={y(100)} y2={y(100)} className="uso-burn__limit" data-near={near} />
            <path d={`M${now[0]},${now[1]} L${ahead[0]},${ahead[1]}`} className="uso-burn__ahead" />
            <path d={smoothPath(points)} fill="none" stroke={ink} strokeWidth={1.75} strokeLinecap="round" />
            {on && <line x1={on[0]} x2={on[0]} y1={0} y2={CHART_H} className="chart-line__cursor" />}
            <rect x={now[0] - 4} y={now[1] - 4} width={8} height={8} fill={ink} className="uso-burn__on" />
            <rect x={ahead[0] - 4} y={ahead[1] - 4} width={8} height={8} className="uso-burn__end" data-full={near} />
            {on && <rect x={on[0] - 4} y={on[1] - 4} width={8} height={8} fill={ink} className="uso-burn__on" />}
          </svg>
        )}
        <span className="uso-burn__tag" style={{ top: y(100) }} data-near={near}>
          {labels.limit}
        </span>
        {now && (
          <span className="uso-burn__mark uso-burn__mark--now" style={{ left: now[0], top: now[1] }}>
            {labels.now}
          </span>
        )}
        {width > 10 && (
          <span
            className="uso-burn__mark uso-burn__mark--end"
            data-full={near}
            data-edge={ahead[0] > width - 60 || undefined}
            style={{ left: ahead[0], top: ahead[1] }}
          >
            {labels.end}
          </span>
        )}
        <ChartTip
          tip={
            on && onPoint
              ? {
                  x: on[0],
                  y: on[1],
                  text: `${formatShortDate(locale, new Date(onPoint.at).toISOString())} ${formatTime(locale, new Date(onPoint.at).toISOString())} · ${burnValue(locale, outlook, onPoint.percent)}`,
                }
              : null
          }
          width={width}
        />
      </div>
      <div className="uso-burn__axis" aria-hidden="true">
        {ticks.map((tick, i) => {
          const next = ticks[i + 1]?.at ?? end;
          const mid = tick.center ? (tick.at + next) / 2 : tick.at;
          return (
            <span
              key={tick.at}
              style={{ left: `${((mid - start) / span) * 100}%` }}
              data-center={tick.center || undefined}
            >
              {tick.label}
            </span>
          );
        })}
      </div>
    </div>
  );
}

// ── The other accounts ───────────────────────────────────────────────────────

function OtherAccounts({ view }: { view: Overview }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const text = planMeterText(t, locale);
  return (
    <Section className="uso-sec" title={t("usageOverview.others")}>
      <ul className="uso-lines">
        {view.accounts.map(({ account, usage, agents }) => {
          const sub = [account.plan ? planName(account.plan) : null, accountLine(t, agents)]
            .filter(Boolean)
            .join(" · ");
          return (
            <li key={account.key} className="uso-line">
              <span className="uso-line__face">
                <ProviderLogo id={account.provider ?? account.kind} size="xs" off={account.signedOut} />
              </span>
              <span className="uso-line__name">
                <b>{accountName(t, account)}</b>
                {sub && <small>{sub}</small>}
              </span>
              <span className="uso-line__meter">{usage && <PlanMeter compact usage={usage} text={text} />}</span>
            </li>
          );
        })}
        {view.api && (
          <li className="uso-line">
            <span className="uso-line__face">
              <Icon name="key" size={16} />
            </span>
            <span className="uso-line__name">
              <b>{t("usageOverview.api")}</b>
              {accountLine(t, view.api.agents) && <small>{accountLine(t, view.api.agents)}</small>}
            </span>
            <span className="uso-line__meter uso-line__meter--api">
              <span className="uso-line__words tabular">
                {view.api.spentUsd !== undefined && view.api.budgetUsd !== undefined
                  ? t("usageOverview.apiSpent", {
                      spent: usdText(locale, view.api.spentUsd),
                      budget: usdText(locale, view.api.budgetUsd),
                    })
                  : t("usageOverview.apiShare", { percent: formatPercent(locale, view.api.percent) })}
              </span>
              <Meter value={Math.min(100, view.api.percent)} max={100} label={t("usageOverview.api")} />
            </span>
          </li>
        )}
      </ul>
    </Section>
  );
}

// ── How much was used ────────────────────────────────────────────────────────

interface Series {
  key: string;
  name: string;
  tone: string;
}

function Used({ view }: { view: Overview }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const dark = useDarkTheme();
  const [focus, setFocus] = useState<string | null>(null);
  const { models, agents } = useMemo(() => overviewLists(t, view), [t, view]);
  const series = useMemo<Series[]>(() => {
    const slices = chartSlices("sky", dark);
    return models.rows.map((m, i) => ({ key: m.key, name: m.name, tone: slices[i % slices.length] ?? "currentColor" }));
  }, [models, dark]);
  const { days, average } = useMemo(
    () =>
      overviewDays(
        view,
        series.map((s) => s.key).filter((k) => k !== OTHER_MODELS),
      ),
    [view, series],
  );
  const tokens = (n: number) => formatTokensShort(t, locale, n);
  const cost = costLine(t, locale, view);
  const cache = cacheShare(view.kinds);
  const toneOf = new Map(series.map((s) => [s.key, s.tone]));
  if (view.tokens === 0) return <SettingNote icon="chart">{t("usageOverview.empty")}</SettingNote>;
  return (
    <>
      <div className="uso-total">
        <p className="uso-total__value tabular">
          {tokens(view.tokens)}
          <small>{totalUnit(t, locale, view)}</small>
        </p>
        <p className="uso-total__line">{totalLine(t, locale, view)}</p>
        {cost && <p className="uso-total__line">{cost}</p>}
      </div>

      <div className="uso-chart">
        <DayColumns series={series} days={days} average={average} focus={focus} />
        {days.some((d) => d.ahead) && (
          <p className="uso-chart__note">
            <i className="uso-dots" aria-hidden="true" />
            {t("usageOverview.days.ahead")}
          </p>
        )}
      </div>

      <div
        className="uso-lists"
        style={{ "--uso-rows": Math.max(models.rows.length, agents.rows.length) } as CSSProperties}
      >
        <Breakdown list={models} view={view} tones={toneOf} focus={focus} onFocus={setFocus} />
        {agents.rows.length > 0 && <Breakdown list={agents} view={view} />}
      </div>

      <dl className="uso-kinds" aria-label={t("usageOverview.kinds.label")}>
        <div>
          <dt>{t("usageOverview.kinds.input")}</dt>
          <dd className="tabular">{tokens(view.kinds.input)}</dd>
          <dd className="uso-kinds__hint">{t("usageOverview.kinds.inputHint")}</dd>
        </div>
        <div>
          <dt>{t("usageOverview.kinds.cacheRead")}</dt>
          <dd className="tabular">{tokens(view.kinds.cacheRead)}</dd>
          {cache !== null && (
            <dd className="uso-kinds__hint">
              {t("usageOverview.kinds.cacheReadHint", { percent: formatPercent(locale, cache) })}
            </dd>
          )}
        </div>
        <div>
          <dt>{t("usageOverview.kinds.cacheWrite")}</dt>
          <dd className="tabular">{tokens(view.kinds.cacheWrite)}</dd>
          <dd className="uso-kinds__hint">{t("usageOverview.kinds.cacheWriteHint")}</dd>
        </div>
        <div>
          <dt>{t("usageOverview.kinds.output")}</dt>
          <dd className="tabular">{tokens(view.kinds.output)}</dd>
          <dd className="uso-kinds__hint">{t("usageOverview.kinds.outputHint")}</dd>
        </div>
      </dl>
    </>
  );
}

/** A summary below the chart, with the same rows in the full, scrollable breakdown. */
function Breakdown({
  list,
  view,
  tones,
  focus,
  onFocus,
}: {
  list: OverviewList;
  view: Overview;
  tones?: Map<string, string>;
  focus?: string | null;
  onFocus?: (key: string | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const { rows, searchable } = overviewMatches(list, query);
  const id = `uso-by-${list.kind}`;
  const more = list.all.length > list.rows.length;
  return (
    <Card className="uso-list" aria-labelledby={id}>
      <CardHeader
        id={id}
        title={list.title}
        action={
          more && (
            <Button
              variant="link"
              aria-haspopup="dialog"
              aria-label={`${t("channel.long.more")} · ${list.title}`}
              onClick={() => {
                setQuery("");
                setOpen(true);
              }}
            >
              {t("channel.long.more")}
            </Button>
          )
        }
      />
      <PartRows rows={list.rows} total={view.tokens} tones={tones} focus={focus} onFocus={onFocus} />
      {more && (
        <Dialog
          open={open}
          onOpenChange={setOpen}
          title={list.title}
          subtitle={`${formatTokensShort(t, i18n.language, view.tokens)} ${totalUnit(t, i18n.language, view)}`}
          className={searchable ? "uso-searchable" : undefined}
        >
          <DialogSearchList
            search={searchable}
            query={query}
            onQueryChange={setQuery}
            searchLabel={list.search}
            searchPlaceholder={list.search}
            listLabel={list.title}
            focusableList
            isEmpty={rows.length === 0}
            emptyText={t("filters.noResults")}
          >
            <PartRows rows={rows} total={view.tokens} tones={tones} />
          </DialogSearchList>
        </Dialog>
      )}
    </Card>
  );
}

/** Only the legend highlights the matching series on the chart. */
function PartRows({
  rows,
  total,
  tones,
  focus,
  onFocus,
}: {
  rows: OverviewPart[];
  total: number;
  tones?: Map<string, string>;
  focus?: string | null;
  onFocus?: (key: string | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  return (
    <ul className="uso-parts" onPointerLeave={onFocus && (() => onFocus(null))}>
      {rows.map((part) => {
        const model = "key" in part;
        const key = model ? part.key : part.agentId;
        const tone = tones?.get(key) ?? tones?.get(OTHER_MODELS) ?? "currentColor";
        const [light, deep] = model ? [tone, tone] : agentGradient(colorOf(dir.agentById.get(key)));
        const line = partLine(i18n.language, part, total);
        return (
          <li
            key={key}
            data-dim={(focus != null && focus !== key) || undefined}
            onPointerEnter={onFocus && (() => onFocus(key))}
          >
            <span className="uso-parts__lead">
              {model ? (
                <>
                  <i style={{ background: tone }} />
                  {part.provider && <ProviderLogo id={part.provider} size="xs" />}
                </>
              ) : (
                <AgentAvatar agentId={key} size="xs" name={part.name} />
              )}
            </span>
            <span className="uso-parts__head">
              <span className="uso-parts__name" title={part.name}>
                {part.name}
              </span>
              <b className="tabular">{formatTokensShort(t, i18n.language, part.tokens)}</b>
            </span>
            <span className="uso-parts__meter">
              <Meter
                value={part.tokens}
                max={total}
                label={`${part.name}: ${line}`}
                segments={[{ key, value: part.tokens, light, deep }]}
              />
            </span>
            <small className="tabular">{line}</small>
          </li>
        );
      })}
    </ul>
  );
}

function DayColumns({
  series,
  days,
  average,
  focus,
}: {
  series: Series[];
  days: OverviewDay[];
  average: number | null;
  focus: string | null;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const [box, width] = useElementWidth<HTMLDivElement>();
  const [hot, setHot] = useState<number | null>(null);
  const [tip, setTip] = useState<ChartTipAt>(null);
  const tokens = (n: number) => formatTokensShort(t, locale, n);
  const max = Math.max(1, ...days.map((d) => d.total));
  const step = niceStep(max, 3);
  const top = Math.ceil((max * 1.06) / step) * step;
  const lines = Array.from({ length: Math.floor(top / step) + 1 }, (_, i) => i * step);
  const axis = dayAxis(t, locale, days);
  const count = { "--days": days.length } as CSSProperties;
  const point = (e: PointerEvent<HTMLElement>, i: number) => {
    const d = days[i];
    const b = box.current?.getBoundingClientRect();
    const r = e.currentTarget.getBoundingClientRect();
    if (!d || !b) return;
    setHot(i);
    const shown = series
      .map((s) => ({ ...s, v: d.parts[s.key] ?? 0 }))
      .filter((s) => s.v > 0)
      .sort((a, z) => z.v - a.v)
      .slice(0, 3);
    const date = formatShortDate(locale, d.date, false, "UTC");
    setTip({
      x: r.left - b.left + r.width / 2,
      y: r.top - b.top + r.height * (1 - d.total / top),
      text: (
        <span className="uso-tip">
          <b>
            {date}
            {d.today ? ` · ${t("usageOverview.days.soFar")}` : ""}: {tokens(d.total)}
          </b>
          {shown.map((s) => (
            <span key={s.key}>
              <i style={{ background: s.tone }} />
              {s.name} {tokens(s.v)}
            </span>
          ))}
        </span>
      ),
    });
  };
  return (
    <div
      className="uso-days"
      ref={box}
      role="img"
      aria-label={t("usageOverview.days.label")}
      onPointerLeave={() => {
        setHot(null);
        setTip(null);
      }}
    >
      <div className="uso-days__plot" style={{ height: CHART_H }}>
        {lines.map((v) => (
          <span key={v} className="uso-days__grid" style={{ bottom: `${(v / top) * 100}%` }}>
            {/* A grid number too close to the average's line would sit on its label. */}
            {v > 0 && (average === null || (Math.abs(v - average) / top) * CHART_H > 18) && (
              <small className="tabular">{tokens(v)}</small>
            )}
          </span>
        ))}
        {average !== null && average > 0 && (
          <span className="uso-days__avg" style={{ bottom: `${(average / top) * 100}%` }}>
            <small>{t("usageOverview.days.average", { value: tokens(average) })}</small>
          </span>
        )}
        <div className="uso-days__cols" style={count}>
          {days.map((d, i) =>
            d.ahead ? (
              <span key={d.date} className="uso-days__col">
                <span className="uso-days__ghost" style={{ height: `${(d.total / top) * 100}%` }} />
              </span>
            ) : (
              <span
                key={d.date}
                className="uso-days__col"
                data-dim={(hot !== null && hot !== i) || undefined}
                data-today={d.today || undefined}
                onPointerEnter={(e) => point(e, i)}
              >
                <span className="uso-days__stack" style={{ height: `${(d.total / top) * 100}%` }}>
                  {series.map((s) => {
                    const v = d.parts[s.key] ?? 0;
                    if (v <= 0) return null;
                    return (
                      <i
                        key={s.key}
                        data-dim={(focus !== null && focus !== s.key) || undefined}
                        style={{ "--c": s.tone, height: `${(v / d.total) * 100}%` } as CSSProperties}
                      />
                    );
                  })}
                </span>
              </span>
            ),
          )}
        </div>
      </div>
      <div className="uso-days__axis tabular" style={count} aria-hidden="true">
        {days.map((d, i) => (
          <span key={d.date} data-today={d.today || undefined}>
            {axis[i]}
          </span>
        ))}
      </div>
      <ChartTip tip={tip} width={width} />
    </div>
  );
}
