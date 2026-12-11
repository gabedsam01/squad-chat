import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { modelForTier } from "@agenteschat/providers";
import type { RoomParticipant, RoomTransport, SttProvider, TtsOptions, TtsProvider } from "@agenteschat/voice";
import {
  createAgent,
  createLocalKeyWrapper,
  createMeetingService,
  createMeetingSettings,
  createSpeechSettings,
  DEFAULT_ROUTER_POLICY,
  type MeetingChannelEvent,
  NotFoundError,
  type RoutingInput,
  type RoutingResult,
} from "../src";
import { openSecret } from "../src/crypto";
import { type Fixture, SECRET, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
  f = undefined as unknown as Fixture;
});

function fakeVoiceFetch(handlers: Record<string, (url: string, init?: RequestInit) => Response | Promise<Response>>) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    for (const [pattern, fn] of Object.entries(handlers)) {
      if (url.includes(pattern)) return fn(url, init);
    }
    return new Response("not mocked", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("meeting-settings", () => {
  test("seals secrets with instance-secret|meetings, masks tail, and never leaks raw keys", async () => {
    f = await setup();
    const keyWrapper = createLocalKeyWrapper(SECRET);
    let authStatus = 401;
    const fetch = fakeVoiceFetch({
      "api.openai.com/v1/audio/transcriptions": () =>
        authStatus === 200 ? Response.json({ text: "" }) : new Response("bad", { status: authStatus }),
      "api.elevenlabs.io/v1/text-to-speech": () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    });

    const settings = createMeetingSettings({
      db: f.db,
      keyWrapper,
      keyWrappers: [keyWrapper],
      livekitConfigured: true,
      fetch,
    });
    await settings.ready();

    await expect(
      settings.save({ stt: { way: "provider", provider: "openai", apiKey: "sk-bad-0000" } }, f.owner.id),
    ).rejects.toMatchObject({ code: "meeting_settings_invalid" });

    authStatus = 200;
    const saved = await settings.save(
      {
        enabled: true,
        fallbackToLocal: true,
        stt: { way: "provider", provider: "openai", apiKey: "sk-stt-secret-9876", model: "gpt-4o-transcribe" },
        tts: {
          way: "provider",
          provider: "elevenlabs",
          apiKey: "el-tts-secret-4321",
          model: "eleven_flash_v2_5",
          voice: "aria",
        },
      },
      f.owner.id,
    );

    expect(saved.enabled).toBe(true);
    expect(saved.livekitConfigured).toBe(true);
    expect(saved.stt.active).toMatchObject({
      way: "provider",
      provider: "openai",
      tail: "9876",
      model: "gpt-4o-transcribe",
    });
    expect(saved.tts.active).toMatchObject({
      way: "provider",
      provider: "elevenlabs",
      tail: "4321",
      model: "eleven_flash_v2_5",
      voice: "aria",
    });
    const serialized = JSON.stringify(saved);
    expect(serialized).not.toContain("sk-stt-secret");
    expect(serialized).not.toContain("el-tts-secret");

    const [row] = await f.db.select().from(schema.instanceSecrets).where(eq(schema.instanceSecrets.name, "meetings"));
    expect(row).toBeDefined();
    const opened = JSON.parse(await openSecret([keyWrapper], row!, "instance-secret|meetings")) as {
      stt: { keys: { openai: { apiKey: string } } };
    };
    expect(opened.stt.keys.openai.apiKey).toBe("sk-stt-secret-9876");
  });

  test("rejects groq for TTS and validates server URLs", async () => {
    f = await setup();
    const keyWrapper = createLocalKeyWrapper(SECRET);
    const settings = createMeetingSettings({
      db: f.db,
      keyWrapper,
      keyWrappers: [keyWrapper],
      fetch: fakeVoiceFetch({}),
    });
    await settings.ready();

    await expect(
      settings.save({ tts: { way: "provider", provider: "groq" as never, apiKey: "gsk-12345678" } }, f.owner.id),
    ).rejects.toMatchObject({ code: "meeting_settings_invalid" });

    await expect(settings.models("tts", "groq")).rejects.toMatchObject({ code: "meeting_settings_invalid" });

    await expect(
      settings.save({ stt: { way: "server", baseUrl: "ftp://bad-host" } }, f.owner.id),
    ).rejects.toMatchObject({ code: "meeting_settings_invalid" });
  });

  test("reuses saved speech key for STT and fetches dynamic models and voices", async () => {
    f = await setup();
    const keyWrapper = createLocalKeyWrapper(SECRET);
    const fetch = fakeVoiceFetch({
      "api.openai.com/v1/audio/transcriptions": () => Response.json({ text: "" }),
      "api.openai.com/v1/models": (_url, init) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
        expect(auth).toBe("Bearer sk-shared-voice-5555");
        return Response.json({
          data: [
            { id: "gpt-4o-transcribe" },
            { id: "gpt-4o-mini-transcribe" },
            { id: "gpt-4o-realtime-preview" },
            { id: "gpt-4o-mini-tts" },
            { id: "tts-1-hd" },
          ],
        });
      },
      "api.elevenlabs.io/v1/models": () =>
        Response.json([
          { model_id: "eleven_flash_v2_5", name: "Eleven Flash v2.5", can_do_text_to_speech: true },
          { model_id: "eleven_turbo_v2_5", name: "Eleven Turbo v2.5", can_do_text_to_speech: true },
        ]),
      "api.elevenlabs.io/v1/voices": () =>
        Response.json({
          voices: [
            { voice_id: "v-1", name: "Clara", labels: { language: "pt-BR", gender: "female" } },
            { voice_id: "v-2", name: "Mateus", labels: { language: "pt-BR", gender: "male" } },
          ],
        }),
    });

    const speech = createSpeechSettings({ db: f.db, keyWrapper, keyWrappers: [keyWrapper], envEngines: [], fetch });
    await speech.ready();
    await speech.save({ provider: "openai", apiKey: "sk-shared-voice-5555" }, f.owner.id);

    const settings = createMeetingSettings({ db: f.db, keyWrapper, keyWrappers: [keyWrapper], fetch });
    await settings.ready();

    const initial = await settings.view();
    expect(initial.stt.speechProviders).toContain("openai");

    const saved = await settings.save(
      { stt: { way: "provider", provider: "openai", reuseSpeechKey: true } },
      f.owner.id,
    );
    expect(saved.stt.active).toMatchObject({ provider: "openai", tail: "5555", reuseSpeechKey: true });

    await expect(
      settings.save({ stt: { way: "provider", provider: "deepgram", reuseSpeechKey: true } }, f.owner.id),
    ).rejects.toMatchObject({ code: "meeting_settings_invalid" });

    const sttModels = await settings.models("stt", "openai");
    expect(sttModels.live).toBe(true);
    expect(sttModels.models.map((m) => m.id)).toEqual([
      "gpt-4o-mini-transcribe",
      "gpt-4o-realtime-preview",
      "gpt-4o-transcribe",
    ]);

    const ttsModels = await settings.models("tts", "elevenlabs");
    expect(ttsModels.live).toBe(true);
    expect(ttsModels.models.map((m) => m.id)).toEqual(["eleven_flash_v2_5", "eleven_turbo_v2_5"]);
    expect(ttsModels.voices.map((v) => v.id)).toEqual(["v-1", "v-2"]);

    const afterRemove = await settings.remove({ stage: "stt", provider: "openai" }, f.owner.id);
    expect(afterRemove.stt.active).toBeNull();
    expect(afterRemove.stt.keys).toEqual([]);
  });

  test("probes OpenRouter model with catalog supported_voices when no voice is selected yet", async () => {
    f = await setup();
    const keyWrapper = createLocalKeyWrapper(SECRET);
    const speechBodies: Array<Record<string, unknown>> = [];
    const fetch = fakeVoiceFetch({
      "openrouter.ai/api/v1/models?output_modalities=speech": () =>
        Response.json({
          data: [
            {
              id: "hexgrad/kokoro-82m",
              name: "Kokoro 82M",
              supported_voices: ["af_heart", "af_bella"],
            },
          ],
        }),
      "openrouter.ai/api/v1/audio/speech": (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        speechBodies.push(body);
        if (body.voice !== "af_heart" && body.voice !== "af_bella") {
          return new Response("unsupported voice", { status: 422 });
        }
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      },
    });

    const settings = createMeetingSettings({ db: f.db, keyWrapper, keyWrappers: [keyWrapper], fetch });
    await settings.ready();

    const saved = await settings.save(
      {
        tts: {
          way: "provider",
          provider: "openrouter",
          apiKey: "sk-or-test-1234",
          model: "hexgrad/kokoro-82m",
        },
      },
      f.owner.id,
    );

    expect(speechBodies[0]).toMatchObject({ model: "hexgrad/kokoro-82m", voice: "af_heart" });
    expect(saved.tts.active).toMatchObject({
      provider: "openrouter",
      model: "hexgrad/kokoro-82m",
      voice: "af_heart",
    });

    const orModels = await settings.models("tts", "openrouter");
    expect(orModels.voices.map((v) => v.id)).toEqual(["af_heart", "af_bella"]);

    const aaiModels = await settings.models("tts", "assemblyai");
    expect(aaiModels.voices.map((v) => v.id)).toContain("aai-kyla");
  });

  test("reuses saved speech key for TTS and persists default Portuguese catalog voice for OpenRouter", async () => {
    f = await setup();
    const keyWrapper = createLocalKeyWrapper(SECRET);
    const speechRequests: Array<{ auth?: string; body: Record<string, unknown> }> = [];
    const modelAuths: Array<string | undefined> = [];

    const fetch = fakeVoiceFetch({
      "openrouter.ai/api/v1/models?output_modalities=speech": (_url, init) => {
        modelAuths.push((init?.headers as Record<string, string> | undefined)?.authorization);
        return Response.json({
          data: [
            {
              id: "hexgrad/kokoro-82m",
              name: "Kokoro 82M",
              supported_voices: ["af_heart", "pf_dora", "af_bella"],
            },
            {
              id: "qwen/qwen-audio-3.1-tts-next",
              name: "Qwen Audio 3.1 TTS Next",
            },
          ],
        });
      },
      "openrouter.ai/api/v1/audio/speech": (_url, init) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        speechRequests.push({ auth, body });
        if (auth !== "Bearer sk-or-shared-7777") {
          return new Response("unauthorized", { status: 401 });
        }
        if (body.model === "hexgrad/kokoro-82m" && !body.voice) {
          return new Response("An explicit voice is required for this TTS provider.", { status: 400 });
        }
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      },
    });

    const speech = createSpeechSettings({ db: f.db, keyWrapper, keyWrappers: [keyWrapper], envEngines: [], fetch });
    await speech.ready();
    await speech.save({ provider: "openrouter", apiKey: "sk-or-shared-7777" }, f.owner.id);

    const settings = createMeetingSettings({ db: f.db, keyWrapper, keyWrappers: [keyWrapper], fetch });
    await settings.ready();

    await expect(
      settings.save({ tts: { way: "provider", provider: "deepgram", reuseSpeechKey: true } }, f.owner.id),
    ).rejects.toMatchObject({ code: "meeting_settings_invalid" });

    const saved = await settings.save(
      {
        tts: {
          way: "provider",
          provider: "openrouter",
          reuseSpeechKey: true,
          model: "hexgrad/kokoro-82m",
        },
      },
      f.owner.id,
    );

    expect(saved.tts.active).toMatchObject({
      way: "provider",
      provider: "openrouter",
      tail: "7777",
      reuseSpeechKey: true,
      model: "hexgrad/kokoro-82m",
      voice: "pf_dora",
    });
    expect(JSON.stringify(saved)).not.toContain("sk-or-shared-7777");
    expect(speechRequests[0]).toMatchObject({
      auth: "Bearer sk-or-shared-7777",
      body: { model: "hexgrad/kokoro-82m", voice: "pf_dora" },
    });

    const [row] = await f.db.select().from(schema.instanceSecrets).where(eq(schema.instanceSecrets.name, "meetings"));
    expect(row).toBeDefined();
    if (!row) throw new Error("missing meetings secret");
    const opened = JSON.parse(await openSecret([keyWrapper], row, "instance-secret|meetings")) as {
      tts: { keys: { openrouter: { apiKey?: string; reuseSpeechKey?: boolean; voice?: string } } };
    };
    expect(opened.tts.keys.openrouter.apiKey).toBeUndefined();
    expect(opened.tts.keys.openrouter.reuseSpeechKey).toBe(true);
    expect(opened.tts.keys.openrouter.voice).toBe("pf_dora");

    // A fresh instance resolving from DB picks up the reused speech key and persisted Portuguese voice at runtime.
    const runtime = createMeetingSettings({ db: f.db, keyWrapper, keyWrappers: [keyWrapper], fetch });
    await runtime.ready();
    const resolved = await runtime.resolveProviders();
    expect(resolved.ttsProvider).toBe("openrouter");
    expect(resolved.ttsVoice).toBe("pf_dora");
    const synthesized = await resolved.tts?.synthesize("olá", "");
    expect(synthesized?.voice).toBe("pf_dora");
    expect(speechRequests.at(-1)).toMatchObject({
      auth: "Bearer sk-or-shared-7777",
      body: { model: "hexgrad/kokoro-82m", voice: "pf_dora" },
    });

    const ttsModels = await runtime.models("tts", "openrouter");
    expect(ttsModels.live).toBe(true);
    expect(modelAuths.some((a) => a === "Bearer sk-or-shared-7777")).toBe(true);

    // Models without fixed voices (like qwen-audio-3.1-tts-next) work without forcing a voice.
    const nextSaved = await runtime.save(
      {
        tts: {
          way: "provider",
          provider: "openrouter",
          reuseSpeechKey: true,
          model: "qwen/qwen-audio-3.1-tts-next",
          voice: "",
        },
      },
      f.owner.id,
    );
    expect(nextSaved.tts.active?.voice).toBeUndefined();
    const nextResolved = await runtime.resolveProviders();
    expect(nextResolved.ttsVoice).toBeUndefined();
    await nextResolved.tts?.synthesize("olá", "");
    expect(speechRequests.at(-1)?.body).not.toHaveProperty("voice");
  });
});

describe("meetings service", () => {
  test("supports N > 4 dynamic agents, LiveKit token generation, channel events, and transcript on end", async () => {
    f = await setup();
    const keyWrapper = createLocalKeyWrapper(SECRET);
    const settings = createMeetingSettings({
      db: f.db,
      keyWrapper,
      keyWrappers: [keyWrapper],
      livekitConfigured: true,
    });
    await settings.ready();

    const extraAgents = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        createAgent(
          f.db,
          f.owner.id,
          f.org.id,
          {
            name: `Agent ${i + 2}`,
            handle: `agent_${i + 2}`,
            model: "claude-sonnet-5-5",
          },
          { model: "claude-sonnet-5-5" },
        ),
      ),
    );
    const allAgentIds = [f.agent.id, ...extraAgents.map((a) => a.id)];
    expect(allAgentIds).toHaveLength(6);

    const events: MeetingChannelEvent[] = [];
    const postedTranscripts: { body: string; meta: Record<string, unknown> }[] = [];
    const audioListeners = new Set<
      (frame: { participantIdentity: string; data: Uint8Array; sampleRate: number }) => void | Promise<void>
    >();
    const roomParticipants: RoomParticipant[] = [];

    const createTransport = (info: { roomName: string; agentId: string }): RoomTransport => {
      const identity = `agent:${info.agentId}`;
      return {
        roomName: info.roomName,
        localIdentity: identity,
        async join(p) {
          roomParticipants.push(p);
        },
        async leave() {
          const idx = roomParticipants.findIndex((p) => p.identity === identity);
          if (idx >= 0) roomParticipants.splice(idx, 1);
        },
        async publishAudio() {},
        subscribeAudio(handler) {
          audioListeners.add(handler);
          return () => audioListeners.delete(handler);
        },
        participants: () => roomParticipants,
      };
    };

    const stt: SttProvider = {
      id: "local",
      supportsStreaming: false,
      async transcribe() {
        return { text: "Hello team, status check?", provider: "local" };
      },
    };
    const tts: TtsProvider = {
      id: "local",
      supportsStreaming: false,
      async synthesize() {
        return { audio: new Uint8Array([1, 2]), mimeType: "audio/pcm", sampleRate: 24_000, provider: "local" };
      },
    };

    const service = createMeetingService({
      db: f.db,
      meetingSettings: settings,
      livekit: {
        url: "wss://livekit.example.com",
        apiKey: "lk_key_123",
        apiSecret: "lk_secret_456_long_enough",
      },
      publishChannelEvent: (_channelId, event) => {
        events.push(event);
      },
      postTranscriptMessage: async ({ body, meta }) => {
        postedTranscripts.push({ body, meta });
      },
      onAgentUtterance: ({ agentId, agentName }) => {
        return agentId === f.agent.id ? `${agentName} reporting ready.` : undefined;
      },
      createTransport,
      createStt: () => stt,
      createTts: () => tts,
      now: () => 1_700_000_000_000,
    });

    const joined = await service.join({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      userName: f.owner.name,
      agentIds: allAgentIds,
    });

    expect(joined.status).toBe("active");
    expect(joined.livekitUrl).toBe("wss://livekit.example.com");
    expect(joined.token?.split(".")).toHaveLength(3);
    const payload = JSON.parse(Buffer.from(joined.token!.split(".")[1]!, "base64url").toString("utf8")) as {
      iss: string;
      sub: string;
      video: { room: string };
    };
    expect(payload.iss).toBe("lk_key_123");
    expect(payload.sub).toBe(`user:${f.owner.id}`);
    expect(payload.video.room).toBe(joined.roomName);

    const coordinator = service.getCoordinator(f.org.id, f.general.id)!;
    expect(coordinator.listAgents()).toHaveLength(6);
    expect(joined.participants.filter((p) => p.isAgent)).toHaveLength(6);

    // Dynamically reduce to 2 agents while keeping coordinator active
    const subset = [f.agent.id, extraAgents[0]!.id];
    const updated = await service.setParticipants({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      agentIds: subset,
    });
    expect(coordinator.listAgents()).toHaveLength(2);
    expect(updated.participants.filter((p) => p.isAgent)).toHaveLength(2);

    // Simulate a human audio frame entering the room
    for (const listener of [...audioListeners]) {
      await listener({
        participantIdentity: `user:${f.owner.id}`,
        data: new Uint8Array([10, 20, 30]),
        sampleRate: 16_000,
      });
    }

    const ended = await service.end({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
    });

    expect(ended.status).toBe("ended");
    expect(ended.transcript.length).toBeGreaterThanOrEqual(2);
    expect(postedTranscripts).toHaveLength(1);
    expect(postedTranscripts[0]?.body).toContain("Hello team, status check?");
    expect(postedTranscripts[0]?.body).toContain("reporting ready.");

    expect(events.map((e) => e.type)).toEqual(["meeting.started", "meeting.participants", "meeting.ended"]);
    expect(JSON.stringify(events[0])).not.toContain(joined.token!);
    expect(await service.get(f.org.id, f.general.id, f.owner.id)).toBeNull();
  });

  test("omits token gracefully when LiveKit credentials are not configured", async () => {
    f = await setup();
    const keyWrapper = createLocalKeyWrapper(SECRET);
    const settings = createMeetingSettings({ db: f.db, keyWrapper, keyWrappers: [keyWrapper] });
    await settings.ready();

    const service = createMeetingService({
      db: f.db,
      meetingSettings: settings,
    });
    const joined = await service.join({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      agentIds: [f.agent.id],
    });
    expect(joined.token).toBeUndefined();
    expect(joined.livekitUrl).toBeUndefined();
    expect(joined.participants.some((p) => p.agentId === f.agent.id)).toBe(true);
    await service.closeAll();
  });

  test("sendAudioTurn transcribes speech, runs N > 4 agents sequentially, synthesizes TTS, and emits transcript events", async () => {
    f = await setup();
    const keyWrapper = createLocalKeyWrapper(SECRET);
    const settings = createMeetingSettings({
      db: f.db,
      keyWrapper,
      keyWrappers: [keyWrapper],
      fetch: fakeVoiceFetch({
        "api.elevenlabs.io/v1/text-to-speech": () => new Response(new Uint8Array([1, 2]), { status: 200 }),
      }),
    });
    await settings.ready();
    await settings.save(
      {
        enabled: true,
        tts: { way: "provider", provider: "elevenlabs", apiKey: "el-tts-secret-4321", voice: "aria" },
      },
      f.owner.id,
    );

    const extraAgents = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        createAgent(
          f.db,
          f.owner.id,
          f.org.id,
          {
            name: `Agent ${i + 2}`,
            handle: `turn_agent_${i + 2}`,
            model: "claude-sonnet-5-5",
          },
          { model: "claude-sonnet-5-5" },
        ),
      ),
    );
    const allAgentIds = [f.agent.id, ...extraAgents.map((a) => a.id)];
    expect(allAgentIds).toHaveLength(6);

    const events: MeetingChannelEvent[] = [];
    const postedTranscripts: { body: string }[] = [];
    const sttCalls: { size: number; mimeType?: string; sampleRate?: number; language?: string }[] = [];
    const ttsCalls: { text: string; voice: string; options?: TtsOptions }[] = [];
    let sttText = "   ";

    const stt: SttProvider = {
      id: "local",
      supportsStreaming: false,
      async transcribe(audio) {
        sttCalls.push({
          size: audio.data.byteLength,
          mimeType: audio.mimeType,
          sampleRate: audio.sampleRate,
          language: audio.language,
        });
        return { text: sttText, provider: "local" };
      },
    };
    const tts: TtsProvider = {
      id: "local",
      supportsStreaming: false,
      async synthesize(text, voice, options) {
        ttsCalls.push({ text, voice, options });
        return {
          audio: new Uint8Array([9, 8, 7]),
          mimeType: "audio/mpeg",
          sampleRate: 24_000,
          provider: "local",
        };
      },
    };

    const historyLengths: number[] = [];
    const service = createMeetingService({
      db: f.db,
      meetingSettings: settings,
      publishChannelEvent: (_channelId, event) => {
        events.push(event);
      },
      postTranscriptMessage: async ({ body }) => {
        postedTranscripts.push({ body });
      },
      onAgentUtterance: async ({ agentId, agentName, history, ctx }) => {
        historyLengths.push(history.length);
        if (agentId === f.agent.id) {
          await ctx.say(`${agentName} copy that.`);
          return undefined;
        }
        return `${agentName} ready.`;
      },
      createStt: () => stt,
      createTts: () => tts,
      now: () => 1_700_000_000_123,
    });

    await expect(
      service.sendAudioTurn({
        orgId: f.org.id,
        channelId: f.general.id,
        userId: f.owner.id,
        audio: new Uint8Array([1, 2, 3]),
      }),
    ).rejects.toBeInstanceOf(NotFoundError);

    await service.join({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      userName: f.owner.name,
      agentIds: allAgentIds,
    });

    // Blank transcription returns null userEntry and empty replies without polluting transcript.
    const emptyTurn = await service.sendAudioTurn({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      userName: f.owner.name,
      audio: new Uint8Array([1, 2]),
    });
    expect(emptyTurn.userEntry).toBeNull();
    expect(emptyTurn.replies).toEqual([]);
    expect(emptyTurn.meeting.transcript).toEqual([]);

    // Real spoken turn across all 6 agents sequentially.
    sttText = "Status update from everyone please.";
    const turn = await service.sendAudioTurn({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      userName: f.owner.name,
      audio: new Uint8Array([4, 5, 6, 7]),
      mimeType: "audio/webm",
      sampleRate: 16_000,
      language: "pt",
    });

    expect(sttCalls[1]).toEqual({
      size: 4,
      mimeType: "audio/webm",
      sampleRate: 16_000,
      language: "pt",
    });
    expect(turn.userEntry).toEqual({
      speakerId: `user:${f.owner.id}`,
      speakerName: f.owner.name,
      isAgent: false,
      text: "Status update from everyone please.",
      timestampMs: 1_700_000_000_123,
    });
    expect(turn.replies).toHaveLength(6);
    expect(historyLengths).toEqual([1, 2, 3, 4, 5, 6]);
    expect(ttsCalls).toHaveLength(6);
    expect(ttsCalls.every((c) => c.voice === "aria")).toBe(true);
    expect(ttsCalls.every((c) => c.options?.format === "mp3")).toBe(true);

    const expectedAudioB64 = Buffer.from(new Uint8Array([9, 8, 7])).toString("base64");
    for (const reply of turn.replies) {
      expect(reply.audioBase64).toBe(expectedAudioB64);
      expect(reply.mimeType).toBe("audio/mpeg");
      expect(reply.sampleRate).toBe(24_000);
      expect(reply.usedFallback).toBe(false);
    }
    expect(turn.replies[0]?.text).toContain("copy that.");
    expect(turn.replies[5]?.text).toBe("Agent 6 ready.");
    expect(turn.meeting.transcript).toHaveLength(7);
    expect(turn.meeting.participants.every((p) => p.state === "listening")).toBe(true);

    const transcriptEvents = events.filter((e) => e.type === "meeting.transcript");
    expect(transcriptEvents).toHaveLength(7);

    const participantStates = events
      .filter(
        (e): e is Extract<MeetingChannelEvent, { type: "meeting.participants" }> => e.type === "meeting.participants",
      )
      .flatMap((e) => e.participants.filter((p) => p.isAgent).map((p) => p.state));
    expect(participantStates).toContain("thinking");
    expect(participantStates).toContain("speaking");
    expect(participantStates).toContain("listening");

    const ended = await service.end({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
    });
    expect(ended.transcript).toHaveLength(7);
    expect(postedTranscripts).toHaveLength(1);
    expect(postedTranscripts[0]?.body).toContain("Status update from everyone please.");
    expect(postedTranscripts[0]?.body).toContain("Agent 6 ready.");
  });

  test("defaultAgentUtterance resolves model='auto' to a concrete model before calling gateway.stream", async () => {
    f = await setup({ reply: () => ({ chunks: ["Auto model reply ready."] }) });
    const keyWrapper = createLocalKeyWrapper(SECRET);
    const settings = createMeetingSettings({ db: f.db, keyWrapper, keyWrappers: [keyWrapper] });
    await settings.ready();

    const autoAgent = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      {
        name: "Auto Voice",
        handle: "auto_voice",
        model: "auto",
        credentialId: f.credential.id,
      },
      { model: "auto" },
    );

    const streamCalls: { agentModel?: string; personId?: string | null }[] = [];
    const gateway: typeof f.gateway = {
      ...f.gateway,
      async stream(call) {
        streamCalls.push({ agentModel: call.agent?.model, personId: call.personId });
        return f.gateway.stream(call);
      },
    };

    const stt: SttProvider = {
      id: "local",
      supportsStreaming: false,
      async transcribe() {
        return { text: "Quick voice question.", provider: "local" };
      },
    };
    const tts: TtsProvider = {
      id: "local",
      supportsStreaming: false,
      async synthesize() {
        return { audio: new Uint8Array([1, 2]), mimeType: "audio/pcm", sampleRate: 24_000, provider: "local" };
      },
    };

    const service = createMeetingService({
      db: f.db,
      meetingSettings: settings,
      gateway,
      createStt: () => stt,
      createTts: () => tts,
      now: () => 1_700_000_001_000,
    });

    await service.join({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      userName: f.owner.name,
      agentIds: [autoAgent.id],
    });

    const turn = await service.sendAudioTurn({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      userName: f.owner.name,
      audio: new Uint8Array([1, 2, 3]),
    });

    const expectedModel = modelForTier("anthropic", "medium");
    if (!expectedModel) throw new Error("expected medium anthropic model");
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0]).toEqual({ agentModel: expectedModel, personId: f.owner.id });
    expect(turn.replies).toHaveLength(1);
    expect(turn.replies[0]?.text).toBe("Auto model reply ready.");
    await service.closeAll();
  });

  test("sendAudioTurn routes directed, room-wide, social, and router-error turns cleanly", async () => {
    f = await setup();
    const keyWrapper = createLocalKeyWrapper(SECRET);
    const settings = createMeetingSettings({ db: f.db, keyWrapper, keyWrappers: [keyWrapper] });
    await settings.ready();

    const leadN8n = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      {
        name: "Lead n8n",
        handle: "lead_n8n",
        role: "Automation Lead",
        model: "claude-sonnet-5-5",
      },
      { model: "claude-sonnet-5-5" },
    );

    let sttText = "";
    let decideImpl: (input: RoutingInput) => Promise<RoutingResult> = async () => ({ agents: [] });
    const routerCalls: RoutingInput[] = [];
    const invokedAgents: string[] = [];

    const stt: SttProvider = {
      id: "local",
      supportsStreaming: false,
      async transcribe() {
        return { text: sttText, provider: "local" };
      },
    };
    const tts: TtsProvider = {
      id: "local",
      supportsStreaming: false,
      async synthesize() {
        return { audio: new Uint8Array([1, 2]), mimeType: "audio/pcm", sampleRate: 24_000, provider: "local" };
      },
    };

    const service = createMeetingService({
      db: f.db,
      meetingSettings: settings,
      router: {
        policy: { ...DEFAULT_ROUTER_POLICY, maxHops: 10 },
        strategy: {
          name: "test-router",
          decide: async (input) => {
            routerCalls.push(input);
            return decideImpl(input);
          },
        },
      },
      onAgentUtterance: ({ agentId, agentName }) => {
        invokedAgents.push(agentId);
        return `${agentName} reply.`;
      },
      createStt: () => stt,
      createTts: () => tts,
      now: () => 1_700_000_002_000,
    });

    await service.join({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      userName: f.owner.name,
      agentIds: [f.agent.id, leadN8n.id],
    });

    // 1. Directed call invokes ONLY Lead n8n.
    sttText = "Lead n8n, check the workflow status.";
    decideImpl = async () => ({
      agents: [
        { agentId: leadN8n.id, score: 0.92 },
        { agentId: f.agent.id, score: 0.08 },
      ],
      needsAgent: 0.95,
      addressee: leadN8n.id,
      forEveryone: 0.05,
    });
    const directed = await service.sendAudioTurn({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      userName: f.owner.name,
      audio: new Uint8Array([1, 2, 3]),
    });
    expect(routerCalls[0]?.message.names).toEqual(["@lead_n8n"]);
    expect(directed.replies.map((r) => r.agentId)).toEqual([leadN8n.id]);
    expect(invokedAgents).toEqual([leadN8n.id]);

    // 2. Room-wide question/greeting with low needsAgent & high forEveryone invokes all active agents.
    invokedAgents.length = 0;
    sttText = "Bom dia pessoal, como estamos hoje?";
    decideImpl = async () => ({
      agents: [
        { agentId: f.agent.id, score: 0.2 },
        { agentId: leadN8n.id, score: 0.2 },
      ],
      needsAgent: 0.24,
      forEveryone: 0.67,
      social: { react: false, emoji: "" },
    });
    const roomWide = await service.sendAudioTurn({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      userName: f.owner.name,
      audio: new Uint8Array([1, 2, 3]),
    });
    expect(roomWide.replies.map((r) => r.agentId)).toEqual([f.agent.id, leadN8n.id]);
    expect(invokedAgents).toEqual([f.agent.id, leadN8n.id]);

    // 3. Pure social acknowledgement stays quiet (0 agents).
    invokedAgents.length = 0;
    sttText = "Valeu, obrigado!";
    decideImpl = async () => ({
      agents: [
        { agentId: f.agent.id, score: 0.05 },
        { agentId: leadN8n.id, score: 0.05 },
      ],
      needsAgent: 0.05,
      forEveryone: 0.05,
      social: { react: true, emoji: "👍" },
    });
    const social = await service.sendAudioTurn({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      userName: f.owner.name,
      audio: new Uint8Array([1, 2, 3]),
    });
    expect(social.userEntry?.text).toBe("Valeu, obrigado!");
    expect(social.replies).toEqual([]);
    expect(invokedAgents).toEqual([]);

    // 4. Router exception falls back gracefully to continuity agent (or named/first) instead of throwing.
    invokedAgents.length = 0;
    sttText = "E qual o próximo passo?";
    decideImpl = async () => {
      throw new Error("router timeout");
    };
    const fallback = await service.sendAudioTurn({
      orgId: f.org.id,
      channelId: f.general.id,
      userId: f.owner.id,
      userName: f.owner.name,
      audio: new Uint8Array([1, 2, 3]),
    });
    // Continuity agent from prior transcript was Lead n8n (last agent entry in transcript).
    expect(fallback.replies.map((r) => r.agentId)).toEqual([leadN8n.id]);
    expect(invokedAgents).toEqual([leadN8n.id]);
    await service.closeAll();
  });
});
