import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { CommandProfile } from "@agenteschat/adapters/command-policy";
import type {
  AgentScope,
  BrainColdCause,
  BrainEffort,
  BrainStallPhase,
  BrainTurnTimings,
  BrainWarmReply,
  BrainWarmRequest,
} from "@agenteschat/adapters/machine-protocol";
import { freshPromptOf, isAccountId } from "@agenteschat/adapters/machine-protocol";
import { antigravityTakesEffort, cliVersionAtLeast } from "@agenteschat/providers/plans";
import {
  ACCOUNT_MISSING_MESSAGE,
  ACCOUNT_SIGNED_OUT,
  type AccountFolders,
  type AccountGrant,
  accountEnv,
  accountSignIn,
  withoutContainers,
  withoutSignIns,
} from "./accounts";
import { ACP_METHOD_NOT_FOUND, ACP_PROTOCOL_VERSION, AcpConnection, AcpError } from "./acp";
import { AGY_CHAT_AGENT, acquireAgyHomeLock, prepareAgyHome } from "./agy-home";
import { AgySandbox, type AgySandboxState, agySandboxFile } from "./agy-sandbox";
import { awakeClock } from "./awake";
import { LIMIT_TEXT } from "./brain";
import {
  type CodexBrainEvent,
  CodexThreads,
  chatFolder,
  codexProfileOf,
  codexThreadKey,
  forgetAnswer,
  type SpokenAnswer,
} from "./brain-codex";
import { CODEX_APP_IDLE_MS, CODEX_APP_MAX_PROCESSES } from "./brain-codex-app";
import { cursorPrompt } from "./brain-cursor";
import { acpProblem, OpencodeTurnReader, opencodeBridge, opencodePrompt } from "./brain-opencode";
import { ConsoleDecoder } from "./console-text";
import { RunnerError } from "./errors";
import { killTree } from "./exec";
import { AGY_BIN, cachedAgyVersion, cliSpawn, envValue, resolveCommand } from "./executors";
import { CODEX_MCP_ENV, CODEX_MCP_SERVER, type McpTaskInfo, newMcpToken, redactDeep, toolLabel } from "./mcp";
import { isInside, resolveForAgent } from "./paths";
import { resetFromWords } from "./plan-usage";
import type { Spawn } from "./scope-gate";
import { agentSecrets } from "./secrets";
import { createSilenceWatchdog, type WatchdogPhase } from "./silence-watchdog";
import { turnEnv } from "./stream-redact";

/**
 * The Antigravity branch of `brain.turn` (protocol 44, ADR 0143): one agent turn as one run of Google's Antigravity
 * CLI (`agy -p --output-format stream-json`), its NDJSON read here: `init` (the conversation and every tool), then
 * `step_update`s (the reply's text deltas, each tool step with its call and output, per-step usage), then `result`.
 * Flags and shapes as antigravity.google/docs/cli/headless and cli/reference list them, read 2026-11-04.
 *
 * - Always an account, on Linux: its folder is the CLI's whole `HOME` (`agy-home.ts`), prepared before every turn
 *   (settings, our MCP server alone, Lodi's agent; anything an earlier turn planted removed). The run and its token
 *   reach our server through the env it inherits, so the account's turns of several agents share one config. One
 *   root keeps for all agents (protocol 58) is the agent's own folder for it instead, with a copy of root's sign-in
 *   for as long as the agent's turns on it run (a worker killed mid-turn leaves it until the agent's next one starts).
 * - The chat: `init` names the conversation; our session → that conversation lives in
 *   `<runner home>/brain/antigravity-chats.json` (per account), resumed with `--conversation`. A new chat leads its
 *   prompt with the engine's context (`cursorPrompt`); a resume that comes back as another conversation (the CLI
 *   only warns on one it doesn't know) is stopped at `init` and started again with the context.
 * - ADR 0053 §3: every turn runs with `--sandbox` (terminal commands in the CLI's sandbox: the turn's folder and temp,
 *   no network) and the account's `proceed-in-sandbox`; `work` adds `--mode accept-edits` (edits in the workspace
 *   without asking), `plan` doesn't (an edit needs an approval nobody gives in headless mode, so it is refused).
 * - `chat` (the team's right hand, ADR 0137 §4): `--agent agenteschat-chat` (no built-in tool, no commands, never a
 *   subagent), in an empty folder with none of the agent's secrets. `antigravityChatBreach` kills the turn on an
 *   `init` listing any tool but our server's, on anything before `init` but the CLI's word that it couldn't start, on a
 *   tool step that isn't ours and on a subagent.
 * - Our server's calls are not repeated as `tool_call`: the engine ran them. The CLI's own tools are, as what the turn
 *   tried. Usage is the plan's (`source: "plan"`): the turn's `agent_response` steps summed (`result.usage` counts
 *   the whole conversation).
 * - A failed turn exits non-zero; a model or agent failure exits 3 with an `AGY_ERROR: {…}` line on stderr (its
 *   canonical status, HTTP or gRPC code, retryability): quota and rate limits are `plan_limit`, a refused sign-in
 *   `not_logged_in`.
 * - No live steering: `-p` takes nothing mid-turn (`brain.steer` answers `unsupported`).
 * - A command the CLI may not run (it would leave the sandbox, or the sandbox doesn't start on this computer:
 *   `agy-sandbox.ts`) ends a headless turn there and then, as a success with nothing said. The turn goes on in the
 *   same conversation, told to use our `run_code` (`REFUSED_COMMAND`), and where the sandbox is known not to start
 *   each turn is told before it tries (`NO_TERMINAL`).
 */

const KILL_GRACE_MS = 5000;

const USE_RUN_CODE = `with \`run_code\` of ${CODEX_MCP_SERVER} (\`find_tools\` brings it when it isn't listed)`;
/** Ahead of a turn's prompt on a computer where the CLI's terminal sandbox doesn't start. */
const NO_TERMINAL = `[Your computer: your own terminal (\`run_command\`) doesn't run here, and trying it ends your turn. Run every command ${USE_RUN_CODE}.]`;
/** What a turn a refused command ended is told, to go on. */
const REFUSED_COMMAND = `[Your computer: your terminal refused that command, and nobody can allow it from here. Go on with what you were doing: run it ${USE_RUN_CODE}, or do without it, and finish the request. Don't mention this unless it keeps you from finishing.]`;
/** How many times one turn goes on after a refused command. */
const REFUSED_MAX = 3;

/** `brain.turn` with `kind: "antigravity"`. */
export interface AntigravityBrainTurnRequest {
  runId: string;
  kind: "antigravity";
  /** The zone of the turn's "Now" (`turnZoneEnv`). */
  timeZone?: string;
  session: { id: string; resume: boolean };
  cwd?: string;
  model?: string;
  system: string;
  prompt: string;
  /** `FRESH_PROMPT_PROTOCOL`: the turn as a new session reads it (`freshPromptOf`). */
  promptFresh?: string;
  mcp: { token: string; url?: string; tools?: string };
  agent?: AgentScope;
  account?: string;
  effort?: BrainEffort;
  permissions?: { mode?: "plan" | "work" | "chat" };
  keepAlive?: boolean;
}

/** Where our session → conversation ids live in the runner home. */
export const antigravityChatsFile = (runnerHome: string) => path.join(runnerHome, "brain", "antigravity-chats.json");

/** The env name our bridge's run id comes through (`agentes-runner mcp` with no `--run` reads it). */
export const AGY_RUN_ENV = "AGENTES_MCP_RUN";

/**
 * A tool of our server, as the CLI may name it: `agenteschat_agentes__post_message`, `…/post_message`,
 * `mcp_agenteschat_agentes_post_message`. Anything else is the CLI's own.
 */
const OURS = new RegExp(`^(?:mcp[_.:/-]{1,2})?${CODEX_MCP_SERVER}(?:__|[_.:/-])[\\w.-]+$`);
export const isOurAgyTool = (name: unknown) => typeof name === "string" && OURS.test(name);

/**
 * A tool step calling our MCP server: directly by name, or via Antigravity CLI 1.5.x's lazy MCP wrapper
 * `call_mcp_tool` targeting our server alone (`parameters.ServerName === CODEX_MCP_SERVER`).
 */
export function isOurAgyToolCall(name: unknown, info?: Record<string, unknown> | null): boolean {
  if (isOurAgyTool(name)) return true;
  if (name !== "call_mcp_tool" || !info) return false;
  if (isRecord(info.parameters)) return info.parameters.ServerName === CODEX_MCP_SERVER;
  return info.ServerName === CODEX_MCP_SERVER;
}

function isSubagentAgyTool(name: unknown): boolean {
  return typeof name === "string" && /(?:^|[:/_.-])(?:spawn|invoke)[_-]?(?:subagent|agent)|^subagent$/i.test(name);
}

/** A `result` that says the CLI refused a command nobody was there to allow. */
const deniedCommand = (result: Record<string, unknown>) =>
  Array.isArray(result.denied_actions) && result.denied_actions.some((a) => isRecord(a) && a.action === "command");

/** A server's name, spelling aside. */
const plainName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
/** Our server as a model misspells it: other case or separators, or half of the name. */
const OURS_MISSPELT = new Set([CODEX_MCP_SERVER, ...CODEX_MCP_SERVER.split("_")].map(plainName));

/**
 * A `call_mcp_tool` the model wrote wrong: no server named, or ours misspelt. The CLI, whose one server is ours,
 * reports the step (`ACTIVE`), refuses the call (`ERROR`: "missing property 'ServerName'", "not enabled for server …")
 * and the model writes it again (seen on 1.5.14 and 1.6.4). In any other state it was answered, by nobody we can name.
 */
function refusedAgyCall(name: unknown, info: Record<string, unknown> | null, state: unknown): boolean {
  if (name !== "call_mcp_tool" || (state !== "ACTIVE" && state !== "ERROR")) return false;
  const server = isRecord(info?.parameters) ? info.parameters.ServerName : undefined;
  return typeof server !== "string" || !server.trim() || OURS_MISSPELT.has(plainName(server));
}

/** The tool a step used, as the error says it: a `call_mcp_tool` with the server and the tool it named. */
function agyToolLabel(name: unknown, info: Record<string, unknown> | null): string {
  const label = toolLabel(name) || "unknown";
  if (name !== "call_mcp_tool") return label;
  const { ServerName, ToolName } = isRecord(info?.parameters) ? info.parameters : {};
  const asked = toolLabel(ServerName, ToolName);
  return asked ? `${label}: ${asked}` : label;
}

/** A turn that never started (an unknown model or conversation, an effort refused): one `result`, with no `init`. */
const agyNeverStarted = (ev: Record<string, unknown>) =>
  ev.event === "result" && isRecord(ev.result) && ev.result.status === "ERROR" && !ev.result.num_turns;
/**
 * A model that takes none (`antigravityTakesEffort`: a slug that names its level, a Neon model, an Orchestrator) gets
 * none: `agy` refuses `--effort` beside them ("--model %s conflicts with --effort=%s", CLI 1.5.9).
 */
const LEVEL_IN_SLUG = /-(?:low|medium|high|xhigh|max)$/;

/** `--effort`: low, medium, high, xhigh, or max (agy 1.5.9+); a model that takes none gets none. */
const agyEffort = (effort?: BrainEffort, model?: string) => (antigravityTakesEffort(model) ? effort : undefined);

/**
 * The model and `--effort` for a turn, from the slugs `agy models` lists when they're known: the level is picked by
 * slug (`gemini-4-neon` + `xhigh` → `gemini-4-neon-xhigh`), and a listed model takes no `--effort` (an Orchestrator
 * has no level at all and the CLI refuses it). A model that isn't listed keeps the slug rule.
 */
function agyPick(
  model?: string,
  effort?: BrainEffort,
  listed?: readonly string[],
): { model?: string; effort?: BrainEffort } {
  if (model && listed?.length) {
    if (effort && listed.includes(`${model}-${effort}`)) return { model: `${model}-${effort}` };
    if (listed.includes(model)) return { model };
  }
  const e = agyEffort(effort, model);
  return { ...(model ? { model } : {}), ...(e ? { effort: e } : {}) };
}

/** The CLI refusing `--effort` for a model: "Effort isn't adjustable for …" (1.5.x), "--effort is not supported …". */
export const AGY_EFFORT_REFUSED = /effort(?: isn't adjustable| is not supported)/i;

/** Whether pooled `agy acp` is supported for this CLI version, mode and OS (`>= 1.5.26`, non-chat, non-Windows). */
export function canPoolAntigravity(
  version?: string | null,
  opts?: { chat?: boolean; platform?: NodeJS.Platform },
): boolean {
  return (
    cliVersionAtLeast(version, "1.5.26") === true && !opts?.chat && (opts?.platform ?? process.platform) !== "win32"
  );
}

/** The `agy` arguments for one turn (all option flags precede `-p <prompt>` because `-p` consumes the next token). */
export function antigravityTurnArgs(input: {
  prompt: string;
  chat?: string;
  model?: string;
  effort?: BrainEffort;
  /** The slugs `agy models` lists to the account (`agyPick`). */
  listed?: readonly string[];
  /** Retry after the CLI refused `--effort` for the model. */
  noEffort?: boolean;
  profile?: CommandProfile;
  /** The team's right hand: our server's tools alone. */
  locked?: boolean;
  /** Installed `agy --version` line for gating `--settings` (>= 1.5.24). */
  version?: string | null;
  /**
   * Folders the agent may use besides the turn's (`--add-dir` each, as Claude Code's): outside the workspace, the
   * CLI's sandbox doesn't see them and headless mode refuses reading them.
   */
  addDirs?: string[];
}): string[] {
  const picked = agyPick(input.model, input.effort, input.listed);
  const effort = input.noEffort ? undefined : picked.effort;
  const chatSettings =
    input.locked && cliVersionAtLeast(input.version, "1.5.24") === true
      ? [
          "--settings",
          JSON.stringify({
            allowNonWorkspaceAccess: false,
            enableTerminalSandbox: true,
            useG1Credits: false,
            artifactReviewPolicy: "always-proceed",
          }),
        ]
      : [];
  return [
    "--output-format",
    "stream-json",
    "--sandbox",
    "--disable-slash-commands",
    ...(input.locked
      ? ["--agent", AGY_CHAT_AGENT, ...chatSettings]
      : input.profile === "plan"
        ? ["--mode", "plan"]
        : ["--mode", "accept-edits"]),
    ...(picked.model ? ["--model", picked.model] : []),
    ...(effort ? ["--effort", effort] : []),
    ...(input.chat ? ["--conversation", input.chat] : []),
    ...(input.locked ? [] : (input.addDirs ?? []).flatMap((d) => ["--add-dir", d])),
    "-p",
    input.prompt,
  ];
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A `chat` turn's guard (protocol 44), line by line: `init` must either confirm our locked chat agent or list our
 * server's tools alone, nothing may come before it but the CLI's word that it couldn't start, and no step may be a
 * tool that isn't ours (`refusedAgyCall` aside: nothing ran) or a subagent. Null when the line is fine. Without a
 * `bridge` no tool is ours.
 */
export function antigravityChatBreach(ev: Record<string, unknown>, sawInit: boolean, bridge = true): string | null {
  const stop = (why: string) => `${why}, so the turn stopped.`;
  if (ev.event === "init") {
    const init = isRecord(ev.init) ? ev.init : undefined;
    const tools = init?.tools;
    if (!Array.isArray(tools)) return "The Antigravity CLI didn't list its tools, so the turn stopped before it began.";
    // Antigravity CLI 1.5.x lists its static built-in catalog in `init.tools` even when `--agent agenteschat-chat`
    // strips built-in tools from the prompt; require the locked agent name and keep guarding every tool step below.
    if (init?.agent === AGY_CHAT_AGENT) return null;
    const theirs = tools.filter((t) => !(bridge && isOurAgyTool(t))).map((t) => String(t).slice(0, 64));
    if (theirs.length === 0) return null;
    return `The Antigravity CLI offers tools of its own here (${theirs.slice(0, 8).join(", ")}), so the turn stopped before it could use them.`;
  }
  if (!sawInit) return agyNeverStarted(ev) ? null : stop("The Antigravity CLI answered before listing its tools");
  if (ev.event !== "step_update") return null;
  const step = isRecord(ev.step_update) ? ev.step_update : {};
  if (step.subagent_info !== undefined) return stop("The Antigravity CLI started another agent");
  const info = isRecord(step.tool_info) ? step.tool_info : null;
  const name = step.tool_name ?? info?.name;
  if (step.step_type !== "tool" && name === undefined) return null;
  if (bridge && (isOurAgyToolCall(name, info) || refusedAgyCall(name, info, step.state))) return null;
  return stop(`The Antigravity CLI used a tool${bridge ? " of its own" : ""} (${agyToolLabel(name, info)})`);
}

/** `AGY_ERROR: {…}` on stderr (CLI 1.2.x+): what it says, limit/auth flags, and explicit retryability. */
export function parseAgyError(
  stderr: string,
): { message: string; limit: boolean; auth: boolean; retryable?: boolean } | null {
  const line = stderr
    .split("\n")
    .reverse()
    .find((l) => l.startsWith("AGY_ERROR:"));
  if (!line) return null;
  let o: Record<string, unknown> = {};
  try {
    const v = JSON.parse(line.slice("AGY_ERROR:".length).trim());
    if (isRecord(v)) o = v;
  } catch {
    return { message: line.slice(0, 500), limit: false, auth: false };
  }
  const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
  const msgStatus = `${str(o.status)} ${str(o.canonical_status)} ${str(o.code)} ${str(o.http_status)}`.trim();
  const status = `${msgStatus} ${str(o.reason)}`;
  const raw = line.slice("AGY_ERROR:".length).trim();
  const message = (str(o.message) || str(o.error) || msgStatus || raw).slice(0, 500);
  const nonRetryable = o.retryable === false || /NON_RETRYABLE_QUOTA_EXCEEDED/i.test(status);
  return {
    message,
    limit:
      /RESOURCE_EXHAUSTED|QUOTA_EXCEEDED|NON_RETRYABLE_QUOTA_EXCEEDED|\b429\b/i.test(status) || AGY_LIMIT.test(message),
    auth: /UNAUTHENTICATED|\b401\b/i.test(status) || AGY_AUTH.test(message),
    ...(nonRetryable ? { retryable: false } : {}),
  };
}

/** Gemini Enterprise prepaid wallet empty: permanent failure without account rotation or sign-out. */
export const AGY_WALLET_EMPTY =
  /prepaid (?:balance|wallet).*(?:insufficient|empty)|insufficient prepaid|organization'?s prepaid/i;

const AGY_LIMIT =
  /quota|rate.?limit|usage limit|resource.?exhausted|weekly limit|(?:five|5).?hour limit|out of credits|insufficient credits/i;
/** The CLI can't sign in (signed out, a refused token). */
export const AGY_AUTH =
  /auth(?:entication)? (?:required|failed)|not (?:authenticated|logged in|signed in)|unauthenticated|unauthori[sz]ed|\b401\b|invalid (?:token|credentials|grant)/i;
/**
 * Signed in, but the Google account's plan doesn't include the CLI (no license, not entitled or eligible). Never a
 * sign-out: one would mark the account signed out on the computer, and signing in again with it ends the same way.
 */
export const AGY_NO_PLAN =
  /licen[cs]e|entitle(?:d|ment)|(?:not |in)eligible|(?:doesn't|does not|don't|do not) have (?:an? )?(?:valid |active )?(?:subscription|plan)/i;

/**
 * How a turn that went wrong ends: prepaid wallet empty as non-retryable `account_disabled` before limits; `limit` then
 * `plan_limit`; `AGY_NO_PLAN` as `account_disabled` (403); `not_logged_in`; or `antigravity_failed`.
 */
export function antigravityProblem(
  problem: string,
  o: { worked?: boolean; limit?: boolean; auth?: boolean; retryable?: boolean; now?: number } = {},
): CodexBrainEvent[] {
  if (AGY_WALLET_EMPTY.test(problem)) {
    return [
      {
        type: "error",
        code: "antigravity_failed",
        message: problem,
        retryable: false,
        cause: "account_disabled",
        httpStatus: 403,
      },
    ];
  }
  if (o.limit || AGY_LIMIT.test(problem) || LIMIT_TEXT.test(problem)) {
    const resetsAt = resetFromWords(problem, o.now);
    return [
      { type: "limit", ...(resetsAt ? { resetsAt } : {}) },
      {
        type: "error",
        code: "plan_limit",
        message: problem,
        retryable: o.retryable ?? true,
        worked: o.worked ?? false,
      },
    ];
  }
  if (AGY_NO_PLAN.test(problem)) {
    return [
      {
        type: "error",
        code: "antigravity_failed",
        message: problem,
        retryable: false,
        cause: "account_disabled",
        httpStatus: 403,
      },
    ];
  }
  if (o.auth || AGY_AUTH.test(problem))
    return [{ type: "error", code: "not_logged_in", message: problem, retryable: true }];
  return [{ type: "error", code: "antigravity_failed", message: problem, retryable: o.retryable ?? true }];
}

const tokens = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/** One usage record as ours: every input token (the CLI's input may already leave the cache out), output with thinking. */
function usageOf(u: Record<string, unknown>) {
  const input = tokens(u.input_tokens);
  const cacheRead = tokens(u.cache_read_tokens);
  return { input: input >= cacheRead ? input : input + cacheRead, output: tokens(u.output_tokens), cacheRead };
}

export interface AntigravityTurnInput {
  runId: string;
  sessionId: string;
  cwd: string;
  model?: string;
  effort?: BrainEffort;
  /** The slugs `agy models` lists to the account, when this runner knows them. */
  listed?: string[];
  system: string;
  prompt: string;
  /** The whole conversation (`freshPromptOf`): what a new session reads instead of `prompt`, when resume was asked. */
  promptFresh?: string;
  mcp: { token: string; url?: string };
  /** The account: its folder is the CLI's `HOME`, its chats are its own. */
  account: { id: string; home: string };
  profile?: CommandProfile;
  /** The team's right hand (`cwd` its empty `chatFolder`): killed at a tool of the CLI's own. */
  chat?: boolean;
  /** Installed `agy --version` line for gating 1.5.24+ settings and 1.5.26+ ACP pooling. */
  version?: string | null;
  /** The agent's own folder when the turn starts in a checkout, and its granted folders (`antigravityTurnArgs`). */
  addDirs?: string[];
  folder?: string;
  agentId?: string;
  keepAlive?: boolean;
  /** Said in a live call: no bridge, any tool at all stops it, and nothing of it is kept. */
  spoken?: SpokenAnswer;
}

export interface AntigravityTurnOptions {
  chats: CodexThreads;
  emit: (event: CodexBrainEvent) => void;
  signal: AbortSignal;
  mcpCommand?: string[];
  socketPath?: string;
  runnerHome?: string;
  env?: Record<string, string>;
  redact?: (text: string) => string;
  /** Streamed text holds back this many characters (the longest secret − 1). */
  redactHold?: number;
  /** Tests: the executable. */
  bin?: string;
  spawn?: Spawn;
  platform?: NodeJS.Platform;
  now?: () => number;
  /** Watchdog tuning & tests: phase silence limits and hard ceiling. */
  silence?: Partial<Record<WatchdogPhase, number>>;
  hardMs?: number;
  /** Linux: whether the CLI's terminal sandbox starts here, asked beside the turn when due. */
  sandbox?: AgySandbox;
  /** What it answered, for whoever tells the server. */
  sandboxSaid?: (state: AgySandboxState) => void;
}

/** Runs one Antigravity turn and emits its events; ends with exactly one `done` or `error`. Never throws. */
export async function runAntigravityTurn(input: AntigravityTurnInput, opts: AntigravityTurnOptions): Promise<void> {
  let releaseHome: (() => void) | undefined;
  const releaseHomeOnce = () => {
    const r = releaseHome;
    releaseHome = undefined;
    r?.();
  };
  try {
    await runAntigravityTurnLoop(
      input,
      opts,
      (release) => {
        releaseHome = release;
      },
      releaseHomeOnce,
    );
  } finally {
    releaseHomeOnce();
  }
}

async function runAntigravityTurnLoop(
  input: AntigravityTurnInput,
  opts: AntigravityTurnOptions,
  holdHome: (release: () => void) => void,
  releaseHomeOnce: () => void,
): Promise<void> {
  const fail = (code: string, message: string, retryable?: boolean) =>
    opts.emit({ type: "error", code, message, ...(retryable ? { retryable } : {}) });
  // Windows too, one Gemini account a computer there (ADR 0143 §3).
  const platform = opts.platform ?? process.platform;
  const chatKey = codexThreadKey(input.sessionId, input.account.id);
  const base: NodeJS.ProcessEnv = {
    ...withoutContainers(input.chat ? withoutSignIns(process.env) : process.env),
    ...(opts.env ?? {}),
    ...(input.spoken
      ? {}
      : {
          [AGY_RUN_ENV]: input.runId,
          [CODEX_MCP_ENV[0]]: input.mcp.token,
          ...(opts.socketPath ? { [CODEX_MCP_ENV[1]]: opts.socketPath } : {}),
          ...(opts.runnerHome ? { [CODEX_MCP_ENV[2]]: opts.runnerHome } : {}),
        }),
  };
  const env = accountEnv("antigravity", input.account.home, base, platform);
  const sandbox = input.chat || platform !== "linux" ? undefined : opts.sandbox;
  const terminal = sandbox?.state?.starts !== false;
  if (sandbox) {
    // Without the run and its token: the look is of the computer, not of this turn.
    const { [AGY_RUN_ENV]: _run, [CODEX_MCP_ENV[0]]: _token, ...plain } = env;
    void sandbox
      .ask(opts.bin ?? AGY_BIN, opts.spawn ?? spawn, { env: plain, cwd: input.cwd })
      .then((said) => said && opts.sandboxSaid?.(said))
      .catch(() => undefined);
  }
  const clean = (text: string) => (opts.redact ? opts.redact(text) : text);
  const hold = opts.redact ? (opts.redactHold ?? 0) : 0;

  // One retry, as a new chat, when the CLI doesn't have the conversation it was to resume.
  let noEffort = false;
  const clock = opts.now ?? Date.now;

  // One retry, as a new chat, when the CLI doesn't have the conversation it was to resume, or answers it with a quota
  // refusal; one without `--effort` when the CLI refuses it for a model `antigravityTakesEffort` doesn't know takes none.
  let toldFresh = false;
  let refusals = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      holdHome(await acquireAgyHomeLock(input.account.home));
      prepareAgyHome(input.account.home, opts.mcpCommand);
      if (input.chat) {
        // Nothing of the workspace's own config (`.agents/`, `.agent/`, `.gemini/`) in Lodi's folder.
        for (const name of [".agents", ".agent", ".gemini"]) {
          rmSync(path.join(input.cwd, name), { recursive: true, force: true });
        }
        mkdirSync(input.cwd, { recursive: true });
      }
    } catch (err) {
      releaseHomeOnce();
      return fail(
        "antigravity_failed",
        `Couldn't set up the agent's tools for the Antigravity CLI: ${(err as Error).message}`,
        true,
      );
    }
    const startedAt = clock();
    let initMs: number | undefined;
    let firstEventMs: number | undefined;
    let firstTokenMs: number | undefined;
    const chat = opts.chats.get(chatKey);
    let savedChatId = chat;
    const fresh = chat ? undefined : input.promptFresh;
    if (fresh && !toldFresh) {
      toldFresh = true;
      opts.emit({ type: "session_fresh" });
    }
    const asked = refusals ? REFUSED_COMMAND : (fresh ?? input.prompt);
    const args = antigravityTurnArgs({
      prompt: cursorPrompt(input.system, terminal || refusals ? asked : `${NO_TERMINAL}\n\n${asked}`, !chat, platform),
      ...(chat ? { chat } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.listed ? { listed: input.listed } : {}),
      ...(noEffort ? { noEffort } : {}),
      profile: input.profile ?? "work",
      ...(input.chat ? { locked: true } : {}),
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.addDirs?.length ? { addDirs: input.addDirs } : {}),
    });
    let child: ChildProcess;
    try {
      // Not its own group on Windows: there that opens a console, and `killTree` follows the tree anyway.
      const run = cliSpawn([opts.bin ?? AGY_BIN], args, env.PATH, platform);
      child = (opts.spawn ?? spawn)(run.file, run.args, {
        cwd: input.cwd,
        env: run.env ? { ...env, ...run.env } : env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: platform !== "win32",
        windowsHide: true,
        ...(run.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (err) {
      releaseHomeOnce();
      return fail("antigravity_failed", err instanceof Error ? err.message : String(err));
    }
    let stderr = "";
    const stderrText = new ConsoleDecoder();
    child.stderr?.on("data", (c: Buffer) => {
      stderr = (stderr + stderrText.write(c)).slice(-4000);
    });
    let tail = "";
    let streamed = false;
    let worked = false;
    let refusedLast = false;
    const flush = (text: string, whole: boolean) => {
      const out = clean(tail + text);
      const at = whole ? out.length : Math.max(0, out.length - hold);
      tail = out.slice(at);
      if (at > 0) {
        streamed = true;
        const elapsed = clock() - startedAt;
        firstEventMs ??= elapsed;
        firstTokenMs ??= elapsed;
        opts.emit({ type: "text_delta", text: out.slice(0, at) });
      }
    };
    let sawInit = false;
    let lost = false;
    let breach: string | null = null;
    let result: Record<string, unknown> | undefined;
    let model = input.model;
    const used = { input: 0, output: 0, cacheRead: 0, steps: 0 };
    const subagents = new Map<string, number>();
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let stalledInfo: { wirePhase: BrainStallPhase; silentMs: number } | null = null;
    const watchdog = createSilenceWatchdog({
      ...(opts.silence ? { phases: opts.silence } : {}),
      ...(opts.hardMs !== undefined ? { hardMs: opts.hardMs } : {}),
      ...(opts.now ? { now: opts.now } : {}),
      onStall: (info) => {
        stalledInfo = { wirePhase: info.wirePhase, silentMs: info.silentMs };
        killTree(child, "SIGTERM");
        killTimer = setTimeout(() => killTree(child, "SIGKILL"), KILL_GRACE_MS);
      },
    });
    const lines = createInterface({ input: child.stdout as NonNullable<ChildProcess["stdout"]> });
    (lines as unknown as EventEmitter).on("line", (line: string) => {
      if (breach || lost || result || stalledInfo) return;
      let ev: unknown;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(ev)) return;
      // 1.5.30 signed out answers `{"status":"ERROR","error":"…"}` with no `event`, and exits 0: that is its result.
      if (ev.event === undefined && ev.status === "ERROR" && typeof ev.error === "string" && !sawInit) {
        result = ev;
        return;
      }
      if (input.chat) {
        breach = antigravityChatBreach(ev, sawInit, !input.spoken);
        if (breach) {
          killTree(child, "SIGKILL");
          return;
        }
      }
      if (ev.event === "init") {
        sawInit = true;
        releaseHomeOnce();
        watchdog.noteActivity("thinking");
        initMs ??= clock() - startedAt;
        const id = typeof ev.conversation_id === "string" ? ev.conversation_id : undefined;
        if (isRecord(ev.init) && typeof ev.init.model === "string") model = ev.init.model;
        // A resume the CLI didn't have comes back as a new conversation, without the context.
        if (chat && id && id !== chat && attempt === 0) {
          lost = true;
          killTree(child, "SIGKILL");
          return;
        }
        if (id) {
          savedChatId = id;
          opts.chats.set(chatKey, id);
        }
        return;
      }
      if (ev.event === "result") {
        result = isRecord(ev.result) ? ev.result : {};
        return;
      }
      if (ev.event !== "step_update" || !isRecord(ev.step_update)) return;
      firstEventMs ??= clock() - startedAt;
      const step = ev.step_update;
      if (step.subagent_info !== undefined) {
        worked = true;
        watchdog.noteActivity("subagent");
        const sub = isRecord(step.subagent_info) ? step.subagent_info : {};
        const subId = `subagent:${String(step.step_index ?? (typeof sub.id === "string" ? sub.id : used.steps))}`;
        const isNew = !subagents.has(subId);
        const calls = (subagents.get(subId) ?? 0) + (isNew ? 0 : 1);
        subagents.set(subId, calls);
        if (isNew) {
          opts.emit({
            type: "tool_started",
            id: subId,
            name: "spawn_subagent",
            input: redactDeep(step.subagent_info, clean),
          });
        }
        const done = step.state === "DONE";
        const stepName =
          (typeof sub.current_tool === "string" && sub.current_tool) ||
          (typeof sub.tool === "string" && sub.tool) ||
          (typeof sub.agent === "string" && sub.agent) ||
          undefined;
        const failed = sub.status === "failed" || sub.error !== undefined;
        opts.emit({
          type: "tool_progress",
          id: subId,
          kind: "agent",
          ...(stepName ? { step: { name: stepName.slice(0, 64) } } : {}),
          ...(calls > 0 ? { calls } : {}),
          ...(done ? { ended: failed ? { failed: true } : {} } : {}),
        });
        return;
      }
      if (step.step_type === "agent_response") {
        watchdog.noteActivity("thinking");
        if (typeof step.text_delta === "string" && step.text_delta) {
          refusedLast = false;
          flush(step.text_delta, false);
        }
        if (step.state === "DONE" && isRecord(step.usage)) {
          const u = usageOf(step.usage);
          used.input += u.input;
          used.output += u.output;
          used.cacheRead += u.cacheRead;
          used.steps++;
        }
        return;
      }
      const info = isRecord(step.tool_info) ? step.tool_info : null;
      const name = typeof step.tool_name === "string" ? step.tool_name : info ? String(info.name ?? "tool") : "";
      if (step.step_type === "tool") {
        watchdog.noteActivity(isOurAgyToolCall(name, info) ? "mcp" : "tool");
        refusedLast = step.state === "ERROR" && step.tool_name === "run_command";
      }
      // A refused command is told to nobody: it never ran, and the engine reads each call told here as work done.
      if (step.step_type !== "tool" || step.state !== "DONE" || !info) return;
      worked = true;
      // Our bridge's calls: the engine ran them.
      if (isOurAgyToolCall(name, info)) return;
      flush("", true);
      const error = isRecord(info.error) ? info.error : null;
      const output = error ? String(error.message ?? error.type ?? "failed") : String(info.output ?? "");
      firstEventMs ??= clock() - startedAt;
      opts.emit({
        type: "tool_call",
        id: `${String(step.conversation_id ?? "agy")}:${String(step.step_index ?? used.steps)}`,
        name,
        input: redactDeep(info.parameters ?? {}, clean),
        executed: { content: clean(output.slice(0, 20_000)), ...(error ? { isError: true } : {}) },
      });
    });
    const abort = () => {
      killTree(child, "SIGTERM");
      killTimer = setTimeout(() => killTree(child, "SIGKILL"), KILL_GRACE_MS);
    };
    if (opts.signal.aborted) abort();
    else opts.signal.addEventListener("abort", abort, { once: true });
    const exit = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
      let settled = false;
      const proc = child as unknown as EventEmitter;
      proc.on("error", (error: Error) => {
        if (!settled) {
          settled = true;
          resolve({ code: null, error });
        }
      });
      proc.on("close", (code: number | null) => {
        if (!settled) {
          settled = true;
          resolve({ code });
        }
      });
    });
    watchdog.stop();
    opts.signal.removeEventListener("abort", abort);
    if (killTimer) clearTimeout(killTimer);
    lines.close();
    releaseHomeOnce();
    if (opts.signal.aborted) return fail("canceled", "The turn was canceled.");
    if (breach) return fail("tools_not_locked", breach);
    if (stalledInfo) {
      if (chat || savedChatId) opts.chats.delete(chatKey);
      const info = stalledInfo as { wirePhase: BrainStallPhase; silentMs: number };
      const hadWork = worked || streamed;
      opts.emit({ type: "stalled", phase: info.wirePhase, silentMs: info.silentMs, resumed: false });
      return opts.emit({
        type: "error",
        code: "antigravity_failed",
        message:
          `Antigravity stopped answering (${info.wirePhase} timed out after ` +
          `${Math.round(info.silentMs / 1000)}s).`,
        retryable: !hadWork,
        ...(hadWork ? { worked: true } : {}),
      });
    }
    if (exit.error) {
      const missing = (exit.error as NodeJS.ErrnoException).code === "ENOENT";
      return fail(
        missing ? "antigravity_missing" : "antigravity_failed",
        missing ? "The Antigravity CLI, Google's, is not installed on this computer." : exit.error.message,
        true,
      );
    }
    if (chat && attempt === 0 && (lost || (!sawInit && /conversation[^\n]*not found/i.test(stderr)))) {
      opts.chats.delete(chatKey);
      continue;
    }
    // Safety net: a model the list didn't tell us about may still refuse `--effort`; once more without it.
    if (
      !noEffort &&
      input.effort &&
      AGY_EFFORT_REFUSED.test(`${stderr}\n${typeof result?.error === "string" ? result.error : ""}`)
    ) {
      noEffort = true;
      continue;
    }
    flush("", true);
    const r = result ?? {};
    const u = used.steps === 0 && !chat && isRecord(r.usage) ? usageOf(r.usage) : used;
    if (u.input || u.output) {
      opts.emit({
        type: "usage",
        input: u.input,
        output: u.output,
        source: "plan",
        ...(model ? { model } : {}),
        ...(u.cacheRead ? { cacheRead: u.cacheRead } : {}),
      });
    }
    const response = typeof r.response === "string" ? r.response : "";
    if (refusedLast && deniedCommand(r) && opts.chats.get(chatKey) && refusals < REFUSED_MAX) {
      refusals++;
      continue;
    }
    if (r.status === "SUCCESS" && exit.code === 0) {
      const text = clean(response.trimEnd());
      if (text && !streamed) {
        const elapsed = clock() - startedAt;
        firstEventMs ??= elapsed;
        firstTokenMs ??= elapsed;
        opts.emit({ type: "text_delta", text });
      }
      firstEventMs ??= clock() - startedAt;
      opts.emit({
        type: "done",
        text,
        session: { id: input.sessionId },
        timings: {
          warm: false,
          cold: chat ? "restart" : "new_session",
          ...(initMs !== undefined ? { initMs } : {}),
          ...(firstEventMs !== undefined ? { firstEventMs } : {}),
          ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
        },
      });
      return;
    }
    // The CLI replays a conversation's last error on every resume (a quota one included, with its old reset):
    // the next turn opens a new conversation, with the context the engine sends anyway.
    if (chat || savedChatId) opts.chats.delete(chatKey);
    const agyError = parseAgyError(stderr);
    const why =
      agyError?.message ??
      (typeof r.error === "string" && r.error
        ? r.error
        : r.finished_reason === "print_timeout"
          ? "The Antigravity CLI ran out of time"
          : exit.code === 0
            ? "The Antigravity CLI ended without finishing the turn"
            : `The Antigravity CLI exited with code ${exit.code ?? "?"}${stderr.trim() ? `: ${stderr.trim().slice(-500)}` : ""}`);
    const events = antigravityProblem(clean(why), {
      worked: worked || streamed,
      limit: agyError?.limit ?? false,
      auth: agyError?.auth ?? false,
      ...(agyError?.retryable === false ? { retryable: false } : {}),
      ...(opts.now ? { now: opts.now() } : {}),
    });
    if (events.some((e) => e.type === "limit")) {
      // The CLI keeps a quota refusal in the conversation and answers every later turn of it with the same one, on any
      // model and after the reset: the next turn starts another. A resumed one may only repeat an old refusal, so this
      // turn, when it did nothing yet, asks again there.
      opts.chats.delete(chatKey);
      if (chat && attempt === 0 && !worked && !streamed) continue;
    }
    for (const event of events) opts.emit(event);
    return;
  }
}

/** Maximum wait for a reclaimed idle `agy acp` process to exit before continuing. */
const RECLAIM_EXIT_MS = 2000;
const SETUP_TIMEOUT_MS = 120_000;
const STOP_WAIT_MS = 8000;
const agyStr = (v: unknown) => (typeof v === "string" ? v : "");
const defaultAgyVersion = cachedAgyVersion();

interface AgyLive {
  key: string;
  id: string;
  agentId: string;
  sessionId: string;
  account: string;
  chatKey: string;
  acpSessionId: string;
  hasContext: boolean;
  defaultModel: string | undefined;
  defaultEffort: string | undefined;
  defaultMode: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  mode: string | undefined;
  modelOptions: Set<string>;
  thoughtOptions: Set<string>;
  child: ChildProcess;
  conn: AcpConnection;
  exited: boolean;
  sig: string;
  busy: boolean;
  lastUsed: number;
  idleSince: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  bridge: McpTaskInfo | null;
  warmWithoutTools?: boolean;
  release?: () => void;
}

export interface AntigravityServersOptions {
  runs: Map<string, McpTaskInfo>;
  idleMs?: number;
  maxProcesses?: number;
  spawn?: Spawn;
  log?: (line: string) => void;
}

function optionValues(configOpts: Record<string, unknown>[], id: string): { current?: string; values: Set<string> } {
  const opt = configOpts.find((o) => o.id === id);
  const current = opt ? agyStr(opt.currentValue) || undefined : undefined;
  const raw = Array.isArray(opt?.options) ? opt.options : [];
  const values = new Set<string>();
  for (const entry of raw) {
    if (isRecord(entry) && typeof entry.value === "string") values.add(entry.value);
  }
  return { ...(current ? { current } : {}), values };
}

function resolveAgyConfig(
  model: string | undefined,
  effort: BrainEffort | undefined,
  modelOptions: Set<string>,
  thoughtOptions: Set<string>,
  listed?: readonly string[],
): { model?: string; effort?: string } {
  const pre = agyPick(model, effort, listed);
  if (model && effort && modelOptions.has(`${model}-${effort}`)) return { model: `${model}-${effort}` };
  let pickedModel = pre.model ?? model;
  let pickedEffort: string | undefined = pre.effort ?? agyEffort(effort, pickedModel);
  if (pickedModel && modelOptions.size > 0 && !modelOptions.has(pickedModel)) {
    const m = LEVEL_IN_SLUG.exec(pickedModel);
    if (m) {
      const base = pickedModel.slice(0, m.index);
      const level = m[0].slice(1);
      if (modelOptions.has(base)) {
        pickedModel = base;
        pickedEffort = thoughtOptions.has(level)
          ? level
          : level === "max" && thoughtOptions.has("xhigh")
            ? "xhigh"
            : undefined;
      }
    }
  } else if (pickedModel && !pickedEffort) {
    const m = LEVEL_IN_SLUG.exec(pickedModel);
    if (m && (modelOptions.size === 0 || modelOptions.has(pickedModel.slice(0, m.index)))) {
      const base = pickedModel.slice(0, m.index);
      const level = m[0].slice(1);
      if (thoughtOptions.size > 0) {
        pickedModel = base;
        pickedEffort = thoughtOptions.has(level)
          ? level
          : level === "max" && thoughtOptions.has("xhigh")
            ? "xhigh"
            : undefined;
      }
    }
  }
  if (!antigravityTakesEffort(pickedModel) && !thoughtOptions.has(pickedEffort ?? "")) pickedEffort = undefined;
  if (pickedEffort && thoughtOptions.size > 0 && !thoughtOptions.has(pickedEffort)) {
    if (pickedEffort === "max" && thoughtOptions.has("xhigh")) pickedEffort = "xhigh";
    else pickedEffort = undefined;
  }
  return { ...(pickedModel ? { model: pickedModel } : {}), ...(pickedEffort ? { effort: pickedEffort } : {}) };
}

/**
 * Policy-aware permission handler for `agy acp`: allows verified bridge calls with `allow_once` only; rejects plan
 * mutations, persistent grants, mismatched session ids, and unstructured/non-bridge requests.
 */
export function antigravityPermission(
  params: unknown,
  ctx: { sessionId: string; profile: CommandProfile },
): Record<string, unknown> {
  const p = isRecord(params) ? params : null;
  const options = p && Array.isArray(p.options) ? p.options.filter(isRecord) : [];
  const rejectOpt =
    options.find((o) => agyStr(o.kind) === "reject_once") ?? options.find((o) => agyStr(o.kind).startsWith("reject"));
  const reject = () =>
    rejectOpt
      ? { outcome: { outcome: "selected", optionId: agyStr(rejectOpt.optionId) } }
      : { outcome: { outcome: "cancelled" } };
  if (!p || agyStr(p.sessionId) !== ctx.sessionId || options.length === 0) return reject();
  const call = isRecord(p.toolCall) ? p.toolCall : null;
  if (!call) return reject();
  const name = agyStr(call.name) || agyStr(call.title);
  const rawInput = isRecord(call.rawInput) ? call.rawInput : null;
  if (!isOurAgyToolCall(name, rawInput)) return reject();
  const allowOnce = options.find((o) => agyStr(o.kind) === "allow_once");
  return allowOnce ? { outcome: { outcome: "selected", optionId: agyStr(allowOnce.optionId) } } : reject();
}

/** Long-lived `agy acp` processes per `(agent, session, account)`, owning sign-in leases until dropped. */
export class AntigravityServers {
  private readonly live = new Map<string, AgyLive>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly cwds = new Map<string, string>();
  private readonly seenAgents = new Set<string>();
  private closed = false;
  private readonly log: (line: string) => void;

  constructor(private readonly opts: AntigravityServersOptions) {
    this.log = opts.log ?? (() => {});
  }

  setLimits(limits: { idleMs?: number; maxProcesses?: number }) {
    if (limits.idleMs !== undefined) this.opts.idleMs = limits.idleMs;
    if (limits.maxProcesses !== undefined) this.opts.maxProcesses = limits.maxProcesses;
  }

  private matchesKey(live: AgyLive, key: string): boolean {
    return live.key === key || `${live.agentId}:${live.sessionId}` === key;
  }

  warm(key: string): boolean {
    for (const l of this.live.values()) {
      if (!l.exited && this.matchesKey(l, key)) return true;
    }
    return false;
  }

  private signature(input: AntigravityTurnInput, opts: AntigravityTurnOptions) {
    return JSON.stringify({
      cwd: input.cwd,
      account: input.account.home,
      addDirs: input.addDirs ?? [],
      bin: opts.bin ?? AGY_BIN,
      mcp: opts.mcpCommand ?? null,
      socket: opts.socketPath ?? null,
      env: opts.env ?? {},
    });
  }

  async prewarm(
    input: Omit<AntigravityTurnInput, "runId" | "prompt" | "system" | "mcp">,
    opts: Omit<AntigravityTurnOptions, "emit" | "signal">,
    release?: () => void,
  ): Promise<BrainWarmReply> {
    const no: BrainWarmReply = { open: false, started: false };
    let owned = release;
    try {
      if (
        this.closed ||
        !input.agentId ||
        !canPoolAntigravity(input.version, { chat: input.chat, platform: opts.platform })
      ) {
        return no;
      }
      const last = input.folder && input.cwd === input.folder ? this.cwds.get(input.agentId) : undefined;
      const roots = input.folder ? [input.folder, ...(input.addDirs ?? [])] : [];
      const cwd = last && roots.some((r) => isInside(r, last)) && existsSync(last) ? last : input.cwd;
      const addDirs =
        cwd !== input.cwd && input.folder
          ? [
              ...(cwd !== input.folder ? [input.folder] : []),
              ...(input.addDirs ?? []).filter((g) => g !== input.folder && !isInside(g, cwd)),
            ]
          : input.addDirs;
      const chatKey = codexThreadKey(input.sessionId, input.account.id);
      const key = `${input.agentId}:${chatKey}`;
      const prev = this.chains.get(key) ?? Promise.resolve();
      const run = prev
        .catch(() => undefined)
        .then(async (): Promise<BrainWarmReply> => {
          if (this.closed) return no;
          const dummyInput: AntigravityTurnInput = {
            ...input,
            cwd,
            ...(addDirs ? { addDirs } : {}),
            runId: "warm",
            system: "",
            prompt: "",
            mcp: { token: "" },
          };
          const dummyOpts: AntigravityTurnOptions = {
            ...opts,
            emit: () => {},
            signal: new AbortController().signal,
          };
          const sig = this.signature(dummyInput, dummyOpts);
          let existing = this.live.get(key);
          if (existing && (existing.exited || existing.sig !== sig)) {
            this.drop(existing);
            existing = undefined;
          }
          if (existing) {
            if (!existing.busy) {
              existing.lastUsed = Date.now();
              this.armIdle(existing);
            }
            return { open: true, started: false };
          }
          const agent = input.agentId ?? "";
          const lru = this.alive(agent) >= this.max ? this.lruIdle(agent) : undefined;
          if (this.alive(agent) >= this.max && !lru) return no;
          if (lru) this.drop(lru);
          const started = await this.start(key, chatKey, sig, dummyInput, dummyOpts, owned);
          if (!started) return no;
          owned = undefined;
          this.armIdle(started);
          this.trim(agent);
          return { open: true, started: true };
        });
      this.chains.set(key, run);
      try {
        return await run;
      } finally {
        if (this.chains.get(key) === run) this.chains.delete(key);
      }
    } finally {
      owned?.();
    }
  }

  async turn(input: AntigravityTurnInput, opts: AntigravityTurnOptions, release?: () => void): Promise<void> {
    let owned = release;
    try {
      if (
        this.closed ||
        input.mcp.url ||
        !input.agentId ||
        !canPoolAntigravity(input.version, { chat: input.chat, platform: opts.platform })
      ) {
        await runAntigravityTurn(input, opts);
        return;
      }
      this.cwds.set(input.agentId, input.cwd);
      const chatKey = codexThreadKey(input.sessionId, input.account.id);
      const key = `${input.agentId}:${chatKey}`;
      const prev = this.chains.get(key) ?? Promise.resolve();
      // Keep the sign-in lease and any pre-prompt headless fallback inside `this.chains` so concurrent turns on the
      // same agent/session never race and a failed start/setup never drops `AGY_SIGN_IN_FILE` before fallback finishes.
      const run = prev
        .catch(() => undefined)
        .then(async () => {
          let freshEmitted = false;
          const wrappedOpts: AntigravityTurnOptions = {
            ...opts,
            emit: (event) => {
              if (event.type === "session_fresh") {
                if (freshEmitted) return;
                freshEmitted = true;
              }
              opts.emit(event);
            },
          };
          const res = await this.runPooled(key, chatKey, input, wrappedOpts, owned);
          if (res.consumedRelease) owned = undefined;
          if (!res.handled) await runAntigravityTurn(input, wrappedOpts);
        });
      this.chains.set(key, run);
      try {
        await run;
      } finally {
        if (this.chains.get(key) === run) this.chains.delete(key);
      }
    } finally {
      owned?.();
    }
  }

  private async runPooled(
    key: string,
    chatKey: string,
    input: AntigravityTurnInput,
    opts: AntigravityTurnOptions,
    release?: () => void,
  ): Promise<{ handled: boolean; consumedRelease: boolean }> {
    if (opts.signal.aborted) {
      opts.emit({ type: "error", code: "canceled", message: "The turn was canceled." });
      return { handled: true, consumedRelease: false };
    }
    const startedAt = Date.now();
    let warm = false;
    let cold: BrainColdCause | undefined;
    let initMs: number | undefined;
    let firstEventMs: number | undefined;
    let firstTokenMs: number | undefined;
    let emitted = false;
    let ended = false;
    const emit = (event: CodexBrainEvent) => {
      if (ended) return;
      if (event.type !== "session_fresh") emitted = true;
      const elapsed = Date.now() - startedAt;
      firstEventMs ??= elapsed;
      if (event.type === "text_delta" && event.text) firstTokenMs ??= elapsed;
      if (event.type === "done" || event.type === "error") ended = true;
      opts.emit(event);
    };
    const sig = this.signature(input, opts);
    let live = this.live.get(key);
    if (live && (live.exited || live.sig !== sig || live.warmWithoutTools)) {
      cold = live.exited ? "exited" : "settings";
      this.drop(live);
      live = undefined;
    }
    warm = Boolean(live);
    if (!live) {
      cold ??= opts.chats.get(chatKey) ? "restart" : "new_session";
      const agent = input.agentId ?? "";
      const lru = this.alive(agent) >= this.max ? this.lruIdle(agent) : undefined;
      if (lru) this.drop(lru);
      const started = await this.start(key, chatKey, sig, input, opts);
      if (!started) return { handled: false, consumedRelease: false };
      initMs = Date.now() - startedAt;
      live = started;
    }
    const outcome = await this.onLive(live, input, opts, {
      emit,
      emitted: () => emitted,
      timings: () => ({
        warm,
        ...(!warm && cold ? { cold } : {}),
        ...(initMs !== undefined ? { initMs } : {}),
        ...(firstEventMs !== undefined ? { firstEventMs } : {}),
        ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
      }),
    });
    if (outcome.fallback) {
      this.drop(live);
      return { handled: false, consumedRelease: false };
    }
    if (outcome.drop || input.keepAlive === false || live.exited) {
      this.drop(live);
      return { handled: true, consumedRelease: false };
    }
    let consumedRelease = false;
    if (!live.release && release) {
      live.release = release;
      consumedRelease = true;
    }
    return { handled: true, consumedRelease };
  }

  private async start(
    key: string,
    chatKey: string,
    sig: string,
    input: AntigravityTurnInput,
    opts: AntigravityTurnOptions,
    release?: () => void,
  ): Promise<AgyLive | null> {
    const releaseHome = await acquireAgyHomeLock(input.account.home);
    let homeReleased = false;
    const releaseHomeOnce = () => {
      if (homeReleased) return;
      homeReleased = true;
      releaseHome();
    };
    try {
      prepareAgyHome(input.account.home, opts.mcpCommand, { writeMcpConfig: false });
    } catch {
      releaseHomeOnce();
      return null;
    }
    const base: NodeJS.ProcessEnv = {
      ...withoutContainers(process.env),
      ...(opts.env ?? {}),
    };
    const env = accountEnv("antigravity", input.account.home, base, opts.platform);
    const args = [
      "acp",
      "--sandbox",
      "--disable-telemetry",
      "--stdio",
      ...(input.addDirs?.length ? input.addDirs.flatMap((d) => ["--add-dir", d]) : []),
    ];
    let child: ChildProcess;
    try {
      child = (this.opts.spawn ?? opts.spawn ?? spawn)(
        resolveCommand(opts.bin ?? AGY_BIN, envValue(env, "PATH")),
        args,
        {
          cwd: input.cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        },
      );
    } catch {
      releaseHomeOnce();
      return null;
    }
    let stderr = "";
    child.stderr?.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString("utf8")).slice(-4000);
    });
    const conn = new AcpConnection(
      child.stdin as NonNullable<ChildProcess["stdin"]>,
      child.stdout as NonNullable<ChildProcess["stdout"]>,
      {
        onRequest(method) {
          throw new AcpError(ACP_METHOD_NOT_FOUND, `Method not found: ${method}`);
        },
      },
    );
    let exited = false;
    const proc = child as unknown as EventEmitter;
    proc.on("error", (err: Error) => {
      exited = true;
      conn.close(err);
    });
    proc.on("close", (code: number | null) => {
      exited = true;
      conn.close(
        new Error(
          `Antigravity exited with code ${code ?? "?"}${stderr.trim() ? `: ${stderr.trim().slice(-300)}` : ""}`,
        ),
      );
    });
    const within = <T>(p: Promise<T>, label: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(label)), SETUP_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
    };
    const id = randomUUID();
    const token = newMcpToken();
    const idleBridge: McpTaskInfo = {
      token,
      missionId: "",
      running: false,
      idle: true,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      cwd: input.cwd,
      folder: input.folder ?? input.cwd,
    };
    const activeStart = Boolean(input.mcp.token && input.runId && input.runId !== "warm");
    const startBridge: McpTaskInfo = activeStart
      ? {
          token,
          missionId: "",
          running: true,
          ...(input.agentId ? { agentId: input.agentId } : {}),
          cwd: input.cwd,
          folder: input.folder ?? input.cwd,
          runId: input.runId,
          serverToken: input.mcp.token,
          ...(opts.redact ? { redact: opts.redact } : {}),
        }
      : idleBridge;
    // Register before session/new or session/resume so agy's MCP preload sees live tools instead of failing closed.
    this.opts.runs.set(id, startBridge);
    try {
      const init = await within(
        conn.request<Record<string, unknown> | null>("initialize", {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "agentes-runner", version: "1" },
        }),
        "Antigravity ACP initialize timed out",
      );
      const caps = isRecord(init?.agentCapabilities) ? init.agentCapabilities : {};
      const sessionCaps = isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : {};
      const bridgeServer = opencodeBridge({
        name: CODEX_MCP_SERVER,
        runId: id,
        token,
        ...(opts.mcpCommand ? { command: opts.mcpCommand } : {}),
        ...(opts.socketPath ? { socketPath: opts.socketPath } : {}),
        runnerHome: opts.runnerHome ?? "",
      });
      const eagerMeta = { _meta: { antigravity: { eagerMcpServers: [CODEX_MCP_SERVER] } } };
      const stored = opts.chats.get(chatKey);
      const resume = isRecord(sessionCaps.resume)
        ? "session/resume"
        : caps.loadSession === true
          ? "session/load"
          : null;
      let acpSessionId: string | null = null;
      let hasContext = false;
      let opened: Record<string, unknown> | null = null;
      if (stored && resume) {
        opened = await within(
          conn.request<Record<string, unknown> | null>(resume, {
            sessionId: stored,
            cwd: input.cwd,
            mcpServers: [bridgeServer],
            ...eagerMeta,
          }),
          "Antigravity ACP resume timed out",
        ).then(
          (r) => r ?? {},
          () => null,
        );
        if (opened) {
          acpSessionId = stored;
          hasContext = true;
        } else {
          opts.chats.delete(chatKey);
        }
      } else if (stored) {
        opts.chats.delete(chatKey);
      }
      if (!acpSessionId) {
        opened = await within(
          conn.request<Record<string, unknown> | null>("session/new", {
            cwd: input.cwd,
            mcpServers: [bridgeServer],
            ...eagerMeta,
          }),
          "Antigravity ACP session/new timed out",
        );
        acpSessionId = agyStr(opened?.sessionId) || null;
        if (!acpSessionId) throw new Error("Antigravity didn't start a session");
      }
      releaseHomeOnce();
      const configOpts = Array.isArray(opened?.configOptions) ? opened.configOptions.filter(isRecord) : [];
      const modelOpt = optionValues(configOpts, "model");
      const thoughtOpt = optionValues(configOpts, "thought_level");
      const modeOpt = optionValues(configOpts, "mode");
      const defaultModel = modelOpt.current;
      const defaultEffort = thoughtOpt.current;
      const defaultMode = modeOpt.current;
      const setOption = async (configId: string, value: string, label: string) => {
        const res = await within(
          conn.request<Record<string, unknown> | null>("session/set_config_option", {
            sessionId: acpSessionId,
            configId,
            value,
          }),
          label,
        );
        if (Array.isArray(res?.configOptions)) {
          const next = res.configOptions.filter(isRecord);
          modelOpt.values = optionValues(next, "model").values;
          thoughtOpt.values = optionValues(next, "thought_level").values;
        }
      };
      const wantMode = input.profile === "plan" ? "plan" : "accept-edits";
      if (modeOpt.current !== wantMode && (!modeOpt.values.size || modeOpt.values.has(wantMode))) {
        await setOption("mode", wantMode, "Antigravity ACP set mode timed out");
        modeOpt.current = wantMode;
      }
      const resolved = resolveAgyConfig(input.model, input.effort, modelOpt.values, thoughtOpt.values, input.listed);
      if (resolved.model && modelOpt.current !== resolved.model) {
        await setOption("model", resolved.model, "Antigravity ACP set model timed out");
        modelOpt.current = resolved.model;
      }
      const resolvedAfterModel = resolveAgyConfig(
        input.model,
        input.effort,
        modelOpt.values,
        thoughtOpt.values,
        input.listed,
      );
      if (resolvedAfterModel.effort && thoughtOpt.current !== resolvedAfterModel.effort) {
        await setOption("thought_level", resolvedAfterModel.effort, "Antigravity ACP set effort timed out");
        thoughtOpt.current = resolvedAfterModel.effort;
      }
      if (this.closed || exited) {
        this.opts.runs.delete(id);
        releaseHomeOnce();
        conn.close();
        killTree(child, "SIGTERM");
        return null;
      }
      const warmWithoutTools = !activeStart && !(input.agentId && this.seenAgents.has(input.agentId));
      const live: AgyLive = {
        key,
        id,
        agentId: input.agentId ?? "",
        sessionId: input.sessionId,
        account: input.account.id,
        chatKey,
        acpSessionId,
        hasContext,
        defaultModel,
        defaultEffort,
        defaultMode,
        model: modelOpt.current,
        effort: thoughtOpt.current,
        mode: modeOpt.current,
        modelOptions: modelOpt.values,
        thoughtOptions: thoughtOpt.values,
        child,
        conn,
        exited: false,
        sig,
        busy: false,
        lastUsed: Date.now(),
        idleSince: awakeClock.read(),
        idleTimer: null,
        bridge: idleBridge,
        ...(warmWithoutTools ? { warmWithoutTools: true } : {}),
        ...(release ? { release } : {}),
      };
      proc.on("close", () => {
        live.exited = true;
        if (!live.busy) this.drop(live);
      });
      this.live.set(key, live);
      return live;
    } catch {
      this.opts.runs.delete(id);
      releaseHomeOnce();
      conn.close();
      killTree(child, "SIGTERM");
      return null;
    }
  }

  private async onLive(
    live: AgyLive,
    input: AntigravityTurnInput,
    opts: AntigravityTurnOptions,
    turn: { emit: (e: CodexBrainEvent) => void; emitted: () => boolean; timings: () => BrainTurnTimings },
  ): Promise<{ fallback?: boolean; drop?: boolean }> {
    live.busy = true;
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = null;
    const clean = (text: string) => (opts.redact ? opts.redact(text) : text);
    if (live.bridge) {
      this.opts.runs.set(live.id, {
        token: live.bridge.token,
        missionId: "",
        running: true,
        ...(live.agentId ? { agentId: live.agentId } : {}),
        cwd: live.bridge.cwd ?? input.cwd,
        folder: live.bridge.folder ?? input.cwd,
        runId: input.runId,
        serverToken: input.mcp.token,
        ...(opts.redact ? { redact: opts.redact } : {}),
      });
    }
    if (live.agentId) {
      this.seenAgents.add(live.agentId);
      live.warmWithoutTools = false;
    }
    const platform = opts.platform ?? process.platform;
    const sandbox = input.chat || platform !== "linux" ? undefined : opts.sandbox;
    const terminal = sandbox?.state?.starts !== false;
    if (sandbox) {
      const base: NodeJS.ProcessEnv = {
        ...withoutContainers(process.env),
        ...(opts.env ?? {}),
      };
      const env = accountEnv("antigravity", input.account.home, base, platform);
      const { [AGY_RUN_ENV]: _run, [CODEX_MCP_ENV[0]]: _token, ...plain } = env;
      void sandbox
        .ask(opts.bin ?? AGY_BIN, this.opts.spawn ?? opts.spawn ?? spawn, { env: plain, cwd: input.cwd })
        .then((said) => said && opts.sandboxSaid?.(said))
        .catch(() => undefined);
    }
    const makeReader = () =>
      new OpencodeTurnReader({
        isBridgeTool: isOurAgyToolCall,
        ...(opts.redact ? { redact: opts.redact } : {}),
        ...(opts.redactHold ? { redactHold: opts.redactHold } : {}),
      });
    let reader = makeReader();
    let refusedCommand = false;
    let sawText = false;
    let workedSoFar = false;
    const s = {
      stopping: false,
      stalled: null as { wirePhase: BrainStallPhase; silentMs: number } | null,
      killTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    };
    const subagents = new Map<string, number>();
    let didSubagent = false;
    const watchdog = createSilenceWatchdog({
      ...(opts.silence ? { phases: opts.silence } : {}),
      ...(opts.hardMs !== undefined ? { hardMs: opts.hardMs } : {}),
      ...(opts.now ? { now: opts.now } : {}),
      onStall: (info) => {
        if (s.stopping) return;
        s.stalled = { wirePhase: info.wirePhase, silentMs: info.silentMs };
        live.conn.notify("session/cancel", { sessionId: live.acpSessionId });
        s.killTimer = setTimeout(() => killTree(live.child, "SIGKILL"), STOP_WAIT_MS);
      },
    });
    const admit = () => {
      if (live.hasContext) return;
      live.hasContext = true;
      opts.chats.set(live.chatKey, live.acpSessionId);
    };
    const onAbort = () => {
      if (s.stopping) return;
      s.stopping = true;
      live.conn.notify("session/cancel", { sessionId: live.acpSessionId });
      s.killTimer = setTimeout(() => killTree(live.child, "SIGKILL"), STOP_WAIT_MS);
    };
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
    const profile = input.profile ?? "work";
    live.conn.setHandlers({
      onNotification(method, params) {
        if (method !== "session/update" || !isRecord(params) || params.sessionId !== live.acpSessionId) return;
        admit();
        const u = isRecord(params.update) ? params.update : null;
        if (u) {
          const kind = agyStr(u.sessionUpdate);
          if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
            watchdog.noteActivity("thinking");
            if (kind === "agent_message_chunk") {
              const content = isRecord(u.content) ? u.content : null;
              if (content && agyStr(content.type) === "text" && agyStr(content.text)) {
                sawText = true;
                refusedCommand = false;
              }
            }
          } else if (kind === "tool_call" || kind === "tool_call_update") {
            const id = agyStr(u.toolCallId);
            const name = agyStr(u.name) || agyStr(u.title);
            const rawInput = isRecord(u.rawInput) ? u.rawInput : null;
            if (isSubagentAgyTool(name) || (id && subagents.has(id))) {
              didSubagent = true;
              watchdog.noteActivity("subagent");
              if (!id) return;
              if (kind === "tool_call") {
                if (!subagents.has(id)) {
                  subagents.set(id, 0);
                  turn.emit({
                    type: "tool_started",
                    id,
                    name: name || "spawn_subagent",
                    ...(rawInput ? { input: redactDeep(rawInput, clean) } : {}),
                  });
                }
              }
              const status = agyStr(u.status);
              if (kind === "tool_call_update") {
                const calls = (subagents.get(id) ?? 0) + 1;
                subagents.set(id, calls);
                const done = status === "completed" || status === "failed";
                if (done) subagents.delete(id);
                turn.emit({
                  type: "tool_progress",
                  id,
                  kind: "agent",
                  ...(name ? { step: { name: name.slice(0, 64) } } : {}),
                  calls,
                  ...(done ? { ended: status === "failed" ? { failed: true } : {} } : {}),
                });
              }
              return;
            }
            watchdog.noteActivity(isOurAgyToolCall(name, rawInput) ? "mcp" : "tool");
          }
        }
        for (const event of reader.update(params.update)) turn.emit(event);
      },
      onRequest(method, params) {
        if (method !== "session/request_permission") {
          throw new AcpError(ACP_METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
        watchdog.enterWait();
        try {
          const res = antigravityPermission(params, { sessionId: live.acpSessionId, profile });
          const p = isRecord(params) ? params : null;
          const call = p && isRecord(p.toolCall) ? p.toolCall : null;
          const name = call ? agyStr(call.name) || agyStr(call.title) : "";
          const callKind = call ? agyStr(call.kind) : "";
          const outcome = isRecord(res.outcome) ? res.outcome : null;
          const options = p && Array.isArray(p.options) ? p.options.filter(isRecord) : [];
          const selected =
            outcome?.outcome === "selected"
              ? options.find((o) => agyStr(o.optionId) === agyStr(outcome.optionId))
              : undefined;
          const rejected =
            outcome?.outcome === "cancelled" || Boolean(selected && agyStr(selected.kind).startsWith("reject"));
          if (rejected && (name === "run_command" || callKind === "execute")) {
            refusedCommand = true;
          }
          return res;
        } finally {
          watchdog.exitWait();
        }
      },
    });
    const setCfg = async (configId: string, value: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const res = await Promise.race([
        live.conn.request<Record<string, unknown> | null>("session/set_config_option", {
          sessionId: live.acpSessionId,
          configId,
          value,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Antigravity ${configId} switch timed out`)), SETUP_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      if (Array.isArray(res?.configOptions)) {
        const next = res.configOptions.filter(isRecord);
        const models = optionValues(next, "model").values;
        const thoughts = optionValues(next, "thought_level").values;
        if (models.size > 0) live.modelOptions = models;
        if (thoughts.size > 0) live.thoughtOptions = thoughts;
      }
    };
    let promptDispatched = false;
    try {
      const wantMode = profile === "plan" ? "plan" : "accept-edits";
      if (live.mode !== wantMode && !s.stopping) {
        await setCfg("mode", wantMode);
        live.mode = wantMode;
      }
      const targetModel = input.model ?? live.defaultModel;
      const targetEffort = input.effort ?? (live.defaultEffort as BrainEffort | undefined);
      const preResolved = resolveAgyConfig(
        targetModel,
        targetEffort,
        live.modelOptions,
        live.thoughtOptions,
        input.listed,
      );
      if (preResolved.model && live.model !== preResolved.model && !s.stopping) {
        await setCfg("model", preResolved.model);
        live.model = preResolved.model;
      }
      const resolved = resolveAgyConfig(
        targetModel,
        targetEffort,
        live.modelOptions,
        live.thoughtOptions,
        input.listed,
      );
      if (resolved.effort && live.effort !== resolved.effort && !s.stopping) {
        await setCfg("thought_level", resolved.effort);
        live.effort = resolved.effort;
      }
      if (s.stopping) {
        turn.emit({ type: "error", code: "canceled", message: "The turn was canceled." });
        return { drop: true };
      }
      const freshSession = !live.hasContext;
      const freshPrompt = freshSession ? input.promptFresh : undefined;
      if (freshPrompt) turn.emit({ type: "session_fresh" });
      promptDispatched = true;
      for (let refusals = 0; ; ) {
        if (refusals > 0) {
          reader = makeReader();
          refusedCommand = false;
          sawText = false;
        }
        watchdog.setPhase("thinking");
        const promptText =
          refusals > 0
            ? REFUSED_COMMAND
            : opencodePrompt(
                input.system,
                terminal ? (freshPrompt ?? input.prompt) : `${NO_TERMINAL}\n\n${freshPrompt ?? input.prompt}`,
                freshSession,
              );
        const answer = await live.conn
          .request<Record<string, unknown> | null>("session/prompt", {
            sessionId: live.acpSessionId,
            prompt: [{ type: "text", text: promptText }],
          })
          .then(
            (result) => ({ ok: true as const, result }),
            (error: unknown) => ({ ok: false as const, error }),
          );
        const flushed = reader.flush();
        if (answer.ok && !s.stalled) {
          admit();
          const stopReason = agyStr(answer.result?.stopReason);
          const empty = !sawText && !(reader.answer || reader.streamed).trim();
          if (
            !s.stopping &&
            refusedCommand &&
            empty &&
            (stopReason === "end_turn" || stopReason === "cancelled") &&
            refusals < REFUSED_MAX
          ) {
            workedSoFar ||= reader.worked || reader.running.size > 0;
            for (const event of reader.usage(answer.result?.usage, live.model ?? input.model)) turn.emit(event);
            refusals++;
            continue;
          }
        }
        watchdog.stop();
        for (const event of flushed) turn.emit(event);
        if (answer.ok && !s.stalled) {
          admit();
          for (const event of reader.usage(answer.result?.usage, live.model ?? input.model)) turn.emit(event);
        }
        if (s.stopping) {
          turn.emit({ type: "error", code: "canceled", message: "The turn was canceled." });
          return { drop: true };
        }
        if (s.stalled) {
          opts.chats.delete(live.chatKey);
          const worked =
            workedSoFar || reader.worked || reader.running.size > 0 || reader.streamed.length > 0 || didSubagent;
          turn.emit({ type: "stalled", phase: s.stalled.wirePhase, silentMs: s.stalled.silentMs, resumed: false });
          turn.emit({
            type: "error",
            code: "antigravity_failed",
            message:
              `Antigravity stopped answering (${s.stalled.wirePhase} timed out after ` +
              `${Math.round(s.stalled.silentMs / 1000)}s).`,
            retryable: !worked,
            ...(worked ? { worked: true } : {}),
          });
          return { drop: true };
        }
        if (!answer.ok) {
          opts.chats.delete(live.chatKey);
          const worked =
            workedSoFar || reader.worked || reader.running.size > 0 || reader.streamed.length > 0 || didSubagent;
          if (live.exited) {
            turn.emit({
              type: "error",
              code: "antigravity_failed",
              message: "The Antigravity CLI exited unexpectedly.",
              retryable: !worked,
            });
            return { drop: true };
          }
          const problem = acpProblem(answer.error, "Antigravity");
          for (const ev of antigravityProblem(clean(problem.message), {
            worked,
            auth: problem.auth,
            ...(problem.retryable === false ? { retryable: false } : {}),
            ...(opts.now ? { now: opts.now() } : {}),
          }))
            turn.emit(ev);
          return { drop: true };
        }
        const stopReason = agyStr(answer.result?.stopReason);
        if (stopReason === "cancelled") {
          opts.chats.delete(live.chatKey);
          turn.emit({
            type: "error",
            code: "antigravity_failed",
            message: "The Antigravity CLI cancelled the turn.",
            retryable: false,
          });
          return { drop: true };
        }
        if (stopReason === "refusal" && !(reader.answer || reader.streamed).trim()) {
          turn.emit({ type: "error", code: "antigravity_failed", message: "The model refused to answer." });
          return {};
        }
        const text = clean((reader.answer || reader.streamed).trimEnd());
        turn.emit({ type: "done", text, session: { id: input.sessionId }, timings: turn.timings() });
        return {};
      }
    } catch (err) {
      for (const event of reader.flush()) turn.emit(event);
      if (s.stopping) {
        turn.emit({ type: "error", code: "canceled", message: "The turn was canceled." });
        return { drop: true };
      }
      if (!promptDispatched && !turn.emitted()) return { fallback: true, drop: true };
      opts.chats.delete(live.chatKey);
      const worked = reader.worked || reader.running.size > 0 || reader.streamed.length > 0 || didSubagent;
      if (live.exited) {
        turn.emit({
          type: "error",
          code: "antigravity_failed",
          message: "The Antigravity CLI exited unexpectedly.",
          retryable: !worked,
        });
        return { drop: true };
      }
      const problem = acpProblem(err, "Antigravity");
      for (const ev of antigravityProblem(clean(problem.message), {
        worked,
        auth: problem.auth,
        ...(problem.retryable === false ? { retryable: false } : {}),
        ...(opts.now ? { now: opts.now() } : {}),
      }))
        turn.emit(ev);
      return { drop: true };
    } finally {
      watchdog.stop();
      clearTimeout(s.killTimer);
      opts.signal.removeEventListener("abort", onAbort);
      live.conn.setHandlers({
        onRequest(method) {
          throw new AcpError(ACP_METHOD_NOT_FOUND, `Method not found: ${method}`);
        },
      });
      live.busy = false;
      live.lastUsed = Date.now();
      if (live.bridge && this.opts.runs.has(live.id)) this.opts.runs.set(live.id, live.bridge);
      if (this.live.get(live.key) === live && !live.exited) this.armIdle(live);
      this.trim(live.agentId);
    }
  }

  private armIdle(live: AgyLive) {
    live.idleSince = awakeClock.read();
    this.checkIdle(live, this.opts.idleMs ?? CODEX_APP_IDLE_MS);
  }

  private checkIdle(live: AgyLive, waitMs: number) {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = setTimeout(() => {
      live.idleTimer = null;
      if (live.busy) return;
      const left = (this.opts.idleMs ?? CODEX_APP_IDLE_MS) - (awakeClock.read() - live.idleSince);
      if (left > 0) return this.checkIdle(live, left);
      this.drop(live);
    }, waitMs);
    live.idleTimer.unref?.();
  }

  private get max() {
    return this.opts.maxProcesses ?? CODEX_APP_MAX_PROCESSES;
  }

  private alive(agentId: string) {
    return [...this.live.values()].filter((l) => l.agentId === agentId && !l.exited).length;
  }

  private lruIdle(agentId?: string, spare?: string): AgyLive | undefined {
    let lru: AgyLive | undefined;
    for (const l of this.live.values()) {
      if (l.busy || (agentId && l.agentId !== agentId)) continue;
      const lSpare = spare ? this.matchesKey(l, spare) : false;
      const curSpare = spare && lru ? this.matchesKey(lru, spare) : false;
      if (!lru || (curSpare && !lSpare) || (curSpare === lSpare && l.lastUsed < lru.lastUsed)) lru = l;
    }
    return lru;
  }

  /** What `reclaimIdle(spare)` would close: when it was last used, and whether it matches `spare`. */
  idleCandidate(spare?: string): { since: number; spare: boolean } | null {
    const l = this.lruIdle(undefined, spare);
    return l ? { since: l.lastUsed, spare: Boolean(spare && this.matchesKey(l, spare)) } : null;
  }

  /** Closes the least recently used idle `agy acp` process to free memory, waiting briefly for its exit. */
  async reclaimIdle(spare?: string): Promise<boolean> {
    const l = this.lruIdle(undefined, spare);
    if (!l) return false;
    const exited = new Promise<void>((resolve) => {
      const late = setTimeout(resolve, RECLAIM_EXIT_MS);
      late.unref?.();
      (l.child as unknown as EventEmitter).once("close", () => {
        clearTimeout(late);
        resolve();
      });
    });
    this.drop(l);
    await exited;
    return true;
  }

  private trim(agentId: string) {
    while (this.alive(agentId) > this.max) {
      const l = this.lruIdle(agentId);
      if (!l) return;
      this.drop(l);
    }
  }

  private drop(live: AgyLive) {
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = null;
    if (this.live.get(live.key) === live) this.live.delete(live.key);
    this.opts.runs.delete(live.id);
    live.bridge = null;
    live.conn.close();
    live.child.stdin?.end();
    killTree(live.child, "SIGTERM");
    live.release?.();
    live.release = undefined;
  }

  /** System mode: a pooled process on an account its agent no longer thinks with closes (a busy one stays until it idles out). */
  keepAccount(account: string | null, also: readonly string[] = []) {
    const keep = new Set([...(account ? [account] : []), ...also]);
    for (const l of [...this.live.values()]) if (!l.busy && l.account !== null && !keep.has(l.account)) this.drop(l);
  }

  close() {
    this.closed = true;
    for (const l of [...this.live.values()]) this.drop(l);
  }
}

/** What `AntigravityServers` / `BrainManager` expose to pick and reclaim the oldest non-spare idle process. */
export type IdlePool = {
  idleCandidate(spare?: string): { since: number; spare: boolean } | null;
  reclaimIdle(spare?: string): Promise<boolean>;
};

/** Returns the better idle process candidate to reclaim (non-spare before spare, then oldest `since`). */
export function pickIdleCandidate(
  a: { since: number; spare: boolean } | null,
  b: { since: number; spare: boolean } | null,
): { since: number; spare: boolean } | null {
  if (!b) return a;
  if (!a) return b;
  return (a.spare && !b.spare) || (a.spare === b.spare && b.since < a.since) ? b : a;
}

/** Evicts from whichever pool holds the preferred `pickIdleCandidate`, falling back to the other pool. */
export async function reclaimOldestPool(first: IdlePool, second: IdlePool, spare?: string): Promise<boolean> {
  const a = first.idleCandidate(spare);
  const b = second.idleCandidate(spare);
  const preferSecond = pickIdleCandidate(a, b) === b && b !== null && b !== a;
  const [primary, fallback] = preferSecond ? [second, first] : [first, second];
  return (await primary.reclaimIdle(spare)) || fallback.reclaimIdle(spare);
}

/** What the runner's `brain.turn` handler hands the Antigravity branch. */
export interface AntigravityBrainContext {
  folder: string;
  exec: boolean;
  runnerHome: string;
  secretsDir?: string;
  mcp?: { socketPath: string; command: string[] };
  chats?: CodexThreads;
  pool?: AntigravityServers;
  /** Latest `agy --version` line (falls back to `cachedAgyVersion` when omitted). */
  agyVersion?: () => string | null | undefined | Promise<string | null | undefined>;
  bin?: string;
  grants?: string[];
  accounts?: AccountFolders;
  /** In a worker, a sign-in root keeps for all agents (protocol 58): the copy this turn gets (`AccountManager.grant`). */
  grant?: AccountGrant;
  spawn?: Spawn;
  platform?: NodeJS.Platform;
  /** One answer in a live call: a `chat` turn in this folder, with no bridge. */
  spoken?: SpokenAnswer;
}

const chatStores = new Map<string, CodexThreads>();
const sandboxes = new Map<string, AgySandbox>();

/** `brain.turn` with `kind: "antigravity"`: the turn's folder in the agent's own folder, its account and secrets, the turn. */
export async function handleAntigravityBrainTurn(
  ctx: AntigravityBrainContext,
  req: AntigravityBrainTurnRequest,
  scope: { signal: AbortSignal; emit: (event: CodexBrainEvent) => void },
): Promise<void> {
  if (!ctx.exec) throw new RunnerError("not_allowed", "The Antigravity CLI is turned off on this computer");
  if (!req.agent) throw new RunnerError("bad_request", "A brain turn belongs to an agent");
  if (typeof req.runId !== "string" || !/^[a-zA-Z0-9-]{8,64}$/.test(req.runId)) {
    throw new RunnerError("bad_request", "runId is invalid");
  }
  if (typeof req.session?.id !== "string" || !/^[a-zA-Z0-9-]{8,64}$/.test(req.session.id)) {
    throw new RunnerError("bad_request", "session.id is invalid");
  }
  if (!ctx.spoken && (typeof req.mcp?.token !== "string" || !req.mcp.token))
    throw new RunnerError("bad_request", "mcp.token is required");
  // ADR 0041: the account's folder or nothing (the computer's own sign-in would need our bridge in its config).
  const accountId: unknown = req.account;
  if (accountId === undefined || accountId === null || accountId === "") {
    scope.emit({
      type: "error",
      code: "not_logged_in",
      message: "Gemini thinks only with a Gemini account connected for the agent. Connect one on the agent's page.",
      retryable: false,
    });
    return;
  }
  if (!isAccountId(accountId)) throw new RunnerError("bad_request", "Invalid account id");
  let signIn: Awaited<ReturnType<typeof accountSignIn>>;
  try {
    signIn = await accountSignIn(ctx.accounts, "antigravity", accountId, ctx.grant);
  } catch (err) {
    scope.emit({
      type: "error",
      code: "antigravity_failed",
      message: `This computer couldn't hand the agent its Gemini sign-in (${(err as Error).message}). Try again.`,
      retryable: true,
    });
    return;
  }
  if (signIn === "signed_out") {
    scope.emit({ type: "error", code: "not_logged_in", message: ACCOUNT_SIGNED_OUT, retryable: true });
    return;
  }
  if (signIn === "missing") {
    scope.emit({
      type: "error",
      code: "account_missing",
      message: ACCOUNT_MISSING_MESSAGE.antigravity,
      retryable: false,
    });
    return;
  }
  let release: (() => void) | undefined = signIn.release;
  try {
    // A `chat` turn starts in an empty folder of its own, whatever the request names.
    const chat = req.permissions?.mode === "chat";
    const folder = ctx.spoken ? ctx.spoken.cwd : chat ? chatFolder(ctx.runnerHome, String(req.agent.id)) : ctx.folder;
    let cwd = folder;
    if (!chat && typeof req.cwd === "string" && req.cwd.trim() !== "") {
      const resolved = await resolveForAgent(folder, ctx.grants, req.cwd);
      if (!resolved.exists) throw new RunnerError("not_found", `The folder ${req.cwd} doesn't exist`);
      cwd = resolved.abs;
    }
    const secrets = chat ? null : await agentSecrets(ctx.secretsDir, req.agent);
    const version = await (ctx.agyVersion ? ctx.agyVersion() : defaultAgyVersion());
    const file = antigravityChatsFile(ctx.runnerHome);
    const chats = ctx.chats ?? chatStores.get(file) ?? new CodexThreads(file);
    chatStores.set(file, chats);
    const sandboxFile = agySandboxFile(ctx.runnerHome);
    const sandbox = sandboxes.get(sandboxFile) ?? new AgySandbox(sandboxFile);
    sandboxes.set(sandboxFile, sandbox);
    const listed = ctx.accounts?.listedModels?.("antigravity")?.map((m) => m.id);
    const turnInput: AntigravityTurnInput = {
      runId: req.runId,
      sessionId: req.session.id,
      agentId: String(req.agent.id),
      cwd,
      folder,
      ...(typeof req.model === "string" && req.model ? { model: req.model } : {}),
      ...(req.effort ? { effort: req.effort } : {}),
      ...(listed ? { listed } : {}),
      ...(version ? { version } : {}),
      system: typeof req.system === "string" ? req.system : "",
      prompt: typeof req.prompt === "string" ? req.prompt : "",
      promptFresh: freshPromptOf(req),
      mcp: {
        token: req.mcp.token,
        ...(typeof req.mcp.url === "string" && req.mcp.url ? { url: req.mcp.url } : {}),
      },
      account: { id: accountId, home: signIn.home },
      profile: codexProfileOf(req),
      ...(req.keepAlive === false ? { keepAlive: false } : {}),
      ...(chat
        ? { chat }
        : {
            addDirs: [...(cwd !== folder ? [folder] : []), ...(ctx.grants ?? []).filter((g) => !isInside(g, cwd))],
          }),
      ...(ctx.spoken ? { spoken: ctx.spoken } : {}),
    };
    const turnOpts: AntigravityTurnOptions = {
      chats,
      emit: scope.emit,
      signal: scope.signal,
      runnerHome: ctx.runnerHome,
      ...(ctx.mcp ? { mcpCommand: ctx.mcp.command, socketPath: ctx.mcp.socketPath } : {}),
      env: turnEnv(secrets, req.timeZone),
      ...(secrets ? { redact: secrets.redact, redactHold: secrets.hold } : {}),
      ...(ctx.bin ? { bin: ctx.bin } : {}),
      ...(ctx.spawn ? { spawn: ctx.spawn } : {}),
      ...(ctx.platform ? { platform: ctx.platform } : {}),
      sandbox,
      sandboxSaid: (state) => ctx.accounts?.agySandbox?.(state),
    };
    if (
      ctx.pool &&
      !turnInput.mcp.url &&
      !turnInput.spoken &&
      canPoolAntigravity(version, { chat, platform: ctx.platform })
    ) {
      const owned = release;
      release = undefined;
      await ctx.pool.turn(turnInput, turnOpts, owned);
      return;
    }
    await runAntigravityTurn(turnInput, turnOpts);
    if (ctx.spoken) {
      const session = chats.get(codexThreadKey(req.session.id, accountId));
      await forgetAnswer(
        ctx.spoken,
        session,
        ["conversations", "brain", "implicit"].map((d) => path.join(signIn.home, ".gemini", "antigravity-cli", d)),
      );
    }
  } finally {
    release?.();
  }
}

/**
 * `brain.warm` with `kind: "antigravity"`: opens an idle `agy acp` process for `work`/`plan` turns on Linux/macOS
 * when `agy >= 1.5.26`; no-op otherwise.
 */
export async function handleAntigravityBrainWarm(
  ctx: AntigravityBrainContext,
  req: BrainWarmRequest & { agent?: AgentScope },
): Promise<BrainWarmReply> {
  const no: BrainWarmReply = { open: false, started: false };
  const chat = req.permissions?.mode === "chat";
  if (!ctx.exec || !ctx.pool || !req.agent || chat) return no;
  if (typeof req.session?.id !== "string" || !/^[a-zA-Z0-9-]{8,64}$/.test(req.session.id)) return no;
  const accountId = req.account;
  if (typeof accountId !== "string" || !isAccountId(accountId)) return no;
  const version = await (ctx.agyVersion ? ctx.agyVersion() : defaultAgyVersion());
  if (!canPoolAntigravity(version, { chat, platform: ctx.platform })) return no;
  const signIn = await accountSignIn(ctx.accounts, "antigravity", accountId, ctx.grant).catch(() => null);
  if (!signIn || signIn === "signed_out" || signIn === "missing") return no;
  let release: (() => void) | undefined = signIn.release;
  try {
    let cwd = ctx.folder;
    if (typeof req.cwd === "string" && req.cwd.trim() !== "") {
      const resolved = await resolveForAgent(ctx.folder, ctx.grants, req.cwd).catch(() => null);
      if (resolved?.exists) cwd = resolved.abs;
    }
    const secrets = await agentSecrets(ctx.secretsDir, req.agent).catch(() => null);
    const file = antigravityChatsFile(ctx.runnerHome);
    const chats = ctx.chats ?? chatStores.get(file) ?? new CodexThreads(file);
    chatStores.set(file, chats);
    const listed = ctx.accounts?.listedModels?.("antigravity")?.map((m) => m.id);
    const owned = release;
    release = undefined;
    return await ctx.pool.prewarm(
      {
        sessionId: req.session.id,
        agentId: String(req.agent.id),
        cwd,
        folder: ctx.folder,
        ...(typeof req.model === "string" && req.model ? { model: req.model } : {}),
        ...(req.effort ? { effort: req.effort } : {}),
        ...(listed ? { listed } : {}),
        ...(version ? { version } : {}),
        account: { id: accountId, home: signIn.home },
        profile: req.permissions?.mode === "plan" ? "plan" : "work",
        addDirs: [...(cwd !== ctx.folder ? [ctx.folder] : []), ...(ctx.grants ?? []).filter((g) => !isInside(g, cwd))],
      },
      {
        chats,
        runnerHome: ctx.runnerHome,
        ...(ctx.mcp ? { mcpCommand: ctx.mcp.command, socketPath: ctx.mcp.socketPath } : {}),
        env: turnEnv(secrets, req.timeZone),
        ...(secrets ? { redact: secrets.redact, redactHold: secrets.hold } : {}),
        ...(ctx.bin ? { bin: ctx.bin } : {}),
        ...(ctx.spawn ? { spawn: ctx.spawn } : {}),
        ...(ctx.platform ? { platform: ctx.platform } : {}),
      },
      owned,
    );
  } finally {
    release?.();
  }
}
