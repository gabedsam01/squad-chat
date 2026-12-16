import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createLiveKitToken } from "@agenteschat/voice";

export interface RoomHook {
  id: string;
  event: string;
  room: string;
  identity: string | null;
}

export interface LiveKit {
  /** The address people's apps join at. */
  readonly publicUrl: string;
  /** The same server as this service reaches it. */
  readonly url: string;
  createRoom(name: string): Promise<void>;
  /** When the room opened (ms); null when there is no such room. */
  roomOpenedAt(name: string): Promise<number | null>;
  deleteRoom(name: string): Promise<boolean>;
  token(input: {
    room: string;
    identity: string;
    name?: string;
    grants?: Record<string, unknown>;
    ttlSeconds?: number;
  }): Promise<string>;
  /** LiveKit's own report of what happened in a room; null when it isn't signed with this server's secret. */
  hook(body: string, authorization: string): RoomHook | null;
}

export function createLiveKit(options: {
  publicUrl: string;
  url?: string;
  apiKey: string;
  apiSecret: string;
  fetch?: typeof fetch;
}): LiveKit {
  const http = options.fetch ?? fetch;
  const { apiKey, apiSecret } = options;
  const url = options.url ?? options.publicUrl;
  const api = url.replace(/^ws/, "http").replace(/\/+$/, "");

  async function call(method: string, body: object, room: string) {
    const token = await createLiveKitToken({
      apiKey,
      apiSecret,
      identity: "voice-service",
      room,
      ttlSeconds: 60,
      grants: { roomJoin: false, roomCreate: true, roomList: true, roomAdmin: true },
    });
    const res = await http(`${api}/twirp/livekit.RoomService/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`LiveKit ${method}: ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  return {
    publicUrl: options.publicUrl,
    url,
    async createRoom(name) {
      await call("CreateRoom", { name, empty_timeout: 300, departure_timeout: 30 }, name);
    },
    async roomOpenedAt(name) {
      const rooms = ((await call("ListRooms", { names: [name] }, name))?.rooms ?? []) as Record<string, unknown>[];
      const room = rooms.find((r) => r.name === name);
      return room ? Number(room.creation_time ?? room.creationTime ?? 0) * 1000 || Date.now() : null;
    },
    async deleteRoom(name) {
      return (await call("DeleteRoom", { room: name }, name)) !== null;
    },
    token: ({ room, identity, name, grants, ttlSeconds }) =>
      createLiveKitToken({ apiKey, apiSecret, room, identity, name, grants, ttlSeconds }),
    hook(body, authorization) {
      const [head = "", payload = "", signature = ""] = authorization.replace(/^Bearer /, "").split(".");
      const want = createHmac("sha256", apiSecret).update(`${head}.${payload}`).digest();
      const given = Buffer.from(signature, "base64url");
      if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
      const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<string, unknown>;
      if (claims.iss !== apiKey || !(Number(claims.exp) * 1000 >= Date.now())) return null;
      if (claims.sha256 !== createHash("sha256").update(body).digest("base64")) return null;
      const said = JSON.parse(body) as {
        id?: string;
        event?: string;
        room?: { name?: string };
        participant?: { identity?: string };
      };
      return {
        id: said.id ?? crypto.randomUUID(),
        event: said.event ?? "",
        room: said.room?.name ?? "",
        identity: said.participant?.identity ?? null,
      };
    },
  };
}
