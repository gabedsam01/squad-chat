export interface BridgeContext {
  call: { orgId: string; channelId: string; kind: "dm" | "channel"; title: string };
  agent: { name: string; role: string; persona: string };
  org: { name: string; context: string };
  roster: { identity: string; name: string; kind: "person" | "agent" }[];
  recentChat: { identity: string; text: string; at: string }[];
}

export type ReplyMessage = { role: "user" | "assistant"; content: string };

export type VoiceEvent =
  | { id: string; type: "participant"; callId: string; identity: string; joined: boolean; at: string }
  | {
      id: string;
      type: "agent_state";
      callId: string;
      agentId: string;
      state: "joining" | "joined" | "left";
      voice: "on" | "capped";
    }
  | { id: string; type: "activity"; callId: string; at: string }
  | {
      id: string;
      type: "utterances";
      callId: string;
      items: { speaker: string; startMs: number; endMs: number; text: string; lang: string | null }[];
    }
  | { id: string; type: "transcript_closed"; callId: string }
  | { id: string; type: "room_finished"; callId: string };

export interface ServiceVoice {
  id: string;
  word: string;
  gender: "feminine" | "masculine" | null;
}

/** Mono 16-bit samples. */
export interface Pcm {
  samples: Int16Array;
  rate: number;
}

/** The server's side of a call (`/api/voice/v1`, ADR 0298 and 9010). It holds every key: this service has none. */
export interface Bridge {
  events(events: VoiceEvent[]): Promise<void>;
  context(callId: string, agentId: string): Promise<BridgeContext>;
  /** The agent's answer, as it is written. */
  reply(
    input: {
      callId: string;
      agentId: string;
      speaker?: string;
      system: string;
      messages: ReplyMessage[];
      maxTokens: number;
    },
    signal: AbortSignal,
  ): AsyncIterable<string>;
  handoff(input: { callId: string; agentId: string; speaker: string; text: string }): Promise<void>;
  chat(input: { callId: string; agentId: string; text: string }): Promise<void>;
  transcribe(wav: Uint8Array<ArrayBuffer>): Promise<{ text: string; lang: string | null }>;
  synthesize(input: { text: string; voiceId: string | null }, signal?: AbortSignal): Promise<Pcm>;
  sample(voiceId: string, lang: string): Promise<{ body: ArrayBuffer; contentType: string } | null>;
  /** `ready`: both sides of speech are set up and on. */
  voices(): Promise<{ ready: boolean; voices: ServiceVoice[] }>;
}

export class BridgeError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

export function createBridge(options: { url: string; token: string; fetch?: typeof fetch }): Bridge {
  const http = options.fetch ?? fetch;
  const base = `${options.url.replace(/\/+$/, "")}/api/voice/v1`;

  async function send(method: string, path: string, body?: unknown, signal?: AbortSignal, timeoutMs = 20_000) {
    const raw = body instanceof Uint8Array;
    const limit = AbortSignal.timeout(timeoutMs);
    const res = await http(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${options.token}`,
        ...(body === undefined ? {} : { "content-type": raw ? "audio/wav" : "application/json" }),
      },
      body: body === undefined ? undefined : raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new BridgeError(`${method} ${path.split("?")[0]}: ${res.status}`, res.status);
    }
    return res;
  }

  return {
    async events(events) {
      await send("POST", "/events", { events });
    },
    async context(callId, agentId) {
      return (await (await send("GET", `/calls/${callId}/context?agentId=${agentId}`)).json()) as BridgeContext;
    },
    async *reply(input, signal) {
      const res = await send("POST", "/reply", input, signal, 60_000);
      let left = "";
      if (!res.body) return;
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        const lines = (left + chunk).split("\n");
        left = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const part = JSON.parse(line) as { delta?: string; done?: boolean; error?: string };
          if (part.error) throw new BridgeError(`reply: ${part.error}`, 502);
          if (part.delta) yield part.delta;
          if (part.done) return;
        }
      }
    },
    async handoff(input) {
      await send("POST", "/handoff", input);
    },
    async chat(input) {
      await send("POST", "/chat", input);
    },
    async transcribe(wav) {
      return (await (await send("POST", "/speech/transcribe", wav, undefined, 30_000)).json()) as {
        text: string;
        lang: string | null;
      };
    },
    async synthesize(input, signal) {
      const res = await send("POST", "/speech/synthesize", input, signal, 30_000);
      const bytes = await res.arrayBuffer();
      return {
        samples: new Int16Array(bytes, 0, bytes.byteLength >> 1),
        rate: Number(res.headers.get("x-sample-rate")) || 24_000,
      };
    },
    async sample(voiceId, lang) {
      try {
        const res = await send(
          "GET",
          `/speech/voices/${encodeURIComponent(voiceId)}/sample?lang=${encodeURIComponent(lang)}`,
        );
        return { body: await res.arrayBuffer(), contentType: res.headers.get("content-type") ?? "audio/mpeg" };
      } catch (error) {
        if (error instanceof BridgeError && error.status === 404) return null;
        throw error;
      }
    },
    async voices() {
      return (await (await send("GET", "/speech/voices")).json()) as { ready: boolean; voices: ServiceVoice[] };
    },
  };
}
