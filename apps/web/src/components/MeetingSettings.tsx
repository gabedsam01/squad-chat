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
import {
  Button,
  Card,
  Checkbox,
  Chip,
  Field,
  Input,
  Locked,
  matchesWords,
  OptionList,
  type OptionListItem,
  ProviderLogo,
  SearchSelect,
  Section,
  Select,
  type SelectOption,
  SettingNote,
  SettingRow,
  Switch,
} from "@agenteschat/ui";
import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "@/components/Loading";
import { useOrg } from "@/components/org-context";
import { useToast } from "@/lib/toast";
import "./meeting-setup.css";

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

function firstSttWay(view: MeetingSettingsView): MeetingSttWay {
  return view.stt.active?.way ?? "here";
}

function firstTtsWay(view: MeetingSettingsView): MeetingTtsWay {
  return view.tts.active?.way ?? "here";
}

function firstCloudStt(view: MeetingSettingsView): CloudSttProvider {
  const active = view.stt.active?.provider;
  if (active && active !== "local") return active;
  return "assemblyai";
}

function firstCloudTts(view: MeetingSettingsView): CloudTtsProvider {
  const active = view.tts.active?.provider;
  if (active && active !== "local") return active;
  return "openai";
}

/** The voices the chosen model speaks with, none included. Undefined where nothing lists them (a server of one's own). */
function voicesOf(catalog: MeetingModelsResponse | undefined, modelId: string): MeetingVoiceOption[] | undefined {
  return catalog?.models.find((m) => m.id === modelId)?.voices ?? (catalog?.voices.length ? catalog.voices : undefined);
}

/** The voices of a language, as the server picks them: its very region, else the language, else all. */
function voicesIn(voices: MeetingVoiceOption[], language: string): MeetingVoiceOption[] {
  if (language === AUTO) return voices;
  const exact = voices.filter((v) => v.language === language);
  if (exact.length > 0) return exact;
  const near = voices.filter((v) => sameLanguage(v.language, language));
  return near.length > 0 ? near : voices;
}
const sameLanguage = (a: string | undefined, b: string) => a?.split("-")[0] === b.split("-")[0];

/** "pt-BR" in the reader's words: "Português (Brasil)". */
function languageNames(locale: string) {
  const names = new Intl.DisplayNames([locale], { type: "language" });
  return (tag: string) => {
    const name = names.of(tag) ?? tag;
    return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
  };
}

/** A provider may list hundreds: searched by name, id or what is said about each. */
function SearchPick({
  value,
  onValueChange,
  options,
  list,
}: {
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption<string>[];
  /** What the list is of. */
  list: string;
}) {
  const { t } = useTranslation();
  return (
    <SearchSelect
      value={value}
      onValueChange={onValueChange}
      options={options}
      disabled={options.length === 1}
      matches={(o, query) => matchesWords(`${o.label} ${o.value} ${o.description ?? ""}`, query)}
      labels={{
        search: t("filters.search"),
        searchPlaceholder: t("filters.search"),
        noResults: t("filters.noResults"),
        list,
      }}
    />
  );
}

/** Settings › Calls & meetings: streaming STT and required streaming TTS configuration. */
export function MeetingSettingsSection() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const toast = useToast();
  const editable = can(org, "configure");
  const settings = useMeetingSettings();
  const save = useSaveMeetingSettings();
  const remove = useRemoveMeetingSettings();
  const enabledId = useId();
  const fallbackId = useId();

  if (settings.isPending) {
    return <LoadingList count={2} avatar={false} trailing />;
  }
  if (settings.isError) {
    return <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />;
  }
  const view = settings.data;
  if (!view) {
    return <SettingNote icon="info">{t("settings.meetings.readOnly")}</SettingNote>;
  }

  const enabledLine = !view.livekitConfigured
    ? t("settings.meetings.enabledUnavailable")
    : view.enabled
      ? t("settings.meetings.enabledOn")
      : t("settings.meetings.enabledOff");

  const updateToggle = (patch: MeetingSettingsInput) => {
    if (!editable) return;
    save.mutate(patch, {
      onError: (err) => toast.show(errorText(t, err), "error"),
    });
  };

  return (
    <Card className="meeting-setup" aria-label={t("settings.section.meetings")}>
      <SettingRow title={t("settings.meetings.enabledTitle")} sub={enabledLine} htmlFor={enabledId}>
        <Switch
          id={enabledId}
          checked={view.enabled}
          disabled={!editable || !view.livekitConfigured || save.isPending}
          onCheckedChange={(enabled) => updateToggle({ enabled })}
        />
      </SettingRow>
      <SettingRow
        title={t("settings.meetings.fallbackTitle")}
        sub={t("settings.meetings.fallbackSub")}
        htmlFor={fallbackId}
      >
        <Switch
          id={fallbackId}
          checked={view.fallbackToLocal}
          disabled={!editable || save.isPending}
          onCheckedChange={(fallbackToLocal) => updateToggle({ fallbackToLocal })}
        />
      </SettingRow>
      <SettingNote icon={view.livekitConfigured ? "check" : "alert"} className="meeting-setup__note">
        {t(view.livekitConfigured ? "settings.meetings.livekitReady" : "settings.meetings.livekitMissing")}
      </SettingNote>
      {editable ? (
        <>
          <Section title={t("settings.meetings.stt.title")} className="meeting-setup__section" divider>
            <SttConfigForm view={view} save={save} remove={remove} />
          </Section>
          <Section title={t("settings.meetings.tts.title")} className="meeting-setup__section" divider>
            <TtsConfigForm view={view} save={save} remove={remove} />
          </Section>
        </>
      ) : (
        <SettingNote icon="info">{t("settings.meetings.readOnly")}</SettingNote>
      )}
    </Card>
  );
}

function SttConfigForm({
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
  const reuseId = useId();
  const [way, setWay] = useState<MeetingSttWay>(() => firstSttWay(view));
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

  const wayOptions: OptionListItem<MeetingSttWay>[] = [
    {
      value: "here",
      title: t("settings.meetings.stt.hereTitle"),
      description: t("settings.meetings.stt.hereDesc"),
    },
    {
      value: "server",
      title: t("settings.meetings.stt.serverTitle"),
      description: t("settings.meetings.stt.serverDesc"),
    },
    {
      value: "provider",
      title: t("settings.meetings.stt.providerTitle"),
      description: t("settings.meetings.stt.providerDesc"),
    },
  ];

  const modelOptions = useMemo(() => {
    const list = modelsQuery.data?.models ?? [];
    const items: SelectOption<string>[] = [
      { value: AUTO, label: t("settings.meetings.modelAuto") },
      ...list.map((m) => ({
        value: m.id,
        label: m.label ?? m.id,
        ...(m.label && m.label !== m.id ? { description: m.id } : {}),
      })),
    ];
    if (model && model !== AUTO && !items.some((o) => o.value === model)) {
      items.push({ value: model, label: model });
    }
    return items;
  }, [modelsQuery.data, model, t]);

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
        setApiKey("");
        toast.show(t("settings.meetings.stt.saved"));
      },
      onError: (err) => setError(errorText(t, err)),
    });
  };

  const canSave =
    way === "here" ||
    (way === "server" && baseUrl.trim().length > 0) ||
    (way === "provider" && (reuseSpeechKey || apiKey.trim().length > 0 || Boolean(kept)));

  return (
    <div className="meeting-setup__stage">
      <OptionList
        value={way}
        onValueChange={setWay}
        options={wayOptions}
        aria-label={t("settings.meetings.stt.title")}
      />
      <Locked when={save.isPending || remove.isPending}>
        <div className="meeting-setup__stage">
          {way === "here" && (
            <>
              <SettingNote icon="info" className="meeting-setup__note">
                {t("settings.meetings.stt.hereNote")}
              </SettingNote>
              {modelOptions.length > 1 && (
                <Field label={t("settings.meetings.model")}>
                  <Select value={model} onValueChange={setModel} options={modelOptions} />
                </Field>
              )}
            </>
          )}
          {way === "server" && (
            <div className="meeting-setup__row">
              <Field label={t("settings.meetings.stt.serverAddress")} error={error ?? undefined}>
                <Input
                  value={baseUrl}
                  placeholder="http://speech:8000/v1"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => {
                    setBaseUrl(e.target.value);
                    setError(null);
                  }}
                />
              </Field>
              <Field label={t("settings.meetings.model")}>
                <Select value={model} onValueChange={setModel} options={modelOptions} />
              </Field>
            </div>
          )}
          {way === "provider" && (
            <>
              <div className="meeting-setup__pair">
                <Field label={t("settings.meetings.provider")} className="meeting-setup__which">
                  <Select<CloudSttProvider>
                    value={provider}
                    onValueChange={setProvider}
                    options={STT_PROVIDERS.map((p) => {
                      const saved = view.stt.keys.find((k) => k.provider === p.id);
                      const active = view.stt.active?.provider === p.id;
                      return {
                        value: p.id,
                        label: p.name,
                        leading: <ProviderLogo id={p.id} size="xs" />,
                        ...(active
                          ? { description: t("settings.meetings.inUse") }
                          : saved?.tail
                            ? { description: t("settings.meetings.savedKey", { tail: saved.tail }) }
                            : {}),
                      };
                    })}
                  />
                </Field>
                <div className="meeting-setup__field">
                  {!reuseSpeechKey && (
                    <Field label={t("settings.meetings.apiKey", { name: providerName })} error={error ?? undefined}>
                      <Input
                        type="password"
                        value={apiKey}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={t("settings.meetings.keyPlaceholder")}
                        onChange={(e) => {
                          setApiKey(e.target.value);
                          setError(null);
                        }}
                      />
                    </Field>
                  )}
                  <Field label={t("settings.meetings.model")}>
                    <Select value={model} onValueChange={setModel} options={modelOptions} />
                  </Field>
                </div>
              </div>
              {canReuse && (
                <div>
                  <label htmlFor={reuseId} className="meeting-setup__reuse">
                    <Checkbox id={reuseId} checked={reuseSpeechKey} onCheckedChange={setReuseSpeechKey} />
                    <span>{t("settings.meetings.stt.reuseSpeechKey", { provider: providerName })}</span>
                  </label>
                  {reuseSpeechKey && (
                    <SettingNote icon="info" className="meeting-setup__note">
                      {t("settings.meetings.stt.reuseHint")}
                    </SettingNote>
                  )}
                  {reuseSpeechKey && error && (
                    <SettingNote icon="alert" className="meeting-setup__note" live>
                      {error}
                    </SettingNote>
                  )}
                </div>
              )}
              {modelsQuery.data && (
                <SettingNote icon="info" quiet>
                  {t(modelsQuery.data.live ? "settings.meetings.catalogLive" : "settings.meetings.catalogFallback")}
                </SettingNote>
              )}
            </>
          )}
          {kept?.tail && way === "provider" && (
            <SettingNote icon="check" className="meeting-setup__note">
              {t("settings.meetings.savedKey", { tail: kept.tail })}
            </SettingNote>
          )}
          {kept?.baseUrl && way === "server" && (
            <SettingNote icon="check" className="meeting-setup__note">
              {t("settings.meetings.savedAddress", { address: kept.baseUrl })}
            </SettingNote>
          )}
          <div className="meeting-setup__actions">
            <Button variant="primary" disabled={!canSave} loading={save.isPending} onClick={submit}>
              {t("settings.meetings.stt.save")}
            </Button>
            {isActive && (
              <Chip tone="done" icon="check">
                {t("settings.meetings.inUse")}
              </Chip>
            )}
            {(kept || isActive) && (
              <Button
                variant="danger"
                loading={remove.isPending}
                onClick={() =>
                  remove.mutate(
                    { stage: "stt", provider: effectiveProvider },
                    {
                      onSuccess: () => toast.show(t("settings.meetings.removed")),
                      onError: (err) => toast.show(errorText(t, err), "error"),
                    },
                  )
                }
              >
                {t("settings.meetings.remove")}
              </Button>
            )}
          </div>
        </div>
      </Locked>
    </div>
  );
}

function TtsConfigForm({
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
  const reuseId = useId();
  const [way, setWay] = useState<MeetingTtsWay>(() => firstTtsWay(view));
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

  const wayOptions: OptionListItem<MeetingTtsWay>[] = [
    {
      value: "here",
      title: t("settings.meetings.tts.hereTitle"),
      description: t("settings.meetings.tts.hereDesc"),
    },
    {
      value: "server",
      title: t("settings.meetings.tts.serverTitle"),
      description: t("settings.meetings.tts.serverDesc"),
    },
    {
      value: "provider",
      title: t("settings.meetings.tts.providerTitle"),
      description: t("settings.meetings.tts.providerDesc"),
    },
  ];

  const nameOf = useMemo(() => languageNames(i18n.language), [i18n.language]);
  const languageOptions = useMemo(() => {
    const spoken = [modelsQuery.data?.models ?? [], modelsQuery.data?.voices ?? []]
      .flat()
      .flatMap((m) => ("languages" in m && m.languages) || ("language" in m && m.language) || []);
    return [
      { value: AUTO, label: t("settings.meetings.tts.languageAll") },
      ...[...new Set([...spoken, ...(language === AUTO ? [] : [language])])]
        .map((tag) => ({ value: tag, label: nameOf(tag) }))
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
    const items: SelectOption<string>[] = [
      { value: AUTO, label: t("settings.meetings.modelAuto") },
      ...list.map((m) => ({ value: m.id, label: m.label ?? m.id, description: about(m) })),
    ];
    if (model && model !== AUTO && !items.some((o) => o.value === model)) {
      items.push({ value: model, label: model });
    }
    return items;
  }, [modelsQuery.data, model, language, nameOf, t]);

  const voices = useMemo(() => {
    const all = voicesOf(modelsQuery.data, model);
    return all && voicesIn(all, language);
  }, [modelsQuery.data, model, language]);
  // A voice kept from another model, provider or language is none of these: the default takes its place.
  const shownVoice = !voices || voices.some((v) => v.id === voice) ? voice : AUTO;
  const voiceOptions = useMemo(() => {
    const items: SelectOption<string>[] = [
      { value: AUTO, label: t("settings.meetings.tts.voiceAuto") },
      ...(voices ?? []).map((v) => {
        const about = [v.language && nameOf(v.language), v.gender].filter(Boolean).join(" · ");
        return { value: v.id, label: v.label ?? v.id, ...(about ? { description: about } : {}) };
      }),
    ];
    if (shownVoice !== AUTO && !items.some((o) => o.value === shownVoice))
      items.push({ value: shownVoice, label: shownVoice });
    return items;
  }, [voices, shownVoice, nameOf, t]);

  const choices = (
    <>
      <div className="meeting-setup__row">
        <Field label={t("settings.meetings.tts.language")}>
          <SearchPick
            value={language}
            onValueChange={setLanguage}
            options={languageOptions}
            list={t("settings.meetings.tts.language")}
          />
        </Field>
        <Field label={t("settings.meetings.model")}>
          <SearchPick
            value={model}
            onValueChange={setModel}
            options={modelOptions}
            list={t("settings.meetings.model")}
          />
        </Field>
        <Field label={t("settings.meetings.tts.voice")}>
          <SearchPick
            value={shownVoice}
            onValueChange={setVoice}
            options={voiceOptions}
            list={t("settings.meetings.tts.voice")}
          />
        </Field>
      </div>
      {voices?.length === 0 && (
        <SettingNote icon="info" className="meeting-setup__note">
          {t("settings.meetings.tts.noVoices")}
        </SettingNote>
      )}
    </>
  );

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
        setApiKey("");
        toast.show(t("settings.meetings.tts.saved"));
      },
      onError: (err) => setError(errorText(t, err)),
    });
  };

  const canSave =
    way === "here" ||
    (way === "server" && baseUrl.trim().length > 0) ||
    (way === "provider" && ((canReuse && reuseSpeechKey) || apiKey.trim().length > 0 || Boolean(kept)));

  return (
    <div className="meeting-setup__stage">
      <SettingNote icon="info" className="meeting-setup__note">
        {t("settings.meetings.tts.requiredNote")}
      </SettingNote>
      <OptionList
        value={way}
        onValueChange={setWay}
        options={wayOptions}
        aria-label={t("settings.meetings.tts.title")}
      />
      <Locked when={save.isPending || remove.isPending}>
        <div className="meeting-setup__stage">
          {way === "here" && (
            <>
              <SettingNote icon="info" className="meeting-setup__note">
                {t("settings.meetings.tts.hereNote")}
              </SettingNote>
              {choices}
            </>
          )}
          {way === "server" && (
            <>
              <Field label={t("settings.meetings.tts.serverAddress")} error={error ?? undefined}>
                <Input
                  value={baseUrl}
                  placeholder="http://tts:8000/v1"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => {
                    setBaseUrl(e.target.value);
                    setError(null);
                  }}
                />
              </Field>
              {choices}
            </>
          )}
          {way === "provider" && (
            <>
              <div className="meeting-setup__pair">
                <Field label={t("settings.meetings.provider")} className="meeting-setup__which">
                  <Select<CloudTtsProvider>
                    value={provider}
                    onValueChange={setProvider}
                    options={TTS_PROVIDERS.map((p) => {
                      const saved = view.tts.keys.find((k) => k.provider === p.id);
                      const active = view.tts.active?.provider === p.id;
                      return {
                        value: p.id,
                        label: p.name,
                        leading: <ProviderLogo id={p.id} size="xs" />,
                        ...(active
                          ? { description: t("settings.meetings.inUse") }
                          : saved?.tail
                            ? { description: t("settings.meetings.savedKey", { tail: saved.tail }) }
                            : {}),
                      };
                    })}
                  />
                </Field>
                <div className="meeting-setup__field">
                  {!(canReuse && reuseSpeechKey) && (
                    <Field label={t("settings.meetings.apiKey", { name: providerName })} error={error ?? undefined}>
                      <Input
                        type="password"
                        value={apiKey}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={t("settings.meetings.keyPlaceholder")}
                        onChange={(e) => {
                          setApiKey(e.target.value);
                          setError(null);
                        }}
                      />
                    </Field>
                  )}
                  {choices}
                </div>
              </div>
              {canReuse && (
                <div>
                  <label htmlFor={reuseId} className="meeting-setup__reuse">
                    <Checkbox
                      id={reuseId}
                      checked={reuseSpeechKey}
                      onCheckedChange={(checked) => {
                        setReuseSpeechKey(checked);
                        setError(null);
                      }}
                    />
                    <span>{t("settings.meetings.stt.reuseSpeechKey", { provider: providerName })}</span>
                  </label>
                  {reuseSpeechKey && (
                    <SettingNote icon="info" className="meeting-setup__note">
                      {t("settings.meetings.stt.reuseHint")}
                    </SettingNote>
                  )}
                  {reuseSpeechKey && error && (
                    <SettingNote icon="alert" className="meeting-setup__note" live>
                      {error}
                    </SettingNote>
                  )}
                </div>
              )}
              {modelsQuery.data && (
                <SettingNote icon="info" quiet>
                  {t(modelsQuery.data.live ? "settings.meetings.catalogLive" : "settings.meetings.catalogFallback")}
                </SettingNote>
              )}
            </>
          )}
          {kept?.tail && way === "provider" && (
            <SettingNote icon="check" className="meeting-setup__note">
              {t("settings.meetings.savedKey", { tail: kept.tail })}
            </SettingNote>
          )}
          {kept?.baseUrl && way === "server" && (
            <SettingNote icon="check" className="meeting-setup__note">
              {t("settings.meetings.savedAddress", { address: kept.baseUrl })}
            </SettingNote>
          )}
          <div className="meeting-setup__actions">
            <Button variant="primary" disabled={!canSave} loading={save.isPending} onClick={submit}>
              {t("settings.meetings.tts.save")}
            </Button>
            {isActive && (
              <Chip tone="done" icon="check">
                {t("settings.meetings.inUse")}
              </Chip>
            )}
            {(kept || isActive) && (
              <Button
                variant="danger"
                loading={remove.isPending}
                onClick={() =>
                  remove.mutate(
                    { stage: "tts", provider: effectiveProvider },
                    {
                      onSuccess: () => toast.show(t("settings.meetings.removed")),
                      onError: (err) => toast.show(errorText(t, err), "error"),
                    },
                  )
                }
              >
                {t("settings.meetings.remove")}
              </Button>
            )}
          </div>
        </div>
      </Locked>
    </div>
  );
}
