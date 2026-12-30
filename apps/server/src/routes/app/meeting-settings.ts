import {
  isAgentesCloud,
  NotFoundError,
  pinnedOwner,
  type SpeechMeetingSettings,
  ValidationError,
} from "@agenteschat/engine";
import { STT_PROVIDERS, TTS_PROVIDERS } from "@agenteschat/voice";
import { createRoute, z } from "@hono/zod-openapi";
import { apiError, errorResponse } from "../../http/errors";
import { type AppDeps, body, createAppRouter, errors, json, requireSession, security } from "./context";

const KEY_WRITES = { limit: 10, windowMs: 60_000 };
const notFound = "404 for everyone but the installation's pinned owner (ADR 0073), and on squadchat's own servers.";

const WaySchema = z.enum(["here", "server", "provider"]);

const StageKeyViewSchema = z.object({
  provider: z.string(),
  way: WaySchema,
  tail: z.string().nullable(),
  baseUrl: z.string().nullable(),
  model: z.string().nullable(),
  voice: z.string().nullable().optional(),
  language: z.string().nullable().optional(),
  reuseSpeechKey: z.boolean().optional(),
});

const MeetingSettingsViewSchema = z
  .object({
    enabled: z.boolean(),
    fallbackToLocal: z.boolean(),
    livekitConfigured: z.boolean(),
    stt: z.object({
      active: StageKeyViewSchema.nullable(),
      keys: z.array(StageKeyViewSchema),
      speechProviders: z.array(z.enum(STT_PROVIDERS)),
    }),
    tts: z.object({
      active: StageKeyViewSchema.nullable(),
      keys: z.array(StageKeyViewSchema),
    }),
  })
  .openapi("MeetingSettings");

const VoiceOptionSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  language: z.string().optional(),
  gender: z.string().optional(),
});

const MeetingModelsSchema = z
  .object({
    stage: z.enum(["stt", "tts"]),
    provider: z.string(),
    models: z.array(
      z.object({
        id: z.string(),
        label: z.string().optional(),
        supportsStreaming: z.boolean().optional(),
        languages: z.array(z.string()).optional(),
        voices: z.array(VoiceOptionSchema).optional(),
      }),
    ),
    voices: z.array(VoiceOptionSchema),
    live: z.boolean(),
  })
  .openapi("MeetingModels");

const SaveMeetingSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  fallbackToLocal: z.boolean().optional(),
  stt: z
    .object({
      way: WaySchema,
      provider: z.enum(STT_PROVIDERS).optional(),
      apiKey: z.string().trim().min(1).max(512).optional(),
      baseUrl: z.url().max(512).optional(),
      model: z.string().trim().max(200).optional(),
      reuseSpeechKey: z.boolean().optional(),
    })
    .optional(),
  tts: z
    .object({
      way: WaySchema,
      provider: z.enum(TTS_PROVIDERS).optional(),
      apiKey: z.string().trim().min(1).max(512).optional(),
      baseUrl: z.url().max(512).optional(),
      model: z.string().trim().max(200).optional(),
      voice: z.string().trim().max(200).optional(),
      language: z.string().trim().max(20).optional(),
      reuseSpeechKey: z.boolean().optional(),
    })
    .optional(),
});

export function meetingKeyRoutes(deps: AppDeps) {
  const { db, config } = deps;
  const app = createAppRouter(deps);
  app.use("/meeting-settings", requireSession(deps.auth));
  app.use("/meeting-settings/*", requireSession(deps.auth));

  const ownerOnly = async (userId: string): Promise<SpeechMeetingSettings> => {
    const settings = deps.meetingSettings;
    if (!settings || isAgentesCloud(config.PUBLIC_URL) || (await pinnedOwner(db)) !== userId) {
      throw new NotFoundError();
    }
    return settings;
  };

  const allowed = async (userId: string) =>
    (await deps.adapters.rateLimiter.consume(`meeting-settings:${userId}`, KEY_WRITES)).allowed;

  app.openapi(
    createRoute({
      method: "get",
      path: "/meeting-settings",
      tags: ["System"],
      summary: "Realtime voice meeting STT/TTS configuration",
      description: notFound,
      security,
      responses: { 200: json(MeetingSettingsViewSchema), 401: errors[401], 404: errors[404] },
    }),
    async (c) => c.json(await (await ownerOnly(c.get("user").id)).view(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/meeting-settings",
      tags: ["System"],
      summary: "Save realtime voice meeting STT/TTS settings and provider keys",
      description: notFound,
      security,
      request: { body: body(SaveMeetingSettingsSchema) },
      responses: {
        200: json(MeetingSettingsViewSchema),
        ...errors,
        422: errorResponse(
          "The provider refused the key (`provider_key_invalid`), the model or voice (`meeting_model_refused`) or the rest (`meeting_settings_invalid`)",
        ),
        429: errorResponse("Too many tries (`rate_limited`)"),
      },
    }),
    async (c) => {
      const user = c.get("user");
      const settings = await ownerOnly(user.id);
      if (!(await allowed(user.id))) return apiError(c, 429, "rate_limited", "Too many tries. Wait a minute.");
      try {
        return c.json(await settings.save(c.req.valid("json"), user.id), 200);
      } catch (error) {
        if (error instanceof ValidationError) {
          return apiError(c, 422, error.code, error.message);
        }
        throw error;
      }
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/meeting-settings",
      tags: ["System"],
      summary: "Remove a meeting STT/TTS provider key or all meeting settings",
      description: notFound,
      security,
      request: {
        query: z.object({
          stage: z.enum(["stt", "tts"]).optional(),
          provider: z.string().min(1).optional(),
        }),
      },
      responses: { 200: json(MeetingSettingsViewSchema), 401: errors[401], 404: errors[404] },
    }),
    async (c) => {
      const user = c.get("user");
      const settings = await ownerOnly(user.id);
      const query = c.req.valid("query");
      return c.json(await settings.remove(query, user.id), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/meeting-settings/models",
      tags: ["System"],
      summary: "Dynamic models and voices for a meeting STT or TTS provider",
      description: notFound,
      security,
      request: {
        query: z.object({
          stage: z.enum(["stt", "tts"]),
          provider: z.string().min(1),
        }),
      },
      responses: {
        200: json(MeetingModelsSchema),
        401: errors[401],
        404: errors[404],
        422: errorResponse("Unsupported provider (`meeting_settings_invalid`)"),
      },
    }),
    async (c) => {
      const settings = await ownerOnly(c.get("user").id);
      const { stage, provider } = c.req.valid("query");
      try {
        return c.json(await settings.models(stage, provider), 200);
      } catch (error) {
        if (error instanceof ValidationError && error.code === "meeting_settings_invalid") {
          return apiError(c, 422, error.code, error.message);
        }
        throw error;
      }
    },
  );

  return app;
}
