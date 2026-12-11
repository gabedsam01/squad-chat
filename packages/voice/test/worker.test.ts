import { describe, expect, test } from "bun:test";
import {
  AgentVoiceWorker,
  type AudioFrame,
  type AudioFrameHandler,
  createLiveKitToken,
  type RoomParticipant,
  type RoomTransport,
  type SttProvider,
  type TranscriptEntry,
  type TtsProvider,
  VoiceRoomCoordinator,
} from "../src/index";

class InMemoryRoomTransport implements RoomTransport {
  readonly published: Array<{ audio: Uint8Array; sampleRate?: number; mimeType?: string }> = [];
  private readonly handlers = new Set<AudioFrameHandler>();
  private readonly roster = new Map<string, RoomParticipant>();

  constructor(
    readonly roomName: string,
    readonly localIdentity: string,
    initialParticipants: RoomParticipant[] = [],
  ) {
    for (const p of initialParticipants) this.roster.set(p.identity, p);
  }

  async join(participant: RoomParticipant): Promise<void> {
    this.roster.set(participant.identity, participant);
  }

  async leave(): Promise<void> {
    this.roster.delete(this.localIdentity);
  }

  async publishAudio(
    audio: Uint8Array,
    options?: { sampleRate?: number; mimeType?: string; channels?: number },
  ): Promise<void> {
    this.published.push({ audio, sampleRate: options?.sampleRate, mimeType: options?.mimeType });
  }

  subscribeAudio(handler: AudioFrameHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  participants(): RoomParticipant[] {
    return [...this.roster.values()];
  }

  async emitFrame(frame: AudioFrame): Promise<void> {
    for (const handler of this.handlers) {
      await handler(frame);
    }
  }
}

describe("createLiveKitToken", () => {
  test("signs valid HS256 JWT matching LiveKit claims verifiable via crypto.subtle", async () => {
    const apiSecret = "secret-key-for-livekit-testing-12345";
    const token = await createLiveKitToken({
      apiKey: "devkey",
      apiSecret,
      identity: "user:ada",
      name: "Ada",
      room: "standup-room",
      ttlSeconds: 600,
      canPublish: true,
      canSubscribe: true,
      metadata: JSON.stringify({ role: "host" }),
      nowSeconds: 1_700_000_000,
    });

    const parts = token.split(".");
    expect(parts.length).toBe(3);
    const [headerB64, payloadB64, sigB64] = parts;

    const header = JSON.parse(Buffer.from(headerB64 ?? "", "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(payloadB64 ?? "", "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
    expect(payload).toEqual({
      iss: "devkey",
      sub: "user:ada",
      nbf: 1_700_000_000,
      exp: 1_700_000_600,
      name: "Ada",
      metadata: JSON.stringify({ role: "host" }),
      video: {
        roomJoin: true,
        room: "standup-room",
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
      },
    });

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(apiSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      "HMAC",
      key,
      Buffer.from(sigB64 ?? "", "base64url"),
      new TextEncoder().encode(`${headerB64}.${payloadB64}`),
    );
    expect(ok).toBe(true);
  });
});

describe("AgentVoiceWorker", () => {
  test("transcribes finalized user utterance, invokes callback, streams TTS, and ignores agent frames", async () => {
    const transport = new InMemoryRoomTransport("room-1", "agent:planner", [
      { identity: "user:ada", name: "Ada", isAgent: false },
      { identity: "agent:other", name: "Other", agentId: "other", isAgent: true },
    ]);

    const sttCalls: Uint8Array[] = [];
    const stt: SttProvider = {
      id: "local",
      supportsStreaming: false,
      async transcribe(input) {
        sttCalls.push(input.data);
        return { text: "Qual é o status?", provider: "local" };
      },
    };

    const tts: TtsProvider = {
      id: "assemblyai",
      supportsStreaming: true,
      async synthesize(text, voice) {
        return {
          audio: new TextEncoder().encode(`${voice}:${text}`),
          mimeType: "audio/pcm",
          sampleRate: 24_000,
          provider: "assemblyai",
        };
      },
      async *synthesizeStream(text) {
        yield new TextEncoder().encode("chunk-1:");
        yield new TextEncoder().encode(text);
      },
    };

    const entries: TranscriptEntry[] = [];
    const worker = new AgentVoiceWorker({
      agentId: "planner",
      agentName: "Planner",
      transport,
      stt,
      tts,
      voice: "aria",
      now: () => 42_000,
      onTranscript: (entry) => entries.push(entry),
      onUserUtterance: async (entry, ctx) => {
        await ctx.say(`Respondendo para ${entry.speakerName}: tudo verde!`);
      },
    });

    await worker.start();
    expect(transport.participants().some((p) => p.identity === "agent:planner" && p.isAgent)).toBe(true);

    // Agent frames are ignored.
    await transport.emitFrame({
      participantIdentity: "agent:other",
      data: new Uint8Array([9, 9]),
      sampleRate: 16_000,
      isFinal: true,
    });
    expect(sttCalls.length).toBe(0);

    // Partial frame buffers until final frame arrives.
    await transport.emitFrame({
      participantIdentity: "user:ada",
      data: new Uint8Array([1, 2]),
      sampleRate: 16_000,
      isFinal: false,
    });
    expect(sttCalls.length).toBe(0);

    await transport.emitFrame({
      participantIdentity: "user:ada",
      data: new Uint8Array([3, 4]),
      sampleRate: 16_000,
      isFinal: true,
    });

    expect(sttCalls).toEqual([new Uint8Array([1, 2, 3, 4])]);
    expect(transport.published.map((p) => new TextDecoder().decode(p.audio))).toEqual([
      "chunk-1:",
      "Respondendo para Ada: tudo verde!",
    ]);
    expect(entries).toEqual([
      {
        speakerId: "user:ada",
        speakerName: "Ada",
        isAgent: false,
        text: "Qual é o status?",
        timestampMs: 42_000,
      },
      {
        speakerId: "agent:planner",
        speakerName: "Planner",
        isAgent: true,
        text: "Respondendo para Ada: tudo verde!",
        timestampMs: 42_000,
      },
    ]);

    await worker.stop();
  });
});

describe("VoiceRoomCoordinator", () => {
  test("supports dynamic N agents (>4) without limit, coordinates floor turns, and logs transcripts", async () => {
    const transports = new Map<string, InMemoryRoomTransport>();
    const speakTimeline: string[] = [];
    let activeSpeakers = 0;
    let maxConcurrentSpeakers = 0;

    const stt: SttProvider = {
      id: "local",
      supportsStreaming: false,
      async transcribe() {
        return { text: "oi", provider: "local" };
      },
    };
    const tts: TtsProvider = {
      id: "local",
      supportsStreaming: false,
      async synthesize(text, voice) {
        activeSpeakers++;
        maxConcurrentSpeakers = Math.max(maxConcurrentSpeakers, activeSpeakers);
        speakTimeline.push(`start:${voice}`);
        await Bun.sleep(5);
        speakTimeline.push(`end:${voice}`);
        activeSpeakers--;
        return { audio: new TextEncoder().encode(text), mimeType: "audio/pcm", sampleRate: 24_000, provider: "local" };
      },
    };

    const coordinator = new VoiceRoomCoordinator({
      roomName: "all-hands",
      stt,
      tts,
      createTransport: (agentId) => {
        const t = new InMemoryRoomTransport("all-hands", `agent:${agentId}`, [
          { identity: "user:theo", name: "Theo", isAgent: false },
        ]);
        transports.set(agentId, t);
        return t;
      },
    });

    // Dynamically add 7 agents (strictly > 4, verifying zero artificial cap).
    const ids = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
    for (const id of ids) {
      await coordinator.addAgent({
        agentId: id,
        agentName: `Agent ${id}`,
        voice: id,
        onUserUtterance: () => `Reply from ${id}`,
      });
    }

    expect(coordinator.listAgents().length).toBe(7);
    expect(transports.size).toBe(7);

    // Concurrent speech requests across all 7 agents serialize cleanly via floor coordination.
    await Promise.all(
      ids.map((id) => coordinator.getAgent(id)?.speak(`hello from ${id}`)),
    );
    expect(maxConcurrentSpeakers).toBe(1);
    expect(speakTimeline.length).toBe(14);
    expect(coordinator.getTranscript().length).toBe(7);

    // Dynamically remove agents.
    expect(await coordinator.removeAgent("a7")).toBe(true);
    expect(await coordinator.removeAgent("a7")).toBe(false);
    expect(coordinator.listAgents().length).toBe(6);

    await coordinator.close();
    expect(coordinator.listAgents().length).toBe(0);
  });
});
