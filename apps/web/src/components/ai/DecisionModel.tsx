import type { Credential, DecisionHost, DecisionModel, DecisionProvider } from "@agenteschat/client";
import {
  useCancelDecisionInstall,
  useCheckDecisionModel,
  useCredentials,
  useDecisionHost,
  useDecisionModel,
  useDecisionModels,
  useJevKey,
  useRemoveDecisionModel,
  useSaveDecisionModel,
} from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { formatDecimal } from "@agenteschat/client/lib/format";
import { can } from "@agenteschat/client/lib/permissions";
import {
  Button,
  Card,
  CardHeader,
  Chip,
  type ChipTone,
  Dialog,
  DialogBody,
  DialogFooter,
  Icon,
  type IconName,
  Input,
  List,
  OptionList,
  ProviderLogo,
  SearchSelect,
  SettingNote,
  Switch,
} from "@agenteschat/ui";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { HelpLink } from "@/components/HelpLink";
import { useOrg } from "@/components/org-context";
import { CHIP, JevSettings } from "./Jev";

/**
 * Settings › AI and usage: who decides, as one list (ADR 9001). Jev is the default and keeps its key; the other three
 * replace it, and each row is the same row — a name, what it is, its state, and, once chosen, its settings under it.
 * Choosing another while one is on asks first, since the new one may take a while. Each provider's key is kept on the
 * server: turning a provider on again takes no new key (ADR 9001 addendum).
 */

/** Every provider a person can choose from, in the order the list shows them. */
type Chosen = "jev" | DecisionProvider;

const CLOUD: Record<"openai" | "gemini", string> = { openai: "gpt-6-luna", gemini: "gemini-decision-1" };
/** OpenRouter's own decision model, while nothing else was picked from its list. */
const OPENROUTER_DEFAULT = "~typesafe/jev-latest";

const ACTIVE = ["queued", "checking", "deleting", "downloading", "configuring"];

/** Each state of the installed model, as its chip. */
const STATE: Record<DecisionModel["state"], { icon?: IconName; tone?: ChipTone }> = {
  off: {},
  ok: { icon: "check", tone: "done" },
  invalid: { icon: "alert", tone: "waiting" },
  no_credit: { icon: "alert", tone: "waiting" },
  unreachable: { icon: "alert", tone: "waiting" },
};

export function DecisionModelSection({
  line,
  reflectionOff,
}: {
  /** The line that says who decides now ("O Jev escolhe…"), from the workspace's status. */
  line: { key: string; params?: Record<string, unknown> } | null;
  reflectionOff: boolean;
}) {
  const view = useDecisionModel();
  const host = useDecisionHost(true);
  // A server that has never turned it on answers the off shape; Jev's rows show either way.
  const model: DecisionModel = view.data ?? {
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
  return <DecisionModelCard line={line} reflectionOff={reflectionOff} model={model} host={host.data} />;
}

function DecisionModelCard({
  model,
  host,
  line,
  reflectionOff,
}: {
  model: DecisionModel;
  host?: DecisionHost;
  line: { key: string; params?: Record<string, unknown> } | null;
  reflectionOff: boolean;
}) {
  const { t, i18n } = useTranslation();
  const jev = useJevKey();
  const save = useSaveDecisionModel();
  const check = useCheckDecisionModel();
  const remove = useRemoveDecisionModel();
  const cancel = useCancelDecisionInstall();
  const keyId = useId();
  const { org } = useOrg();
  const [draft, setDraft] = useState<DecisionProvider | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [modelId, setModelId] = useState<string | null>(null);
  // With the workspace's OpenRouter key on offer: another one pasted instead.
  const [paste, setPaste] = useState(false);
  const [confirm, setConfirm] = useState<DecisionProvider | null>(null);
  const [removing, setRemoving] = useState(false);
  const installing = Boolean(model.install && ACTIVE.includes(model.install.state));
  const installState = model.install?.state ?? "idle";
  const error = save.error ?? check.error ?? remove.error ?? cancel.error;
  // The row in use: Jev while the switch is off, else the model that was chosen.
  const chosen: Chosen = model.enabled && model.provider ? model.provider : "jev";
  // The server writes `enabled: false` while it installs a model and keeps it so if that fails: that provider keeps its
  // row (settings, error, retry) instead of the list snapping back to Jev.
  const failed = model.install?.state === "failed";
  const stuck: DecisionProvider | null = model.provider && (installing || failed) ? model.provider : null;
  // What the person picked that isn't in use yet (its settings show, and its button turns it on).
  const picked: Chosen = draft ?? stuck ?? chosen;
  const shown = picked === "jev" ? chosen === "jev" : picked === chosen;
  const cloud = picked !== "jev" && picked !== "local";
  const admin = can(org, "manage_credentials");
  const credentials = useCredentials(org.id, admin);
  const workspaceKey: Credential | undefined = admin
    ? credentials.data?.find((c) => c.provider === "openrouter" && !c.revokedAt && !c.endpoint)
    : undefined;
  const offered = picked === "openrouter" && !paste ? workspaceKey : undefined;
  const models = useDecisionModels(picked === "openrouter" ? "openrouter" : null);
  const orModel = modelId ?? (model.provider === "openrouter" && model.model ? model.model : OPENROUTER_DEFAULT);
  const dirtyActive =
    shown &&
    picked !== "jev" &&
    ((picked === "openrouter" && Boolean(model.model) && orModel !== model.model) || (cloud && apiKey.trim() !== ""));
  /** A provider's kept key, by its last 4 characters, or undefined when it has none. */
  const keptHint = (provider: Chosen) => model.saved.find((s) => s.provider === provider)?.hint ?? undefined;
  const kept = (provider: Chosen) => model.saved.some((s) => s.provider === provider);
  /** A cloud model needs a key: the one pasted, the one kept, or (OpenRouter) the workspace's on offer. */
  const hasKey = (provider: Chosen) =>
    !cloud || apiKey.trim().length > 0 || kept(provider) || (provider === "openrouter" && Boolean(offered));

  const subtitle = chosen === "jev" ? t("decision.offHint") : t("decision.onHint", { model: model.model ?? "" });

  const pick = (next: Chosen) => {
    setDraft(null);
    // A key typed for one provider never goes to another.
    if (next !== picked) {
      setApiKey("");
      setPaste(false);
    }
    if (next === chosen && !(stuck && next === "jev")) return;
    // Jev: stop using the model. Its key's card is untouched.
    if (next === "jev" && (stuck || chosen !== "jev")) {
      save.mutate({ enabled: false });
      return;
    }
    // Narrows `next` to a model; Jev alone never gets here.
    if (next === "jev") return;
    // Another model while one is on: the current one is removed, so ask first.
    if (model.enabled) {
      setConfirm(next);
      return;
    }
    setDraft(next);
  };

  const activate = (provider: DecisionProvider) => {
    const workspace = provider === "openrouter" && !paste ? workspaceKey : undefined;
    const typed = apiKey.trim();
    save.mutate(
      {
        enabled: true,
        provider,
        model: provider === "local" ? "laya" : provider === "openrouter" ? orModel : CLOUD[provider],
        ...(provider === "local"
          ? {}
          : typed
            ? { apiKey: typed }
            : workspace
              ? { orgId: org.id, credentialId: workspace.id }
              : {}),
      },
      {
        // The draft stays until the server answers: a provider being installed then holds the row (`stuck`).
        onSuccess: () => {
          setDraft(null);
          setApiKey("");
          setPaste(false);
          setConfirm(null);
        },
      },
    );
  };

  const row = (id: Chosen, extra: { title: string; description: string; logo?: string; icon?: IconName }) => {
    const chip =
      id === chosen
        ? id === "jev"
          ? {
              icon: CHIP[jev.data?.state ?? "off"].icon,
              tone: CHIP[jev.data?.state ?? "off"].tone,
              label: t(`jev.state.${CHIP[jev.data?.state ?? "off"].word}`),
            }
          : {
              icon: STATE[model.state].icon,
              tone: STATE[model.state].tone,
              label: t(`decision.state.${model.state}`),
            }
        : null;
    return {
      value: id,
      leading: extra.logo ? (
        <ProviderLogo id={extra.logo} size="sm" />
      ) : (
        <Icon name={extra.icon ?? "agent"} size={20} />
      ),
      // The one in use says so. Rendered inside title because OptionList wraps `tag` in an info Chip.
      title: chip ? (
        <>
          {extra.title}
          <Chip icon={chip.icon} tone={chip.tone} className="ac-optrow__chip">
            {chip.label}
          </Chip>
        </>
      ) : (
        extra.title
      ),
      description: extra.description,
    };
  };

  const settings = () => {
    if (picked === "jev") return <JevSettings />;
    const provider = picked as DecisionProvider;
    return (
      <>
        {provider === "local" ? (
          host ? (
            <>
              <SettingNote icon="info">
                {t("decision.host", {
                  cpus: formatDecimal(i18n.language, host.cpus),
                  memory: formatDecimal(i18n.language, host.memoryGb),
                  disk: formatDecimal(i18n.language, host.diskFreeGb),
                })}
              </SettingNote>
              {host.recommended && (
                <SettingNote icon="check" live>
                  {t("decision.recommended", { model: host.recommended.label })}
                </SettingNote>
              )}
              <SettingNote icon="info" quiet>
                {t("decision.localHint")}
              </SettingNote>
              <SettingNote icon="info" quiet>
                {t("decision.note")}
              </SettingNote>
            </>
          ) : (
            <SettingNote icon="info">{t("decision.hostLoading")}</SettingNote>
          )
        ) : (
          <>
            {provider === "openrouter" && (
              <>
                <div className="ac-field">
                  <span>{t("decision.openrouter.model")}</span>
                  <SearchSelect
                    value={orModel}
                    onValueChange={setModelId}
                    options={(models.data?.models ?? []).map((m) => ({ value: m.id, label: m.label }))}
                    placeholder={models.isLoading ? t("common.loading") : orModel}
                    aria-label={t("decision.openrouter.model")}
                    labels={{
                      search: t("decision.openrouter.search"),
                      searchPlaceholder: t("decision.openrouter.search"),
                      empty: t("decision.openrouter.empty"),
                      list: t("decision.openrouter.model"),
                    }}
                  />
                </div>
                {models.data?.error && (
                  <SettingNote icon="info" quiet>
                    {t("decision.openrouter.listError", { error: models.data.error })}
                  </SettingNote>
                )}
              </>
            )}
            {offered ? (
              <SettingNote
                icon="check"
                action={
                  <Button size="sm" variant="ghost" onClick={() => setPaste(true)}>
                    {t("decision.openrouter.useOther")}
                  </Button>
                }
              >
                {t("decision.openrouter.connected", { hint: offered.keyHint })}
              </SettingNote>
            ) : (
              <>
                <label className="ac-field" htmlFor={keyId}>
                  <span>{t("decision.key")}</span>
                  <Input
                    id={keyId}
                    type="password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={
                      kept(provider)
                        ? t("decision.keyKept", { hint: keptHint(provider) ?? "" })
                        : provider === "openai"
                          ? "sk-…"
                          : provider === "openrouter"
                            ? "sk-or-v1-…"
                            : "AQ.…"
                    }
                    autoComplete="off"
                    invalid={Boolean(error)}
                  />
                </label>
                <p className="jev-steps__below ac-field__example">{t("decision.keyHint")}</p>
              </>
            )}
          </>
        )}
        {failed && model.provider === provider && (
          <SettingNote icon="alert">{t("decision.failed", { error: model.install?.error ?? "" })}</SettingNote>
        )}
        {(!shown || dirtyActive) && (
          <span className="ac-acts">
            <Button
              variant="primary"
              onClick={() => activate(provider)}
              disabled={save.isPending || installing || !hasKey(provider)}
              loading={save.isPending}
            >
              {provider === "local" ? t("decision.activateLocal") : t("decision.activate")}
            </Button>
            {draft && (
              <Button variant="ghost" onClick={() => setDraft(null)}>
                {t("common.cancel")}
              </Button>
            )}
          </span>
        )}
        {shown && (
          <span className="ac-acts">
            <Button size="sm" variant="ghost" onClick={() => check.mutate(undefined)} disabled={check.isPending}>
              {t("decision.check")}
            </Button>
            <Button size="sm" variant="ghost" className="ac-btn--danger" onClick={() => setRemoving(true)}>
              {t("decision.remove")}
            </Button>
          </span>
        )}
      </>
    );
  };

  return (
    <>
      <Card aria-labelledby="sec-decision" className="decision-model">
        <CardHeader
          id="sec-decision"
          icon="agent"
          title={t("routing.title")}
          subtitle={line ? String(t(line.key as never, line.params as never)) : subtitle}
          action={
            <Switch
              checked={chosen !== "jev"}
              onCheckedChange={(on) => {
                if (!on) {
                  pick("jev");
                  return;
                }
                setDraft(model.provider ?? "openrouter");
              }}
              disabled={installing || save.isPending}
              aria-label={t("decision.title")}
            />
          }
        />
        <div className="jev">
          {reflectionOff && <p className="who-line">{t("routing.reflectionOff")}</p>}
          <OptionList
            attached
            className="decision-providers"
            aria-label={t("decision.providersLabel")}
            value={picked}
            onValueChange={(v) => pick(v as Chosen)}
            options={[
              row("jev", {
                title: t("jev.title"),
                description: t("jev.lead"),
                logo: "typesafe",
              }),
              row("openrouter", {
                title: t("decision.providers.openrouter"),
                description: t("decision.providers.openrouterText"),
                logo: "openrouter",
              }),
              row("openai", {
                title: t("decision.providers.openai"),
                description: t("decision.providers.openaiText"),
                logo: "openai",
              }),
              row("gemini", {
                title: t("decision.providers.gemini"),
                description: t("decision.providers.geminiText"),
                logo: "gemini",
              }),
              row("local", {
                title: t("decision.providers.local"),
                description: t("decision.providers.localText"),
                icon: "agent",
              }),
            ].map((option) => ({ ...option, children: picked === option.value ? settings() : undefined }))}
          />
          {(installing || error) && (
            <List>
              {installing && (
                <div className="ac-list__row jev__body">
                  <SettingNote icon="info" live>
                    {t(`decision.install.${installState}`)}
                  </SettingNote>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => cancel.mutate(undefined)}
                    disabled={cancel.isPending}
                  >
                    {t("decision.cancel")}
                  </Button>
                </div>
              )}

              {error && (
                <div className="ac-list__row jev__body">
                  <SettingNote icon="alert">{errorText(t, error)}</SettingNote>
                </div>
              )}
            </List>
          )}
          <p className="jev__foot">
            <HelpLink slug="who-answers">{t("routing.how")}</HelpLink>
          </p>
        </div>
      </Card>

      <Dialog
        open={confirm !== null}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={t("decision.switchAsk")}
        closeLabel={t("common.close")}
      >
        <DialogBody>
          <p>{t("decision.switchCurrent")}</p>
          <p>{t("decision.switchSlow")}</p>
        </DialogBody>
        <DialogFooter>
          <Button onClick={() => setConfirm(null)}>{t("common.cancel")}</Button>
          <Button
            variant="primary"
            disabled={save.isPending}
            loading={save.isPending}
            onClick={() => {
              const next = confirm;
              setConfirm(null);
              // The chosen model's key is pasted now, on its own settings.
              if (!next) return;
              setDraft(next);
              // A cloud model needs its key: the one kept, else one pasted on the row that just opened.
              if (next !== "local" && apiKey.trim() === "" && !kept(next) && !(next === "openrouter" && workspaceKey))
                return;
              activate(next);
            }}
          >
            {t("decision.switchConfirm")}
          </Button>
        </DialogFooter>
      </Dialog>

      <Dialog
        open={removing}
        onOpenChange={setRemoving}
        title={t("decision.removeAsk")}
        description={t("decision.removeText")}
        closeLabel={t("common.close")}
      >
        <DialogFooter>
          <Button onClick={() => setRemoving(false)}>{t("common.cancel")}</Button>
          <Button
            variant="danger"
            disabled={remove.isPending}
            loading={remove.isPending}
            onClick={() => remove.mutate(undefined, { onSuccess: () => setRemoving(false) })}
          >
            {t("decision.removeYes")}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}
