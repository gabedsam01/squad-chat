import { configSchema } from "@agenteschat/config";
import pkg from "../package.json";
import { createVoiceApp } from "./app";
import { createBridge } from "./bridge";
import { createLiveKit } from "./livekit";
import { createLiveKitMedia } from "./media";
import { createVoicePrint } from "./voiceprint";

// Its own few settings, never the server's: no database, no key of any provider.
const config = configSchema
  .pick({
    VOICE_SERVICE_TOKEN: true,
    VOICE_BRIDGE_TOKEN: true,
    VOICE_BRIDGE_URL: true,
    VOICE_SERVICE_PORT: true,
    LIVEKIT_URL: true,
    LIVEKIT_INTERNAL_URL: true,
    LIVEKIT_API_KEY: true,
    LIVEKIT_API_SECRET: true,
  })
  .required()
  .extend({ LIVEKIT_INTERNAL_URL: configSchema.shape.LIVEKIT_INTERNAL_URL })
  .parse(Object.fromEntries(Object.entries(process.env).filter(([, value]) => value)));

const log = {
  warn: (message: string, fields: Record<string, unknown> = {}) =>
    console.warn(JSON.stringify({ level: "warn", message, ...fields })),
};

const print = createVoicePrint();
if (!print) log.warn("no voice print model: other voices in a mic are heard as its person's");

const app = createVoiceApp({
  token: config.VOICE_SERVICE_TOKEN,
  version: pkg.version,
  bridge: createBridge({ url: config.VOICE_BRIDGE_URL, token: config.VOICE_BRIDGE_TOKEN }),
  livekit: createLiveKit({
    publicUrl: config.LIVEKIT_URL,
    url: config.LIVEKIT_INTERNAL_URL,
    apiKey: config.LIVEKIT_API_KEY,
    apiSecret: config.LIVEKIT_API_SECRET,
  }),
  media: createLiveKitMedia(),
  print,
  log,
});

// One call's slip never ends the others.
process.on("unhandledRejection", (error) => log.warn("unhandled rejection", { error: String(error) }));

const server = Bun.serve({ port: config.VOICE_SERVICE_PORT, fetch: app.fetch });
console.info(JSON.stringify({ level: "info", message: "voice service listening", port: server.port }));

for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.once(signal, async () => {
    await app.close().catch(() => undefined);
    await server.stop(true);
    process.exit(0);
  });
