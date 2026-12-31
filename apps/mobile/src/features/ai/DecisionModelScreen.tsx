import type { Credential, DecisionModel, DecisionProvider, JevKey } from "@agenteschat/client";
import {
  instanceQuery,
  useAiStatus,
  useApi,
  useCancelDecisionInstall,
  useCheckDecisionModel,
  useCheckJevKey,
  useCredentials,
  useDecisionHost,
  useDecisionModel,
  useDecisionModels,
  useJevKey,
  useModelLabel,
  useRemoveDecisionModel,
  useRemoveJevKey,
  useSaveDecisionModel,
  useSaveJevKey,
} from "@agenteschat/client";
import { errorCode, errorText } from "@agenteschat/client/lib/errors";
import { formatDecimal, formatUsd } from "@agenteschat/client/lib/format";
import { can } from "@agenteschat/client/lib/permissions";
import { routingLineOf } from "@agenteschat/client/lib/routing";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import {
  Button,
  confirmAction,
  EmptyState,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  Locked,
  ProviderLogo,
  SkeletonList,
  useToast,
} from "@/ui";
import { router } from "@/ui/navigation";
import { SPACE } from "@/ui/rhythm";
import { SettingsPage } from "../settings/parts";
import { pickOne } from "../shared/PickerSheet";
import { errorHaptic, successHaptic } from "../shared/parts";
import {
  activeDecisionChoice,
  DECISION_CHOICES,
  type DecisionChoice,
  decisionSummaryLabel,
  isDecisionInstalling,
  JEV_KEY_MIN,
  resolveDecisionModelId,
} from "./decision-logic";
import { Note, OpenPage, PasteField } from "./parts";

const TYPESAFE_CONSOLE = "https://console.typesafe.ai";
const TYPESAFE_KEYS = `${TYPESAFE_CONSOLE}/keys`;
const JEV_PRICE = 0.042;
const JEV_CALL = 0.0001;

const EMPTY_MODEL: DecisionModel = {
  source: null,
  enabled: false,
  provider: null,
  model: null,
  baseURL: null,
  runtime: null,
  hint: null,
  saved: [],
  state: "off",
  capabilities: { inputs: ["text"] },
  timeoutMs: 3000,
  install: null,
};

function stripMarkup(text: string): string {
  return text.replace(/<\/?(?:b|code)>/g, "").replace(/\*\*|`+/g, "");
}

/**
 * Summary row on IA e uso › Contas for the server owner (ADR 9001 / 9008).
 * Hidden for everyone else (the API returns null).
 */
export function WhoPicksSection() {
  const { t } = useTranslation();
  const jev = useJevKey();
  const decision = useDecisionModel();
  if (!jev.data && !decision.data) return null;
  const chosen = activeDecisionChoice(decision.data);
  const leading =
    chosen === "local"
      ? { icon: "server" as const }
      : chosen === "jev"
        ? jev.data && jev.data.state !== "off"
          ? { logo: <ProviderLogo id="typesafe" size="row" /> }
          : { icon: "brain" as const }
        : { logo: <ProviderLogo id={chosen} size="row" /> };
  return (
    <View>
      <GroupedHeader>{t("decision.title")}</GroupedHeader>
      <GroupedList>
        <GroupedRow
          {...leading}
          label={t("routing.title")}
          sub={decisionSummaryLabel(t, decision.data, jev.data)}
          subLines={0}
          chevron
          onPress={() => router.push("/settings/decision-model" as never)}
        />
      </GroupedList>
    </View>
  );
}

/**
 * Full decision model & TypeSafe-only Jev configuration screen (ADR 9001 & 9008),
 * mirroring web `DecisionModel.tsx` and `Jev.tsx`.
 */
export function DecisionModelScreen() {
  const { t, i18n } = useTranslation();
  const { orgId, org } = useOrg();
  const toast = useToast();
  const api = useApi();
  const admin = can(org, "manage_credentials");
  const jevQuery = useJevKey();
  const modelQuery = useDecisionModel();
  const hostQuery = useDecisionHost(true);
  const isOwner = Boolean(jevQuery.data || modelQuery.data);
  const status = useAiStatus(orgId, isOwner && admin);
  const modelLabel = useModelLabel();
  const cloud = useQuery(instanceQuery(api)).data?.cloud;
  const credentials = useCredentials(orgId, admin);

  const saveModel = useSaveDecisionModel();
  const checkModel = useCheckDecisionModel();
  const removeModel = useRemoveDecisionModel();
  const cancelInstall = useCancelDecisionInstall();

  const [draft, setDraft] = useState<DecisionProvider | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [modelsByProvider, setModelsByProvider] = useState<Partial<Record<DecisionProvider, string>>>({});
  const [paste, setPaste] = useState(false);

  const model = modelQuery.data ?? EMPTY_MODEL;
  const host = hostQuery.data;
  const installing = isDecisionInstalling(model);
  const installState = model.install?.state ?? "idle";
  const failed = model.install?.state === "failed";
  const chosen = activeDecisionChoice(model);
  const stuck: DecisionProvider | null = model.provider && (installing || failed) ? model.provider : null;
  const picked: DecisionChoice = draft ?? stuck ?? chosen;
  const shown = picked === "jev" ? chosen === "jev" : picked === chosen;
  const isCloud = picked !== "jev" && picked !== "local";
  const workspaceKey: Credential | undefined = admin
    ? credentials.data?.find((c) => c.provider === "openrouter" && !c.revokedAt && !c.endpoint)
    : undefined;
  const offered = picked === "openrouter" && !paste ? workspaceKey : undefined;
  const providerModels = useDecisionModels(picked !== "jev" ? picked : null);
  const listedModels = providerModels.data?.models ?? [];
  const selectedModel = picked === "jev" ? "" : resolveDecisionModelId(picked, model, listedModels, modelsByProvider);
  const selectedModelLabel = listedModels.find((m) => m.id === selectedModel)?.label ?? selectedModel;
  const dirtyActive =
    shown &&
    picked !== "jev" &&
    ((Boolean(model.model) && selectedModel !== model.model) || (isCloud && apiKey.trim().length > 0));
  const keptHint = (provider: DecisionChoice) => model.saved.find((s) => s.provider === provider)?.hint ?? undefined;
  const kept = (provider: DecisionChoice) => model.saved.some((s) => s.provider === provider);
  const hasKey = (provider: DecisionChoice) =>
    !isCloud || apiKey.trim().length > 0 || kept(provider) || (provider === "openrouter" && Boolean(offered));
  const actionError = saveModel.error ?? checkModel.error ?? removeModel.error ?? cancelInstall.error;

  const line = admin ? routingLineOf(status.data, modelLabel) : null;
  const reflectionOff = Boolean(line) && status.data?.reflection === false && cloud === false;
  const routingLine = line
    ? String(t(line.key as never, line.params as never))
    : chosen === "jev"
      ? t("decision.offHint")
      : t("decision.onHint", { model: model.model ?? "" });

  const activate = (provider: DecisionProvider, explicitModel?: string) => {
    const workspace = provider === "openrouter" && !paste ? workspaceKey : undefined;
    const typed = apiKey.trim();
    const resolvedModel =
      explicitModel ??
      resolveDecisionModelId(provider, model, provider === picked ? listedModels : undefined, modelsByProvider);
    saveModel.mutate(
      {
        enabled: true,
        provider,
        model: resolvedModel,
        ...(provider === "local"
          ? {}
          : typed
            ? { apiKey: typed }
            : workspace
              ? { orgId, credentialId: workspace.id }
              : {}),
      },
      {
        onSuccess: () => {
          successHaptic();
          setDraft(null);
          setApiKey("");
          setPaste(false);
          setModelsByProvider((prev) => {
            if (!(provider in prev)) return prev;
            const next = { ...prev };
            delete next[provider];
            return next;
          });
        },
        onError: (err) => {
          errorHaptic();
          toast({ title: errorText(t, err), icon: "x" });
        },
      },
    );
  };

  const switchProvider = (next: DecisionChoice) => {
    setDraft(null);
    if (next !== picked) {
      setApiKey("");
      setPaste(false);
    }
    if (next === chosen && !(stuck && next === "jev")) return;
    if (next === "jev" && (stuck || chosen !== "jev")) {
      saveModel.mutate(
        { enabled: false },
        {
          onSuccess: () => successHaptic(),
          onError: (err) => {
            errorHaptic();
            toast({ title: errorText(t, err), icon: "x" });
          },
        },
      );
      return;
    }
    if (next === "jev") return;
    if (model.enabled) {
      confirmAction({
        title: t("decision.switchAsk"),
        text: `${t("decision.switchCurrent")}\n\n${t("decision.switchSlow")}`,
        action: t("decision.switchConfirm"),
        destructive: false,
        onConfirm: () => {
          setDraft(next);
          if (next !== "local" && apiKey.trim() === "" && !kept(next) && !(next === "openrouter" && workspaceKey)) {
            return;
          }
          activate(next);
        },
      });
      return;
    }
    setDraft(next);
  };

  const toggleDecisionSlot = () => {
    if (chosen !== "jev" || stuck) {
      switchProvider("jev");
      return;
    }
    if (picked !== "jev" && draft !== null) {
      setDraft(null);
      return;
    }
    setDraft(model.provider ?? "openrouter");
  };

  const pickProviderModel = async (provider: DecisionProvider) => {
    if (listedModels.length === 0) return;
    const pickedId = await pickOne({
      title: t("decision.openrouter.model"),
      options: listedModels.map((m) => ({
        key: m.id,
        label: m.label,
        sub: m.id,
        keywords: `${m.label} ${m.id}`,
      })),
      value: selectedModel,
      search: true,
    });
    if (pickedId) setModelsByProvider((prev) => ({ ...prev, [provider]: pickedId }));
  };

  const resetDirty = (provider: DecisionProvider) => {
    setApiKey("");
    setPaste(false);
    setModelsByProvider((prev) => {
      if (!(provider in prev)) return prev;
      const next = { ...prev };
      delete next[provider];
      return next;
    });
  };

  const confirmRemoveModel = () =>
    confirmAction({
      title: t("decision.removeAsk"),
      text: t("decision.removeText"),
      action: t("decision.removeYes"),
      onConfirm: () =>
        removeModel.mutate(undefined, {
          onSuccess: () => successHaptic(),
          onError: (err) => {
            errorHaptic();
            toast({ title: errorText(t, err), icon: "x" });
          },
        }),
    });

  if (jevQuery.isPending && modelQuery.isPending) {
    return (
      <SettingsPage title={t("routing.title")}>
        <SkeletonList rows={4} />
      </SettingsPage>
    );
  }
  if (!isOwner) {
    return (
      <SettingsPage title={t("routing.title")}>
        <EmptyState size="page" icon="brain" title={t("common.gone")} />
      </SettingsPage>
    );
  }

  return (
    <SettingsPage title={t("routing.title")}>
      <View style={styles.body}>
        <Note icon="info" inset>
          {routingLine}
        </Note>
        {reflectionOff ? (
          <Note icon="info" inset>
            {t("routing.reflectionOff")}
          </Note>
        ) : null}

        <GroupedList>
          <GroupedRow
            icon="brain"
            label={t("decision.title")}
            sub={chosen === "jev" ? t("decision.offHint") : t("decision.onHint", { model: model.model ?? "" })}
            subLines={0}
            toggle={chosen !== "jev" || (picked !== "jev" && draft !== null)}
            disabled={saveModel.isPending || installing}
            onPress={toggleDecisionSlot}
          />
        </GroupedList>

        <GroupedHeader>{t("decision.providersLabel")}</GroupedHeader>
        <Locked when={saveModel.isPending || installing}>
          <GroupedList>
            {DECISION_CHOICES.map((choice) => {
              const title = choice === "jev" ? t("jev.title") : t(`decision.providers.${choice}`);
              const desc = choice === "jev" ? t("jev.lead") : t(`decision.providers.${choice}Text`);
              const activeStatus =
                choice === chosen
                  ? choice === "jev"
                    ? t(
                        `jev.state.${(jevQuery.data?.state ?? "off") === "ok" ? "on" : (jevQuery.data?.state ?? "off")}`,
                      )
                    : t(`decision.state.${model.state}`)
                  : null;
              return (
                <GroupedRow
                  key={choice}
                  {...(choice === "local"
                    ? { icon: "server" as const }
                    : { logo: <ProviderLogo id={choice === "jev" ? "typesafe" : choice} size="row" /> })}
                  label={title}
                  sub={[activeStatus, desc].filter(Boolean).join(" · ")}
                  subLines={0}
                  checked={picked === choice}
                  disabled={saveModel.isPending || installing}
                  onPress={() => switchProvider(choice)}
                />
              );
            })}
          </GroupedList>
        </Locked>

        {picked === "jev" ? (
          <JevSection view={jevQuery.data ?? null} />
        ) : (
          <View style={styles.section}>
            <GroupedHeader>{t("decision.openrouter.model")}</GroupedHeader>
            <GroupedList>
              <GroupedRow
                label={selectedModelLabel}
                sub={providerModels.isLoading ? t("common.loading") : selectedModel}
                subLines={0}
                {...(listedModels.length > 1 ? { menu: true, onPress: () => void pickProviderModel(picked) } : {})}
                disabled={listedModels.length <= 1 && providerModels.isLoading}
              />
            </GroupedList>
            {picked === "openrouter" && providerModels.data?.error ? (
              <Note icon="info" inset>
                {t("decision.openrouter.listError", { error: providerModels.data.error })}
              </Note>
            ) : null}

            {picked === "local" ? (
              host ? (
                <>
                  <Note icon="info" inset>
                    {t("decision.host", {
                      cpus: formatDecimal(i18n.language, host.cpus),
                      memory: formatDecimal(i18n.language, host.memoryGb),
                      disk: formatDecimal(i18n.language, host.diskFreeGb),
                    })}
                  </Note>
                  {host.recommended ? (
                    <Note icon="check" live inset>
                      {t("decision.recommended", { model: host.recommended.label })}
                    </Note>
                  ) : null}
                  <GroupedFooter>{t("decision.localHint")}</GroupedFooter>
                  <GroupedFooter>{t("decision.note")}</GroupedFooter>
                </>
              ) : (
                <Note icon="info" inset>
                  {t("decision.hostLoading")}
                </Note>
              )
            ) : offered ? (
              <View style={styles.section}>
                <Note icon="check" inset>
                  {t("decision.openrouter.connected", { hint: offered.keyHint })}
                </Note>
                <Button
                  variant="secondary"
                  wide
                  label={t("decision.openrouter.useOther")}
                  onPress={() => setPaste(true)}
                />
              </View>
            ) : (
              <View style={styles.section}>
                <GroupedHeader>{t("decision.key")}</GroupedHeader>
                {kept(picked) ? (
                  <Note icon="check" inset>
                    {t("decision.keyKept", { hint: keptHint(picked) ?? "" })}
                  </Note>
                ) : null}
                <PasteField
                  value={apiKey}
                  onChangeText={setApiKey}
                  onPasted={setApiKey}
                  label={t("decision.key")}
                  secret
                  disabled={saveModel.isPending}
                />
                <GroupedFooter>{t("decision.keyHint")}</GroupedFooter>
              </View>
            )}

            {failed && model.provider === picked ? (
              <Note icon="x" live inset>
                {t("decision.failed", { error: model.install?.error ?? "" })}
              </Note>
            ) : null}

            {!shown || dirtyActive ? (
              <View style={styles.actions}>
                <Button
                  variant="primary"
                  wide
                  label={picked === "local" ? t("decision.activateLocal") : t("decision.activate")}
                  loading={saveModel.isPending}
                  disabled={saveModel.isPending || installing || !hasKey(picked)}
                  onPress={() => activate(picked, selectedModel)}
                />
                {draft ? (
                  <Button variant="secondary" wide label={t("common.cancel")} onPress={() => setDraft(null)} />
                ) : dirtyActive ? (
                  <Button variant="secondary" wide label={t("common.cancel")} onPress={() => resetDirty(picked)} />
                ) : null}
              </View>
            ) : null}

            {shown ? (
              <View style={styles.actions}>
                <Button
                  variant="secondary"
                  wide
                  label={t("decision.check")}
                  loading={checkModel.isPending}
                  disabled={checkModel.isPending}
                  onPress={() =>
                    checkModel.mutate(undefined, {
                      onError: (err) => toast({ title: errorText(t, err), icon: "x" }),
                    })
                  }
                />
                <Button
                  variant="secondary"
                  danger
                  wide
                  label={t("decision.remove")}
                  disabled={removeModel.isPending}
                  onPress={confirmRemoveModel}
                />
              </View>
            ) : null}
          </View>
        )}

        {installing ? (
          <View style={styles.section}>
            <Note icon="info" live inset>
              {t(`decision.install.${installState}`)}
            </Note>
            <Button
              variant="secondary"
              wide
              label={t("decision.cancel")}
              loading={cancelInstall.isPending}
              disabled={cancelInstall.isPending}
              onPress={() => cancelInstall.mutate(undefined)}
            />
          </View>
        ) : null}

        {actionError ? (
          <Note icon="x" live inset>
            {errorText(t, actionError)}
          </Note>
        ) : null}
      </View>
    </SettingsPage>
  );
}

function JevSection({ view }: { view: JevKey | null }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const save = useSaveJevKey();
  const check = useCheckJevKey();
  const remove = useRemoveJevKey();
  const [editing, setEditing] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);

  if (!view) return null;
  const env = view.source === "env";
  const keyText = apiKey.trim();
  const stateWord = view.state === "ok" ? "on" : view.state;
  const facts = [
    view.hint ? t("settings.keyEndsIn", { hint: view.hint }) : null,
    view.month.decisions > 0
      ? t("jev.month", { count: view.month.decisions, cost: formatUsd(i18n.language, view.month.costUsd) })
      : null,
  ].filter(Boolean);
  const note = env
    ? view.state === "invalid"
      ? t("jev.line.envInvalid")
      : t("jev.line.env")
    : view.state === "no_credit"
      ? t("jev.line.no_credit")
      : null;

  const close = () => {
    setEditing(false);
    setApiKey("");
    setError(null);
  };

  const submit = () => {
    if (keyText.length < JEV_KEY_MIN || save.isPending) return;
    if (keyText.startsWith("sk-or-")) {
      setError(t("jev.steps.openRouterKey"));
      return;
    }
    save.mutate(keyText, {
      onSuccess: () => {
        successHaptic();
        close();
      },
      onError: (err) => {
        errorHaptic();
        setError(
          errorCode(err) === "jev_key_invalid" && keyText.startsWith("sk-or-")
            ? t("jev.steps.openRouterKey")
            : errorText(t, err),
        );
      },
    });
  };

  const confirmRemove = () =>
    confirmAction({
      title: t("jev.remove.title"),
      text: t("jev.remove.text"),
      action: t("aiAccounts.page.disconnect"),
      onConfirm: () =>
        remove.mutate(undefined, {
          onSuccess: () => {
            successHaptic();
            close();
          },
          onError: (err) => {
            errorHaptic();
            toast({ title: errorText(t, err), icon: "x" });
          },
        }),
    });

  return (
    <View style={styles.section}>
      <GroupedHeader>{t("jev.title")}</GroupedHeader>
      <GroupedList>
        <GroupedRow
          logo={<ProviderLogo id="typesafe" size="row" />}
          label={t("jev.keyName")}
          sub={[t(`jev.state.${stateWord}`), ...facts].join(" · ")}
          subLines={0}
        />
      </GroupedList>
      {note ? (
        <Note icon={view.state === "ok" ? "info" : "alert"} inset>
          {stripMarkup(note)}
        </Note>
      ) : null}

      {env ? (
        view.state === "invalid" ? (
          <OpenPage href={TYPESAFE_KEYS} wide label={t("jev.steps.openKeys")} />
        ) : view.state === "no_credit" ? (
          <OpenPage href={TYPESAFE_CONSOLE} wide label={t("jev.steps.openSite")} />
        ) : null
      ) : view.source === null || editing ? (
        <View style={styles.section}>
          {view.source === null ? (
            <>
              <GroupedFooter>
                {t("jev.steps.accountHint", {
                  price: formatDecimal(i18n.language, JEV_PRICE),
                  call: formatDecimal(i18n.language, JEV_CALL),
                })}
              </GroupedFooter>
              <OpenPage href={TYPESAFE_CONSOLE} wide label={t("jev.steps.openSite")} />
            </>
          ) : null}
          <OpenPage href={TYPESAFE_KEYS} wide label={t("jev.steps.openKeys")} />
          <PasteField
            value={apiKey}
            onChangeText={(v) => {
              setApiKey(v);
              setError(null);
            }}
            onPasted={(v) => {
              setApiKey(v);
              setError(null);
            }}
            label={t("jev.steps.paste")}
            placeholder={t("jev.steps.placeholder")}
            secret
            disabled={save.isPending}
            onSubmit={submit}
          />
          {error ? (
            <Note icon="x" live inset>
              {error}
            </Note>
          ) : null}
          <View style={styles.actions}>
            <Button
              variant="primary"
              wide
              label={t("settings.saveKey")}
              loading={save.isPending}
              disabled={keyText.length < JEV_KEY_MIN || save.isPending}
              onPress={submit}
            />
            {editing ? <Button variant="secondary" wide label={t("common.cancel")} onPress={close} /> : null}
          </View>
        </View>
      ) : (
        <View style={styles.actions}>
          {view.state === "no_credit" ? (
            <>
              <Button
                variant="secondary"
                wide
                label={t("jev.checkAgain")}
                loading={check.isPending}
                disabled={check.isPending}
                onPress={() =>
                  check.mutate(undefined, {
                    onError: (err) => toast({ title: errorText(t, err), icon: "x" }),
                  })
                }
              />
              <OpenPage href={TYPESAFE_CONSOLE} wide label={t("jev.steps.openSite")} />
            </>
          ) : null}
          <Button
            variant="secondary"
            wide
            label={t("settings.rotate")}
            onPress={() => {
              setError(null);
              setEditing(true);
            }}
          />
          <Button
            variant="secondary"
            danger
            wide
            label={t("aiAccounts.page.disconnect")}
            disabled={remove.isPending}
            onPress={confirmRemove}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  body: { gap: SPACE[4] },
  section: { gap: SPACE[3] },
  actions: { gap: SPACE[2] },
});
