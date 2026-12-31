import { type ModelTier, useCredentials, useModels, useSettings, useUpdateSettings } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { can } from "@agenteschat/client/lib/permissions";
import {
  autoLineProvider,
  MODEL_TIERS,
  modelChoices,
  nearestTier,
  providerLabel,
  shownKeys,
  usableModels,
} from "@agenteschat/client/lib/providers";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import {
  Button,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  Locked,
  ProviderLogo,
  SheetFoot,
  SheetTitle,
  useToast,
} from "@/ui";
import { SPACE } from "@/ui/rhythm";
import { type PickOption, pickOne } from "../shared/PickerSheet";
import { errorHaptic, successHaptic } from "../shared/parts";
import { useSheet } from "../shared/SheetHost";

/** The choice that leaves a tier on its default. */
const DEFAULT = "";

/**
 * "Modelos do Automático" on the phone, mirroring web `AutoModelsRow`: which model each task size gets under the
 * workspace default key's provider (`autoModels[provider]`, ADR 0087), choosing from any connected key.
 */
export function AutoModelsRow() {
  const { t } = useTranslation();
  const { orgId, org } = useOrg();
  const allowed = can(org, "manage_credentials");
  const models = useModels();
  const settings = useSettings(orgId);
  const credentials = useCredentials(orgId, allowed);
  const sheet = useSheet();
  const all = models.data?.models ?? [];
  const keys = credentials.data ?? [];
  const live = shownKeys(keys);
  const provider = autoLineProvider(keys, settings.data?.defaultCredentialId);
  const choices = modelChoices(all, keys, false);
  if (!can(org, "configure") || !allowed || live.length === 0 || !provider || choices.length === 0 || !settings.data)
    return null;

  return (
    <View style={styles.wrap}>
      <GroupedHeader>{t("settings.autoModels.title")}</GroupedHeader>
      <GroupedList>
        <GroupedRow
          logo={<ProviderLogo id={provider} size="row" />}
          label={t("settings.autoModels.title")}
          sub={t("settings.autoModels.text")}
          subLines={0}
          chevron
          onPress={() => sheet.open(<AutoModelsSheet provider={provider} onDone={sheet.close} />)}
        />
      </GroupedList>
    </View>
  );
}

function AutoModelsSheet({ provider, onDone }: { provider: string; onDone: () => void }) {
  const { t } = useTranslation();
  const { orgId, org } = useOrg();
  const toast = useToast();
  const models = useModels();
  const settings = useSettings(orgId);
  const credentials = useCredentials(orgId, can(org, "manage_credentials"));
  const update = useUpdateSettings(orgId);
  const all = models.data?.models ?? [];
  const keys = credentials.data ?? [];
  const choices = modelChoices(all, keys, false);
  const own = all.filter((m) => m.provider === provider && !m.endpoint);
  const saved = settings.data?.autoModels[provider] ?? {};
  const usable = usableModels(choices);
  const [chosen, setChosen] = useState<Record<ModelTier, string>>(
    () =>
      Object.fromEntries(
        MODEL_TIERS.map((tier) => [tier, saved[tier] && usable.has(saved[tier]) ? saved[tier] : DEFAULT]),
      ) as Record<ModelTier, string>,
  );

  const labelOf = (tier: ModelTier, modelId: string) => {
    if (!modelId) {
      const fallback = nearestTier(own, tier, (m) => m.tier);
      return fallback ? t("settings.autoModels.default", { model: fallback.label }) : t("brain.auto.label");
    }
    return all.find((m) => m.id === modelId)?.label ?? modelId;
  };

  const pickTier = async (tier: ModelTier) => {
    const fallback = nearestTier(own, tier, (m) => m.tier);
    const defaultLabel = fallback ? t("settings.autoModels.default", { model: fallback.label }) : t("brain.auto.label");
    const options: PickOption[] = [
      {
        key: DEFAULT,
        label: defaultLabel,
        leading: { kind: "logo", logo: <ProviderLogo id={provider} size="row" /> },
      },
      ...choices.flatMap(([group, list]) =>
        list.map(
          (item, i): PickOption => ({
            key: item.model.id,
            label: item.model.label,
            sub: item.model.id,
            ...(i === 0 ? { section: providerLabel(group) } : {}),
            disabled: !item.available,
            leading: { kind: "logo", logo: <ProviderLogo id={group} size="row" /> },
            keywords: `${group} ${item.model.id}`,
          }),
        ),
      ),
    ];
    const picked = await pickOne({
      title: t(`settings.autoModels.${tier}`),
      options,
      value: chosen[tier],
      search: true,
    });
    if (picked !== null) setChosen((prev) => ({ ...prev, [tier]: picked }));
  };

  const save = () => {
    const changed = MODEL_TIERS.filter((tier) => (chosen[tier] || undefined) !== saved[tier]);
    if (changed.length === 0) return onDone();
    const tiers = Object.fromEntries(changed.map((tier) => [tier, chosen[tier] || null]));
    update.mutate(
      { autoModels: { [provider]: tiers } },
      {
        onSuccess: () => {
          successHaptic();
          toast({ title: t("settings.autoModels.saved"), icon: "check" });
          onDone();
        },
        onError: (err) => {
          errorHaptic();
          toast({ title: errorText(t, err), icon: "x" });
        },
      },
    );
  };

  return (
    <>
      <SheetTitle title={t("settings.autoModels.title")} />
      <Locked when={update.isPending}>
        <GroupedList>
          {MODEL_TIERS.map((tier) => (
            <GroupedRow
              key={tier}
              label={t(`settings.autoModels.${tier}`)}
              sub={labelOf(tier, chosen[tier])}
              subLines={0}
              menu
              disabled={update.isPending}
              onPress={() => void pickTier(tier)}
            />
          ))}
        </GroupedList>
        <GroupedFooter>{t("settings.autoModels.text")}</GroupedFooter>
      </Locked>
      <SheetFoot>
        <Button
          variant="primary"
          wide
          label={t("common.save")}
          loading={update.isPending}
          disabled={update.isPending}
          onPress={save}
        />
      </SheetFoot>
    </>
  );
}

const styles = StyleSheet.create({
  wrap: { marginTop: SPACE[2] },
});
