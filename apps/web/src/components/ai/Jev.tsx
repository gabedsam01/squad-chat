import type { AiRouting, JevKey } from "@agenteschat/client";
import {
  instanceQuery,
  useAiStatus,
  useApi,
  useCheckJevKey,
  useDecisionModel,
  useJevKey,
  useModelLabel,
  useRemoveJevKey,
  useSaveJevKey,
} from "@agenteschat/client";
import { errorCode, errorText } from "@agenteschat/client/lib/errors";
import { formatDecimal, formatUsd } from "@agenteschat/client/lib/format";
import { can } from "@agenteschat/client/lib/permissions";
import { routingLineOf } from "@agenteschat/client/lib/routing";
import {
  Button,
  Card,
  CardHeader,
  type ChipTone,
  codeAndBold,
  Dialog,
  DialogFooter,
  Icon,
  type IconName,
  Input,
  Locked,
  MenuItem,
  MoreMenu,
  SettingNote,
} from "@agenteschat/ui";
import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { Fragment, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { HelpLink } from "@/components/HelpLink";
import { useOrg } from "@/components/org-context";
import { OpenPage, Step, StepTitle } from "./AddAccountFlow";
import { DecisionModelSection } from "./DecisionModel";

/*
 * Who picks the agents for a message nobody mentioned (ADR 0074), and Jev on a self-hosted server (ADR 0073):
 * Settings › AI accounts says who picks now, and the installation's owner sets up Jev's key under it, paid at
 * TypeSafe. The setup asks for the same key once, with the same steps.
 */

/** TypeSafe's console: where an account is made and credit is added, and where its keys are made. */
const TYPESAFE_CONSOLE = "https://console.typesafe.ai";
const TYPESAFE_KEYS = `${TYPESAFE_CONSOLE}/keys`;
/** What Jev costs (US$): per million tokens it reads, and about one pick of who answers. */
const JEV_PRICE = 0.042;
const JEV_CALL = 0.0001;
/** Save is on from this length: TypeSafe publishes no format for its keys, and the server checks each with it. */
export const JEV_KEY_MIN = 8;

/**
 * Why Jev helps: three reasons, each a quiet icon, the reason in bold and a few words. Where the server's router is off
 * (`routing` "off"), nothing picks who answers, so that reason is left out.
 */
export function JevWhy({ routing }: { routing?: AiRouting["by"] }) {
  const { t } = useTranslation();
  const reasons: [IconName, "route" | "memory" | "screen"][] = [
    ["agent", "route"],
    ["bulb", "memory"],
    ["eye", "screen"],
  ];
  return (
    <ul className="jev-why">
      {reasons
        .filter(([, why]) => why !== "route" || routing !== "off")
        .map(([icon, why]) => (
          <li key={why} className="ac-iconline">
            <Icon name={icon} size={16} />
            <span>
              <b>{t(`jev.why.${why}`)}</b> <span className="muted">{t(`jev.why.${why}Text`)}</span>
            </span>
          </li>
        ))}
    </ul>
  );
}

/**
 * The steps to Jev's key: a TypeSafe account with credit, a key, and the key pasted here. `replace` leaves the first
 * out (an account exists). `onSave` and `onCancel` give the field its own buttons (Settings); the setup's big button saves instead.
 */
export function JevSteps({
  replace,
  value,
  onChange,
  error,
  saved,
  onSave,
  saving,
  onCancel,
  focus,
}: {
  replace?: boolean;
  value: string;
  onChange: (value: string) => void;
  /** Under the field, in place of where the key is kept: why it wasn't saved. */
  error?: string | null;
  /** Saved, with a line to say so (a key whose account has no credit yet). */
  saved?: string | null;
  onSave?: () => void;
  saving?: boolean;
  onCancel?: () => void;
  /** Whether the field takes the focus when it appears; by default where it has its own Cancel (Settings). */
  focus?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const field = `${id}-key`;
  const below = `${id}-below`;
  const key = value.trim();
  // The way on is the first button until a key is typed.
  const first = key === "";
  const n = replace ? 0 : 1;
  const price = {
    price: formatDecimal(i18n.language, JEV_PRICE),
    call: formatDecimal(i18n.language, JEV_CALL),
  };
  return (
    <div className="agp-addacct jev-steps">
      {!replace && (
        <Step
          n={1}
          side={
            <OpenPage href={TYPESAFE_CONSOLE} primary={first}>
              {t("jev.steps.openSite")}
            </OpenPage>
          }
        >
          <StepTitle title={t("jev.steps.account")} hint={t("jev.steps.accountHint", price)} />
        </Step>
      )}
      <Step
        n={n + 1}
        side={
          <OpenPage href={TYPESAFE_KEYS} primary={replace && first}>
            {t("jev.steps.openKeys")}
          </OpenPage>
        }
      >
        <StepTitle title={t("jev.steps.key")} />
      </Step>
      <Step n={n + 2}>
        <StepTitle title={t("jev.steps.paste")} htmlFor={field} />
        <span className="agp-addacct__paste">
          <Locked when={Boolean(saving)}>
            <Input
              id={field}
              type="password"
              value={value}
              autoComplete="off"
              spellCheck={false}
              placeholder={t("jev.steps.placeholder")}
              // Settings opens the steps in place of the button pressed: the field takes the focus.
              autoFocus={focus ?? Boolean(onCancel)}
              invalid={Boolean(error)}
              aria-describedby={error ? below : undefined}
              onChange={(e) => onChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || !onSave) return;
                e.preventDefault();
                if (key.length >= JEV_KEY_MIN && !saving) onSave();
              }}
            />
          </Locked>
          {onCancel && <Button onClick={onCancel}>{t("common.cancel")}</Button>}
          {onSave && (
            <Button variant="primary" disabled={key.length < JEV_KEY_MIN} loading={saving} onClick={onSave}>
              {t("settings.saveKey")}
            </Button>
          )}
        </span>
        {error && (
          <p id={below} className="jev-steps__below ac-field__error">
            {error}
          </p>
        )}
        {saved && (
          <SettingNote icon="check" live>
            {saved}
          </SettingNote>
        )}
      </Step>
    </div>
  );
}

/**
 * Settings › AI accounts, after Provider keys: Jev's key, for the installation's owner on a self-hosted server (the
 * API answers null to everyone else).
 */
export function WhoPicksSection() {
  const { t } = useTranslation();
  const { org } = useOrg();
  const admin = can(org, "manage_credentials");
  const jev = useJevKey();
  const decision = useDecisionModel();
  // The server's owner gets Jev's card where they aren't an admin too, and its reasons follow who picks.
  const status = useAiStatus(org.id, admin || Boolean(jev.data));
  const modelLabel = useModelLabel();
  // The note asks for a provider key: never on agentes.chat Cloud, where a workspace is not asked for one.
  const cloud = useQuery(instanceQuery(useApi())).data?.cloud;
  const line = admin ? routingLineOf(status.data, modelLabel) : null;
  if (!line && !jev.data && !decision.data) return null;
  // The owner's list of who decides (Jev included, ADR 9001): one card, one row per provider.
  if (jev.data || decision.data)
    return (
      <DecisionModelSection
        line={line ? { key: line.key, params: line.params } : null}
        reflectionOff={Boolean(line) && status.data?.reflection === false}
      />
    );
  // Everyone else, where the router is on: who decides now, and nothing to choose.
  if (!line) return null;
  return (
    <Card aria-labelledby="sec-routing" className="who-card">
      <CardHeader
        id="sec-routing"
        icon="agent"
        title={t("routing.title")}
        action={<HelpLink slug="who-answers">{t("routing.how")}</HelpLink>}
      />
      <p className="who-line">{String(t(line.key as never, line.params as never))}</p>
      {status.data?.reflection === false && cloud === false && <p className="who-line">{t("routing.reflectionOff")}</p>}
    </Card>
  );
}

export const CHIP: Record<
  JevKey["state"],
  { icon?: IconName; tone?: ChipTone; word: "off" | "on" | "invalid" | "no_credit" }
> = {
  off: { word: "off" },
  ok: { icon: "check", tone: "done", word: "on" },
  invalid: { icon: "alert", tone: "waiting", word: "invalid" },
  no_credit: { icon: "alert", tone: "waiting", word: "no_credit" },
};

/**
 * Jev's key: why it helps and the steps while there's none; the key's last 4, this month's use and its state once set.
 */
export function JevSettings({
  foot = true,
}: {
  /** The link to Jev's help: the card that holds these rows has its own. */
  foot?: boolean;
}) {
  const { t, i18n } = useTranslation();
  // Read here rather than handed down: a save or a removal shows its key at once, so focus lands on what stays.
  const view = useJevKey().data;
  const save = useSaveJevKey();
  const check = useCheckJevKey();
  const remove = useRemoveJevKey();
  const [steps, setSteps] = useState<null | "set" | "replace">(null);
  // What opened last takes the focus (its field, or Turn on Jev); moving between the rows with the arrows keeps it there.
  const [focusIn, setFocusIn] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // The steps open in place of the button pressed and close into the card as it is now: focus goes back to its way in
  // ("Configurar o Jev", "Trocar a chave", the key's ⋯), or to the card, never to the page.
  const opener = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    (opener.current ?? box.current?.querySelector<HTMLElement>(".jev__more") ?? box.current)?.focus();
  });
  const hash = useRouterState({ select: (s) => s.location.hash });
  // `?open=jev` (the desktop app's row) lands here: brought into view and focused.
  useEffect(() => {
    if (hash !== "jev") return;
    box.current?.scrollIntoView?.({ block: "start" });
    box.current?.focus({ preventScroll: true });
  }, [hash]);
  if (!view) return null;
  const env = view.source === "env";
  const open = (kind: "set" | "replace") => {
    setError(null);
    setFocusIn(true);
    setSteps(kind);
  };
  const close = () => {
    setSteps(null);
    setDraft("");
    setError(null);
    refocus.current = true;
  };
  const submit = () =>
    save.mutate(draft.trim(), {
      onSuccess: close,
      onError: (e) =>
        setError(
          errorCode(e) === "jev_key_invalid" && draft.trim().startsWith("sk-or-")
            ? t("jev.steps.openRouterKey")
            : errorText(t, e),
        ),
    });
  const stepsOf = (replace: boolean) => (
    <JevSteps
      replace={replace}
      value={draft}
      onChange={(v) => {
        setDraft(v);
        setError(null);
      }}
      error={error}
      onSave={submit}
      saving={save.isPending}
      onCancel={close}
      focus={focusIn}
    />
  );
  const site =
    view.state === "invalid" ? (
      <OpenPage href={TYPESAFE_KEYS}>{t("jev.steps.openKeys")}</OpenPage>
    ) : view.state === "no_credit" ? (
      <OpenPage href={TYPESAFE_CONSOLE}>{t("jev.steps.openSite")}</OpenPage>
    ) : null;
  const keyName = t("jev.keyName");
  const replace = () => open("replace");
  // The menu holds the focus until it is gone, so what it opened takes it then.
  const intoSteps = () => {
    if (document.activeElement !== document.body) return;
    const find = (what: string) => box.current?.querySelector<HTMLElement>(what);
    (find(".jev-steps input") ?? find(".jev-ready .ac-btn--primary"))?.focus();
  };
  // What the owner can do: only the console where the key comes from `.env`. The way out of a key that doesn't work
  // stands in view (a refused one's: Replace, whose steps open the keys page), the rest is in the ⋯.
  const actions: ReactNode = env ? (
    site
  ) : (
    <>
      {view.state === "no_credit" && (
        <>
          <Button
            size="sm"
            variant="ghost"
            loading={check.isPending}
            disabled={check.isPending}
            onClick={() => check.mutate()}
          >
            {t("jev.checkAgain")}
          </Button>
          {site}
        </>
      )}
      {view.state === "invalid" && (
        <Button ref={opener} size="sm" onClick={replace}>
          {t("settings.rotate")}
        </Button>
      )}
      <MoreMenu label={t("settings.keyMore", { label: keyName })} className="jev__more" onClosed={intoSteps}>
        {view.state !== "invalid" && (
          <MenuItem icon="key" onSelect={replace}>
            {t("settings.rotate")}
          </MenuItem>
        )}
        <MenuItem icon="trash" danger onSelect={() => setRemoving(true)}>
          {t("aiAccounts.page.disconnect")}
        </MenuItem>
      </MoreMenu>
    </>
  );
  const note = env
    ? view.state === "invalid"
      ? t("jev.line.envInvalid")
      : t("jev.line.env")
    : view.state === "no_credit"
      ? t("jev.line.no_credit")
      : null;
  const facts = [
    view.hint && t("settings.keyEndsIn", { hint: view.hint }),
    view.month.decisions > 0 &&
      t("jev.month", { count: view.month.decisions, cost: formatUsd(i18n.language, view.month.costUsd) }),
  ].filter(Boolean);

  return (
    <section id="jev" ref={box} tabIndex={-1} className="jev" aria-label={t("jev.title")}>
      {view.source === null ? (
        <div className="ac-list__row jev__body">
          {steps ? (
            stepsOf(false)
          ) : (
            <Button ref={opener} size="sm" variant="primary" onClick={() => open("set")}>
              {t("jev.setUp")}
            </Button>
          )}
        </div>
      ) : (
        <>
          <div className="ac-list__row jev__key">
            <span className="list-col">
              <span className="ai-accounts__name">{t("jev.keyName")}</span>
              <span className="small muted">
                {facts.map((fact, i) => (
                  <Fragment key={String(fact)}>
                    {i > 0 && " · "}
                    <span className="jev__fact">{fact}</span>
                  </Fragment>
                ))}
              </span>
              {note && <SettingNote icon={view.state === "ok" ? "info" : "alert"}>{codeAndBold(note)}</SettingNote>}
            </span>
            {actions && <span className="ac-acts ac-captail">{actions}</span>}
          </div>
          {steps === "replace" && <div className="ac-list__row jev__body">{stepsOf(true)}</div>}
        </>
      )}
      {foot && (
        <p className="jev__foot">
          <HelpLink slug="jev">{t("jev.how")}</HelpLink>
        </p>
      )}
      <Dialog
        open={removing}
        onOpenChange={setRemoving}
        title={t("jev.remove.title")}
        description={t("jev.remove.text")}
        closeLabel={t("common.close")}
        size="sm"
      >
        <DialogFooter>
          <Button onClick={() => setRemoving(false)}>{t("common.cancel")}</Button>
          <Button
            variant="danger"
            disabled={remove.isPending}
            loading={remove.isPending}
            onClick={() =>
              remove.mutate(undefined, {
                onSuccess: () => {
                  setRemoving(false);
                  close();
                },
              })
            }
          >
            {t("aiAccounts.page.disconnect")}
          </Button>
        </DialogFooter>
      </Dialog>
    </section>
  );
}
