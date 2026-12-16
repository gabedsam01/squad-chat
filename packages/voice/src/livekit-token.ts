export interface LiveKitTokenOptions {
  apiKey: string;
  apiSecret: string;
  identity: string;
  name?: string;
  room: string;
  ttlSeconds?: number;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
  metadata?: string;
  /** More of LiveKit's own video grants (`hidden`, `canUpdateOwnMetadata`, `roomCreate`, …). */
  grants?: Record<string, unknown>;
  nowSeconds?: number;
}

const encoder = new TextEncoder();

function encodeBase64Url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return Buffer.from(bytes).toString("base64url");
}

/**
 * Signs an HS256 LiveKit access token using Web Crypto (`crypto.subtle`) with zero external dependencies.
 */
export async function createLiveKitToken(options: LiveKitTokenOptions): Promise<string> {
  const { apiKey, apiSecret, identity, room } = options;
  if (!apiKey) throw new Error("createLiveKitToken requires apiKey");
  if (!apiSecret) throw new Error("createLiveKitToken requires apiSecret");
  if (!identity) throw new Error("createLiveKitToken requires identity");
  if (!room) throw new Error("createLiveKitToken requires room");

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = options.ttlSeconds ?? 3600;
  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw new Error("createLiveKitToken ttlSeconds must be a positive number");
  }

  const header = encodeBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = encodeBase64Url(
    JSON.stringify({
      iss: apiKey,
      sub: identity,
      nbf: now,
      exp: now + Math.floor(ttl),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      video: {
        roomJoin: true,
        room,
        canPublish: options.canPublish ?? true,
        canSubscribe: options.canSubscribe ?? true,
        canPublishData: options.canPublishData ?? true,
        ...options.grants,
      },
    }),
  );

  const signingInput = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  return `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`;
}
