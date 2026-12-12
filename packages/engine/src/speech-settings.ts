import {
  autoSpeechModel,
  createSpeechEngine,
  type KeyWrapper,
  SPEECH_MODELS,
  SPEECH_PROVIDERS,
  type SpeechCredentials,
  type SpeechEngine,
  SpeechError,
  type SpeechFetch,
  type SpeechModel,
  type SpeechModelCatalog,
  type SpeechProviderId,
  silentWav,
} from "@agenteschat/adapters";
import { and, type Database, eq, schema } from "@agenteschat/db";
import { openSecret, sealSecret } from "./crypto";
import { ValidationError } from "./errors";
import { pinnedOwner } from "./organizations";
import { placeName } from "./places";
import type { LocalSpeech } from "./speech-local";

const { instanceSecrets, organizationMembers, users } = schema;

/**
 * Which engines turn voice into text on this server (ADR 0100). The environment sets them on squadchat's servers
 * and may on any other; there, the installation's owner can also pick a provider and paste its key in Settings, kept
 * like the Jev key (ADR 0073): sealed, tried before it is kept, never returned. Read again behind a call once a minute
 * old, so a second replica sees a change, as the GIF key does.
 *
 * Each provider's key stays once saved, and one of them is in use (ADR 0100 addendum of 2026-12-06): picking another
 * provider keeps the others to come back to, and only the one in use ever gets the audio. Each key has its model, or
 * none for "Automático", which follows the provider's own list (`speech-models.ts`), read again every hour.
 */
/** A key kept for a provider, whether or not it is the one in use. */
export interface SpeechSavedKey {
  provider: SpeechProviderId;
  /** The key's last 4 characters, or the server's address. */
  hint: string;
  /** The model chosen; null: "Automático". */
  model: string | null;
}

export interface SpeechKeyView {
  /** The provider in use; null: none, though keys may be kept (`keys`). */
  provider: SpeechProviderId | null;
  /** The key's last 4 characters, or the server's address. The key itself never leaves the server. */
  hint: string | null;
  /** `invalid`: a saved key that doesn't open on this server (another `AGENTES_SECRET`). */
  state: "off" | "ok" | "invalid";
  /** Engines set in this server's environment; they stay behind the saved one. */
  envProviders: SpeechProviderId[];
  /** Every provider with a key kept here. */
  keys: SpeechSavedKey[];
}

/** What the "Modelo" select offers for a provider. */
export interface SpeechModelsView {
  provider: SpeechProviderId;
  models: SpeechModel[];
  /** Read from the provider's own list just now (else our table). */
  live: boolean;
  /** What "Automático" runs now; null where the provider picks itself (AssemblyAI) or the model is typed (`local`). */
  auto: string | null;
  /** The model chosen; null: "Automático". */
  chosen: string | null;
  /** The chosen model left the provider's list: "Automático" runs meanwhile. */
  gone: boolean;
}

/**
 * Whether voice becomes text on this server: `ready` (an engine answers), `installing` (one is on its way here),
 * `failed` (the one set up here stopped and needs its owner) or `none`. Recording works in every state; without
 * `ready` a note goes as audio people play.
 */
export const SPEECH_STATES = ["ready", "installing", "none", "failed"] as const;
export type SpeechState = (typeof SPEECH_STATES)[number];

export interface SpeechSettings {
  ready(): Promise<void>;
  /** The engines to try, in order. */
  chain(): SpeechEngine[];
  available(): boolean;
  state(): SpeechState;
  view(): Promise<SpeechKeyView>;
  /**
   * Puts `provider` in use. A key or address given is tried before it is kept; without one, the key already kept for
   * it serves. `model`: "" is "Automático", absent keeps the one chosen.
   */
  save(input: { provider: SpeechProviderId } & SpeechCredentials, userId: string): Promise<SpeechKeyView>;
  /** Removes one provider's key (all of them without one); removing the one in use leaves none in use. */
  remove(provider?: SpeechProviderId): Promise<SpeechKeyView>;
  models(provider: SpeechProviderId): Promise<SpeechModelsView>;
}

const NAME = "speech";
const AAD = `instance-secret|${NAME}`;
const REREAD_MS = 60_000;
/** How long "Automático" keeps the model it picked before it asks the provider's list again. */
const RESOLVE_MS = 60 * 60_000;
/** Lists read with no key: the others answer only with one. */
const OPEN_LISTS: ReadonlySet<SpeechProviderId> = new Set(["deepinfra", "deepgram", "openrouter"]);

const invalid = (message: string) => new ValidationError(message, "speech_key_invalid");

/** The engines the environment sets, in the order it asks for. */
export function envSpeechEngines(
  order: string | undefined,
  credentials: Partial<Record<SpeechProviderId, SpeechCredentials>>,
  options: { fetch?: SpeechFetch } = {},
): SpeechEngine[] {
  const asked = order?.trim() ? order.split(",").map((id) => id.trim()) : [...SPEECH_PROVIDERS];
  return asked.flatMap((id) => {
    if (!(SPEECH_PROVIDERS as readonly string[]).includes(id)) return [];
    const provider = id as SpeechProviderId;
    const engine = createSpeechEngine(provider, credentials[provider] ?? {}, options);
    return engine ? [engine] : [];
  });
}

type KeptKey = SpeechCredentials & { hint: string };
/** What the sealed row holds: every key kept and the one in use. */
interface Stored {
  active: SpeechProviderId | null;
  keys: Partial<Record<SpeechProviderId, KeptKey>>;
}

/** A row sealed before keys were kept per provider held one provider's credentials: that one, in use. */
function storedOf(text: string, hint: string): Stored {
  const parsed = JSON.parse(text) as Partial<Stored> & { provider?: SpeechProviderId } & SpeechCredentials;
  if (parsed.keys) return { active: parsed.active ?? null, keys: parsed.keys };
  const { provider, ...credentials } = parsed;
  return provider ? { active: provider, keys: { [provider]: { ...credentials, hint } } } : { active: null, keys: {} };
}

const credentialsOf = ({ hint: _hint, ...credentials }: KeptKey): SpeechCredentials => credentials;

export function createSpeechSettings(deps: {
  db: Database;
  keyWrapper: KeyWrapper;
  keyWrappers: KeyWrapper[];
  envEngines: SpeechEngine[];
  /** squadchat's own servers read only the environment. */
  envOnly?: boolean;
  /** The helper on this computer, once its owner set it up (`speech-local.ts`). */
  local?: LocalSpeech | null;
  /** The providers' own model lists; without it "Automático" is the table's default. */
  catalog?: SpeechModelCatalog;
  fetch?: SpeechFetch;
  now?: () => number;
}): SpeechSettings {
  const now = deps.now ?? Date.now;
  type Saved = {
    /** Undefined: the row doesn't open on this server. */
    stored: Stored | undefined;
    engine: SpeechEngine | null;
    hint: string;
    at: number;
    resolvedAt: number;
  };
  let saved: Saved | null = null;
  let readAt = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> | null = null;

  /** The model a key runs: the one chosen while its provider still lists it, else what "Automático" picks. */
  async function modelFor(provider: SpeechProviderId, credentials: SpeechCredentials) {
    if (provider === "local" || !deps.catalog) return credentials.model || undefined;
    const list = await deps.catalog.list(provider, credentials);
    const chosen = credentials.model || undefined;
    if (chosen && (!list.live || list.models.some((m) => m.id === chosen))) return chosen;
    return autoSpeechModel(provider, list.models);
  }

  async function engineFor(provider: SpeechProviderId, credentials: SpeechCredentials) {
    const model = await modelFor(provider, credentials);
    return createSpeechEngine(provider, { ...credentials, model }, { fetch: deps.fetch });
  }

  /** The sealed row as it is now (`stored` undefined when it doesn't open here); null when there is none. */
  async function load(): Promise<{ stored: Stored | undefined; hint: string; at: number } | null> {
    const [row] = await deps.db.select().from(instanceSecrets).where(eq(instanceSecrets.name, NAME));
    if (!row) return null;
    const stored = await openSecret(deps.keyWrappers, row, AAD)
      .then((text) => storedOf(text, row.keyHint))
      .catch(() => undefined);
    return { stored, hint: row.keyHint, at: row.updatedAt.getTime() };
  }

  async function read() {
    const row = await load();
    readAt = now();
    if (!row) {
      saved = null;
      return;
    }
    if (saved?.at === row.at && now() - saved.resolvedAt < RESOLVE_MS) return;
    const { stored } = row;
    const active = stored?.active ? stored.keys[stored.active] : undefined;
    saved = {
      stored,
      engine: stored?.active && active ? await engineFor(stored.active, credentialsOf(active)) : null,
      hint: row.hint,
      at: row.at,
      resolvedAt: now(),
    };
  }

  const refresh = () => {
    if (deps.envOnly || now() - readAt < REREAD_MS) return Promise.resolve();
    reading ??= read().finally(() => {
      reading = null;
    });
    return reading;
  };
  const initial = refresh();
  initial.catch(() => {});

  const chain = () => {
    refresh().catch(() => {});
    const own = saved?.engine ?? null;
    const here = deps.local?.engine() ?? null;
    const first = [here, own].filter((e): e is SpeechEngine => e !== null);
    // The owner's own choices first, the helper on this computer before a key; the environment's `local` steps aside
    // for the helper's.
    return first.length
      ? [...first, ...deps.envEngines.filter((e) => !first.some((f) => f.id === e.id))]
      : deps.envEngines;
  };

  const snapshot = (): SpeechKeyView => {
    const stored = saved?.stored;
    const active = stored?.active ?? null;
    // A row that doesn't open here is told as it always was: `invalid`, with the hint its row keeps.
    const unopened = saved !== null && stored === undefined;
    return {
      provider: unopened ? "local" : active,
      hint: unopened ? (saved?.hint ?? null) : active ? (stored?.keys[active]?.hint ?? null) : null,
      state: !saved || (stored && !active) ? "off" : saved.engine ? "ok" : "invalid",
      envProviders: deps.envEngines.map((e) => e.id),
      keys: stored
        ? SPEECH_PROVIDERS.flatMap((provider) => {
            const kept = stored.keys[provider];
            return kept ? [{ provider, hint: kept.hint, model: kept.model || null }] : [];
          })
        : [],
    };
  };

  /** Writes what is kept, or drops the row when nothing is; the cache takes it at once. */
  async function write(stored: Stored, userId: string | null, engine: SpeechEngine | null) {
    const hint = stored.active ? (stored.keys[stored.active]?.hint ?? "") : "";
    if (Object.keys(stored.keys).length === 0) {
      await deps.db.delete(instanceSecrets).where(eq(instanceSecrets.name, NAME));
      saved = null;
      readAt = now();
      return;
    }
    const [row] = await deps.db
      .select({ updatedBy: instanceSecrets.updatedBy })
      .from(instanceSecrets)
      .where(eq(instanceSecrets.name, NAME));
    const values = {
      ...(await sealSecret(deps.keyWrapper, JSON.stringify(stored), AAD)),
      keyHint: hint,
      updatedBy: userId ?? row?.updatedBy ?? null,
      updatedAt: new Date(),
    };
    await deps.db
      .insert(instanceSecrets)
      .values({ name: NAME, ...values })
      .onConflictDoUpdate({ target: instanceSecrets.name, set: values });
    saved = { stored, engine, hint, at: values.updatedAt.getTime(), resolvedAt: now() };
    readAt = now();
  }

  /** What is kept now, read again: another replica may have changed it. */
  const current = async (): Promise<Stored> => {
    const row = await load();
    return row?.stored ?? { active: null, keys: {} };
  };

  return {
    ready: () => initial,
    chain,
    available: () => chain().length > 0,
    state: () => {
      if (chain().length > 0) return "ready";
      const here = deps.local?.status().state;
      return here === "downloading" || here === "starting" ? "installing" : here === "failed" ? "failed" : "none";
    },
    async view() {
      await refresh();
      return snapshot();
    },
    async save(input, userId) {
      const { provider } = input;
      const stored = await current();
      const was = stored.keys[provider];
      const apiKey = input.apiKey?.trim() || undefined;
      const baseUrl = input.baseUrl?.trim() || undefined;
      const credentials: SpeechCredentials = {
        // A new address starts without the old one's key.
        apiKey: apiKey ?? (baseUrl ? undefined : was?.apiKey),
        baseUrl: baseUrl ?? was?.baseUrl,
        model: input.model !== undefined ? input.model.trim() || undefined : was?.model,
        ...((input.warm ?? was?.warm) !== undefined ? { warm: input.warm ?? was?.warm } : {}),
      };
      const engine = await engineFor(provider, credentials);
      if (!engine) throw invalid("This provider needs its key or address.");
      // Only what is new is tried: putting a kept key back in use doesn't call the provider.
      if (!was || apiKey || baseUrl || credentials.model !== was.model) {
        // A second of silence: a provider that refuses the key says so here, and it is never kept.
        try {
          await engine.file({ audio: silentWav(), contentType: "audio/wav", language: "pt", terms: [] });
        } catch (error) {
          const reason = error instanceof SpeechError ? error.reason : "busy";
          if (reason === "auth") throw invalid("The provider didn't accept this key.");
          if (provider === "local") throw invalid("Couldn't reach this server.");
          if (reason === "refused" && credentials.model !== was?.model && credentials.model) {
            throw invalid("The provider didn't take this model.");
          }
        }
      }
      const hint =
        apiKey || baseUrl || !was
          ? provider === "local"
            ? (credentials.baseUrl ?? "")
            : (credentials.apiKey ?? "").slice(-4)
          : was.hint;
      const keys = { ...stored.keys, [provider]: { ...credentials, hint } };
      await write({ active: provider, keys }, userId, engine);
      return snapshot();
    },
    async remove(provider) {
      if (!provider) {
        await write({ active: null, keys: {} }, null, null);
        return snapshot();
      }
      const stored = await current();
      const keys: Stored["keys"] = { ...stored.keys };
      delete keys[provider];
      const active = stored.active === provider ? null : stored.active;
      const kept = active ? keys[active] : undefined;
      await write({ active, keys }, null, active && kept ? await engineFor(active, credentialsOf(kept)) : null);
      return snapshot();
    },
    async models(provider) {
      const kept = (await current()).keys[provider];
      const chosen = kept?.model || null;
      if (provider === "local") return { provider, models: [], live: false, auto: null, chosen, gone: false };
      const credentials = kept ? credentialsOf(kept) : {};
      const list =
        deps.catalog && (credentials.apiKey || OPEN_LISTS.has(provider))
          ? await deps.catalog.list(provider, credentials)
          : { models: [...SPEECH_MODELS[provider]], live: false };
      return {
        provider,
        models: list.models,
        live: list.live,
        auto: autoSpeechModel(provider, list.models) ?? null,
        chosen,
        gone: Boolean(chosen && list.live && !list.models.some((m) => m.id === chosen)),
      };
    },
  };
}

/**
 * Who turns voice into text for this workspace: the installation's pinned owner (ADR 0073), when they are one of its
 * members, so a person can ask them by name. Null on agentes.chat's servers (their engines are set) and when the owner
 * isn't here.
 */
export async function speechOwnerIn(db: Database, orgId: string): Promise<{ userId: string; name: string } | null> {
  const owner = await pinnedOwner(db);
  if (!owner) return null;
  const [row] = await db
    .select({ name: users.name })
    .from(organizationMembers)
    .innerJoin(users, eq(users.id, organizationMembers.userId))
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, owner)));
  return row ? { userId: owner, name: row.name } : null;
}

/** What the agents know of voice on this server (`voiceStatusText`). */
export interface VoiceStatus {
  state: SpeechState;
  /** Who chooses what turns voice into text here (`speechOwnerIn`), by name. */
  owner: string | null;
}

/**
 * One line of the workspace's facts while voice doesn't become text here, so an agent (the right hand above all)
 * answers from it instead of guessing; nothing once it does.
 */
export function voiceStatusText({ state, owner }: VoiceStatus): string {
  if (state === "ready") return "";
  const who = owner ? `${owner} (who runs this server)` : "Whoever runs this server";
  if (state === "installing") {
    return "Voice messages: on. The voice model is getting ready on this server: one recorded meanwhile reaches you as a note that you can't hear it, and the ones after it come as text.";
  }
  const why =
    state === "failed"
      ? "what turned voice into text on this server stopped"
      : "nothing on this server turns voice into text yet";
  return `Voice messages: people can record them, but ${why}, so one reaches you as a note that you can't hear it. ${who} turns it on in ${placeName("voice")}.`;
}
