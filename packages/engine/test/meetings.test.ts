import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import type { RoomParticipant, RoomTransport, SttProvider, TtsProvider } from "@agenteschat/voice";
import {
  createAgent,
  createLocalKeyWrapper,
  createMeetingService,
  createMeetingSettings,
  createSpeechSettings,
  type MeetingChannelEvent,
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
});
