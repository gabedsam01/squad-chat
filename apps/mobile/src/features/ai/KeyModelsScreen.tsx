import { useCredentials, useSetOpenRouterModels } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import { Button, EmptyState, SkeletonList, useToast } from "@/ui";
import { SPACE } from "@/ui/rhythm";
import { SettingsPage } from "../settings/parts";
import { LoadFailed } from "../shared/FirstUse";
import { errorHaptic, goBack, successHaptic } from "../shared/parts";
import { EndpointForm } from "./EndpointForm";
import { OpenRouterChoices } from "./OpenRouterChoices";

/**
 * Edit the models offered by an existing OpenRouter API key (ADR 9005), pushed from IA e uso › Contas.
 */
export function OpenRouterKeyModelsScreen({ id }: { id: string }) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const toast = useToast();
  const credentials = useCredentials(orgId, true);
  const save = useSetOpenRouterModels(orgId);
  const cred = credentials.data?.find((c) => c.id === id && !c.revokedAt && c.provider === "openrouter");
  const [models, setModels] = useState<string[]>([]);
  const [seededId, setSeededId] = useState<string | null>(null);
  useEffect(() => {
    if (!cred || seededId === cred.id) return;
    setSeededId(cred.id);
    setModels(cred.openrouter?.models ?? []);
  }, [cred, seededId]);

  const title = cred ? t("endpoint.modelsTitle", { name: cred.label }) : t("endpoint.models");
  if (!cred) {
    return (
      <SettingsPage title={title}>
        {credentials.isPending ? (
          <SkeletonList rows={4} />
        ) : credentials.isError ? (
          <LoadFailed error={credentials.error} onRetry={() => void credentials.refetch()} />
        ) : (
          <EmptyState size="page" icon="key" title={t("common.gone")} />
        )}
      </SettingsPage>
    );
  }
  return (
    <SettingsPage title={title}>
      <View style={styles.body}>
        <OpenRouterChoices orgId={orgId} value={models} onChange={setModels} autoLoad disabled={save.isPending} />
        <Button
          variant="primary"
          wide
          label={t("common.save")}
          loading={save.isPending}
          disabled={models.length === 0 || save.isPending}
          onPress={() =>
            save.mutate(
              { credentialId: cred.id, models },
              {
                onSuccess: () => {
                  successHaptic();
                  goBack("/ai-accounts");
                },
                onError: (error) => {
                  errorHaptic();
                  toast({ title: errorText(t, error), icon: "x" });
                },
              },
            )
          }
        />
      </View>
    </SettingsPage>
  );
}

/**
 * Edit models, prices and effort checks on an existing custom endpoint key (ADR 0146 / 9005).
 */
export function EndpointKeyModelsScreen({ id }: { id: string }) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const credentials = useCredentials(orgId, true);
  const cred = credentials.data?.find((c) => c.id === id && !c.revokedAt && Boolean(c.endpoint));
  const title = cred ? t("endpoint.modelsTitle", { name: cred.label }) : t("endpoint.models");
  if (!cred) {
    return (
      <SettingsPage title={title}>
        {credentials.isPending ? (
          <SkeletonList rows={4} />
        ) : credentials.isError ? (
          <LoadFailed error={credentials.error} onRetry={() => void credentials.refetch()} />
        ) : (
          <EmptyState size="page" icon="key" title={t("common.gone")} />
        )}
      </SettingsPage>
    );
  }
  return (
    <SettingsPage title={title} toolbar>
      <View style={styles.body}>
        <EndpointForm orgId={orgId} credential={cred} onDone={() => goBack("/ai-accounts")} />
      </View>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  body: { gap: SPACE[4] },
});
