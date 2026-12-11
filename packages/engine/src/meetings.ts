import { channelTopic, type PubSub } from "@agenteschat/adapters";
import { and, type Database, desc, eq, inArray, isNull, schema } from "@agenteschat/db";
import { ensureOpenRouterModels, isAutoModel, type ModelMessage, type SystemBlock } from "@agenteschat/providers";
import {
  type AgentVoiceWorkerContext,
  createLiveKitToken,
  createSttProvider,
  createTtsProvider,
  FallbackSttProvider,
  FallbackTtsProvider,
  type RoomParticipant,
  type RoomTransport,
  type SttProvider,
  type TranscriptEntry,
  type TtsProvider,
  VoiceRoomCoordinator,
} from "@agenteschat/voice";
import { autoLine, autoModelFor, orgAutoModels } from "./auto-model";
import { requireChannelAccess } from "./channels";
import { openRouterSelection } from "./credentials";
import { NotFoundError } from "./errors";
import type { ModelGateway } from "./gateway";
import type { Judge } from "./judge";
import type { MeetingSettings } from "./meeting-settings";
import { postPersonMessage } from "./messages";
import {
  FOR_EVERYONE_THRESHOLD,
  type RouterDeps,
  type RoutingCandidate,
  type RoutingInput,
  selectAgents,
} from "./router";
import { isPersonalWorkspace } from "./workspace-mode";

const { agents, agentSkills, channels, contextItems, skills, users } = schema;

export type MeetingParticipantState = "listening" | "thinking" | "speaking" | "muted" | "idle";

export interface MeetingParticipantView {
  identity: string;
  agentId?: string;
  name: string;
  isAgent: boolean;
  state: MeetingParticipantState;
}

export interface MeetingTranscriptEntryView {
  speakerId: string;
  speakerName: string;
  isAgent: boolean;
  text: string;
  timestampMs: number;
}

export interface ChannelMeetingView {
  meetingId: string;
  orgId: string;
  channelId: string;
  status: "active" | "ended";
  roomName: string;
  startedAt: string;
  participants: MeetingParticipantView[];
  transcript: MeetingTranscriptEntryView[];
  livekitUrl?: string;
  token?: string;
}

export interface MeetingAudioReply {
  agentId: string;
  agentName: string;
  text: string;
  audioBase64: string;
  mimeType: string;
  sampleRate: number;
  usedFallback: boolean;
}

export interface MeetingTurnResult {
  meeting: ChannelMeetingView;
  userEntry: MeetingTranscriptEntryView | null;
  replies: MeetingAudioReply[];
}

export type MeetingChannelEvent =
  | { type: "meeting.started"; channelId: string; meeting: ChannelMeetingView }
  | { type: "meeting.participants"; channelId: string; meetingId: string; participants: MeetingParticipantView[] }
  | {
      type: "meeting.transcript";
      channelId: string;
      meetingId: string;
      entry: MeetingTranscriptEntryView;
    }
  | {
      type: "meeting.ended";
      channelId: string;
      meetingId: string;
      status: "ended";
      transcript: MeetingTranscriptEntryView[];
    };

export interface MeetingLiveKitConfig {
  url?: string;
  apiKey?: string;
  apiSecret?: string;
}

export interface MeetingAgentUtteranceInput {
  orgId: string;
  channelId: string;
  userId?: string;
  agentId: string;
  agentName: string;
  transcript: TranscriptEntry;
  history: readonly TranscriptEntry[];
  ctx: AgentVoiceWorkerContext;
}

export interface MeetingServiceDeps {
  db: Parameters<typeof requireChannelAccess>[0];
  meetingSettings: MeetingSettings;
  config?: MeetingLiveKitConfig & {
    LIVEKIT_URL?: string;
    LIVEKIT_API_KEY?: string;
    LIVEKIT_API_SECRET?: string;
  };
  livekit?: MeetingLiveKitConfig;
  pubsub?: PubSub;
  publishChannelEvent?: (channelId: string, event: MeetingChannelEvent) => void | Promise<void>;
  postTranscriptMessage?: (input: {
    orgId: string;
    channelId: string;
    userId: string;
    body: string;
    meta: Record<string, unknown>;
  }) => Promise<unknown>;
  onAgentUtterance?:
    | ((input: MeetingAgentUtteranceInput) => string | undefined | Promise<string | undefined>)
    | ((input: MeetingAgentUtteranceInput) => void | Promise<void>);
  createTransport?: (input: {
    roomName: string;
    orgId: string;
    channelId: string;
    agentId: string;
    agentName: string;
  }) => RoomTransport;
  createStt?: () => Promise<SttProvider | null> | SttProvider | null;
  createTts?: () => Promise<TtsProvider | null> | TtsProvider | null;
  gateway?: ModelGateway;
  judge?: Judge;
  router?: Pick<RouterDeps, "strategy" | "policy"> | null;
  now?: () => number;
}

export interface MeetingService {
  get(orgId: string, channelId: string, userId?: string): Promise<ChannelMeetingView | null>;
  join(input: {
    orgId: string;
    channelId: string;
    userId: string;
    userName?: string;
    agentIds?: string[];
  }): Promise<ChannelMeetingView>;
  setParticipants(input: {
    orgId: string;
    channelId: string;
    userId?: string;
    agentIds: string[];
  }): Promise<ChannelMeetingView>;
  sendAudioTurn(input: {
    orgId: string;
    channelId: string;
    userId: string;
    userName?: string;
    audio: Uint8Array;
    mimeType?: string;
    sampleRate?: number;
    language?: string;
  }): Promise<MeetingTurnResult>;
  end(input: { orgId: string; channelId: string; userId: string }): Promise<ChannelMeetingView>;
  getCoordinator(orgId: string, channelId: string): VoiceRoomCoordinator | undefined;
  closeAll(): Promise<void>;
}

function createRoomTransportHub(roomName: string) {
  const members = new Map<string, RoomParticipant>();
  const audioListeners = new Set<
    (frame: Parameters<Parameters<RoomTransport["subscribeAudio"]>[0]>[0]) => void | Promise<void>
  >();
  const joinListeners = new Set<(p: RoomParticipant) => void>();
  const leftListeners = new Set<(p: RoomParticipant) => void>();

  const transportFor = (identity: string): RoomTransport => ({
    roomName,
    localIdentity: identity,
    async join(participant) {
      members.set(participant.identity, participant);
      for (const fn of joinListeners) fn(participant);
    },
    async leave() {
      const prev = members.get(identity);
      members.delete(identity);
      if (prev) for (const fn of leftListeners) fn(prev);
    },
    async publishAudio(audio, options) {
      const frame = {
        participantIdentity: identity,
        data: audio,
        sampleRate: options?.sampleRate ?? 24_000,
        channels: options?.channels ?? 1,
        mimeType: options?.mimeType ?? "audio/pcm",
        isFinal: true,
      };
      for (const fn of audioListeners) await fn(frame);
    },
    subscribeAudio(handler) {
      audioListeners.add(handler);
      return () => audioListeners.delete(handler);
    },
    onAudioFrame(handler) {
      audioListeners.add(handler);
      return () => audioListeners.delete(handler);
    },
    participants() {
      return [...members.values()];
    },
    onParticipantJoined(handler) {
      joinListeners.add(handler);
      return () => joinListeners.delete(handler);
    },
    onParticipantLeft(handler) {
      leftListeners.add(handler);
      return () => leftListeners.delete(handler);
    },
  });

  return { transportFor };
}

export function formatMeetingTranscript(
  participants: readonly MeetingParticipantView[],
  entries: readonly MeetingTranscriptEntryView[],
): string {
  const names = participants.map((p) => p.name).join(", ");
  const header = names ? `**Meeting transcript** (${names})` : "**Meeting transcript**";
  const lines = entries.map((e) => `- **${e.speakerName}**: ${e.text}`);
  return `${header}\n\n${lines.join("\n")}`;
}

const foldText = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
const firstWordOf = (s: string) => foldText(s).match(/[\p{L}\p{N}]+/u)?.[0] ?? "";
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function extractMentionedAgents(text: string, candidates: readonly RoutingCandidate[]) {
  const folded = foldText(text);
  const tokens = new Set([...(folded.match(/[\p{L}\p{N}]+/gu) ?? []), ...(folded.match(/[\p{L}\p{N}_-]+/gu) ?? [])]);
  const atHandles = new Set([...folded.matchAll(/@([\p{L}\p{N}_-]+)/gu)].map((m) => m[1] ?? ""));
  const mentionedHandles: string[] = [];
  const mentionedIds: string[] = [];
  for (const c of candidates) {
    const handle = foldText(c.handle);
    const fullName = foldText(c.name).trim();
    const first = firstWordOf(c.name);
    const fullPhraseMatch =
      fullName.length > 1 &&
      (tokens.has(fullName) ||
        new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(fullName)}(?![\\p{L}\\p{N}])`, "u").test(folded));
    const matched =
      atHandles.has(handle) ||
      (handle.length > 1 && tokens.has(handle)) ||
      fullPhraseMatch ||
      (first.length > 1 && tokens.has(first));
    if (matched) {
      mentionedHandles.push(`@${c.handle}`);
      mentionedIds.push(c.agentId);
    }
  }
  return { mentionedHandles, mentionedIds };
}

/** Resolves `model: "auto"` to a concrete model id on the agent's credential line before billing or streaming. */
async function resolveVoiceAgentModel(db: Database, agentRow: typeof agents.$inferSelect): Promise<string> {
  if (!isAutoModel(agentRow.model)) return agentRow.model;
  const line = await autoLine(db, agentRow);
  if (line.provider === "openrouter") await ensureOpenRouterModels().catch(() => {});
  const [autoModels, allowed] = await Promise.all([
    orgAutoModels(db, agentRow.orgId),
    line.provider === "openrouter" ? openRouterSelection(db, agentRow.orgId).catch(() => null) : Promise.resolve(null),
  ]);
  const model = autoModelFor(line.provider, "medium", autoModels[line.provider], line.endpoint, allowed);
  return model ?? agentRow.model;
}

export function createMeetingService(deps: MeetingServiceDeps): MeetingService {
  const now = deps.now ?? Date.now;

  interface ActiveMeeting {
    meetingId: string;
    orgId: string;
    channelId: string;
    roomName: string;
    startedAt: string;
    startedByUserId: string;
    coordinator: VoiceRoomCoordinator;
    hub: ReturnType<typeof createRoomTransportHub>;
    humans: Map<string, MeetingParticipantView>;
    agents: Map<string, { id: string; name: string; voice?: string; state: MeetingParticipantState }>;
    transcript: MeetingTranscriptEntryView[];
    stt: SttProvider;
    tts: TtsProvider;
  }

  const activeMeetings = new Map<string, ActiveMeeting>();
  const keyOf = (orgId: string, channelId: string) => `${orgId}:${channelId}`;

  function livekitConfig(): MeetingLiveKitConfig {
    return {
      url: deps.livekit?.url ?? deps.config?.LIVEKIT_URL ?? deps.config?.url,
      apiKey: deps.livekit?.apiKey ?? deps.config?.LIVEKIT_API_KEY ?? deps.config?.apiKey,
      apiSecret: deps.livekit?.apiSecret ?? deps.config?.LIVEKIT_API_SECRET ?? deps.config?.apiSecret,
    };
  }

  async function emitEvent(channelId: string, event: MeetingChannelEvent) {
    if (deps.publishChannelEvent) {
      await deps.publishChannelEvent(channelId, event);
      return;
    }
    if (deps.pubsub) {
      await deps.pubsub.publish(channelTopic(channelId), event).catch(() => undefined);
    }
  }

  async function resolveSttAndTts(): Promise<{ stt: SttProvider; tts: TtsProvider; ttsVoice?: string }> {
    const resolved = await deps.meetingSettings.resolveProviders();
    const customStt = deps.createStt ? await deps.createStt() : null;
    const customTts = deps.createTts ? await deps.createTts() : null;

    let stt = customStt ?? resolved.stt ?? createSttProvider({ provider: "local" });
    if (resolved.fallbackToLocal && !(stt instanceof FallbackSttProvider) && stt.id !== "local") {
      stt = new FallbackSttProvider(stt, createSttProvider({ provider: "local" }));
    }

    let tts = customTts ?? resolved.tts ?? createTtsProvider({ provider: "local" });
    if (resolved.fallbackToLocal && !(tts instanceof FallbackTtsProvider) && tts.id !== "local") {
      tts = new FallbackTtsProvider(tts, createTtsProvider({ provider: "local" }));
    }

    return { stt, tts, ttsVoice: resolved.ttsVoice };
  }

  function participantsOf(session: ActiveMeeting): MeetingParticipantView[] {
    const people = [...session.humans.values()];
    const bots: MeetingParticipantView[] = [...session.agents.values()].map((a) => ({
      identity: `agent:${a.id}`,
      agentId: a.id,
      name: a.name,
      isAgent: true,
      state: a.state,
    }));
    return [...people, ...bots];
  }

  function viewOf(
    session: ActiveMeeting,
    extras?: { livekitUrl?: string; token?: string; status?: "active" | "ended" },
  ): ChannelMeetingView {
    return {
      meetingId: session.meetingId,
      orgId: session.orgId,
      channelId: session.channelId,
      status: extras?.status ?? "active",
      roomName: session.roomName,
      startedAt: session.startedAt,
      participants: extras?.status === "ended" ? [] : participantsOf(session),
      transcript: session.transcript.map((t) => ({ ...t })),
      ...(extras?.livekitUrl ? { livekitUrl: extras.livekitUrl } : {}),
      ...(extras?.token ? { token: extras.token } : {}),
    };
  }

  async function defaultAgentUtterance(input: MeetingAgentUtteranceInput): Promise<string | undefined> {
    if (!deps.gateway) return undefined;
    const [agentRow] = await deps.db
      .select()
      .from(agents)
      .where(and(eq(agents.orgId, input.orgId), eq(agents.id, input.agentId), isNull(agents.archivedAt)));
    if (!agentRow) return undefined;

    const [memories, skillRows] = await Promise.all([
      deps.db
        .select({ title: contextItems.title, content: contextItems.content })
        .from(contextItems)
        .where(
          and(
            eq(contextItems.orgId, input.orgId),
            eq(contextItems.agentId, input.agentId),
            eq(contextItems.status, "active"),
          ),
        )
        .orderBy(desc(contextItems.updatedAt))
        .limit(8),
      deps.db
        .select({ name: skills.name, description: skills.description })
        .from(agentSkills)
        .innerJoin(skills, eq(skills.id, agentSkills.skillId))
        .where(and(eq(agentSkills.orgId, input.orgId), eq(agentSkills.agentId, input.agentId))),
    ]);

    const systemParts = [
      `You are ${agentRow.name}${agentRow.role ? ` (${agentRow.role})` : ""} in a live voice meeting.`,
      "Keep responses concise, natural, and spoken-ready.",
      agentRow.instructions ? `# Instructions\n${agentRow.instructions}` : "",
      memories.length
        ? `# Memory\n${memories.map((m) => `- ${m.title ? `${m.title}: ` : ""}${m.content}`).join("\n")}`
        : "",
      skillRows.length ? `# Enabled skills\n${skillRows.map((s) => `- ${s.name}: ${s.description}`).join("\n")}` : "",
      `# Approvals policy\nLevel: ${agentRow.approvalsLevel}. Sensitive actions require user approval in chat.`,
    ].filter(Boolean);

    const system: SystemBlock[] = [{ text: systemParts.join("\n\n"), cache: true }];
    const messages: ModelMessage[] = input.history.slice(-12).map((entry) => ({
      role: entry.isAgent && entry.speakerId === `agent:${input.agentId}` ? ("assistant" as const) : ("user" as const),
      content: entry.isAgent ? entry.text : `${entry.speakerName}: ${entry.text}`,
    }));

    let buffer = "";
    let speechTail: Promise<unknown> = Promise.resolve();
    const enqueueSentence = (text: string) => {
      speechTail = speechTail.then(() => input.ctx.say(text));
    };

    const resolvedModel = await resolveVoiceAgentModel(deps.db, agentRow);

    await deps.gateway.stream({
      orgId: input.orgId,
      agentId: input.agentId,
      agent: { ...agentRow, model: resolvedModel },
      personId: input.userId ?? null,
      system,
      messages,
      maxTokens: 512,
      onDelta: (delta) => {
        buffer += delta;
        for (;;) {
          const sentenceMatch = /^([\s\S]*?[.!?…]+(?:\s+|$))([\s\S]*)$/.exec(buffer);
          if (!sentenceMatch) break;
          const ready = sentenceMatch[1]?.trim();
          buffer = sentenceMatch[2] ?? "";
          if (ready) enqueueSentence(ready);
        }
      },
    });
    const remaining = buffer.trim();
    if (remaining) enqueueSentence(remaining);
    await speechTail;
    return undefined;
  }

  async function selectMeetingAgents(
    session: ActiveMeeting,
    userId: string,
    userName: string,
    text: string,
    priorTranscript: readonly MeetingTranscriptEntryView[],
  ) {
    const active = [...session.agents.values()];
    if (active.length <= 1 || !deps.router) return active;

    const activeIds = active.map((a) => a.id);
    const [agentRows, channelRows, personal] = await Promise.all([
      deps.db
        .select({
          id: agents.id,
          handle: agents.handle,
          name: agents.name,
          role: agents.role,
          instructions: agents.instructions,
        })
        .from(agents)
        .where(and(eq(agents.orgId, session.orgId), isNull(agents.archivedAt), inArray(agents.id, activeIds))),
      deps.db
        .select({ name: channels.name, topic: channels.topic })
        .from(channels)
        .where(and(eq(channels.orgId, session.orgId), eq(channels.id, session.channelId)))
        .limit(1),
      isPersonalWorkspace(deps.db, session.orgId).catch(() => false),
    ]);

    const byId = new Map(agentRows.map((r) => [r.id, r]));
    const channelRow = channelRows[0];
    const candidates: RoutingCandidate[] = active.flatMap((a) => {
      const row = byId.get(a.id);
      return row
        ? [
            {
              agentId: row.id,
              handle: row.handle,
              name: row.name,
              role: row.role ?? "",
              about: (row.instructions ?? "").slice(0, 300),
            },
          ]
        : [];
    });
    if (candidates.length === 0) return active;

    const { mentionedHandles, mentionedIds } = extractMentionedAgents(text, candidates);

    let continuityAgentId: string | null = null;
    let continuityHandle: string | null = null;
    for (let i = priorTranscript.length - 1; i >= 0; i--) {
      const entry = priorTranscript[i];
      if (!entry?.isAgent || !entry.speakerId.startsWith("agent:")) continue;
      const id = entry.speakerId.slice("agent:".length);
      if (!session.agents.has(id)) continue;
      continuityAgentId = id;
      continuityHandle = byId.get(id)?.handle ?? null;
      break;
    }

    const thread = priorTranscript.slice(-10).map((entry) => {
      const id = entry.isAgent && entry.speakerId.startsWith("agent:") ? entry.speakerId.slice("agent:".length) : null;
      const handle = id ? byId.get(id)?.handle : undefined;
      return {
        author: handle ? `@${handle}` : entry.speakerName,
        body: entry.text,
      };
    });

    const routingInput: RoutingInput = {
      orgId: session.orgId,
      channel: {
        id: session.channelId,
        name: channelRow?.name ?? session.channelId,
        topic: channelRow?.topic ?? "",
      },
      message: {
        id: `${session.meetingId}-${now()}`,
        author: userName,
        body: text,
        ...(mentionedHandles.length > 0 ? { names: mentionedHandles } : {}),
      },
      thread,
      candidates,
      continuityHandle,
      authorUserId: userId,
      personal,
    };

    const toActive = (ids: readonly string[]) =>
      ids.flatMap((id) => {
        const agent = session.agents.get(id);
        return agent ? [agent] : [];
      });

    try {
      const decision = await deps.router.strategy.decide(routingInput);
      const policy = {
        ...deps.router.policy,
        maxAgents: Math.max(deps.router.policy.maxAgents, candidates.length),
      };
      const picked = selectAgents(candidates, decision, policy, {
        continuityAgentId: decision.addressee ?? continuityAgentId,
      });
      if (picked.length > 0) return toActive(picked);
      if (mentionedIds.length > 0) return toActive(mentionedIds);
      if (session.humans.size <= 1 && !decision.social?.react) {
        if ((decision.forEveryone ?? 0) >= FOR_EVERYONE_THRESHOLD) return active;
        const topScoredId = [...decision.agents]
          .filter((a) => session.agents.has(a.agentId) && Number.isFinite(a.score) && a.score > 0)
          .sort((a, b) => b.score - a.score)[0]?.agentId;
        const fallbackCandidates = [
          decision.addressee,
          decision.best?.agentId,
          topScoredId,
          continuityAgentId,
          active[0]?.id,
        ];
        const fallbackId = fallbackCandidates.find((id): id is string => Boolean(id && session.agents.has(id)));
        return fallbackId ? toActive([fallbackId]) : [];
      }
      return [];
    } catch {
      if (mentionedIds.length > 0) return toActive(mentionedIds);
      if (continuityAgentId && session.agents.has(continuityAgentId)) return toActive([continuityAgentId]);
      return active.slice(0, 1);
    }
  }

  async function applyAgents(session: ActiveMeeting, agentIds: string[]) {
    const wantedIds = [...new Set(agentIds.map((id) => id.trim()).filter(Boolean))];
    const rows = wantedIds.length
      ? await deps.db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.orgId, session.orgId), isNull(agents.archivedAt), inArray(agents.id, wantedIds)))
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const desired = wantedIds.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
    const desiredSet = new Set(desired.map((d) => d.id));

    for (const currentId of [...session.agents.keys()]) {
      if (!desiredSet.has(currentId)) {
        await session.coordinator.removeAgent(currentId);
        session.agents.delete(currentId);
      }
    }

    for (const agent of desired) {
      if (session.agents.has(agent.id)) continue;
      const entry = { id: agent.id, name: agent.name, state: "listening" as MeetingParticipantState };
      session.agents.set(agent.id, entry);
      const transport = deps.createTransport
        ? deps.createTransport({
            roomName: session.roomName,
            orgId: session.orgId,
            channelId: session.channelId,
            agentId: agent.id,
            agentName: agent.name,
          })
        : session.hub.transportFor(`agent:${agent.id}`);

      try {
        await session.coordinator.addAgent({
          agentId: agent.id,
          agentName: agent.name,
          transport,
          stt: session.stt,
          tts: session.tts,
          onUserUtterance: async (transcript, ctx) => {
            entry.state = "thinking";
            try {
              const handler = deps.onAgentUtterance ?? defaultAgentUtterance;
              const result = await handler({
                orgId: session.orgId,
                channelId: session.channelId,
                agentId: agent.id,
                agentName: agent.name,
                transcript,
                history: ctx.transcript,
                ctx,
              });
              if (typeof result === "string" && result.trim()) {
                entry.state = "speaking";
                return result;
              }
              return undefined;
            } finally {
              entry.state = "listening";
            }
          },
        });
      } catch (error) {
        session.agents.delete(agent.id);
        throw error;
      }
    }
  }

  async function mintToken(roomName: string, userId: string, userName: string): Promise<string | undefined> {
    const lk = livekitConfig();
    if (!lk.apiKey || !lk.apiSecret) return undefined;
    return createLiveKitToken({
      apiKey: lk.apiKey,
      apiSecret: lk.apiSecret,
      identity: `user:${userId}`,
      name: userName,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
      nowSeconds: Math.floor(now() / 1000),
    });
  }

  return {
    async get(orgId, channelId, userId) {
      if (userId) await requireChannelAccess(deps.db, userId, orgId, channelId);
      const session = activeMeetings.get(keyOf(orgId, channelId));
      if (!session) return null;
      const lk = livekitConfig();
      return viewOf(session, { ...(lk.url ? { livekitUrl: lk.url } : {}) });
    },

    async join(input) {
      await requireChannelAccess(deps.db, input.userId, input.orgId, input.channelId);
      let userName = input.userName?.trim();
      if (!userName) {
        const [userRow] = await deps.db.select({ name: users.name }).from(users).where(eq(users.id, input.userId));
        userName = userRow?.name ?? input.userId;
      }

      const mapKey = keyOf(input.orgId, input.channelId);
      let session = activeMeetings.get(mapKey);
      const isNew = !session;

      if (!session) {
        const roomName = `meeting-${input.orgId}-${input.channelId}`;
        const { stt, tts } = await resolveSttAndTts();
        const transcript: MeetingTranscriptEntryView[] = [];
        session = {
          meetingId: crypto.randomUUID(),
          orgId: input.orgId,
          channelId: input.channelId,
          roomName,
          startedAt: new Date(now()).toISOString(),
          startedByUserId: input.userId,
          coordinator: new VoiceRoomCoordinator({
            roomName,
            stt,
            tts,
            now,
            onTranscript: (entry) => {
              transcript.push({ ...entry });
            },
          }),
          hub: createRoomTransportHub(roomName),
          humans: new Map(),
          agents: new Map(),
          transcript,
          stt,
          tts,
        };
        activeMeetings.set(mapKey, session);
      }

      const humanIdentity = `user:${input.userId}`;
      session.humans.set(humanIdentity, {
        identity: humanIdentity,
        name: userName,
        isAgent: false,
        state: "listening",
      });

      if (input.agentIds !== undefined) {
        await applyAgents(session, input.agentIds);
      }

      const lk = livekitConfig();
      const token = await mintToken(session.roomName, input.userId, userName);
      const broadcastView = viewOf(session, { ...(lk.url ? { livekitUrl: lk.url } : {}) });

      if (isNew) {
        await emitEvent(input.channelId, {
          type: "meeting.started",
          channelId: input.channelId,
          meeting: broadcastView,
        });
      } else {
        await emitEvent(input.channelId, {
          type: "meeting.participants",
          channelId: input.channelId,
          meetingId: session.meetingId,
          participants: broadcastView.participants,
        });
      }

      return viewOf(session, {
        ...(lk.url ? { livekitUrl: lk.url } : {}),
        ...(token ? { token } : {}),
      });
    },

    async setParticipants(input) {
      if (input.userId) await requireChannelAccess(deps.db, input.userId, input.orgId, input.channelId);
      const session = activeMeetings.get(keyOf(input.orgId, input.channelId));
      if (!session) throw new NotFoundError("No active meeting in this channel");

      await applyAgents(session, input.agentIds);
      const lk = livekitConfig();
      const view = viewOf(session, { ...(lk.url ? { livekitUrl: lk.url } : {}) });

      await emitEvent(input.channelId, {
        type: "meeting.participants",
        channelId: input.channelId,
        meetingId: session.meetingId,
        participants: view.participants,
      });

      return view;
    },

    async sendAudioTurn(input) {
      await requireChannelAccess(deps.db, input.userId, input.orgId, input.channelId);
      const mapKey = keyOf(input.orgId, input.channelId);
      const session = activeMeetings.get(mapKey);
      if (!session) throw new NotFoundError("No active meeting in this channel");

      const lk = livekitConfig();
      const lkExtras = lk.url ? { livekitUrl: lk.url } : {};
      if (input.audio.byteLength === 0) {
        return { meeting: viewOf(session, lkExtras), userEntry: null, replies: [] };
      }

      const { stt, tts, ttsVoice } = await resolveSttAndTts();
      const sttResult = await stt.transcribe(
        {
          data: input.audio,
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
          ...(input.sampleRate ? { sampleRate: input.sampleRate } : {}),
          ...(input.language ? { language: input.language } : {}),
        },
        input.language ? { language: input.language } : undefined,
      );
      const text = sttResult.text.trim();
      if (!text) {
        return { meeting: viewOf(session, lkExtras), userEntry: null, replies: [] };
      }

      let userName = input.userName?.trim();
      if (!userName) {
        userName = session.humans.get(`user:${input.userId}`)?.name;
      }
      if (!userName) {
        const [userRow] = await deps.db.select({ name: users.name }).from(users).where(eq(users.id, input.userId));
        userName = userRow?.name ?? input.userId;
      }

      const priorTranscript = [...session.transcript];
      const userEntry: MeetingTranscriptEntryView = {
        speakerId: `user:${input.userId}`,
        speakerName: userName,
        isAgent: false,
        text,
        timestampMs: now(),
      };
      session.transcript.push(userEntry);
      await emitEvent(input.channelId, {
        type: "meeting.transcript",
        channelId: input.channelId,
        meetingId: session.meetingId,
        entry: userEntry,
      });

      const emitParticipants = () =>
        emitEvent(input.channelId, {
          type: "meeting.participants",
          channelId: input.channelId,
          meetingId: session.meetingId,
          participants: participantsOf(session),
        });

      const replies: MeetingAudioReply[] = [];
      const handler = deps.onAgentUtterance ?? defaultAgentUtterance;
      const targetAgents = await selectMeetingAgents(session, input.userId, userName, text, priorTranscript);

      for (const agent of targetAgents) {
        if (!activeMeetings.has(mapKey) || !session.agents.has(agent.id)) continue;

        agent.state = "thinking";
        await emitParticipants();

        try {
          const spokenChunks: string[] = [];
          const ctx: AgentVoiceWorkerContext = {
            agentId: agent.id,
            identity: `agent:${agent.id}`,
            roomName: session.roomName,
            transcript: session.transcript,
            say: async (chunk, ttsOptions) => {
              const clean = chunk.trim();
              if (clean) spokenChunks.push(clean);
              return {
                audio: new Uint8Array(0),
                mimeType: "audio/pcm",
                sampleRate: ttsOptions?.sampleRate ?? 24_000,
                provider: tts.id,
                voice: ttsOptions?.voice ?? agent.voice ?? ttsVoice,
              };
            },
          };

          const returned = await handler({
            orgId: session.orgId,
            channelId: session.channelId,
            userId: input.userId,
            agentId: agent.id,
            agentName: agent.name,
            transcript: userEntry,
            history: session.transcript,
            ctx,
          });

          const replyText =
            spokenChunks.length > 0
              ? spokenChunks.join(" ").trim()
              : typeof returned === "string"
                ? returned.trim()
                : "";
          if (!replyText) continue;

          const voice = agent.voice ?? ttsVoice ?? "";
          let audio: Uint8Array = new Uint8Array(0);
          let mimeType = "audio/pcm";
          let sampleRate = 24_000;
          let usedFallback = false;
          try {
            const ttsResult = await tts.synthesize(replyText, voice, { format: "mp3" });
            audio = ttsResult.audio;
            mimeType = ttsResult.mimeType;
            sampleRate = ttsResult.sampleRate;
            usedFallback = Boolean(ttsResult.usedFallback);
          } catch {
            // Keep the spoken text reply in transcript and response even when TTS synthesis fails.
          }

          agent.state = "speaking";
          await emitParticipants();

          const agentEntry: MeetingTranscriptEntryView = {
            speakerId: `agent:${agent.id}`,
            speakerName: agent.name,
            isAgent: true,
            text: replyText,
            timestampMs: now(),
          };
          session.transcript.push(agentEntry);
          await emitEvent(input.channelId, {
            type: "meeting.transcript",
            channelId: input.channelId,
            meetingId: session.meetingId,
            entry: agentEntry,
          });

          replies.push({
            agentId: agent.id,
            agentName: agent.name,
            text: replyText,
            audioBase64: Buffer.from(audio).toString("base64"),
            mimeType,
            sampleRate,
            usedFallback,
          });
        } finally {
          if (session.agents.has(agent.id)) {
            agent.state = "listening";
            await emitParticipants();
          }
        }
      }

      return {
        meeting: viewOf(session, lkExtras),
        userEntry,
        replies,
      };
    },

    async end(input) {
      await requireChannelAccess(deps.db, input.userId, input.orgId, input.channelId);
      const mapKey = keyOf(input.orgId, input.channelId);
      const session = activeMeetings.get(mapKey);
      if (!session) throw new NotFoundError("No active meeting in this channel");

      const participants = participantsOf(session);
      const transcript = session.transcript.map((t) => ({ ...t }));
      activeMeetings.delete(mapKey);
      await session.coordinator.close();

      if (transcript.length > 0) {
        const body = formatMeetingTranscript(participants, transcript);
        const meta = {
          meetingTranscript: {
            meetingId: session.meetingId,
            roomName: session.roomName,
            startedAt: session.startedAt,
            entries: transcript,
          },
        };
        if (deps.postTranscriptMessage) {
          await deps.postTranscriptMessage({
            orgId: input.orgId,
            channelId: input.channelId,
            userId: input.userId,
            body,
            meta,
          });
        } else if (deps.pubsub) {
          await postPersonMessage(
            { db: deps.db, pubsub: deps.pubsub, judge: deps.judge },
            input.userId,
            input.orgId,
            input.channelId,
            { body, meta },
          );
        }
      }

      await emitEvent(input.channelId, {
        type: "meeting.ended",
        channelId: input.channelId,
        meetingId: session.meetingId,
        status: "ended",
        transcript,
      });

      return {
        meetingId: session.meetingId,
        orgId: session.orgId,
        channelId: session.channelId,
        status: "ended",
        roomName: session.roomName,
        startedAt: session.startedAt,
        participants: [],
        transcript,
      };
    },

    getCoordinator(orgId, channelId) {
      return activeMeetings.get(keyOf(orgId, channelId))?.coordinator;
    },

    async closeAll() {
      const all = [...activeMeetings.values()];
      activeMeetings.clear();
      await Promise.all(all.map((s) => s.coordinator.close()));
    },
  };
}
