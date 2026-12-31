import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import type { Bridge } from "./bridge";
import { type CallDeps, CallSession, type Log } from "./call";
import type { LiveKit } from "./livekit";
import type { Media } from "./media";

const NewCall = z.object({ callId: z.uuid() });
const NewToken = z.object({
  identity: z.string().regex(/^u:[A-Za-z0-9_-]{1,64}$/),
  name: z.string().max(200),
  publish: z.object({ audio: z.boolean(), video: z.boolean(), screen: z.boolean() }),
});
const NewAgent = z.object({
  agentId: z.uuid(),
  name: z.string().max(200),
  voiceId: z.string().max(200).nullable(),
  voiceSource: z.enum(["auto", "chosen"]).default("chosen"),
  voiceHint: z.enum(["feminine", "masculine"]).default("feminine"),
  takenVoiceIds: z.array(z.string()).default([]),
});
const Say = z.object({ text: z.string().min(1).max(8000) });

const TOKEN_HOURS = 6;
const digest = (s: string) => createHash("sha256").update(s).digest();

/**
 * The voice service the server's calls need (ADR 0298, 9010): LiveKit hosts the rooms, this hears people, gives agents
 * their turn and their voice. shortcut: calls live in this process, so one copy runs; an agent in a call when it
 * restarts is brought back by hand.
 */
export function createVoiceApp(deps: {
  token: string;
  version: string;
  bridge: Bridge;
  livekit: LiveKit;
  media: Media;
  log: Log;
  detector?: CallDeps["detector"];
  print?: CallDeps["print"];
}) {
  const { bridge, livekit, media, log, detector, print } = deps;
  const calls = new Map<string, CallSession>();

  /** The call's session: made for a room that exists, also after this service restarted. */
  async function sessionOf(callId: string) {
    const there = calls.get(callId);
    if (there) return there;
    const openedAt = await livekit.roomOpenedAt(callId);
    if (openedAt === null) return null;
    const made =
      calls.get(callId) ?? new CallSession({ callId, openedAt, bridge, livekit, media, log, detector, print });
    calls.set(callId, made);
    return made;
  }

  async function finish(callId: string) {
    const session = calls.get(callId);
    calls.delete(callId);
    await session?.close();
  }

  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof z.ZodError) return c.json({ error: "invalid_request" }, 400);
    log.warn("voice service call failed", { path: c.req.routePath, error: String(error) });
    return c.json({ error: "unavailable" }, 502);
  });

  // Who came and went is LiveKit's to say: it signs each report with the secret it shares with this service.
  app.post("/livekit", async (c) => {
    const hook = livekit.hook(await c.req.text(), c.req.header("authorization") ?? "");
    if (!hook) return c.json({ error: "unauthorized" }, 401);
    if (!z.uuid().safeParse(hook.room).success) return c.json({ ok: true });
    const { room: callId, identity, id } = hook;
    const joined = hook.event === "participant_joined";
    if (joined || hook.event === "participant_left") {
      if (!identity?.startsWith("u:")) return c.json({ ok: true });
      const event = { id, type: "participant" as const, callId, identity, joined, at: new Date().toISOString() };
      const session = calls.get(callId);
      await (session ? session.report(event) : bridge.events([event]));
    } else if (hook.event === "room_finished") {
      await finish(callId);
      await bridge.events([{ id, type: "room_finished", callId }]);
    }
    return c.json({ ok: true });
  });

  app.use("/v1/*", async (c, next) => {
    const given = (c.req.header("authorization") ?? "").replace(/^Bearer /, "");
    if (!timingSafeEqual(digest(given), digest(deps.token))) return c.json({ error: "unauthorized" }, 401);
    await next();
  });
  app.get("/v1/health", (c) => c.json({ ok: true, version: deps.version }));
  // One's own server: every workspace on it may call once speech is set up, with no limit on voice.
  app.get("/v1/config", async (c) =>
    c.json({ calls: (await bridge.voices()).ready ? "on" : "off", orgs: "all", ownAiOrgs: "all" }),
  );

  app.post("/v1/calls", async (c) => {
    const { callId } = NewCall.parse(await c.req.json());
    await livekit.createRoom(callId);
    await sessionOf(callId);
    return c.json({ ok: true });
  });
  app.get("/v1/calls/:id", async (c) =>
    (await livekit.roomOpenedAt(c.req.param("id"))) === null
      ? c.json({ error: "not_found" }, 404)
      : c.json({ callId: c.req.param("id") }),
  );
  app.delete("/v1/calls/:id", async (c) => {
    const open = await livekit.deleteRoom(c.req.param("id"));
    await finish(c.req.param("id"));
    return open ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
  });
  app.post("/v1/calls/:id/tokens", async (c) => {
    const { identity, name, publish } = NewToken.parse(await c.req.json());
    const ttlSeconds = TOKEN_HOURS * 3600;
    const canPublishSources = [
      ...(publish.audio ? ["microphone"] : []),
      ...(publish.video ? ["camera"] : []),
      ...(publish.screen ? ["screen_share", "screen_share_audio"] : []),
    ];
    const token = await livekit.token({
      room: c.req.param("id"),
      identity,
      name,
      ttlSeconds,
      grants: { canPublish: canPublishSources.length > 0, canPublishSources },
    });
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    return c.json({ url: livekit.publicUrl, token, expiresAt });
  });

  app.post("/v1/calls/:id/agents", async (c) => {
    const join = NewAgent.parse(await c.req.json());
    const session = await sessionOf(c.req.param("id"));
    return session ? c.json(await session.addAgent(join)) : c.json({ error: "not_found" }, 404);
  });
  app.delete("/v1/calls/:id/agents/:agentId", async (c) => {
    await calls.get(c.req.param("id"))?.removeAgent(c.req.param("agentId"));
    return c.json({ ok: true });
  });
  app.post("/v1/calls/:id/agents/:agentId/say", async (c) => {
    const { text } = Say.parse(await c.req.json());
    const session = calls.get(c.req.param("id"));
    if (!session?.has(c.req.param("agentId"))) return c.json({ error: "not_found" }, 404);
    session.say(c.req.param("agentId"), text);
    return c.json({ ok: true });
  });

  app.get("/v1/voices", async (c) => c.json((await bridge.voices()).voices.map(({ id, word }) => ({ id, word }))));
  app.get("/v1/voices/:id/preview", async (c) => {
    const sample = await bridge.sample(c.req.param("id"), c.req.query("lang") ?? "en");
    if (!sample) return c.json({ error: "not_found" }, 404);
    return c.body(sample.body, 200, { "content-type": sample.contentType });
  });

  return {
    fetch: app.fetch,
    async close() {
      await Promise.all([...calls.keys()].map(finish));
    },
  };
}
