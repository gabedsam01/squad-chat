import type { OrgPlanUsage, UsageOverviewPeriod } from "@agenteschat/client";
import {
  keys,
  useApi,
  useComposioUsage,
  usePlanUsage,
  useSettings,
  useUpdateSettings,
  useUsageOverview,
  useUsageReport,
  useWorkspaceUsesApi,
} from "@agenteschat/client";
import { composioUsageText, showsComposioUsage } from "@agenteschat/client/lib/composio";
import { formatPercent, formatShortDate, formatTokensShort, formatUsd } from "@agenteschat/client/lib/format";
import { can } from "@agenteschat/client/lib/permissions";
import { parseAmount } from "@agenteschat/client/lib/text";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, StyleSheet, TextInput, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useOrg } from "@/providers/org";
import {
  Button,
  fieldText,
  MEDIA_ROW,
  MediaRow,
  RefreshControl,
  RowPressable,
  Segmented,
  SkeletonList,
  Text,
  useTheme,
  useToast,
} from "@/ui";
import { DRAG_DISMISS, KeyboardBar, TOOLBAR_HEIGHT } from "@/ui/auth/AuthScaffold";
import { NavBarScrim, useScrolledBar } from "@/ui/navigation";
import { usePane } from "@/ui/pane";
import { usePersonalView } from "../settings/hooks";
import { AgentFace } from "../shared/Face";
import { LoadFailed } from "../shared/FirstUse";
import { useColors, useDirectory, useErrorToast, useMeId, usePullRefresh } from "../shared/hooks";
import { PushedHeader } from "../shared/parts";
import { UsageOverviewCards } from "./overview";
import { openAgentUsage, UsageCard, useUsageLink } from "./parts";
import { MyUsageCard, PeopleList } from "./people";

/*
 * Uso, as the web's Configurações › IA e uso › Uso (ADR 0063, 0296): whether the agents' AI lasts until it renews and
 * how much was used (`UsageOverviewCards`), then what bills per use (the API per agent, its spend by kind, the default
 * budget), only once the workspace uses the API (`workspaceUsesApi`), and Composio's calls; then each person's month.
 * Money only where the server sent it. The plan accounts, each with its agents' parts of its windows
 * (`UsageAccountScreen`), are on the AI accounts screen.
 */

export function UsageScreen({ initialView = "summary" }: { initialView?: "summary" | "people" }) {
  const { t, i18n } = useTranslation();
  const { orgId, org } = useOrg();
  const { solo } = usePersonalView();
  const accountsLink = useUsageLink("/ai-accounts");
  const meId = useMeId();
  const qc = useQueryClient();
  const api = useApi();
  const c = useColors();
  const insets = useSafeAreaInsets();
  const usage = usePlanUsage(orgId);
  const data = usage.data;
  const allowed = can(org, "view_usage");
  const usesApi = useWorkspaceUsesApi(orgId);
  const report = useUsageReport(orgId, allowed && usesApi);
  // Calls, not money: every member sees them (ADR 0107 §7).
  const composio = useComposioUsage(orgId);
  // Looking at the plans: their usage is looked up again (it comes back as `machine.updated`).
  useEffect(() => {
    void api.machines.refreshAccountUsage(orgId).catch(() => undefined);
  }, [api, orgId]);
  // Uso › Pessoas (ADR 0141): each person's month for who sees money, else one's own.
  const [view, setView] = useState<"summary" | "people">(initialView);
  // Uso opens on the overview (ADR 0296), its period picked on its card.
  const [period, setPeriod] = useState<UsageOverviewPeriod>("month");
  const overview = useUsageOverview(orgId, period);
  // Refresh the visible tab. Only the accounts screen needs the viewer's own logins.
  const pull = usePullRefresh(() => {
    if (view === "people") {
      return qc.refetchQueries({
        queryKey: allowed ? keys.peopleUsage(orgId) : keys.personUsage(orgId, meId ?? ""),
        type: "active",
      });
    }
    void api.machines.refreshAccountUsage(orgId).catch(() => undefined);
    return Promise.allSettled([
      overview.refetch(),
      ...(usesApi ? [usage.refetch()] : []),
      composio.refetch(),
      ...(allowed && usesApi ? [report.refetch()] : []),
    ]);
  });
  // Android's bar takes the bars' tone once the page scrolls under it; in a pane (ADR 0212) the bar is the pane's.
  const onScroll = useScrolledBar(usePane() === null);
  return (
    <View style={[styles.screen, { backgroundColor: c.grouped }]}>
      <PushedHeader title={t("settings.section.usage")} {...accountsLink} solid={false} grouped />
      {/* The default budget's field: Salvar takes the first tap, and the field scrolls clear of the keyboard and its
          bar on both systems (with the keyboard library's provider on, Android no longer resizes the window). */}
      <KeyboardAwareScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        // A drag down the page takes the number pad with it, as every page with a field (as the drag starts on
        // Android, which has no "interactive").
        keyboardDismissMode={DRAG_DISMISS}
        bottomOffset={TOOLBAR_HEIGHT + 24}
        extraKeyboardSpace={TOOLBAR_HEIGHT}
        {...(onScroll ? { onScroll } : {})}
        refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} />}
        contentContainerStyle={[styles.in, { paddingBottom: insets.bottom + 24 }]}
      >
        {!solo || initialView === "people" ? (
          <Segmented
            wide
            size="page"
            value={view}
            onChange={(v) => setView(v === "people" ? "people" : "summary")}
            items={[
              { key: "summary", label: t("aiHub.usageTab") },
              { key: "people", label: allowed ? t("peopleUsage.tabs.people") : t("peopleUsage.tabs.mine") },
            ]}
          />
        ) : null}
        {/* Mount the plots at full opacity. An entering animation interrupted by the first layout can hide them. */}
        {view === "people" ? (
          allowed ? (
            <PeopleList />
          ) : (
            <MyUsageCard />
          )
        ) : overview.data ? (
          <UsageOverviewCards view={overview.data} period={period} onPeriod={setPeriod} />
        ) : overview.isLoading ? (
          <SkeletonList rows={3} />
        ) : (
          <LoadFailed onRetry={() => void overview.refetch()} />
        )}
        {view === "summary" ? (
          <>
            {usesApi ? <ApiCard data={data} /> : null}
            {composio.data && showsComposioUsage(composio.data) ? (
              <UsageCard icon="chart" title={composioUsageText(t, i18n.language, composio.data)}>
                {null}
              </UsageCard>
            ) : null}
          </>
        ) : null}
        {view === "summary" && allowed && usesApi && report.data ? (
          <UsageCard icon="chart" title={t("settings.usageTitle")}>
            <Text variant="small" tone="muted">
              {t("settings.usageTotal", {
                amount: formatUsd(i18n.language, report.data.totalUsd),
                since: formatShortDate(i18n.language, report.data.since),
              })}
            </Text>
            <View>
              {report.data.byKind.map((k, i) => (
                <View
                  key={k.kind}
                  style={[styles.kind, i > 0 && { borderTopColor: c.line, borderTopWidth: StyleSheet.hairlineWidth }]}
                >
                  <Text variant="subhead" tone="ink" numberOfLines={1} style={styles.grow}>
                    {t(`settings.kinds.${k.kind}`)}
                  </Text>
                  <Text variant="small" tone="muted" style={styles.tabular}>
                    {t("settings.usageCalls", { count: k.calls })}
                  </Text>
                  <Text variant="subhead" tone="ink2" style={[styles.tabular, styles.amount]}>
                    {formatUsd(i18n.language, k.costUsd)}
                  </Text>
                </View>
              ))}
            </View>
          </UsageCard>
        ) : null}
        {view === "summary" && allowed && usesApi ? <DefaultBudgetCard /> : null}
      </KeyboardAwareScrollView>
      <NavBarScrim color={c.grouped} />
      {/* iOS's number pad has no return key: Done over it closes it. Android's has its own done key. */}
      <KeyboardBar arrows={false} />
    </View>
  );
}

/** The API per agent: its tokens, its share of its budget and (with money) what it spent of it. */
function ApiCard({ data }: { data: OrgPlanUsage | undefined }) {
  const { t, i18n } = useTranslation();
  const dir = useDirectory();
  const c = useColors();
  if (!data?.api.length) return null;
  return (
    <UsageCard icon="lock" title={t("usageViews.api.title")}>
      <View>
        {data.api.map((a, i) => {
          const name = dir.agentById.get(a.agentId)?.name ?? a.name;
          return (
            <RowPressable
              hold
              key={a.agentId}
              onPress={() => openAgentUsage(a.agentId)}
              accessibilityRole="button"
              style={[styles.api, i > 0 && { borderTopColor: c.line, borderTopWidth: StyleSheet.hairlineWidth }]}
            >
              {/* The face on the name's line, the numbers under them at the row's width: never a column beside them. */}
              <MediaRow
                size="row"
                face={<AgentFace agentId={a.agentId} size={MEDIA_ROW.row.face} live={false} />}
                name={name}
              >
                <View>
                  <Text variant="small" tone="muted" style={styles.tabular}>
                    {`${t("usageViews.tokens", { tokens: formatTokensShort(t, i18n.language, a.tokens) })} · ${t("usageViews.budgetShare", { percent: formatPercent(i18n.language, a.budgetPercent) })}`}
                  </Text>
                  {a.costUsd !== undefined && a.budgetUsd !== undefined ? (
                    <Text variant="small" tone="muted" style={styles.tabular}>
                      {t(a.budgetIsDefault ? "settings.usageAgentLineDefault" : "settings.usageAgentLine", {
                        spent: formatUsd(i18n.language, a.costUsd),
                        budget: formatUsd(i18n.language, a.budgetUsd),
                      })}
                    </Text>
                  ) : null}
                </View>
              </MediaRow>
            </RowPressable>
          );
        })}
      </View>
    </UsageCard>
  );
}

/** The budget of every agent without its own (the web's card); members only ever see percentages of it. */
function DefaultBudgetCard() {
  const { t, i18n } = useTranslation();
  const { orgId, org } = useOrg();
  const settings = useSettings(orgId);
  const update = useUpdateSettings(orgId);
  const toast = useToast();
  const failed = useErrorToast();
  const { colors: c, shadows } = useTheme();
  const editable = can(org, "configure");
  const saved = settings.data?.defaultAgentBudgetUsd;
  const number = useMemo(() => new Intl.NumberFormat(i18n.language), [i18n.language]);
  // What the person typed, until it saves; the saved amount otherwise. A refusal keeps what they typed.
  const [typed, setTyped] = useState<string | null>(null);
  const value = typed ?? (saved === undefined ? "" : number.format(saved));
  const amount = parseAmount(value);
  const invalid = value.trim() !== "" && !(amount > 0);
  const dirty = saved !== undefined && amount > 0 && amount !== saved;
  const save = () => {
    if (!dirty || update.isPending) return;
    // The number pad has no return key of its own: saving puts it away.
    Keyboard.dismiss();
    update.mutate(
      { defaultAgentBudgetUsd: amount },
      {
        onSuccess: () => {
          setTyped(null);
          toast({ title: t("settings.defaultBudgetSaved"), icon: "check" });
        },
        onError: failed,
      },
    );
  };
  return (
    <UsageCard icon="lock" title={t("settings.defaultBudgetTitle")}>
      <View style={styles.budget}>
        <Text variant="small" tone="ink2" style={styles.bold}>
          {t("settings.defaultBudget")}
        </Text>
        <TextInput
          value={value}
          onChangeText={setTyped}
          keyboardType="decimal-pad"
          returnKeyType="done"
          editable={editable && saved !== undefined}
          accessibilityLabel={t("settings.defaultBudget")}
          style={[styles.input, { color: c.ink, backgroundColor: c.bg, boxShadow: `${shadows.e1}, ${shadows.top}` }]}
        />
        <Text variant="small" tone={invalid ? "danger" : "muted"}>
          {invalid ? t("agent.budgetInvalid") : t("settings.defaultBudgetHelp")}
        </Text>
        {editable ? (
          <View style={styles.start}>
            <Button
              size="sm"
              variant="primary"
              label={t("common.save")}
              disabled={!dirty}
              loading={update.isPending}
              onPress={save}
            />
          </View>
        ) : null}
      </View>
    </UsageCard>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  in: { paddingHorizontal: 16, paddingTop: 8, gap: 16 },
  grow: { flex: 1, minWidth: 0 },
  bold: { fontWeight: "600" },
  tabular: { fontVariant: ["tabular-nums"] },
  // Narrower than the web's row: the tokens and the budget's share on one line under the name, the spend under it.
  api: { paddingVertical: 10 },
  kind: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 10 },
  amount: { minWidth: 64, textAlign: "right" },
  budget: { gap: 6 },
  input: { minHeight: 46, borderRadius: 13, paddingHorizontal: 14, paddingVertical: 10, ...fieldText("body") },
  start: { alignSelf: "flex-start", marginTop: 4 },
});
