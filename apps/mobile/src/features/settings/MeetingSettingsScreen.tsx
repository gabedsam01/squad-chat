import type {
  MeetingModelOption,
  MeetingModelsResponse,
  MeetingSettingsInput,
  MeetingSettingsView,
  MeetingSttProvider,
  MeetingSttWay,
  MeetingTtsProvider,
  MeetingTtsWay,
  MeetingVoiceOption,
} from "@agenteschat/client";
import {
  useMeetingModels,
  useMeetingSettings,
  useRemoveMeetingSettings,
  useSaveMeetingSettings,
} from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { can } from "@agenteschat/client/lib/permissions";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, View } from "react-native";
import { useOrg } from "@/providers/org";
import {
  Button,
  confirmAction,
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
import { LoadFailed } from "../shared/FirstUse";
import { type PickOption, pickOne } from "../shared/PickerSheet";
import { errorHaptic, successHaptic } from "../shared/parts";
import { SettingsPage } from "./parts";

type CloudSttProvider = Exclude<MeetingSttProvider, "local">;
type CloudTtsProvider = Exclude<MeetingTtsProvider, "local">;

const AUTO = "__auto__";

const STT_PROVIDERS: readonly { id: CloudSttProvider; name: string }[] = [
  { id: "assemblyai", name: "AssemblyAI" },
  { id: "elevenlabs", name: "ElevenLabs" },
  { id: "soniox", name: "Soniox" },
  { id: "deepgram", name: "Deepgram" },
  { id: "openai", name: "OpenAI" },
  { id: "groq", name: "Groq" },
  { id: "openrouter", name: "OpenRouter" },
];

// Groq offers no pt-BR TTS API and stays excluded from TTS selection.
const TTS_PROVIDERS: readonly { id: CloudTtsProvider; name: string }[] = [
  { id: "assemblyai", name: "AssemblyAI" },
  { id: "elevenlabs", name: "ElevenLabs" },
  { id: "openai", name: "OpenAI" },
  { id: "deepgram", name: "Deepgram" },
  { id: "openrouter", name: "OpenRouter" },
];

function firstCloudStt(view: MeetingSettingsView): CloudSttProvider {
  const active = view.stt.active?.provider;
  return active && active !== "local" ? active : "assemblyai";
}

function firstCloudTts(view: MeetingSettingsView): CloudTtsProvider {
  const active = view.tts.active?.provider;
  return active && active !== "local" ? active : "openai";
}

function voicesOf(catalog: MeetingModelsResponse | undefined, modelId: string): MeetingVoiceOption[] | undefined {
  return catalog?.models.find((m) => m.id === modelId)?.voices ?? (catalog?.voices.length ? catalog.voices : undefined);
}

const sameLanguage = (a: string | undefined, b: string) => a?.split("-")[0] === b.split("-")[0];

function voicesIn(voices: MeetingVoiceOption[], language: string): MeetingVoiceOption[] {
  if (language === AUTO) return voices;
  const exact = voices.filter((v) => v.language === language);
  if (exact.length > 0) return exact;
  const near = voices.filter((v) => sameLanguage(v.language, language));
  return near.length > 0 ? near : voices;
}

function languageNames(locale: string) {
  if (typeof Intl.DisplayNames !== "function") return (tag: string) => tag;
  const names = new Intl.DisplayNames([locale], { type: "language" });
  return (tag: string) => {
    const name = names.of(tag) ?? tag;
    return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
  };
}

/**
 * Settings › Calls & meetings (ADR 9010), mirroring web `MeetingSettings.tsx`.
 * Configures LiveKit status, streaming STT and streaming TTS on self-hosted servers.
 */
export function MeetingSettingsScreen() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const editable = can(org, "configure");
  const settings = useMeetingSettings();
  const save = useSaveMeetingSettings();
  const remove = useRemoveMeetingSettings();

  if (settings.isPending) {
    return (
      <SettingsPage title={t("settings.section.meetings")}>
        <SkeletonList rows={4} />
      </SettingsPage>
    );
  }
  if (settings.isError) {
    return (
      <SettingsPage title={t("settings.section.meetings")}>
        <LoadFailed error={settings.error} onRetry={() => void settings.refetch()} />
      </SettingsPage>
    );
  }
  const view = settings.data;
  if (!view) {
    return (
      <SettingsPage title={t("settings.section.meetings")}>
        <Note icon="info" inset>
          {t("settings.meetings.readOnly")}
        </Note>
      </SettingsPage>
    );
  }

  const enabledLine = !view.livekitConfigured
    ? t("settings.meetings.enabledUnavailable")
    : view.enabled
      ? t("settings.meetings.enabledOn")
      : t("settings.meetings.enabledOff");

  const updateToggle = (patch: MeetingSettingsInput) => {
    if (!editable) return;
    save.mutate(patch, {
      onError: (err) => {
        errorHaptic();
        toast({ title: errorText(t, err), icon: "x" });
      },
    });
  };

  return (
    <SettingsPage title={t("settings.section.meetings")}>
      <View style={styles.body}>
        <GroupedList>
          <GroupedRow
            label={t("settings.meetings.enabledTitle")}
            sub={enabledLine}
            subLines={0}
            toggle={view.enabled}
            disabled={!editable || !view.livekitConfigured || save.isPending}
            onPress={() => updateToggle({ enabled: !view.enabled })}
          />
          <GroupedRow
            label={t("settings.meetings.fallbackTitle")}
            sub={t("settings.meetings.fallbackSub")}
            subLines={0}
            toggle={view.fallbackToLocal}
            disabled={!editable || save.isPending}
            onPress={() => updateToggle({ fallbackToLocal: !view.fallbackToLocal })}
          />
        </GroupedList>
        <Note icon={view.livekitConfigured ? "check" : "alert"} inset>
          {t(view.livekitConfigured ? "settings.meetings.livekitReady" : "settings.meetings.livekitMissing")}
        </Note>

        {editable ? (
          <>
            <SttConfigSection view={view} save={save} remove={remove} />
            <TtsConfigSection view={view} save={save} remove={remove} />
          </>
        ) : (
          <Note icon="info" inset>
            {t("settings.meetings.readOnly")}
          </Note>
        )}
      </View>
    </SettingsPage>
  );
}

function SttConfigSection({
  view,
  save,
  remove,
}: {
  view: MeetingSettingsView;
  save: ReturnType<typeof useSaveMeetingSettings>;
  remove: ReturnType<typeof useRemoveMeetingSettings>;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [way, setWay] = useState<MeetingSttWay>(() => view.stt.active?.way ?? "here");
  const [provider, setProvider] = useState<CloudSttProvider>(() => firstCloudStt(view));
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(() => view.stt.active?.baseUrl ?? "");
  const [model, setModel] = useState(() => view.stt.active?.model ?? AUTO);
  const [reuseSpeechKey, setReuseSpeechKey] = useState(() => Boolean(view.stt.active?.reuseSpeechKey));
  const [error, setError] = useState<string | null>(null);

  const effectiveProvider: MeetingSttProvider = way === "provider" ? provider : "local";
  const modelsQuery = useMeetingModels("stt", effectiveProvider, true);
  const kept = view.stt.keys.find((k) => k.provider === effectiveProvider);
  const isActive = view.stt.active?.way === way && (way !== "provider" || view.stt.active.provider === provider);
  const canReuse = way === "provider" && view.stt.speechProviders.includes(provider);
  const providerName = STT_PROVIDERS.find((p) => p.id === provider)?.name ?? provider;

  useEffect(() => {
    setError(null);
    if (way === "provider") {
      const saved = view.stt.keys.find((k) => k.provider === provider);
      setModel((view.stt.active?.provider === provider ? view.stt.active.model : saved?.model) ?? AUTO);
      setReuseSpeechKey(
        view.stt.active?.provider === provider
          ? Boolean(view.stt.active.reuseSpeechKey)
          : view.stt.speechProviders.includes(provider) && !saved,
      );
    } else if (way === "server") {
      const saved = view.stt.keys.find((k) => k.provider === "local");
      setBaseUrl(view.stt.active?.baseUrl ?? saved?.baseUrl ?? "");
      setModel(view.stt.active?.model ?? saved?.model ?? AUTO);
    } else {
      setModel(view.stt.active?.way === "here" ? (view.stt.active.model ?? AUTO) : AUTO);
    }
  }, [way, provider, view]);

  const modelOptions = useMemo(() => {
    const list = modelsQuery.data?.models ?? [];
    const items: PickOption[] = [
      { key: AUTO, label: t("settings.meetings.modelAuto") },
      ...list.map((m) => ({
        key: m.id,
        label: m.label ?? m.id,
        ...(m.label && m.label !== m.id ? { sub: m.id } : {}),
      })),
    ];
    if (model && model !== AUTO && !items.some((o) => o.key === model)) items.push({ key: model, label: model });
    return items;
  }, [modelsQuery.data, model, t]);

  const pickWay = async () => {
    const picked = await pickOne({
      title: t("settings.meetings.stt.title"),
      options: [
        { key: "here", label: t("settings.meetings.stt.hereTitle"), sub: t("settings.meetings.stt.hereDesc") },
        { key: "server", label: t("settings.meetings.stt.serverTitle"), sub: t("settings.meetings.stt.serverDesc") },
        {
          key: "provider",
          label: t("settings.meetings.stt.providerTitle"),
          sub: t("settings.meetings.stt.providerDesc"),
        },
      ],
      value: way,
    });
    if (picked) setWay(picked as MeetingSttWay);
  };

  const pickProvider = async () => {
    const options: PickOption[] = STT_PROVIDERS.map((p) => {
      const saved = view.stt.keys.find((k) => k.provider === p.id);
      const active = view.stt.active?.provider === p.id;
      return {
        key: p.id,
        label: p.name,
        leading: { kind: "logo", logo: <ProviderLogo id={p.id} size="row" /> },
        ...(active
          ? { sub: t("settings.meetings.inUse") }
          : saved?.tail
            ? { sub: t("settings.meetings.savedKey", { tail: saved.tail }) }
            : {}),
      };
    });
    const picked = await pickOne({ title: t("settings.meetings.provider"), options, value: provider });
    if (picked) setProvider(picked as CloudSttProvider);
  };

  const pickModel = async () => {
    const picked = await pickOne({
      title: t("settings.meetings.model"),
      options: modelOptions,
      value: model,
      search: modelOptions.length > 8,
    });
    if (picked) setModel(picked);
  };

  const submit = () => {
    setError(null);
    const chosenModel = model === AUTO ? "" : model;
    const payload: MeetingSettingsInput =
      way === "here"
        ? { stt: { way: "here", provider: "local", model: chosenModel } }
        : way === "server"
          ? { stt: { way: "server", provider: "local", baseUrl: baseUrl.trim(), model: chosenModel } }
          : {
              stt: {
                way: "provider",
                provider,
                ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
                model: chosenModel,
                ...(canReuse ? { reuseSpeechKey } : {}),
              },
            };
    save.mutate(payload, {
      onSuccess: () => {
        successHaptic();
        setApiKey("");
        toast({ title: t("settings.meetings.stt.saved"), icon: "check" });
      },
      onError: (err) => {
        errorHaptic();
        setError(errorText(t, err));
      },
    });
  };

  const confirmRemove = () =>
    confirmAction({
      title: t("settings.meetings.remove"),
      text: t("settings.meetings.stt.title"),
      action: t("settings.meetings.remove"),
      onConfirm: () =>
        remove.mutate(
          { stage: "stt", provider: effectiveProvider },
          {
            onSuccess: () => {
              successHaptic();
              toast({ title: t("settings.meetings.removed"), icon: "check" });
            },
            onError: (err) => {
              errorHaptic();
              toast({ title: errorText(t, err), icon: "x" });
            },
          },
        ),
    });

  const canSave =
    way === "here" ||
    (way === "server" && baseUrl.trim().length > 0) ||
    (way === "provider" && (reuseSpeechKey || apiKey.trim().length > 0 || Boolean(kept)));

  return (
    <View style={styles.section}>
      <GroupedHeader>{t("settings.meetings.stt.title")}</GroupedHeader>
      <Locked when={save.isPending || remove.isPending} style={styles.section}>
        <GroupedList>
          <GroupedRow
            label={t(`settings.meetings.stt.${way}Title`)}
            sub={t(`settings.meetings.stt.${way}Desc`)}
            subLines={0}
            menu
            onPress={() => void pickWay()}
          />
          {way === "provider" ? (
            <GroupedRow
              logo={<ProviderLogo id={provider} size="row" />}
              label={providerName}
              sub={
                view.stt.active?.provider === provider
                  ? t("settings.meetings.inUse")
                  : kept?.tail
                    ? t("settings.meetings.savedKey", { tail: kept.tail })
                    : undefined
              }
              menu
              onPress={() => void pickProvider()}
            />
          ) : null}
          {way === "server" ? (
            <GroupedTextField
              label={t("settings.meetings.stt.serverAddress")}
              value={baseUrl}
              onChangeText={(v) => {
                setBaseUrl(v);
                setError(null);
              }}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
            />
          ) : null}
          {way === "provider" && canReuse ? (
            <GroupedRow
              label={t("settings.meetings.stt.reuseSpeechKey", { provider: providerName })}
              toggle={reuseSpeechKey}
              onPress={() => {
                setReuseSpeechKey(!reuseSpeechKey);
                setError(null);
              }}
            />
          ) : null}
          {modelOptions.length > 1 || way !== "here" ? (
            <GroupedRow
              label={t("settings.meetings.model")}
              sub={modelOptions.find((o) => o.key === model)?.label ?? model}
              subLines={0}
              menu
              disabled={modelOptions.length <= 1}
              onPress={() => void pickModel()}
            />
          ) : null}
        </GroupedList>

        {way === "here" ? (
          <Note icon="info" inset>
            {t("settings.meetings.stt.hereNote")}
          </Note>
        ) : null}
        {way === "provider" && canReuse && reuseSpeechKey ? (
          <Note icon="info" inset>
            {t("settings.meetings.stt.reuseHint")}
          </Note>
        ) : null}
        {way === "provider" && !reuseSpeechKey ? (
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
            label={t("settings.meetings.apiKey", { name: providerName })}
            placeholder={t("settings.meetings.keyPlaceholder")}
            secret
            disabled={save.isPending || remove.isPending}
          />
        ) : null}
        {way === "provider" && modelsQuery.data ? (
          <Note icon="info" inset>
            {t(modelsQuery.data.live ? "settings.meetings.catalogLive" : "settings.meetings.catalogFallback")}
          </Note>
        ) : null}
        {kept?.tail && way === "provider" ? (
          <Note icon="check" inset>
            {t("settings.meetings.savedKey", { tail: kept.tail })}
          </Note>
        ) : null}
        {kept?.baseUrl && way === "server" ? (
          <Note icon="check" inset>
            {t("settings.meetings.savedAddress", { address: kept.baseUrl })}
          </Note>
        ) : null}
        {isActive ? (
          <Note icon="check" inset>
            {t("settings.meetings.inUse")}
          </Note>
        ) : null}
        {error ? (
          <Note icon="x" live inset>
            {error}
          </Note>
        ) : null}

        <View style={styles.actions}>
          <Button
            variant="primary"
            wide
            label={t("settings.meetings.stt.save")}
            loading={save.isPending}
            disabled={!canSave || save.isPending}
            onPress={submit}
          />
          {kept || isActive ? (
            <Button
              variant="secondary"
              danger
              wide
              label={t("settings.meetings.remove")}
              loading={remove.isPending}
              disabled={remove.isPending}
              onPress={confirmRemove}
            />
          ) : null}
        </View>
      </Locked>
    </View>
  );
}

function TtsConfigSection({
  view,
  save,
  remove,
}: {
  view: MeetingSettingsView;
  save: ReturnType<typeof useSaveMeetingSettings>;
  remove: ReturnType<typeof useRemoveMeetingSettings>;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [way, setWay] = useState<MeetingTtsWay>(() => view.tts.active?.way ?? "here");
  const [provider, setProvider] = useState<CloudTtsProvider>(() => firstCloudTts(view));
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(() => view.tts.active?.baseUrl ?? "");
  const [model, setModel] = useState(() => view.tts.active?.model ?? AUTO);
  const [voice, setVoice] = useState(() => view.tts.active?.voice ?? AUTO);
  const [language, setLanguage] = useState(() => view.tts.active?.language ?? AUTO);
  const [reuseSpeechKey, setReuseSpeechKey] = useState(() => Boolean(view.tts.active?.reuseSpeechKey));
  const [error, setError] = useState<string | null>(null);

  const effectiveProvider: MeetingTtsProvider = way === "provider" ? provider : "local";
  const modelsQuery = useMeetingModels("tts", effectiveProvider, true);
  const kept = view.tts.keys.find((k) => k.provider === effectiveProvider);
  const isActive = view.tts.active?.way === way && (way !== "provider" || view.tts.active.provider === provider);
  const canReuse = way === "provider" && view.stt.speechProviders.includes(provider);
  const providerName = TTS_PROVIDERS.find((p) => p.id === provider)?.name ?? provider;

  useEffect(() => {
    setError(null);
    if (way === "provider") {
      const saved = view.tts.keys.find((k) => k.provider === provider);
      setModel((view.tts.active?.provider === provider ? view.tts.active.model : saved?.model) ?? AUTO);
      setVoice((view.tts.active?.provider === provider ? view.tts.active.voice : saved?.voice) ?? AUTO);
      setLanguage((view.tts.active?.provider === provider ? view.tts.active.language : saved?.language) ?? AUTO);
      setReuseSpeechKey(
        view.tts.active?.provider === provider
          ? Boolean(view.tts.active.reuseSpeechKey)
          : saved
            ? Boolean(saved.reuseSpeechKey)
            : view.stt.speechProviders.includes(provider),
      );
    } else if (way === "server") {
      const saved = view.tts.keys.find((k) => k.provider === "local");
      setBaseUrl(view.tts.active?.baseUrl ?? saved?.baseUrl ?? "");
      setModel(view.tts.active?.model ?? saved?.model ?? AUTO);
      setVoice(view.tts.active?.voice ?? saved?.voice ?? AUTO);
      setLanguage(view.tts.active?.language ?? saved?.language ?? AUTO);
    } else {
      setModel(view.tts.active?.way === "here" ? (view.tts.active.model ?? AUTO) : AUTO);
      setVoice(view.tts.active?.way === "here" ? (view.tts.active.voice ?? AUTO) : AUTO);
      setLanguage(view.tts.active?.way === "here" ? (view.tts.active.language ?? AUTO) : AUTO);
    }
  }, [way, provider, view]);

  const nameOf = useMemo(() => languageNames(i18n.language), [i18n.language]);
  const languageOptions = useMemo(() => {
    const spoken = [modelsQuery.data?.models ?? [], modelsQuery.data?.voices ?? []]
      .flat()
      .flatMap((m) => ("languages" in m && m.languages) || ("language" in m && m.language) || []);
    return [
      { key: AUTO, label: t("settings.meetings.tts.languageAll") },
      ...[...new Set([...spoken, ...(language === AUTO ? [] : [language])])]
        .map((tag) => ({ key: tag, label: nameOf(tag) }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    ];
  }, [modelsQuery.data, language, nameOf, t]);

  const modelOptions = useMemo(() => {
    const speaks = (m: MeetingModelOption) => language !== AUTO && m.languages?.some((l) => sameLanguage(l, language));
    const about = (m: MeetingModelOption) => {
      const [first, ...rest] = [...(m.languages ?? [])].sort(
        (a, b) => Number(sameLanguage(b, language)) - Number(sameLanguage(a, language)),
      );
      if (!first) return t("settings.meetings.tts.languagesUnknown");
      return rest.length > 0 ? `${nameOf(first)} +${rest.length}` : nameOf(first);
    };
    const list = [...(modelsQuery.data?.models ?? [])].sort((a, b) => Number(speaks(b) ?? 0) - Number(speaks(a) ?? 0));
    const items: PickOption[] = [
      { key: AUTO, label: t("settings.meetings.modelAuto") },
      ...list.map((m) => ({ key: m.id, label: m.label ?? m.id, sub: about(m) })),
    ];
    if (model && model !== AUTO && !items.some((o) => o.key === model)) items.push({ key: model, label: model });
    return items;
  }, [modelsQuery.data, model, language, nameOf, t]);

  const voices = useMemo(() => {
    const all = voicesOf(modelsQuery.data, model);
    return all && voicesIn(all, language);
  }, [modelsQuery.data, model, language]);
  const shownVoice = !voices || voices.some((v) => v.id === voice) ? voice : AUTO;
  const voiceOptions = useMemo(() => {
    const items: PickOption[] = [
      { key: AUTO, label: t("settings.meetings.tts.voiceAuto") },
      ...(voices ?? []).map((v) => {
        const about = [v.language && nameOf(v.language), v.gender].filter(Boolean).join(" · ");
        return { key: v.id, label: v.label ?? v.id, ...(about ? { sub: about } : {}) };
      }),
    ];
    if (shownVoice !== AUTO && !items.some((o) => o.key === shownVoice))
      items.push({ key: shownVoice, label: shownVoice });
    return items;
  }, [voices, shownVoice, nameOf, t]);

  const pickWay = async () => {
    const picked = await pickOne({
      title: t("settings.meetings.tts.title"),
      options: [
        { key: "here", label: t("settings.meetings.tts.hereTitle"), sub: t("settings.meetings.tts.hereDesc") },
        { key: "server", label: t("settings.meetings.tts.serverTitle"), sub: t("settings.meetings.tts.serverDesc") },
        {
          key: "provider",
          label: t("settings.meetings.tts.providerTitle"),
          sub: t("settings.meetings.tts.providerDesc"),
        },
      ],
      value: way,
    });
    if (picked) setWay(picked as MeetingTtsWay);
  };

  const pickProvider = async () => {
    const options: PickOption[] = TTS_PROVIDERS.map((p) => {
      const saved = view.tts.keys.find((k) => k.provider === p.id);
      const active = view.tts.active?.provider === p.id;
      return {
        key: p.id,
        label: p.name,
        leading: { kind: "logo", logo: <ProviderLogo id={p.id} size="row" /> },
        ...(active
          ? { sub: t("settings.meetings.inUse") }
          : saved?.tail
            ? { sub: t("settings.meetings.savedKey", { tail: saved.tail }) }
            : {}),
      };
    });
    const picked = await pickOne({ title: t("settings.meetings.provider"), options, value: provider });
    if (picked) setProvider(picked as CloudTtsProvider);
  };

  const pickOption = async (title: string, options: PickOption[], value: string, onPick: (v: string) => void) => {
    const picked = await pickOne({ title, options, value, search: options.length > 8 });
    if (picked) onPick(picked);
  };

  const submit = () => {
    setError(null);
    const chosenModel = model === AUTO ? "" : model;
    const chosenVoice = shownVoice === AUTO ? "" : shownVoice;
    const chosenLanguage = language === AUTO ? "" : language;
    const payload: MeetingSettingsInput =
      way === "here"
        ? { tts: { way: "here", provider: "local", model: chosenModel, voice: chosenVoice, language: chosenLanguage } }
        : way === "server"
          ? {
              tts: {
                way: "server",
                provider: "local",
                baseUrl: baseUrl.trim(),
                model: chosenModel,
                voice: chosenVoice,
                language: chosenLanguage,
              },
            }
          : {
              tts: {
                way: "provider",
                provider,
                ...(!(canReuse && reuseSpeechKey) && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
                model: chosenModel,
                voice: chosenVoice,
                language: chosenLanguage,
                ...(canReuse ? { reuseSpeechKey } : {}),
              },
            };
    save.mutate(payload, {
      onSuccess: () => {
        successHaptic();
        setApiKey("");
        toast({ title: t("settings.meetings.tts.saved"), icon: "check" });
      },
      onError: (err) => {
        errorHaptic();
        setError(errorText(t, err));
      },
    });
  };

  const confirmRemove = () =>
    confirmAction({
      title: t("settings.meetings.remove"),
      text: t("settings.meetings.tts.title"),
      action: t("settings.meetings.remove"),
      onConfirm: () =>
        remove.mutate(
          { stage: "tts", provider: effectiveProvider },
          {
            onSuccess: () => {
              successHaptic();
              toast({ title: t("settings.meetings.removed"), icon: "check" });
            },
            onError: (err) => {
              errorHaptic();
              toast({ title: errorText(t, err), icon: "x" });
            },
          },
        ),
    });

  const canSave =
    way === "here" ||
    (way === "server" && baseUrl.trim().length > 0) ||
    (way === "provider" && ((canReuse && reuseSpeechKey) || apiKey.trim().length > 0 || Boolean(kept)));

  return (
    <View style={styles.section}>
      <GroupedHeader>{t("settings.meetings.tts.title")}</GroupedHeader>
      <Note icon="info" inset>
        {t("settings.meetings.tts.requiredNote")}
      </Note>
      <Locked when={save.isPending || remove.isPending} style={styles.section}>
        <GroupedList>
          <GroupedRow
            label={t(`settings.meetings.tts.${way}Title`)}
            sub={t(`settings.meetings.tts.${way}Desc`)}
            subLines={0}
            menu
            onPress={() => void pickWay()}
          />
          {way === "provider" ? (
            <GroupedRow
              logo={<ProviderLogo id={provider} size="row" />}
              label={providerName}
              sub={
                view.tts.active?.provider === provider
                  ? t("settings.meetings.inUse")
                  : kept?.tail
                    ? t("settings.meetings.savedKey", { tail: kept.tail })
                    : undefined
              }
              menu
              onPress={() => void pickProvider()}
            />
          ) : null}
          {way === "server" ? (
            <GroupedTextField
              label={t("settings.meetings.tts.serverAddress")}
              value={baseUrl}
              onChangeText={(v) => {
                setBaseUrl(v);
                setError(null);
              }}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
            />
          ) : null}
          {way === "provider" && canReuse ? (
            <GroupedRow
              label={t("settings.meetings.stt.reuseSpeechKey", { provider: providerName })}
              toggle={reuseSpeechKey}
              onPress={() => {
                setReuseSpeechKey(!reuseSpeechKey);
                setError(null);
              }}
            />
          ) : null}
          <GroupedRow
            label={t("settings.meetings.tts.language")}
            sub={languageOptions.find((o) => o.key === language)?.label ?? language}
            subLines={0}
            menu
            disabled={languageOptions.length <= 1}
            onPress={() => void pickOption(t("settings.meetings.tts.language"), languageOptions, language, setLanguage)}
          />
          <GroupedRow
            label={t("settings.meetings.model")}
            sub={modelOptions.find((o) => o.key === model)?.label ?? model}
            subLines={0}
            menu
            disabled={modelOptions.length <= 1}
            onPress={() => void pickOption(t("settings.meetings.model"), modelOptions, model, setModel)}
          />
          <GroupedRow
            label={t("settings.meetings.tts.voice")}
            sub={voiceOptions.find((o) => o.key === shownVoice)?.label ?? shownVoice}
            subLines={0}
            menu
            disabled={voiceOptions.length <= 1}
            onPress={() => void pickOption(t("settings.meetings.tts.voice"), voiceOptions, shownVoice, setVoice)}
          />
        </GroupedList>

        {way === "here" ? (
          <Note icon="info" inset>
            {t("settings.meetings.tts.hereNote")}
          </Note>
        ) : null}
        {voices?.length === 0 ? (
          <Note icon="info" inset>
            {t("settings.meetings.tts.noVoices")}
          </Note>
        ) : null}
        {way === "provider" && canReuse && reuseSpeechKey ? (
          <Note icon="info" inset>
            {t("settings.meetings.stt.reuseHint")}
          </Note>
        ) : null}
        {way === "provider" && !(canReuse && reuseSpeechKey) ? (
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
            label={t("settings.meetings.apiKey", { name: providerName })}
            placeholder={t("settings.meetings.keyPlaceholder")}
            secret
            disabled={save.isPending || remove.isPending}
          />
        ) : null}
        {way === "provider" && modelsQuery.data ? (
          <Note icon="info" inset>
            {t(modelsQuery.data.live ? "settings.meetings.catalogLive" : "settings.meetings.catalogFallback")}
          </Note>
        ) : null}
        {kept?.tail && way === "provider" ? (
          <Note icon="check" inset>
            {t("settings.meetings.savedKey", { tail: kept.tail })}
          </Note>
        ) : null}
        {kept?.baseUrl && way === "server" ? (
          <Note icon="check" inset>
            {t("settings.meetings.savedAddress", { address: kept.baseUrl })}
          </Note>
        ) : null}
        {isActive ? (
          <Note icon="check" inset>
            {t("settings.meetings.inUse")}
          </Note>
        ) : null}
        {error ? (
          <Note icon="x" live inset>
            {error}
          </Note>
        ) : null}

        <View style={styles.actions}>
          <Button
            variant="primary"
            wide
            label={t("settings.meetings.tts.save")}
            loading={save.isPending}
            disabled={!canSave || save.isPending}
            onPress={submit}
          />
          {kept || isActive ? (
            <Button
              variant="secondary"
              danger
              wide
              label={t("settings.meetings.remove")}
              loading={remove.isPending}
              disabled={remove.isPending}
              onPress={confirmRemove}
            />
          ) : null}
        </View>
      </Locked>
    </View>
  );
}

const styles = StyleSheet.create({
  body: { gap: SPACE[4] },
  section: { gap: SPACE[3] },
  actions: { gap: SPACE[2] },
});
