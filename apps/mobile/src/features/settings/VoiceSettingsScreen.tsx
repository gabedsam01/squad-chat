import type { LocalSpeech, SpeechKey, SpeechProvider } from "@agenteschat/client";
import {
  useInstallSpeechLocal,
  useRemoveSpeechKey,
  useRemoveSpeechLocal,
  useSaveSpeechKey,
  useSettings,
  useSpeechKey,
  useSpeechLocal,
  useSpeechModels,
  useUpdateSettings,
} from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { formatBytes } from "@agenteschat/client/lib/files";
import { can } from "@agenteschat/client/lib/permissions";
import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import {
  Button,
  confirmAction,
  GroupedFooter,
  GroupedHeader,
  GroupedList,
  GroupedRow,
  GroupedTextField,
  Locked,
  ProviderLogo,
  SkeletonList,
  useToast,
} from "@/ui";
import { SPACE } from "@/ui/rhythm";
import { Note, PasteField } from "../ai/parts";
import { openLink } from "../links/open-link";
import { LoadFailed } from "../shared/FirstUse";
import { type PickOption, pickOne } from "../shared/PickerSheet";
import { errorHaptic, successHaptic } from "../shared/parts";
import { SettingsPage } from "./parts";

type KeyProvider = Exclude<SpeechProvider, "local">;
type VoiceWay = "here" | "server" | "provider";

const AUTO = "auto";
const NOTICE_URL = "https://github.com/agentes-chat/agentes-chat/blob/main/tools/speech-helper/NOTICE";

const PROVIDERS: readonly { id: KeyProvider; name: string }[] = [
  { id: "assemblyai", name: "AssemblyAI" },
  { id: "elevenlabs", name: "ElevenLabs" },
  { id: "soniox", name: "Soniox" },
  { id: "groq", name: "Groq" },
  { id: "openai", name: "OpenAI" },
  { id: "deepinfra", name: "DeepInfra" },
  { id: "deepgram", name: "Deepgram" },
  { id: "openrouter", name: "OpenRouter" },
];

function firstVoiceWay(view: SpeechKey, local: LocalSpeech | null): VoiceWay {
  if (local && local.status.state !== "off") return "here";
  if (view.provider === "local") return "server";
  if (view.provider) return "provider";
  return local?.fit === "fits" ? "here" : "provider";
}

/**
 * Settings › Voice (ADR 0100), mirroring web `VoiceSettings.tsx`.
 * Anyone with `configure` can toggle voice messages; the server owner manages the speech engine and kept keys.
 */
export function VoiceSettingsScreen() {
  const { t } = useTranslation();
  const { orgId, org } = useOrg();
  const toast = useToast();
  const settings = useSettings(orgId);
  const update = useUpdateSettings(orgId);
  const editable = can(org, "configure");
  const speech = useSpeechKey();
  const view = speech.data ?? null;
  const local = useSpeechLocal(Boolean(view));

  if (!settings.data || speech.isPending || (view && local.isPending)) {
    return (
      <SettingsPage title={t("settings.section.voice")}>
        {settings.isError ? (
          <LoadFailed error={settings.error} onRetry={() => void settings.refetch()} />
        ) : (
          <SkeletonList rows={3} />
        )}
      </SettingsPage>
    );
  }

  const s = settings.data;
  const records = s.speechState !== undefined || s.voiceAvailable;
  const on = records && ((update.isPending ? update.variables?.voiceMessages : undefined) ?? s.voiceMessages);
  const line = !records
    ? t(view ? "voiceSetup.switch.unavailable" : "voiceSetup.switch.unavailableAsk")
    : !on
      ? t("voiceSetup.switch.off")
      : s.voiceAvailable
        ? t("voiceSetup.switch.on")
        : t(view ? "voiceSetup.switch.onNoEngine" : "voiceSetup.switch.onNoEngineAsk");

  return (
    <SettingsPage title={t("settings.section.voice")}>
      <View style={styles.body}>
        <GroupedList>
          <GroupedRow
            label={t("voiceSetup.switch.title")}
            sub={line}
            subLines={0}
            toggle={on}
            disabled={!editable || !records || update.isPending}
            onPress={() => {
              if (!editable || !records) return;
              update.mutate(
                { voiceMessages: !on },
                {
                  onError: (err) => {
                    errorHaptic();
                    toast({ title: errorText(t, err), icon: "x" });
                  },
                },
              );
            }}
          />
        </GroupedList>
        {view ? <VoiceEngine view={view} local={local.data ?? null} /> : null}
      </View>
    </SettingsPage>
  );
}

function VoiceEngine({ view, local }: { view: SpeechKey; local: LocalSpeech | null }) {
  const { t, i18n } = useTranslation();
  const [way, setWay] = useState<VoiceWay>(() => firstVoiceWay(view, local));
  const bytes = (n: number) => formatBytes(i18n.language, n);

  const unfit =
    local?.status.state !== "off"
      ? null
      : local.fit === "memory"
        ? t("voiceSetup.here.tooSmall", { memory: bytes(local.memoryBytes) })
        : local.fit === "disk"
          ? t("voiceSetup.here.noDisk", { free: bytes(local.freeDiskBytes ?? 0), need: bytes(local.needDiskBytes) })
          : local.fit === "platform"
            ? t("voiceSetup.here.noBuild")
            : null;

  const wayLabel = (w: VoiceWay) =>
    w === "here"
      ? t("voiceSetup.here.title")
      : w === "server"
        ? t("voiceSetup.server.title")
        : t("voiceSetup.provider.title");

  const wayDesc = (w: VoiceWay) =>
    w === "here"
      ? (unfit ?? t("voiceSetup.here.textServer", { size: bytes(local?.sizeBytes ?? 0) }))
      : w === "server"
        ? t("voiceSetup.server.text")
        : t("voiceSetup.provider.text");

  const pickWay = async () => {
    const options: PickOption[] = [
      ...(local
        ? [
            {
              key: "here",
              label: t("voiceSetup.here.title"),
              sub: wayDesc("here"),
              disabled: unfit !== null,
            },
          ]
        : []),
      { key: "server", label: t("voiceSetup.server.title"), sub: t("voiceSetup.server.text") },
      { key: "provider", label: t("voiceSetup.provider.title"), sub: t("voiceSetup.provider.text") },
    ];
    const picked = await pickOne({ title: t("voiceSetup.title"), options, value: way });
    if (picked) setWay(picked as VoiceWay);
  };

  return (
    <View style={styles.section}>
      <GroupedHeader>{t("voiceSetup.title")}</GroupedHeader>
      <GroupedList>
        <GroupedRow label={wayLabel(way)} sub={wayDesc(way)} subLines={0} menu onPress={() => void pickWay()} />
      </GroupedList>
      {way === "here" && local && unfit === null ? <HerePanel local={local} /> : null}
      {way === "server" ? <EngineField provider="local" view={view} label={t("voiceSetup.server.address")} /> : null}
      {way === "provider" ? <ProviderPanel view={view} /> : null}
    </View>
  );
}

function HerePanel({ local }: { local: LocalSpeech }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const install = useInstallSpeechLocal();
  const remove = useRemoveSpeechLocal();
  const bytes = (n: number) => formatBytes(i18n.language, n);
  const s = local.status;
  const start = () =>
    install.mutate(undefined, {
      onError: (err) => {
        errorHaptic();
        toast({ title: errorText(t, err), icon: "x" });
      },
    });
  const confirmRemove = () =>
    confirmAction({
      title: t("voiceSetup.remove.model"),
      text: t("voiceSetup.remove.text"),
      action: t("settings.remove"),
      onConfirm: () =>
        remove.mutate(undefined, {
          onError: (err) => toast({ title: errorText(t, err), icon: "x" }),
        }),
    });

  if (s.state === "downloading") {
    return (
      <View style={styles.section}>
        <Note icon="clock" live inset>
          {t("voiceSetup.here.progress", { done: bytes(s.doneBytes), total: bytes(s.totalBytes) })}
        </Note>
        <Button
          variant="secondary"
          wide
          label={t("common.cancel")}
          loading={remove.isPending}
          onPress={() => remove.mutate()}
        />
      </View>
    );
  }
  if (s.state === "starting") {
    return (
      <Note icon="clock" live inset>
        {t("voiceSetup.here.starting")}
      </Note>
    );
  }
  if (s.state === "ready") {
    return (
      <View style={styles.section}>
        <Note icon="check" inset>
          {t("voiceSetup.here.on")}
        </Note>
        <View style={styles.actions}>
          <Button
            variant="secondary"
            wide
            label={t("voiceSetup.here.licenses")}
            onPress={() => void openLink(NOTICE_URL)}
          />
          <Button
            variant="secondary"
            danger
            wide
            label={t("settings.remove")}
            loading={remove.isPending}
            onPress={confirmRemove}
          />
        </View>
      </View>
    );
  }
  if (s.state === "failed") {
    return (
      <View style={styles.section}>
        <Note icon="alert" live inset>
          {s.reason === "download"
            ? t("voiceSetup.here.stopped", { detail: s.detail })
            : s.reason === "disk"
              ? t("voiceSetup.here.diskFull")
              : t("voiceSetup.here.didntStart", { detail: s.detail })}
        </Note>
        <View style={styles.actions}>
          <Button
            variant="primary"
            wide
            label={t(s.reason === "download" ? "voiceSetup.here.resume" : "common.retry")}
            loading={install.isPending}
            onPress={start}
          />
          {s.reason === "start" ? (
            <Button
              variant="secondary"
              wide
              label={t("voiceSetup.here.copy")}
              onPress={() =>
                void Clipboard.setStringAsync(s.detail).then(() =>
                  toast({ title: t("voiceSetup.here.copied"), icon: "check" }),
                )
              }
            />
          ) : null}
        </View>
      </View>
    );
  }
  return (
    <Button variant="primary" wide label={t("voiceSetup.here.download")} loading={install.isPending} onPress={start} />
  );
}

function ProviderPanel({ view }: { view: SpeechKey }) {
  const { t } = useTranslation();
  const [provider, setProvider] = useState<KeyProvider>(
    view.provider && view.provider !== "local" ? view.provider : "assemblyai",
  );
  const name = PROVIDERS.find((p) => p.id === provider)?.name ?? provider;
  const keptOf = (id: SpeechProvider) => view.keys.find((k) => k.provider === id);
  const pickProvider = async () => {
    const options: PickOption[] = PROVIDERS.map((p) => {
      const kept = keptOf(p.id);
      return {
        key: p.id,
        label: p.name,
        leading: { kind: "logo", logo: <ProviderLogo id={p.id} size="row" /> },
        ...(kept
          ? {
              sub: view.provider === p.id ? t("voice.settings.inUse") : t("settings.keyEndsIn", { hint: kept.hint }),
            }
          : {}),
      };
    });
    const picked = await pickOne({ title: t("voiceSetup.provider.label"), options, value: provider });
    if (picked) setProvider(picked as KeyProvider);
  };

  return (
    <View style={styles.section}>
      <GroupedHeader>{t("voiceSetup.provider.label")}</GroupedHeader>
      <GroupedList>
        <GroupedRow
          logo={<ProviderLogo id={provider} size="row" />}
          label={name}
          sub={
            keptOf(provider)
              ? view.provider === provider
                ? t("voice.settings.inUse")
                : t("settings.keyEndsIn", { hint: keptOf(provider)?.hint ?? "" })
              : undefined
          }
          menu
          onPress={() => void pickProvider()}
        />
      </GroupedList>
      <EngineField key={provider} provider={provider} view={view} label={t("voiceSetup.provider.key", { name })} />
    </View>
  );
}

function EngineField({ provider, view, label }: { provider: SpeechProvider; view: SpeechKey; label: string }) {
  const { t } = useTranslation();
  const toast = useToast();
  const save = useSaveSpeechKey();
  const remove = useRemoveSpeechKey();
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [tested, setTested] = useState(false);
  const address = provider === "local";
  const value = address ? baseUrl : apiKey;
  const name = PROVIDERS.find((p) => p.id === provider)?.name ?? provider;
  const saved = view.provider === provider ? view : null;
  const kept = view.keys.find((k) => k.provider === provider);
  const inUse = saved?.state === "ok";

  const useKept = () => {
    setError(null);
    save.mutate(
      { provider },
      {
        onSuccess: () => successHaptic(),
        onError: (err) => {
          errorHaptic();
          setError(errorText(t, err));
        },
      },
    );
  };

  const test = () => {
    const typed = value.trim();
    if (!typed || save.isPending) return;
    setError(null);
    setTested(false);
    save.mutate(address ? { provider, baseUrl: typed } : { provider, apiKey: typed }, {
      onSuccess: () => {
        successHaptic();
        if (address) setBaseUrl("");
        else setApiKey("");
        setTested(true);
      },
      onError: (err) => {
        errorHaptic();
        setError(errorText(t, err));
      },
    });
  };

  const confirmRemove = () =>
    confirmAction({
      title: t(address ? "voiceSetup.remove.address" : "voiceSetup.remove.key"),
      text: t("voiceSetup.remove.text"),
      action: t("settings.remove"),
      onConfirm: () =>
        remove.mutate(provider, {
          onSuccess: () => successHaptic(),
          onError: (err) => toast({ title: errorText(t, err), icon: "x" }),
        }),
    });

  return (
    <View style={styles.section}>
      <Locked when={save.isPending || remove.isPending} style={styles.section}>
        {address ? (
          <GroupedList>
            <GroupedTextField
              label={label}
              value={baseUrl}
              onChangeText={(v) => {
                setBaseUrl(v);
                setError(null);
                setTested(false);
              }}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
            />
          </GroupedList>
        ) : (
          <>
            <GroupedHeader>{label}</GroupedHeader>
            <PasteField
              value={apiKey}
              onChangeText={(v) => {
                setApiKey(v);
                setError(null);
                setTested(false);
              }}
              onPasted={(v) => {
                setApiKey(v);
                setError(null);
                setTested(false);
              }}
              label={label}
              placeholder={t("voiceSetup.provider.placeholder")}
              secret
              disabled={save.isPending || remove.isPending}
              onSubmit={test}
            />
          </>
        )}
        {error ? (
          <Note icon="x" live inset>
            {error}
          </Note>
        ) : saved?.state === "invalid" ? (
          <Note icon="alert" inset>
            {t("voiceSetup.provider.invalid")}
          </Note>
        ) : null}
        <Button
          variant="primary"
          wide
          label={t("voiceSetup.test")}
          loading={save.isPending}
          disabled={!value.trim() || save.isPending}
          onPress={test}
        />
      </Locked>

      {kept ? (
        <View style={styles.section}>
          <Note icon="check" inset>
            {tested
              ? t("voiceSetup.tested")
              : address
                ? t("voiceSetup.server.saved", { address: kept.hint })
                : t("voiceSetup.provider.saved", { hint: kept.hint })}
          </Note>
          <View style={styles.actions}>
            {!inUse ? (
              <Button
                variant="secondary"
                wide
                label={t("voice.settings.use", { name: address ? t("voice.settings.own") : name })}
                loading={save.isPending}
                disabled={save.isPending}
                onPress={useKept}
              />
            ) : null}
            <Button
              variant="secondary"
              danger
              wide
              label={t("settings.remove")}
              loading={remove.isPending}
              disabled={remove.isPending}
              onPress={confirmRemove}
            />
          </View>
        </View>
      ) : null}

      {inUse && !address ? <SpeechModelPicker provider={provider} name={name} /> : null}
    </View>
  );
}

function SpeechModelPicker({ provider, name }: { provider: SpeechProvider; name: string }) {
  const { t, i18n } = useTranslation();
  const models = useSpeechModels(provider, true);
  const save = useSaveSpeechKey();
  const [error, setError] = useState<string | null>(null);
  const data = models.data;
  if (!data) return null;

  const money = new Intl.NumberFormat(i18n.language, { style: "currency", currency: "USD", maximumFractionDigits: 3 });
  const labelOf = (id: string) => data.models.find((m) => m.id === id)?.label ?? id;
  const chosen = data.chosen ?? AUTO;
  const chosenLabel = chosen === AUTO ? t("voice.settings.auto") : labelOf(chosen);
  const chosenSub =
    chosen === AUTO
      ? data.auto
        ? t("voice.settings.autoNow", { model: labelOf(data.auto) })
        : t("voice.settings.autoOwn", { name })
      : chosen;

  const pickModel = async () => {
    const options: PickOption[] = [
      {
        key: AUTO,
        label: t("voice.settings.auto"),
        sub: data.auto
          ? t("voice.settings.autoNow", { model: labelOf(data.auto) })
          : t("voice.settings.autoOwn", { name }),
      },
      ...data.models.map((m) => ({
        key: m.id,
        label: m.label ?? m.id,
        sub:
          m.nanoUsdPerHour !== undefined
            ? t("voice.settings.perHour", { price: money.format(m.nanoUsdPerHour / 1e9) })
            : m.label
              ? m.id
              : name,
      })),
    ];
    const picked = await pickOne({
      title: t("voice.settings.model"),
      options,
      value: chosen,
      search: options.length > 8,
    });
    if (!picked || picked === chosen) return;
    setError(null);
    save.mutate(
      { provider, model: picked === AUTO ? "" : picked },
      {
        onSuccess: () => successHaptic(),
        onError: (err) => {
          errorHaptic();
          setError(errorText(t, err));
        },
      },
    );
  };

  return (
    <View style={styles.section}>
      <GroupedHeader>{t("voice.settings.model")}</GroupedHeader>
      <GroupedList>
        <GroupedRow
          label={chosenLabel}
          sub={chosenSub}
          subLines={0}
          menu
          disabled={save.isPending}
          onPress={() => void pickModel()}
        />
      </GroupedList>
      {error ? (
        <GroupedFooter wrong>{error}</GroupedFooter>
      ) : data.gone && data.chosen ? (
        <Note icon="alert" inset>
          {t("voice.settings.gone", { model: data.chosen, name })}
        </Note>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  body: { gap: SPACE[4] },
  section: { gap: SPACE[3] },
  actions: { gap: SPACE[2] },
});
