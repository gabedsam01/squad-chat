import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { createVoiceApp } from "../src/app";
import { type Bridge, type BridgeContext, BridgeError, type ServiceVoice, type VoiceEvent } from "../src/bridge";
import { pickVoice } from "../src/call";
import { createLiveKit } from "../src/livekit";
import type { Media } from "../src/media";

const TOKEN = "service-token";
const SECRET = "livekit-secret";
const CALL = "0199aaaa-0000-7000-8000-000000000001";
const ADA = "0199aaaa-0000-7000-8000-0000000000a1";

const VOICES: ServiceVoice[] = [
  { id: "low", word: "Low", gender: "masculine" },
  { id: "soft", word: "Soft", gender: "feminine" },
];

const context: BridgeContext = {
  call: { orgId: "o", channelId: "c", kind: "dm", title: "Ada" },
  agent: { name: "Ada", role: "Support", persona: "Be kind." },
  org: { name: "Acme", context: "" },
  roster: [
    { identity: "u:1", name: "Bia", kind: "person" },
    { identity: `a:${ADA}`, name: "Ada", kind: "agent" },
  ],
  recentChat: [],
};

/** The tests' voices are tones: loud is a voice. */
const byLoudness = (step: Int16Array) => (step.some((v) => Math.abs(v) > 500) ? 0.9 : 0.1);

const until = async (what: () => unknown) => {
  for (let i = 0; i < 400 && !what(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(what()).toBeTruthy();
};

function world() {
  const w = {
    rooms: new Set<string>(),
    events: [] as VoiceEvent[],
    handoffs: [] as unknown[],
    chats: [] as string[],
    spoken: [] as string[],
    states: [] as string[],
    captions: [] as { speaker: string; text: string; final: boolean }[],
    words: "Hi Ada, how are you?",
    answer: ["I'm well, than", "k you. And how ", "are you?"],
    mute: false,
    /** How many sentences the provider refuses before it takes them. */
    busy: 0,
    playMs: 0,
    /** Looks an agent took at whether it may go on, and could not. */
    waited: 0,
    hear: null as null | ((identity: string, pcm: Int16Array) => void),
    closed: 0,
    ready: true,
    people: 1,
    /** Set: the next agent never gets into the room. */
    stuck: false,
    refused: 0,
    deaf: () => {},
    listened: 0,
  };
  const bridge: Bridge = {
    async events(e) {
      if (w.refused > 0 && e.some((x) => x.type === "activity")) {
        w.refused++;
        throw new BridgeError("refused", 409);
      }
      w.events.push(...e);
    },
    context: async () => ({
      ...context,
      roster: [
        ...context.roster,
        ...(w.people > 1 ? [{ identity: "u:2", name: "Caio", kind: "person" as const }] : []),
      ],
    }),
    async *reply() {
      yield* w.answer;
    },
    handoff: async (h) => void w.handoffs.push(h),
    chat: async (c) => void w.chats.push(c.text),
    transcribe: async () => ({ text: w.words, lang: "en" }),
    async synthesize({ text }) {
      if (w.mute || w.busy-- > 0) throw new Error("no credit");
      w.spoken.push(text);
      return { samples: new Int16Array(240), rate: 24_000 };
    },
    sample: async (id) => (id === "soft" ? { body: new ArrayBuffer(2), contentType: "audio/mpeg" } : null),
    voices: async () => ({ ready: w.ready, voices: VOICES }),
  };
  const media: Media = {
    speakAs: async () =>
      w.stuck
        ? new Promise<never>(() => {})
        : {
            async play(_pcm, signal, held) {
              let left = w.playMs;
              for (let at = Date.now(); left > 0 && !signal.aborted; ) {
                await new Promise((r) => setTimeout(r, 5));
                if (held()) w.waited++;
                else left -= Date.now() - at;
                at = Date.now();
              }
              return !signal.aborted;
            },
            data(topic, value) {
              if (topic === "captions") w.captions.push(value as (typeof w.captions)[number]);
            },
            show: (a) => void (a.state && w.states.push(a.state)),
            close: async () => void w.closed++,
          },
    async listen(_join, on) {
      w.hear = on.audio;
      w.listened++;
      w.deaf = () => {
        w.hear = null;
        on.lost();
      };
      return {
        async close() {
          w.hear = null;
        },
      };
    },
  };
  const livekitFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { name?: string; names?: string[]; room?: string };
    const method = String(url).split("/").at(-1);
    if (method === "CreateRoom") w.rooms.add(body.name ?? "");
    if (method === "DeleteRoom" && !w.rooms.delete(body.room ?? "")) return new Response("{}", { status: 404 });
    const rooms = (body.names ?? []).filter((n) => w.rooms.has(n)).map((name) => ({ name, creation_time: "1" }));
    return Response.json({ rooms });
  }) as typeof fetch;
  const livekit = createLiveKit({
    publicUrl: "wss://live.example.com",
    url: "ws://livekit:7880",
    apiKey: "key",
    apiSecret: SECRET,
    fetch: livekitFetch,
  });
  const app = createVoiceApp({
    token: TOKEN,
    version: "t",
    bridge,
    livekit,
    media,
    log: { warn: () => {} },
    detector: () => byLoudness,
  });
  const ask = (method: string, path: string, body?: unknown, token = TOKEN) =>
    app.fetch(
      new Request(`http://voice${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  /** One person's phrase: a second of voice, then quiet. */
  const talk = (identity = "u:1", ms = 1000) => {
    const at = (length: number, level: number) =>
      Int16Array.from({ length: length * 16 }, (_, i) => level * Math.sin((i * 2 * Math.PI * 200) / 16_000));
    w.hear?.(identity, at(400, 10));
    w.hear?.(identity, at(ms, 8000));
    w.hear?.(identity, at(900, 10));
  };
  return Object.assign(w, { app, ask, talk });
}

const join = {
  agentId: ADA,
  name: "Ada",
  voiceId: null,
  voiceHint: "feminine",
  voiceSource: "auto",
  takenVoiceIds: [],
};
let w: ReturnType<typeof world>;
beforeEach(() => {
  w = world();
});
afterEach(() => w.app.close());

const withAda = async () => {
  await w.ask("POST", "/v1/calls", { callId: CALL, orgId: "o", kind: "dm", title: "Ada" });
  const res = await w.ask("POST", `/v1/calls/${CALL}/agents`, join);
  expect(await res.json()).toEqual({ state: "joined", voice: "on", voiceId: "soft" });
  await until(() => w.hear);
};
const heard = () => w.events.flatMap((e) => (e.type === "utterances" ? e.items.map((i) => i.text) : []));

test("only the server's token opens it, and calls are on once speech is set up", async () => {
  expect((await w.ask("GET", "/v1/health", undefined, "other")).status).toBe(401);
  expect(await (await w.ask("GET", "/v1/config")).json()).toEqual({ calls: "on", orgs: "all", ownAiOrgs: "all" });
  w.ready = false;
  expect(await (await w.ask("GET", "/v1/config")).json()).toEqual({ calls: "off", orgs: "all", ownAiOrgs: "all" });
  expect(await (await w.ask("GET", "/v1/voices")).json()).toEqual([
    { id: "low", word: "Low" },
    { id: "soft", word: "Soft" },
  ]);
  expect((await w.ask("GET", "/v1/voices/nope/preview")).status).toBe(404);
});

test("a person gets a way into the room at its public address, for what they may publish", async () => {
  const res = await w.ask("POST", `/v1/calls/${CALL}/tokens`, {
    identity: "u:1",
    name: "Bia",
    kind: "person",
    publish: { audio: true, video: false, screen: false },
  });
  const { url, token } = (await res.json()) as { url: string; token: string };
  expect(url).toBe("wss://live.example.com");
  const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
  expect(claims.video).toMatchObject({ room: CALL, canPublish: true, canPublishSources: ["microphone"] });
  const posing = { identity: `a:${ADA}`, name: "x", publish: { audio: true, video: false, screen: false } };
  expect((await w.ask("POST", `/v1/calls/${CALL}/tokens`, posing)).status).toBe(400);
});

test("a person speaks, the agent answers aloud, and both are written down", async () => {
  await withAda();
  w.talk();
  await until(() => heard().length === 2);
  expect(w.spoken).toEqual(["I'm well, thank you.", "And how are you?"]);
  expect(heard()).toEqual(["Hi Ada, how are you?", "I'm well, thank you. And how are you?"]);
  expect(w.states).toEqual(["listening", "thinking", "speaking", "listening"]);
  expect(w.captions.filter((c) => c.final).map((c) => c.speaker)).toEqual(["u:1", `a:${ADA}`]);
  expect(w.handoffs).toEqual([]);
});

test("real work is handed over in the person's name before the agent says it is on it", async () => {
  await withAda();
  w.words = "Ada, send the report to Caio";
  w.answer = ["[WO", "RK] I'm on it, I'll tell you."];
  w.talk();
  await until(() => heard().length === 2);
  expect(w.handoffs).toEqual([{ callId: CALL, agentId: ADA, speaker: "u:1", text: "Ada, send the report to Caio" }]);
  expect(w.spoken).toEqual(["I'm on it, I'll tell you."]);
});

test("a sentence refused while others were being voiced is asked again on its turn", async () => {
  await withAda();
  w.busy = 2;
  w.talk();
  await until(() => heard().length === 2);
  expect(w.spoken).toEqual(["I'm well, thank you.", "And how are you?"]);
  expect(w.chats).toEqual([]);
});

test("without a voice the answer is written in the conversation", async () => {
  await withAda();
  w.mute = true;
  w.talk();
  await until(() => w.chats.length > 0);
  expect(w.chats).toEqual(["I'm well, thank you. And how are you?"]);
});

test("talking over an agent stops it; what it didn't get to say is not in the transcript", async () => {
  await withAda();
  w.playMs = 5000;
  w.talk();
  await until(() => w.states.includes("speaking"));
  w.words = "Wait, not that";
  w.talk();
  await until(() => heard().includes("I'm well, thank you."));
  expect(heard()).toContain("Wait, not that");
  expect(heard()).not.toContain("I'm well, thank you. And how are you?");
});

test("a voice nobody put into words, an agent's own echo and a faint one behind hold it up at most", async () => {
  await withAda();
  for (const [words, level, waits] of [
    ["", 8000, true],
    ["I'm well, thank you", 8000, true],
    ["And the weather tomorrow", 1000, false],
  ] as const) {
    const before = heard().length;
    w.words = "Hi Ada, how are you?";
    w.playMs = 0;
    w.states.length = 0;
    w.talk();
    w.playMs = 400;
    await until(() => w.states.includes("speaking"));
    w.waited = 0;
    w.words = words;
    const over = Int16Array.from({ length: 800 * 16 }, (_, i) => level * Math.sin(i / 12));
    w.hear?.("u:1", over);
    await new Promise((r) => setTimeout(r, 60));
    w.hear?.("u:1", new Int16Array(900 * 16));
    await until(() => heard().length === before + 2);
    expect(heard().at(-1)).toBe("I'm well, thank you. And how are you?");
    expect(w.waited > 0).toBe(waits);
  }
});

test("a knock on the microphone doesn't stop an agent", async () => {
  await withAda();
  w.playMs = 600;
  w.talk();
  await until(() => w.states.includes("speaking"));
  // As it comes in a call: the quiet that ends the sound is not there yet.
  w.hear?.(
    "u:1",
    Int16Array.from({ length: 200 * 16 }, (_, i) => 8000 * Math.sin(i / 12)),
  );
  await until(() => heard().length === 2);
  expect(heard()[1]).toBe("I'm well, thank you. And how are you?");
});

test("among other people an agent that wasn't called stays quiet", async () => {
  await withAda();
  w.people = 2;
  w.talk();
  await until(() => heard().length === 2);
  w.words = "Caio, did you see the game?";
  w.talk("u:2");
  await until(() => heard().length === 3);
  await new Promise((r) => setTimeout(r, 50));
  expect(w.spoken).toHaveLength(2);
});

test("an agent that can't get into the room doesn't silence the others", async () => {
  await withAda();
  w.stuck = true;
  const bob = { ...join, agentId: ADA.replace(/1$/, "2"), name: "Bob" };
  const joining = w.ask("POST", `/v1/calls/${CALL}/agents`, bob);
  w.talk();
  await until(() => w.spoken.length === 2);
  expect(await (await joining).json()).toMatchObject({ state: "joining" });
});

test("ears that lost the room come back to it while it is open", async () => {
  await withAda();
  w.deaf();
  await until(() => w.listened === 2);
  w.talk();
  await until(() => heard().length === 2);
  w.rooms.delete(CALL);
  w.deaf();
  await new Promise((r) => setTimeout(r, 2200));
  expect(w.listened).toBe(2);
});

test("an event the server refuses is not said again, and holds nothing up", async () => {
  await withAda();
  w.refused = 1;
  w.talk();
  await until(() => heard().length === 2);
  expect(w.refused).toBe(2);
});

test("ending a call that is already gone says so", async () => {
  await withAda();
  expect((await w.ask("DELETE", `/v1/calls/${CALL}`)).status).toBe(200);
  expect(w.events.at(-1)?.type).toBe("transcript_closed");
  expect((await w.ask("DELETE", `/v1/calls/${CALL}`)).status).toBe(404);
});

test("finished work is told once the room is quiet", async () => {
  await withAda();
  expect((await w.ask("POST", `/v1/calls/${CALL}/agents/${ADA}/say`, { text: "The report went out." })).status).toBe(
    200,
  );
  await until(() => w.spoken.includes("The report went out."));
  const other = CALL.replace(/1$/, "2");
  expect((await w.ask("POST", `/v1/calls/${other}/agents/${ADA}/say`, { text: "x" })).status).toBe(404);
});

test("LiveKit's signed reports tell who came and when the room closed; an unsigned one tells nothing", async () => {
  await withAda();
  const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");
  const report = (event: string, secret = SECRET) => {
    const body = JSON.stringify({ id: `h-${event}`, event, room: { name: CALL }, participant: { identity: "u:1" } });
    const claims = {
      iss: "key",
      exp: Date.now() / 1000 + 60,
      sha256: createHash("sha256").update(body).digest("base64"),
    };
    const signed = `${b64('{"alg":"HS256"}')}.${b64(JSON.stringify(claims))}`;
    const authorization = `${signed}.${createHmac("sha256", secret).update(signed).digest("base64url")}`;
    return w.app.fetch(new Request("http://voice/livekit", { method: "POST", headers: { authorization }, body }));
  };
  expect((await report("participant_joined", "wrong")).status).toBe(401);
  expect((await report("participant_joined")).status).toBe(200);
  expect(w.events.at(-1)).toMatchObject({ type: "participant", identity: "u:1", joined: true });
  await report("room_finished");
  expect(w.events.slice(-2).map((e) => e.type)).toEqual(["transcript_closed", "room_finished"]);
  expect(w.closed).toBe(1);
});

test("an agent keeps a voice someone chose, and one picked for it only while it fits its name", () => {
  const ask = { agentId: ADA, name: "Ada", voiceHint: "feminine" as const, takenVoiceIds: [] };
  expect(pickVoice(VOICES, { ...ask, voiceId: "low", voiceSource: "chosen" })).toBe("low");
  expect(pickVoice(VOICES, { ...ask, voiceId: "low", voiceSource: "auto" })).toBe("soft");
  expect(pickVoice(VOICES, { ...ask, voiceId: "gone", voiceSource: "chosen" })).toBe("soft");
  expect(pickVoice([], { ...ask, voiceId: null, voiceSource: "auto" })).toBe("default");
});
