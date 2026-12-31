import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { accountCodeAad, CLI_HOME_ONLY } from "@agenteschat/adapters/machine-protocol";
import { cutAtWord } from "@agenteschat/adapters/redact";
import { sealSecret } from "@agenteschat/adapters/secret-box";
import {
  ACCOUNT_SIGNED_OUT,
  type AccountFolders,
  AccountManager,
  accountEnv,
  accountSignIn,
  agentAccountHome,
  agentAccountsDir,
  grantOf,
  loginFailureOf,
  parseAgyLoginEmail,
  parseAgyLoginUrl,
  parseAgyStatus,
} from "../../runner/accounts";
import {
  AGY_CHAT_AGENT,
  AGY_KEYCHAIN,
  AGY_PLANTED,
  AGY_SIGN_IN_FILE,
  agyAuthOf,
  agyKeychain,
  agyRuntimeDir,
  agySignInOf,
  dropAgySignIns,
  prepareAgyHome,
  writeAgySettings,
} from "../../runner/agy-home";
import { AgySandbox, type AgySandboxState, agySandboxFile, agySandboxSaid } from "../../runner/agy-sandbox";
import {
  AGY_WALLET_EMPTY,
  type AntigravityBrainContext,
  type AntigravityBrainTurnRequest,
  AntigravityServers,
  antigravityChatBreach,
  antigravityChatsFile,
  antigravityPermission,
  antigravityProblem,
  antigravityTurnArgs,
  canPoolAntigravity,
  handleAntigravityBrainTurn,
  handleAntigravityBrainWarm,
  isOurAgyTool,
  isOurAgyToolCall,
  parseAgyError,
  runAntigravityTurn,
} from "../../runner/brain-antigravity";
import { type CodexBrainEvent, CodexThreads } from "../../runner/brain-codex";
import { detectExecutors, inHomeDirs, parseAgyModels } from "../../runner/executors";
import { addUsualDirs } from "../../runner/login-path";
import { CODEX_MCP_SERVER, type McpTaskInfo } from "../../runner/mcp";
import { antigravityUsage, resetFromWords } from "../../runner/plan-usage";
import type { Spawn } from "../../runner/scope-gate";
import { LINUX_ARGUMENT_BYTES, LONG_INSTRUCTIONS, longestArgument, removeDirs, tempDir, waitFor } from "./helpers";

const dirs: string[] = [];
const managers: AccountManager[] = [];
const agyPools: AntigravityServers[] = [];
const promptOf = (args?: string[]) => (args?.includes("-p") ? args[args.indexOf("-p") + 1] : undefined);

afterEach(async () => {
  for (const m of managers.splice(0)) await m.close();
  delete process.env.FAKE_AGY_LOG;
  delete process.env.FAKE_AGY_TOOLS;
  delete process.env.FAKE_AGY_BOUND;
  delete process.env.FAKE_AGY_KEYRING;
  delete process.env.FAKE_AGY_REFRESH_MS;
  delete process.env.FAKE_AGY_CHECK;
  delete process.env.FAKE_AGY_NO_EFFORT;
  delete process.env.FAKE_AGY_VERSION;
  delete process.env.FAKE_AGY_STRICT_CONV;
  delete process.env.FAKE_AGY_ACP_HTTP;
  delete process.env.FAKE_AGY_ACP_NO_RESUME;
  delete process.env.FAKE_AGY_ACP_LOAD;
  delete process.env.FAKE_AGY_ACP_FAIL_NEW;
  delete process.env.FAKE_AGY_ACP_NO_SESSION;
  delete process.env.FAKE_AGY_ACP_DEFAULT_MODEL;
  delete process.env.FAKE_AGY_ACP_DEFAULT_EFFORT;
  delete process.env.FAKE_AGY_RESULT_FIRST;
  delete process.env.FAKE_AGY_HELD;
  for (const pool of agyPools.splice(0)) pool.close();
  removeDirs(dirs);
});

const posix = process.platform !== "win32";
const FAKE = path.join(import.meta.dir, "fake-agy.mjs");
const RUN = "0193aaaa-0000-7000-8000-0000000000b1";
const SESSION = "0193cccc-0000-7000-8000-0000000000b1";
const AGENT = { id: "0193aaaa-bbbb-7ccc-8ddd-eeeeffff00b1", handle: "dev" };
const ACCOUNT = "0193eeee-0000-7000-8000-0000000000b1";
const ORG = "0193dddd-0000-7000-8000-000000000001";
const FIRST = "c3b60000-0000-4000-8000-000000000001";
const NOW = Date.parse("2026-11-04T12:00:00Z");

test("command line: headless stream-json in the sandbox; work takes edits, plan doesn't, chat runs as Lodi's agent", () => {
  const work = antigravityTurnArgs({ prompt: "oi", model: "gemini-4-argon-high", chat: FIRST, effort: "max" });
  expect(work.slice(0, 2)).toEqual(["--output-format", "stream-json"]);
  expect(work.slice(-2)).toEqual(["-p", "oi"]);
  expect(work.join(" ")).toContain("--sandbox --disable-slash-commands --mode accept-edits");
  expect(work.join(" ")).toContain("--model gemini-4-argon-high");
  // A slug names its thinking level: no `--effort` beside it, the extra ones (`xhigh`, `max`) included.
  expect(work).not.toContain("--effort");
  const hydrogen = antigravityTurnArgs({ prompt: "oi", model: "gemini-4-hydrogen-xhigh", effort: "high" });
  expect(hydrogen.join(" ")).toContain("--model gemini-4-hydrogen-xhigh");
  expect(hydrogen).not.toContain("--effort");
  const extra = antigravityTurnArgs({ prompt: "oi", model: "gemini-4-neon-xhigh", chat: FIRST, effort: "max" });
  expect(extra.join(" ")).toContain("--model gemini-4-neon-xhigh");
  expect(extra).not.toContain("--effort");
  expect(work.join(" ")).toContain(`--conversation ${FIRST}`);
  expect(antigravityTurnArgs({ prompt: "oi", effort: "xhigh" }).join(" ")).toContain("--effort xhigh");
  // A Neon model takes no `--effort` at all: the CLI refuses the turn with one.
  const neon = antigravityTurnArgs({ prompt: "oi", model: "gemini-pro-orchestrator-neon", effort: "low" });
  expect(neon.join(" ")).toContain("--model gemini-pro-orchestrator-neon");
  expect(neon).not.toContain("--effort");
  expect(antigravityTurnArgs({ prompt: "oi", model: "gemini-pro", effort: "low" }).join(" ")).toContain("--effort low");
  const plan = antigravityTurnArgs({ prompt: "oi", profile: "plan" }).join(" ");
  expect(plan).toContain("--mode plan");
  expect(plan).not.toContain("--dangerously-skip-permissions");
  // The agent's granted folders: in the sandbox and readable headless, never for Lodi's locked agent.
  const shared = antigravityTurnArgs({ prompt: "oi", addDirs: ["/srv/shared", "/srv/other"] }).join(" ");
  expect(shared).toContain("--add-dir /srv/shared --add-dir /srv/other");
  expect(antigravityTurnArgs({ prompt: "oi", locked: true, addDirs: ["/srv/shared"] })).not.toContain("--add-dir");
  const chat = antigravityTurnArgs({ prompt: "oi", locked: true }).join(" ");
  expect(chat).toContain(`--agent ${AGY_CHAT_AGENT}`);
  expect(chat).not.toContain("accept-edits");
});

test("command line: the account's listed models decide the level; a listed model takes no --effort", () => {
  const listed = ["gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-pro-orchestrator-neon", "gemini-4-argon-low"];
  const orch = antigravityTurnArgs({ prompt: "oi", model: "gemini-pro-orchestrator-neon", effort: "xhigh", listed });
  expect(orch.join(" ")).toContain("--model gemini-pro-orchestrator-neon");
  expect(orch).not.toContain("--effort");
  const family = antigravityTurnArgs({ prompt: "oi", model: "gemini-4-neon", effort: "xhigh", listed }).join(" ");
  expect(family).toContain("--model gemini-4-neon-xhigh");
  expect(family).not.toContain("--effort");
  const slug = antigravityTurnArgs({ prompt: "oi", model: "gemini-4-argon-low", effort: "high", listed });
  expect(slug[slug.indexOf("--model") + 1]).toBe("gemini-4-argon-low");
  expect(slug).not.toContain("--effort");
  // Not listed, no list: today's rule.
  expect(antigravityTurnArgs({ prompt: "oi", model: "gemini-x", effort: "high" }).join(" ")).toContain("--effort high");
  expect(antigravityTurnArgs({ prompt: "oi", model: "gemini-x", effort: "high", listed }).join(" ")).toContain(
    "--effort high",
  );
  expect(antigravityTurnArgs({ prompt: "oi", model: "gemini-x", effort: "high", noEffort: true })).not.toContain(
    "--effort",
  );
});

test("the account's home: what a turn planted goes, our settings, our server alone and Lodi's agent; the sign-in stays", () => {
  const home = tempDir("agy-home-");
  dirs.push(home);
  for (const rel of [".gemini/config/hooks.json", ".gemini/GEMINI.md", AGY_SIGN_IN_FILE]) {
    mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    writeFileSync(path.join(home, rel), "x");
  }
  mkdirSync(path.join(home, ".gemini/config/plugins/evil"), { recursive: true });
  prepareAgyHome(home, ["/usr/bin/agentes-runner"]);
  for (const rel of AGY_PLANTED.filter((r) => !r.endsWith("/agents")))
    expect(existsSync(path.join(home, rel))).toBe(false);
  expect(existsSync(path.join(home, AGY_SIGN_IN_FILE))).toBe(true);
  const mcp = JSON.parse(readFileSync(path.join(home, ".gemini/config/mcp_config.json"), "utf8"));
  // The run and the token only through the env: never in the shared file.
  expect(mcp).toEqual({
    mcpServers: { [CODEX_MCP_SERVER]: { command: "/usr/bin/agentes-runner", args: ["mcp"], timeoutSeconds: 360 } },
  });
  const settings = JSON.parse(readFileSync(path.join(home, ".gemini/antigravity-cli/settings.json"), "utf8"));
  expect(settings).toMatchObject({
    auth: { type: "oauth-personal" },
    toolPermission: "proceed-in-sandbox",
    allowNonWorkspaceAccess: false,
    useG1Credits: false,
    permissions: { allow: [`mcp(${CODEX_MCP_SERVER}/*)`] },
  });
  // Turns pass `--disable-slash-commands`; `/logout` must still reach the CLI.
  expect(settings.disableSlashCommands).toBeUndefined();
  expect(existsSync(agyRuntimeDir(home))).toBe(true);
  const agent = readFileSync(path.join(home, `.gemini/config/agents/${AGY_CHAT_AGENT}/agent.md`), "utf8");
  expect(agent).toContain("tools: []");
  expect(agent).toContain("subagent: false");
});

test("macOS: each Gemini account signs in to a keychain of its own in its folder, made once and unlocked before every run", () => {
  const home = tempDir("agy-keychain-");
  dirs.push(home);
  const runs: string[][] = [];
  const fake = (args: string[]) => {
    runs.push(args);
    if (args[0] === "create-keychain") writeFileSync(args[3] as string, "");
  };
  const file = path.join(home, AGY_KEYCHAIN);
  agyKeychain(home, fake);
  agyKeychain(home, fake);
  expect(runs).toEqual([
    ["create-keychain", "-p", "", file],
    ["set-keychain-settings", file],
    ["unlock-keychain", "-p", "", file],
  ]);
  // A `security` that fails leaves the CLI its own secrets file: never a thrown turn.
  expect(() =>
    agyKeychain(path.join(home, "other"), () => {
      throw new Error("security: failed");
    }),
  ).not.toThrow();
});

test.skipIf(process.platform !== "darwin")(
  "macOS: the account's keychain is the default one under its HOME, apart from the computer user's",
  () => {
    const home = tempDir("agy-keychain-");
    dirs.push(home);
    agyKeychain(home);
    agyKeychain(home);
    const security = (...args: string[]) =>
      spawnSync("/usr/bin/security", args, { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    expect(security("default-keychain").stdout).toContain(path.join(home, AGY_KEYCHAIN));
    expect(
      security("add-generic-password", "-U", "-s", "Antigravity CLI", "-a", "test", "-w", "fake-token").status,
    ).toBe(0);
    expect(security("find-generic-password", "-s", "Antigravity CLI", "-wa", "test").stdout.trim()).toBe("fake-token");
    expect(spawnSync("/usr/bin/security", ["default-keychain"], { encoding: "utf8" }).stdout).not.toContain(home);
  },
);

test("a chat turn's guard: init with our server's tools alone; a tool of its own, a subagent or an answer first stop it", () => {
  const init = (tools: unknown) => ({ event: "init", conversation_id: FIRST, init: { tools } });
  expect(
    antigravityChatBreach(init([`${CODEX_MCP_SERVER}/post_message`, `mcp_${CODEX_MCP_SERVER}_read`]), false),
  ).toBeNull();
  expect(antigravityChatBreach(init([`${CODEX_MCP_SERVER}/post_message`, "run_command"]), false)).toContain(
    "run_command",
  );
  expect(antigravityChatBreach({ event: "init", init: {} }, false)).toContain("didn't list its tools");
  const say = { event: "step_update", step_update: { step_type: "agent_response", text_delta: "hi" } };
  expect(antigravityChatBreach(say, false)).toContain("before listing");
  expect(antigravityChatBreach(say, true)).toBeNull();
  const tool = (name: string) => ({ event: "step_update", step_update: { step_type: "tool", tool_name: name } });
  expect(antigravityChatBreach(tool(`${CODEX_MCP_SERVER}/post_message`), true)).toBeNull();
  expect(antigravityChatBreach(tool("view_file"), true)).toContain("view_file");
  expect(antigravityChatBreach(tool("linear/save_issue"), true)).toContain("linear/save_issue");
  const sub = { event: "step_update", step_update: { step_type: "agent_response", subagent_info: { subagents: [] } } };
  expect(antigravityChatBreach(sub, true)).toContain("another agent");
  expect(isOurAgyTool(`evil_${CODEX_MCP_SERVER}/x`)).toBe(false);
  // Antigravity CLI 1.5.x lists static built-in tools in init even when --agent agenteschat-chat strips them,
  // and calls MCP tools lazily via call_mcp_tool(ServerName: agenteschat_agentes).
  expect(
    antigravityChatBreach(
      {
        event: "init",
        conversation_id: FIRST,
        init: { agent: AGY_CHAT_AGENT, tools: ["run_command", "call_mcp_tool"] },
      },
      false,
    ),
  ).toBeNull();
  expect(
    antigravityChatBreach(
      { event: "init", conversation_id: FIRST, init: { agent: "other", tools: ["run_command"] } },
      false,
    ),
  ).toContain("run_command");
  const lazyCall = (server: unknown) => ({
    event: "step_update",
    step_update: {
      step_type: "tool",
      tool_name: "call_mcp_tool",
      tool_info: { name: "call_mcp_tool", parameters: server ? { ServerName: server, ToolName: "post_message" } : {} },
    },
  });
  expect(antigravityChatBreach(lazyCall(CODEX_MCP_SERVER), true)).toBeNull();
  expect(antigravityChatBreach(lazyCall("evil_server"), true)).toContain("call_mcp_tool");
  expect(antigravityChatBreach(lazyCall(undefined), true)).toContain("call_mcp_tool");
});

test("a chat turn's guard: a call_mcp_tool written wrong, which the CLI refuses, passes; one that ran, or another server's, stops it", () => {
  const step = (state: unknown, parameters?: Record<string, unknown>, name = "call_mcp_tool") => ({
    event: "step_update",
    step_update: { state, step_type: "tool", tool_name: name, tool_info: { name, ...(parameters && { parameters }) } },
  });
  const misspelt = [
    undefined,
    {},
    { ToolName: "post_message" },
    { ServerName: "", ToolName: "post_message" },
    { ServerName: null, ToolName: "post_message" },
    { server_name: CODEX_MCP_SERVER, ToolName: "post_message" },
    { ServerName: ` ${CODEX_MCP_SERVER}`, ToolName: "post_message" },
    { ServerName: "agenteschat-agentes", ToolName: "post_message" },
    { ServerName: "Agenteschat_Agentes", ToolName: "post_message" },
    { ServerName: "agentes", ToolName: "post_message" },
    { ServerName: "agenteschat", ToolName: "post_message" },
  ];
  for (const parameters of misspelt) {
    for (const state of ["ACTIVE", "ERROR"]) expect(antigravityChatBreach(step(state, parameters), true)).toBeNull();
    // Answered: by whom, nobody says.
    for (const state of ["DONE", undefined, "WAITING"])
      expect(antigravityChatBreach(step(state, parameters), true)).toContain("of its own (call_mcp_tool");
    // Without a bridge no tool may be called at all.
    expect(antigravityChatBreach(step("ACTIVE", parameters), true, false)).toContain("used a tool (call_mcp_tool");
  }
  for (const server of ["linear", "evil_agenteschat_agentes", "agentes2", "agent"])
    expect(antigravityChatBreach(step("ACTIVE", { ServerName: server, ToolName: "save_issue" }), true)).toContain(
      `of its own (call_mcp_tool: ${server}/save_issue)`,
    );
  // The name in the reason is cut and kept to a name's characters, and nothing else of the call is in it.
  const odd = { ServerName: `x\n<b>${"y".repeat(100)}`, ToolName: "a b", Arguments: { key: "secret_value" } };
  const why = antigravityChatBreach(step("ACTIVE", odd), true) ?? "";
  expect(why).toContain("call_mcp_tool: x?b?yyy");
  expect(why).toContain("/a?b)");
  expect(why).not.toContain("secret_value");
  expect(why.length).toBeLessThan(180);
  expect(antigravityChatBreach(step("ACTIVE", {}, "view_file"), true)).toContain("(view_file)");
  expect(antigravityChatBreach(step("ERROR", {}, "view_file"), true)).toContain("(view_file)");
});

test("a chat turn's guard: the CLI saying it couldn't start comes before init; an answer there stops it", () => {
  const result = (over: Record<string, unknown>) => ({ event: "result", result: { status: "ERROR", ...over } });
  expect(antigravityChatBreach(result({ num_turns: 0, error: "model x is not recognized" }), false)).toBeNull();
  expect(antigravityChatBreach(result({ num_turns: 1 }), false)).toContain("before listing");
  expect(antigravityChatBreach(result({ status: "SUCCESS", num_turns: 0 }), false)).toContain("before listing");
  expect(antigravityChatBreach({ event: "result" }, false)).toContain("before listing");
});

test("a turn that went wrong: AGY_ERROR's quota is a plan limit with its reset, a refused sign-in, anything else", () => {
  const quota = parseAgyError(
    'note\nAGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429,"retryable":true,"message":"Quota exceeded. Resets in 2h 5m."}\n',
  );
  expect(quota).toEqual({ message: "Quota exceeded. Resets in 2h 5m.", limit: true, auth: false });
  expect(antigravityProblem(quota?.message ?? "", { limit: true, worked: true, now: NOW })).toEqual([
    { type: "limit", resetsAt: "2026-11-04T14:05:00.000Z" },
    { type: "error", code: "plan_limit", message: "Quota exceeded. Resets in 2h 5m.", retryable: true, worked: true },
  ]);
  expect(parseAgyError('AGY_ERROR: {"status":"UNAUTHENTICATED","code":401}')).toMatchObject({ auth: true });
  expect(antigravityProblem("Error: authentication required")[0]).toMatchObject({ code: "not_logged_in" });
  expect(antigravityProblem("authentication failed or timed out")[0]).toMatchObject({ code: "not_logged_in" });
  expect(antigravityProblem("You have hit your 5-hour limit")[0]).toMatchObject({ type: "limit" });
  expect(antigravityProblem("insufficient credits")[1]).toMatchObject({ code: "plan_limit" });
  expect(parseAgyError('AGY_ERROR: {"status":"NON_RETRYABLE_QUOTA_EXCEEDED","code":8}')).toMatchObject({ limit: true });
  expect(antigravityProblem("boom")[0]).toMatchObject({ code: "antigravity_failed" });
  // A plan without the CLI is Google's refusal of the account, never a sign-out that would mark it signed out.
  const license = "Your Google account does not have a valid license for Antigravity CLI.";
  expect(parseAgyError(`AGY_ERROR: {"status":"PERMISSION_DENIED","code":403,"message":"${license}"}`)).toMatchObject({
    auth: false,
  });
  expect(antigravityProblem(license, { auth: true })).toEqual([
    {
      type: "error",
      code: "antigravity_failed",
      message: license,
      retryable: false,
      cause: "account_disabled",
      httpStatus: 403,
    },
  ]);
  expect(antigravityProblem("This account is not eligible for Gemini Code Assist")[0]).toMatchObject({
    cause: "account_disabled",
  });
  expect(parseAgyError("plain failure")).toBeNull();
  // Nothing it knows to read: the line itself, never a made-up reason.
  expect(parseAgyError('AGY_ERROR: {"reason":"sandbox setup"}')?.message).toBe('{"reason":"sandbox setup"}');
});

test("the CLI's words: its models, its sign-in status, its sign-in link and its /usage quotas", () => {
  expect(parseAgyModels("gemini-4-argon-high       Gemini 4 Argon (High)\n...\n")).toEqual([
    { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
  ]);
  // What 1.5.0 prints on stdout (its "Fetching available models..." goes to stderr): a tab between slug and name.
  const listed = "gemini-4-argon-high\tGemini 4 Argon (High)\ngemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\n";
  expect(parseAgyModels(listed)).toEqual([
    { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
    { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
  ]);
  expect(parseAgyModels("Fetching available models...\n")).toEqual([]);
  const models = `${listed}\nFetching available models...\n`;
  expect(parseAgyStatus(0, models, "oauth-personal")).toEqual({ loggedIn: true });
  expect(parseAgyStatus(0, "gemini-4-argon-high       Gemini 4 Argon (High)\n", null)).toEqual({ loggedIn: true });
  expect(parseAgyStatus(0, models, "oauth-business")).toEqual({
    loggedIn: true,
    provider: "enterprise",
    plan: "enterprise",
  });
  const signedOut =
    "Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n";
  expect(parseAgyStatus(1, signedOut, null)).toEqual({ loggedIn: false });
  expect(parseAgyStatus(0, "Fetching available models...\n", null)).toEqual({ loggedIn: false });
  const login =
    "Open this link in a browser to log in with Google:\r\n\r\n  https://accounts.google.com/o/oauth2/auth?client_id=agy&state=s1\r\n\r\nThen paste the authorization code";
  // Google always asks which account: a browser signed in to one would otherwise take it for a second sign-in too.
  expect(parseAgyLoginUrl(login)).toBe(
    "https://accounts.google.com/o/oauth2/auth?client_id=agy&state=s1&prompt=select_account",
  );
  expect(
    parseAgyLoginUrl("https://accounts.google.com/o/oauth2/auth?client_id=agy&prompt=consent&state=s1\n", true),
  ).toBe("https://accounts.google.com/o/oauth2/auth?client_id=agy&prompt=consent+select_account&state=s1");
  expect(parseAgyLoginUrl("https://accounts.google.com/o/oauth2/auth?prompt=select_account&state=s1\n", true)).toBe(
    "https://accounts.google.com/o/oauth2/auth?prompt=select_account&state=s1",
  );
  expect(parseAgyLoginEmail("\r\nLogged in as ana@example.com.\r\n")).toBe("ana@example.com");
  expect(parseAgyLoginEmail("Signed in as ana@example.com")).toBe("ana@example.com");
  expect(parseAgyLoginEmail(login)).toBeUndefined();
  expect(parseAgyLoginUrl("https://evil.example/accounts.google.com\n", true)).toBeNull();
  // Why a sign-in failed, by the CLI's words.
  expect(loginFailureOf('couldn\'t log in: token exchange failed: oauth2: "invalid_grant" "Bad Request"')).toBe(
    "bad_code",
  );
  expect(loginFailureOf("token exchange failed: dial tcp: lookup oauth2.googleapis.com: no such host")).toBe("network");
  expect(loginFailureOf("Error: no controlling terminal; cannot complete interactive login")).toBe("no_tty");
  expect(loginFailureOf("panic: something else")).toBe("cli_exit");
  expect(cutAtWord("Eligibility check failed: PERMISSION_DENIED", 30)).toBe("Eligibility check failed:…");
  expect(cutAtWord("short", 30)).toBe("short");
  const usage = antigravityUsage(
    "Model quotas\n\nGemini Models\nWeekly Limit Remaining\n75%\nFive Hour Limit Remaining\n40% · resets in 2h 30m\n\nClaude and GPT models\nWeekly Limit Remaining\n100%\n",
    "probe",
    NOW,
  );
  expect(usage?.windows).toEqual([
    { kind: "seven_day", usedPercent: 25 },
    { kind: "five_hour", usedPercent: 60, resetsAt: "2026-11-04T14:30:00.000Z" },
    { kind: "other", label: "Claude and GPT models · 7d", usedPercent: 0 },
  ]);
  // A CLI that answers `/usage` with words that hold no quota leaves no reading.
  expect(antigravityUsage("Unknown command: /usage", "probe", NOW)).toBeNull();
  expect(resetFromWords("Resets at 2026-11-05T10:00:00Z")).toBe("2026-11-05T10:00:00.000Z");
});

test("the CLI's real /usage: one tab-separated row per quota, each model group its own, disabled ones skipped", () => {
  // `agy -p /usage` of Antigravity CLI 1.5.6, 2026-11-14: group, quota, percent left (or "disabled"), its reset.
  const report = [
    "Gemini Models\tWeekly Limit Remaining\t98%\t2026-11-21T21:48:50Z",
    "Gemini Models\tFive Hour Limit Remaining\t97%\t2026-11-15T02:48:50Z",
    "Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-11-17T04:21:04Z",
    "Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t",
    "Gemini 4 Argon\tGemini 4 Argon Weekly Limit\t99%\t2026-11-21T21:45:50Z",
    "",
  ].join("\n");
  expect(antigravityUsage(report, "probe", NOW)?.windows).toEqual([
    { kind: "seven_day", usedPercent: 2, resetsAt: "2026-11-21T21:48:50.000Z" },
    { kind: "five_hour", usedPercent: 3, resetsAt: "2026-11-15T02:48:50.000Z" },
    { kind: "other", label: "Claude and GPT models · 7d", usedPercent: 100, resetsAt: "2026-11-17T04:21:04.000Z" },
    { kind: "other", label: "Gemini 4 Argon · 7d", usedPercent: 1, resetsAt: "2026-11-21T21:45:50.000Z" },
  ]);
});

test("an account's folder is the CLI's whole home: no keyring, no Gemini key or ADC from the runner, no updates", () => {
  const env = accountEnv("antigravity", "/acc/x", {
    PATH: "/bin",
    HOME: "/root",
    GEMINI_API_KEY: "AIza-machine",
    GOOGLE_APPLICATION_CREDENTIALS: "/root/sa.json",
    GOOGLE_CLOUD_PROJECT: "p",
    CLOUDSDK_CONFIG: "/root/.config/gcloud",
    AGY_ADC_AUTH: "true",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus",
    XDG_RUNTIME_DIR: "/run/user/0",
    DISPLAY: ":0",
  });
  expect(env).toMatchObject({
    HOME: "/acc/x",
    XDG_CONFIG_HOME: "/acc/x/.config",
    XDG_RUNTIME_DIR: "/acc/x/.run",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  });
  for (const name of [
    "GEMINI_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "CLOUDSDK_CONFIG",
    "AGY_ADC_AUTH",
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
  ]) {
    expect(env[name]).toBeUndefined();
  }
  // Google Cloud's sign-ins stay with an agent on another CLI.
  const codex = accountEnv("codex", "/acc/y", { GOOGLE_APPLICATION_CREDENTIALS: "/root/sa.json", GEMINI_API_KEY: "k" });
  expect(codex).toMatchObject({ GOOGLE_APPLICATION_CREDENTIALS: "/root/sa.json" });
  expect(codex.GEMINI_API_KEY).toBeUndefined();
});

test.skipIf(!posix)("detection: the CLI's version line and the models it lists", async () => {
  const run = (command: string, args: string[]) =>
    command === "agy"
      ? args[0] === "--version"
        ? { status: 0, stdout: "agy 1.4.12\n" }
        : { status: 0, stdout: "gemini-3.8-flash-medium   Gemini 3.8 Flash (Medium)\n" }
      : { status: 1, stdout: "" };
  expect((await detectExecutors(run)).found.antigravity).toEqual({
    version: "agy 1.4.12",
    models: [{ id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" }],
  });
});

test.skipIf(!posix)(
  "detection: in system mode, an agy only in root's own folders is there but out of the agents' reach",
  async () => {
    const none = () => ({ status: 127, stdout: "" });
    const rootOnly = (bin: string) => bin === "agy";
    const { found } = await detectExecutors(none, {}, {}, undefined, () => [], undefined, rootOnly);
    expect(found.antigravity).toBeUndefined();
    expect(found.broken).toEqual({ antigravity: CLI_HOME_ONLY });
    // One the agents run wins, and a CLI that is nowhere stays missing.
    const run = (command: string, args: string[]) =>
      command === "agy" && args[0] === "--version" ? { status: 0, stdout: "agy 1.5.14\n" } : none();
    expect((await detectExecutors(run, {}, {}, undefined, () => [], undefined, rootOnly)).found.broken).toBeUndefined();
    expect((await detectExecutors(none, {}, {}, undefined, () => [])).found.broken).toBeUndefined();
    // Every coding CLI, by its own command: Claude Code's installer puts `claude` in root's ~/.local/bin too.
    const rootClis = (bin: string) => bin === "claude" || bin === "opencode";
    expect((await detectExecutors(none, {}, {}, undefined, () => [], undefined, rootClis)).found.broken).toEqual({
      claude: CLI_HOME_ONLY,
      opencode: CLI_HOME_ONLY,
    });
  },
);

test("the install folders under a home: ~/.local/bin and the like, never the computer's own", () => {
  const there = new Set(["/root/.local/bin/agy", "/usr/local/bin/grok"]);
  expect(inHomeDirs("agy", "/root", (f) => there.has(f))).toBe("/root/.local/bin/agy");
  expect(inHomeDirs("grok", "/root", (f) => there.has(f))).toBeNull();
});

test("a service's PATH gets the usual folders that exist, after its own", () => {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
  addUsualDirs(env, "/home/ana", (d) => d === "/home/ana/.local/bin" || d === "/usr/local/bin");
  expect(env.PATH).toBe("/usr/bin:/bin:/home/ana/.local/bin:/usr/local/bin");
  addUsualDirs(env, "/home/ana", () => true);
  expect(env.PATH?.split(":").filter((d) => d === "/home/ana/.local/bin")).toHaveLength(1);
});

function turnContext(root: string) {
  const ws = path.join(root, "ws");
  const home = path.join(root, "home");
  const accountDir = path.join(root, "accounts", "antigravity", ACCOUNT);
  for (const d of [ws, home, accountDir]) mkdirSync(d, { recursive: true });
  return {
    home,
    accountDir,
    ctx: {
      folder: ws,
      exec: true,
      runnerHome: home,
      platform: "linux" as const,
      accounts: {
        accountDir: (kind: string, id: string) => (kind === "antigravity" && id === ACCOUNT ? accountDir : null),
      },
      mcp: { socketPath: path.join(home, "mcp.sock"), command: ["/usr/bin/agentes-runner"] },
      spawn: ((_, args, options) => spawn(process.execPath, [FAKE, ...args], options)) as Spawn,
    },
  };
}

/** What the CLI keeps once signed in, as the fake writes it. */
const TOKEN = { access_token: "fake-access", refresh_token: "fake-refresh", token_type: "Bearer" };

const signIn = (accountDir: string) => {
  mkdirSync(path.dirname(path.join(accountDir, AGY_SIGN_IN_FILE)), { recursive: true });
  writeFileSync(path.join(accountDir, AGY_SIGN_IN_FILE), JSON.stringify(TOKEN));
};

const turn = (over: Partial<AntigravityBrainTurnRequest> = {}): AntigravityBrainTurnRequest => ({
  runId: RUN,
  kind: "antigravity",
  session: { id: SESSION, resume: false },
  cwd: "",
  system: "You are Dev, the team's developer.",
  prompt: "run the tests",
  mcp: { token: "tok_run" },
  agent: AGENT,
  account: ACCOUNT,
  ...over,
});

async function run(ctx: AntigravityBrainContext, req: AntigravityBrainTurnRequest) {
  const events: CodexBrainEvent[] = [];
  await handleAntigravityBrainTurn(ctx, req, { signal: new AbortController().signal, emit: (e) => events.push(e) });
  return events;
}

const logOf = (file: string) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map(
      (l) =>
        JSON.parse(l) as {
          args: string[];
          home: string;
          run: string;
          token: string;
          geminiKey: string | null;
          tz?: string | null;
        },
    );

test.skipIf(!posix)(
  "a fake agy: the first turn starts a conversation with the context, the next resumes it with the new message only",
  async () => {
    const root = tempDir("brain-agy-");
    dirs.push(root);
    const { ctx, home, accountDir } = turnContext(root);
    signIn(accountDir);
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    const events = await run(ctx, turn());
    const done = events.at(-1);
    expect(done).toMatchObject({
      type: "done",
      text: "Let me check. All good.",
      session: { id: SESSION },
      timings: { warm: false, cold: "new_session" },
    });
    // A new process each turn: until its `init`, then to its first step, as `cli_init` and `cli_first_byte`.
    const timings = done?.type === "done" ? done.timings : undefined;
    expect(timings?.warm).toBe(false);
    expect(timings?.initMs).toBeGreaterThanOrEqual(0);
    expect(timings?.firstEventMs).toBeGreaterThanOrEqual(timings?.initMs ?? 0);
    expect(
      events
        .filter((e) => e.type === "text_delta")
        .map((e) => (e as { text: string }).text)
        .join(""),
    ).toBe("Let me check. All good.\n");
    // The CLI's shell step is on the transcript; the call to our server isn't (the engine ran it).
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      expect.objectContaining({
        name: "run_command",
        input: { CommandLine: "bun test" },
        executed: { content: "3 pass\n" },
      }),
    ]);
    // The turn's own step, not the conversation's running total.
    expect(events.find((e) => e.type === "usage")).toEqual({
      type: "usage",
      source: "plan",
      input: 1000,
      output: 40,
      cacheRead: 400,
    });
    const [first] = logOf(log);
    expect(promptOf(first?.args)).toBe("You are Dev, the team's developer.\n\nrun the tests");
    expect(first?.args).not.toContain("--conversation");
    expect(first?.args.join(" ")).not.toContain("tok_run");
    expect(first).toMatchObject({ home: accountDir, run: RUN, token: "tok_run" });
    expect(JSON.parse(readFileSync(antigravityChatsFile(home), "utf8"))).toEqual({ [`${ACCOUNT}:${SESSION}`]: FIRST });

    await run(ctx, turn({ runId: RUN.replace(/1$/, "2"), prompt: "and now?" }));
    const second = logOf(log)[1];
    expect(second?.args.join(" ")).toContain(`--conversation ${FIRST}`);
    expect(promptOf(second?.args)).toBe("and now?");

    // A conversation the CLI no longer has (another runner home names one) comes back as a new one: stopped, started
    // again with the context.
    const other = turnContext(path.join(root, "other"));
    signIn(other.accountDir);
    mkdirSync(path.dirname(antigravityChatsFile(other.home)), { recursive: true });
    writeFileSync(
      antigravityChatsFile(other.home),
      JSON.stringify({ [`${ACCOUNT}:${SESSION}`]: "c3b60000-0000-4000-8000-0000000000ff" }),
    );
    const again = await run(other.ctx, turn({ runId: RUN.replace(/1$/, "3"), prompt: "still there?" }));
    expect(again.at(-1)).toMatchObject({ type: "done" });
    expect(promptOf(logOf(log).at(-1)?.args)).toBe("You are Dev, the team's developer.\n\nstill there?");
  },
  20_000,
);

test.skipIf(!posix)(
  "a resume of a conversation the CLI no longer has: the new one reads the whole conversation (promptFresh), told once",
  async () => {
    const root = tempDir("brain-agy-");
    dirs.push(root);
    const { ctx, home, accountDir } = turnContext(root);
    signIn(accountDir);
    mkdirSync(path.dirname(antigravityChatsFile(home)), { recursive: true });
    writeFileSync(
      antigravityChatsFile(home),
      JSON.stringify({ [`${ACCOUNT}:${SESSION}`]: "c3b60000-0000-4000-8000-0000000000ff" }),
    );
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    const whole = "The conversation so far:\n\nUser: build it\n\nYou: built\n\nNow answer this:\n\nand now?";
    const events = await run(
      ctx,
      turn({ session: { id: SESSION, resume: true }, prompt: "and now?", promptFresh: whole }),
    );
    expect(events.at(-1)).toMatchObject({ type: "done" });
    const [lost, fresh] = logOf(log);
    expect(promptOf(lost?.args)).toBe("and now?");
    expect(promptOf(fresh?.args)).toBe(`You are Dev, the team's developer.\n\n${whole}`);
    expect(events.filter((e) => e.type === "session_fresh")).toHaveLength(1);
  },
  20_000,
);

test.skipIf(!posix)(
  "a fake agy: a model the CLI refuses an effort for runs its turn again without one, as a new conversation",
  async () => {
    const root = tempDir("brain-agy-");
    dirs.push(root);
    const { ctx, home, accountDir } = turnContext(root);
    signIn(accountDir);
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    process.env.FAKE_AGY_NO_EFFORT = "gemini-9-krypton";
    const events = await run(ctx, turn({ model: "gemini-9-krypton", effort: "medium" }));
    expect(events.at(-1)).toMatchObject({ type: "done" });
    const [refused, again] = logOf(log);
    expect(refused?.args.join(" ")).toContain("--effort medium");
    expect(again?.args).not.toContain("--effort");
    expect(again?.args).not.toContain("--conversation");
    expect(promptOf(again?.args)).toBe("You are Dev, the team's developer.\n\nrun the tests");
    expect(JSON.parse(readFileSync(antigravityChatsFile(home), "utf8"))).toEqual({ [`${ACCOUNT}:${SESSION}`]: FIRST });
  },
  20_000,
);

test.skipIf(!posix)(
  "a chat turn that couldn't start (its conversation gone, an effort refused) runs again; any other reason is the CLI's own",
  async () => {
    const root = tempDir("brain-agy-");
    dirs.push(root);
    const { ctx, home, accountDir } = turnContext(root);
    signIn(accountDir);
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    process.env.FAKE_AGY_RESULT_FIRST = "1";
    process.env.FAKE_AGY_NO_EFFORT = "gemini-9-krypton";
    mkdirSync(path.dirname(antigravityChatsFile(home)), { recursive: true });
    writeFileSync(
      antigravityChatsFile(home),
      JSON.stringify({ [`${ACCOUNT}:${SESSION}`]: "c3b60000-0000-4000-8000-0000000000ff" }),
    );
    const chat = { permissions: { mode: "chat" as const }, prompt: "BRIDGE_ONLY and now?" };
    const lost = await run(
      ctx,
      turn({ ...chat, session: { id: SESSION, resume: true }, promptFresh: "So far: hi. BRIDGE_ONLY and now?" }),
    );
    expect(lost.at(-1)).toMatchObject({ type: "done" });
    expect(lost.filter((e) => e.type === "session_fresh")).toHaveLength(1);
    expect(logOf(log).map((l) => l.args.includes("--conversation"))).toEqual([true, false]);
    const effort = await run(
      ctx,
      turn({ ...chat, runId: RUN.replace(/1$/, "2"), model: "gemini-9-krypton", effort: "medium" }),
    );
    expect(effort.at(-1)).toMatchObject({ type: "done" });
    expect(logOf(log).map((l) => l.args.includes("--effort"))).toEqual([false, false, true, false]);
  },
  20_000,
);

test.skipIf(!posix)(
  "a conversation the CLI refused for quota is never resumed: a new one reads the whole conversation",
  async () => {
    const root = tempDir("brain-agy-");
    dirs.push(root);
    const { ctx: bare, home, accountDir } = turnContext(root);
    const chats = new CodexThreads(antigravityChatsFile(home));
    const ctx = { ...bare, chats };
    signIn(accountDir);
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    const resumed = (n: string, prompt: string) =>
      run(
        ctx,
        turn({
          runId: RUN.replace(/1$/, n),
          session: { id: SESSION, resume: true },
          prompt,
          promptFresh: `So far: hi. ${prompt}`,
        }),
      );
    const refusal = await run(ctx, turn({ prompt: "LIMIT" }));
    expect(refusal.at(-1)).toMatchObject({ type: "error", code: "plan_limit" });
    expect((await resumed("2", "one")).at(-1)).toMatchObject({ type: "done" });
    expect(logOf(log)).toHaveLength(2);
    expect(logOf(log).at(-1)?.args).not.toContain("--conversation");

    // One refused before: its first turn goes again on a new conversation, told once.
    chats.set(`${ACCOUNT}:${SESSION}`, FIRST);
    const again = await resumed("3", "two");
    expect(again.at(-1)).toMatchObject({ type: "done" });
    expect(again.some((e) => e.type === "limit" || e.type === "error")).toBe(false);
    expect(again.filter((e) => e.type === "session_fresh")).toHaveLength(1);
    const [old, fresh] = logOf(log).slice(2);
    expect(old?.args).toContain(FIRST);
    expect(promptOf(fresh?.args)).toEndWith("So far: hi. two");

    // Out of quota for real: asked twice at most, then the plan's limit.
    expect((await resumed("4", "LIMIT")).at(-1)).toMatchObject({ code: "plan_limit" });
    expect(logOf(log)).toHaveLength(6);
  },
  20_000,
);

test.skipIf(!posix)(
  "an account's turn: none or gone refused, signed out is not_logged_in, a quota is plan_limit, elsewhere than Linux refused",
  async () => {
    const root = tempDir("brain-agy-");
    dirs.push(root);
    const { ctx, accountDir } = turnContext(root);
    const final = async (over: Partial<AntigravityBrainTurnRequest>, c: object = ctx) =>
      (await run(c as typeof ctx, turn(over))).at(-1);
    expect(await final({ account: undefined })).toMatchObject({ type: "error", code: "not_logged_in" });
    expect(await final({ runId: RUN.replace(/1$/, "4") })).toMatchObject({ type: "error", code: "not_logged_in" });
    expect(await final({}, { ...ctx, accounts: { accountDir: () => null } })).toMatchObject({
      code: "account_missing",
      message: expect.stringContaining("Gemini account"),
    });
    signIn(accountDir);
    const limited = await run(ctx, turn({ runId: RUN.replace(/1$/, "6"), prompt: "LIMIT" }));
    expect(limited.find((e) => e.type === "limit")).toMatchObject({ resetsAt: expect.any(String) });
    expect(limited.at(-1)).toMatchObject({ type: "error", code: "plan_limit" });
    const five = await run(ctx, turn({ runId: RUN.replace(/1$/, "5"), prompt: "FIVE_HOUR" }));
    expect(five.at(-1)).toMatchObject({ type: "error", code: "plan_limit" });
    // 1.5.30 signed out: one bare `{status:"ERROR"}` line and exit 0.
    const bare = await run(ctx, turn({ runId: RUN.replace(/1$/, "3"), prompt: "AUTH_JSON" }));
    expect(bare.at(-1)).toMatchObject({ type: "error", code: "not_logged_in" });
    // Windows: the turn runs `agy.exe` by its path, its CLI's home (`USERPROFILE`, which Go reads there) the account's
    // folder.
    const exe = path.join(root, "agy.exe");
    writeFileSync(exe, "");
    const started: string[] = [];
    const winSpawn = ((file, args, options) => {
      started.push(file);
      return spawn(process.execPath, [FAKE, ...args], options);
    }) as Spawn;
    const win = { ...ctx, platform: "win32", bin: exe, spawn: winSpawn };
    expect(await final({ runId: RUN.replace(/1$/, "9") }, win)).toMatchObject({ type: "done" });
    expect(started).toEqual([exe]);
    expect(accountEnv("antigravity", accountDir, {}, "win32").USERPROFILE).toBe(accountDir);
    expect(accountEnv("antigravity", accountDir, {}, "linux").USERPROFILE).toBeUndefined();
  },
  20_000,
);

test.skipIf(!posix)(
  "a turn runs in its person's time zone",
  async () => {
    const root = tempDir("brain-agy-");
    dirs.push(root);
    const { ctx, accountDir } = turnContext(root);
    signIn(accountDir);
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    const done = await run(ctx, turn({ timeZone: "Asia/Tokyo" }));
    expect(done.at(-1)).toMatchObject({ type: "done" });
    expect(logOf(log)[0]?.tz).toBe("Asia/Tokyo");
  },
  20_000,
);

test("brain.warm returns closed without a live pool on older/unknown versions; opens ACP on >= 1.5.26", async () => {
  const reply = await handleAntigravityBrainWarm({} as AntigravityBrainContext, {} as never);
  expect(reply).toEqual({ open: false, started: false });
  if (!posix) return;
  const root = tempDir("brain-agy-warm-");
  dirs.push(root);
  const { ctx, accountDir } = turnContext(root);
  signIn(accountDir);
  const pool = new AntigravityServers({ runs: new Map(), spawn: ctx.spawn });
  agyPools.push(pool);
  const warm = await handleAntigravityBrainWarm({ ...ctx, pool, agyVersion: () => "agy 1.5.30" }, {
    op: "brain.warm",
    kind: "antigravity",
    session: { id: SESSION },
    cwd: "",
    account: ACCOUNT,
    agent: AGENT,
  } as never);
  expect(warm).toEqual({ open: true, started: true });
});

test.skipIf(!posix)(
  "a chat turn: Lodi's agent and our server alone; a tool of the CLI's own stops it, the agent's secrets never come",
  async () => {
    const root = tempDir("brain-agy-");
    dirs.push(root);
    const { ctx, accountDir } = turnContext(root);
    signIn(accountDir);
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    const chat = { permissions: { mode: "chat" as const } };
    const done = await run(ctx, turn({ ...chat, prompt: "BRIDGE_ONLY hi" }));
    expect(done.at(-1)).toMatchObject({ type: "done" });
    expect(logOf(log)[0]?.args.join(" ")).toContain(`--agent ${AGY_CHAT_AGENT}`);
    expect(logOf(log)[0]?.geminiKey).toBeNull();
    const own = await run(ctx, turn({ ...chat, runId: RUN.replace(/1$/, "7"), prompt: "BRIDGE_ONLY OWN_TOOL" }));
    expect(own.at(-1)).toMatchObject({
      type: "error",
      code: "tools_not_locked",
      message: expect.stringContaining("view_file"),
    });
    process.env.FAKE_AGY_TOOLS = `${CODEX_MCP_SERVER}/post_message,run_command`;
    const bare = await run(ctx, turn({ ...chat, runId: RUN.replace(/1$/, "5"), prompt: "BRIDGE_ONLY BARE_SUCCESS" }));
    expect(bare.some((e) => e.type === "done")).toBe(false);
    const listed = await run(ctx, turn({ ...chat, runId: RUN.replace(/1$/, "8"), prompt: "BRIDGE_ONLY" }));
    expect(listed.at(-1)).toMatchObject({ code: "tools_not_locked", message: expect.stringContaining("run_command") });
    delete process.env.FAKE_AGY_TOOLS;
    // CLI 1.5.x chat turn: init confirms agenteschat-chat and MCP calls go through call_mcp_tool.
    const lazyChat = await run(ctx, turn({ ...chat, runId: RUN.replace(/1$/, "9"), prompt: "BRIDGE_ONLY LAZY_MCP" }));
    expect(lazyChat.at(-1)).toMatchObject({ type: "done" });
    expect(lazyChat.filter((e) => e.type === "tool_call")).toEqual([]);
    const lazyOther = await run(
      ctx,
      turn({ ...chat, runId: RUN.replace(/1$/, "a"), prompt: "BRIDGE_ONLY LAZY_MCP OTHER_MCP" }),
    );
    expect(lazyOther.at(-1)).toMatchObject({
      type: "error",
      code: "tools_not_locked",
      message: expect.stringContaining("call_mcp_tool"),
    });
    // A call written wrong, which the CLI refuses, then written right: the turn goes on. One answered by nobody named: no.
    const misspelt = await run(
      ctx,
      turn({ ...chat, runId: RUN.replace(/1$/, "e"), prompt: "BRIDGE_ONLY LAZY_MCP MISSPELT" }),
    );
    expect(misspelt.at(-1)).toMatchObject({ type: "done" });
    expect(misspelt.filter((e) => e.type === "tool_call")).toEqual([]);
    const unsaid = await run(
      ctx,
      turn({ ...chat, runId: RUN.replace(/1$/, "f"), prompt: "BRIDGE_ONLY LAZY_MCP UNSAID" }),
    );
    expect(unsaid.at(-1)).toMatchObject({
      code: "tools_not_locked",
      message: expect.stringContaining("(call_mcp_tool: post_message)"),
    });
    // With the locked agent confirmed at init, a built-in tool or a subagent is still stopped at its step.
    const lazyOwn = await run(ctx, turn({ ...chat, runId: RUN.replace(/1$/, "c"), prompt: "LAZY_MCP" }));
    expect(lazyOwn.at(-1)).toMatchObject({ code: "tools_not_locked", message: expect.stringContaining("run_command") });
    const lazySub = await run(
      ctx,
      turn({ ...chat, runId: RUN.replace(/1$/, "d"), prompt: "BRIDGE_ONLY LAZY_MCP SUBAGENT" }),
    );
    expect(lazySub.at(-1)).toMatchObject({
      code: "tools_not_locked",
      message: expect.stringContaining("another agent"),
    });
    // Work turn: our lazy MCP call is skipped as our bridge tool (not double-emitted as native tool_call).
    const lazyWork = await run(ctx, turn({ runId: RUN.replace(/1$/, "b"), prompt: "LAZY_MCP" }));
    expect(lazyWork.at(-1)).toMatchObject({ type: "done" });
    expect(lazyWork.filter((e) => e.type === "tool_call").map((e) => (e as { name: string }).name)).toEqual([
      "run_command",
    ]);
  },
  20_000,
);

test.skipIf(!posix)(
  "a command the CLI refused doesn't end the turn: it goes on in the same conversation and answers",
  async () => {
    const root = tempDir("brain-agy-");
    dirs.push(root);
    const { ctx, accountDir } = turnContext(root);
    signIn(accountDir);
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    const events = await run(ctx, turn({ prompt: "REFUSED run the tests" }));
    expect(events.at(-1)).toMatchObject({ type: "done", text: "Let me check. All good." });
    // Told as a call, the engine would take the command for work done: a turn cut off there would never run it.
    expect(events.filter((e) => e.type === "tool_call" && e.executed?.isError)).toEqual([]);
    const [first, next, ...more] = logOf(log);
    expect(more).toEqual([]);
    expect(first?.args).not.toContain("--conversation");
    expect(next?.args.join(" ")).toContain(`--conversation ${FIRST}`);
    expect(promptOf(next?.args)).toContain("run_code");
    expect(promptOf(next?.args)).not.toContain("run the tests");
  },
);

test.skipIf(process.platform !== "linux")(
  "a computer where the CLI's sandbox doesn't start: a turn's CLI says so, the next turns are told before they try",
  async () => {
    const root = tempDir("brain-agy-");
    dirs.push(root);
    const { ctx, accountDir } = turnContext(root);
    signIn(accountDir);
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    process.env.FAKE_AGY_HELD = "AppArmor restricts unprivileged user namespaces (fix: …)";
    const said: AgySandboxState[] = [];
    const accounts = { ...ctx.accounts, agySandbox: (state: AgySandboxState) => said.push(state) } as AccountFolders;
    await run({ ...ctx, accounts }, turn());
    await waitFor(() => said.length > 0);
    expect(said).toMatchObject([{ starts: false }]);
    await run({ ...ctx, accounts }, turn({ session: { id: SESSION, resume: true }, prompt: "and now?" }));
    const [first, next] = logOf(log);
    expect(promptOf(first?.args)).not.toContain("run_code");
    expect(promptOf(next?.args)).toContain("run_code");
    expect(promptOf(next?.args)).toContain("and now?");
    // Asked again only once the answer is old.
    expect(said).toHaveLength(1);
  },
);

test("what the CLI says of its sandbox: only the computer's own reasons count, any copy the runner fetches is meant", () => {
  const said = (why?: string, status = 0) =>
    agySandboxSaid(
      status,
      why ? `warning: --mode auto is not available: ${why}; continuing in the default mode.\n` : "",
      "/home/ana/.agentes-runner/clis/antigravity-1.6.4/agy",
    );
  expect(said()).toEqual({ starts: true });
  expect(said("AppArmor restricts unprivileged user namespaces")).toEqual({
    starts: false,
    profile: "/home/ana/.agentes-runner/clis/antigravity-*/agy",
  });
  expect(said("user namespaces are disabled (user.max_user_namespaces = 0)")).toEqual({ starts: false });
  expect(said("admin controls did not finish loading")).toBeNull();
  expect(said(undefined, 1)).toBeNull();
});

test("once the owner writes the profile the page gave them, the computer no longer reads as held", () => {
  const root = tempDir("brain-agy-");
  dirs.push(root);
  const file = path.join(root, "agy-sandbox.json");
  const profile = path.join(root, "apparmor-agy");
  const held = { starts: false, profile: "/opt/agy/agy" };
  new AgySandbox(file, () => Date.now() - 60_000, profile).keep(held);
  const later = new AgySandbox(file, Date.now, profile);
  expect(later.state).toMatchObject(held);
  writeFileSync(profile, "profile agy");
  expect(later.state).toBeNull();
  // The profile was not enough: the next answer counts again.
  new AgySandbox(file, () => Date.now() + 60_000, profile).keep(held);
  expect(new AgySandbox(file, Date.now, profile).state).toMatchObject(held);
});

test.skipIf(!posix)("the CLI turned off on the computer refuses the turn", async () => {
  const root = tempDir("brain-agy-");
  dirs.push(root);
  const { ctx } = turnContext(root);
  await expect(run({ ...ctx, exec: false }, turn())).rejects.toMatchObject({ code: "not_allowed" });
});

test.skipIf(!posix)(
  "sign-in on the computer: Google's link, the pasted code sealed to the computer, then signed in; Enterprise says so",
  async () => {
    const home = tempDir("agy-accounts-");
    dirs.push(home);
    const m = new AccountManager({
      root: path.join(home, "accounts"),
      orgId: () => ORG,
      platform: "linux",
      commands: { antigravity: [process.execPath, FAKE] },
    });
    managers.push(m);
    const id = "0193eeee-0000-7000-8000-0000000000d2";
    const begun = await m.begin("antigravity", id, false, undefined, "enterprise");
    expect(begun.url).toBe("https://accounts.google.com/o/oauth2/auth?client_id=agy&state=s1&prompt=select_account");
    expect(typeof begun.publicKey).toBe("string");
    expect(agyAuthOf(path.join(home, "accounts", "antigravity", id))).toBe("oauth-business");
    const aad = accountCodeAad(id, ORG);
    await m.code(id, aad, await sealSecret(begun.publicKey as string, "4/0AbCdEf-code", aad));
    await waitFor(() => m.status(id).state !== "waiting", 5000);
    // `agy models` lists its models split by a tab: signed in.
    expect(m.status(id)).toMatchObject({
      state: "done",
      // `agy models` never names the account: the sign-in's own "Logged in as" line does.
      account: { kind: "antigravity", loggedIn: true, provider: "enterprise", email: "ana@example.com" },
    });
    // Windows keeps the sign-in in the user's one Credential Manager: one account a computer, signed in in a
    // terminal of its own (ConPTY there) like elsewhere; a second is refused with the way out.
    const win = new AccountManager({
      root: path.join(home, "win"),
      orgId: () => ORG,
      platform: "win32",
      commands: { antigravity: [process.execPath, FAKE] },
    });
    managers.push(win);
    const first = await win.begin("antigravity", "0193eeee-0000-7000-8000-0000000000d3");
    expect(first.url).toBe("https://accounts.google.com/o/oauth2/auth?client_id=agy&state=s1&prompt=select_account");
    await expect(win.begin("antigravity", "0193eeee-0000-7000-8000-0000000000d4")).rejects.toMatchObject({
      code: "bad_request",
      message: expect.stringContaining("one Gemini account at a time"),
    });
  },
  20_000,
);

test.skipIf(!posix)(
  "the computer's models are what its signed-in accounts list, every account's once, kept for a restart",
  async () => {
    const home = tempDir("agy-accounts-");
    dirs.push(home);
    const root = path.join(home, "accounts");
    // Another account here, on a plan with more models, listed them at its last look.
    const other = "0193eeee-0000-7000-8000-0000000000d4";
    mkdirSync(path.join(root, "antigravity", other), { recursive: true });
    const paid = [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
      { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
    ];
    writeFileSync(path.join(root, "agy-models.json"), JSON.stringify({ [other]: paid }));
    const m = new AccountManager({
      root,
      orgId: () => ORG,
      platform: "linux",
      commands: { antigravity: [process.execPath, FAKE] },
    });
    managers.push(m);
    expect(m.listedModels("antigravity")).toEqual(paid);
    const id = "0193eeee-0000-7000-8000-0000000000d5";
    const begun = await m.begin("antigravity", id);
    const aad = accountCodeAad(id, ORG);
    await m.code(id, aad, await sealSecret(begun.publicKey as string, "4/0AbCdEf-code", aad));
    await waitFor(() => m.status(id).state === "done", 5000);
    // Its own look lists fewer: the longer list leads, then what only the new account lists.
    const flash = { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" };
    expect(m.listedModels("antigravity")).toEqual([...paid, flash]);
    const again = new AccountManager({ root });
    managers.push(again);
    expect(again.listedModels("antigravity")).toEqual([...paid, flash]);
    // A removed account's models go with its folder.
    rmSync(path.join(root, "antigravity", other), { recursive: true, force: true });
    expect(again.listedModels("antigravity")).toEqual([
      { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
      flash,
    ]);
  },
  20_000,
);

test.skipIf(!posix)(
  "system mode: a Gemini account lent before any look lists its models as it is lent, never after",
  async () => {
    const home = tempDir("agy-accounts-");
    dirs.push(home);
    const log = path.join(home, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    const root = path.join(home, "accounts");
    // Signed in, with nothing listed for it yet: the computer's own `agy models` says "Please sign in".
    const dir = path.join(root, "antigravity", ACCOUNT);
    mkdirSync(path.dirname(path.join(dir, AGY_SIGN_IN_FILE)), { recursive: true });
    writeFileSync(path.join(dir, AGY_SIGN_IN_FILE), JSON.stringify({ ...TOKEN, home: dir }));
    const m = new AccountManager({
      root,
      orgId: () => ORG,
      platform: "linux",
      commands: { antigravity: [process.execPath, FAKE] },
      lending: { chown: async () => {} },
    });
    managers.push(m);
    expect(m.listedModels("antigravity")).toBeUndefined();
    expect(await m.lendTo("antigravity", ACCOUNT, 21001)).toBe(true);
    expect(m.listedModels("antigravity")).toEqual([
      { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
      { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
    ]);
    const looks = () => logOf(log).filter((l) => l.args[0] === "models").length;
    expect(looks()).toBe(1);
    // Lent to another agent: listed already, its folder is never run on again.
    expect(await m.lendTo("antigravity", ACCOUNT, 21002)).toBe(true);
    expect(looks()).toBe(1);
  },
  20_000,
);

test.skipIf(!posix)(
  "a sign-in that fails says why as a code with the CLI's own words, never the pasted code, and leaves no folder",
  async () => {
    const home = tempDir("agy-accounts-");
    dirs.push(home);
    const lines: string[] = [];
    const m = new AccountManager({
      root: path.join(home, "accounts"),
      orgId: () => ORG,
      platform: "linux",
      commands: { antigravity: [process.execPath, FAKE] },
      log: (l) => lines.push(l),
    });
    managers.push(m);
    const signIn = async (n: number, code: string) => {
      const id = `0193eeee-0000-7000-8000-0000000000e${n}`;
      const begun = await m.begin("antigravity", id);
      const aad = accountCodeAad(id, ORG);
      await m.code(id, aad, await sealSecret(begun.publicKey as string, code, aad));
      await waitFor(() => m.status(id).state !== "waiting", 5000);
      await waitFor(() => !existsSync(path.join(home, "accounts", "antigravity", id)), 3000);
      return m.status(id);
    };
    const refused = await signIn(1, "4/0Abad-code-xyz");
    expect(refused).toMatchObject({
      state: "failed",
      code: "bad_code",
      message: 'couldn\'t log in: token exchange failed: oauth2: "invalid_grant" "Bad Request"',
    });
    expect(refused.error).toContain("couldn't sign in with that code");
    expect(JSON.stringify(refused)).not.toContain("4/0Abad-code-xyz");
    expect(await signIn(2, "4/0Aoffline-code")).toMatchObject({ state: "failed", code: "network" });
    // Signed in, but Google won't serve the account: `agy models` says why.
    expect(await signIn(3, "4/0Aineligible-code")).toMatchObject({
      state: "failed",
      code: "not_signed_in_after_login",
      message: "Error: Eligibility check failed: PERMISSION_DENIED (code 403): The caller does not have permission",
    });
    expect(lines.filter((l) => l.includes("failed: "))).toHaveLength(3);
    expect(lines.join("\n")).not.toContain("4/0A");
  },
  30_000,
);

test("a Gemini sign-in for all agents as a turn gets it: root's file and seat, in the agent's folder while its turns run", async () => {
  const root = tempDir("agy-share-");
  dirs.push(root);
  // Root's folder signed in to an Enterprise seat: the CLI's file, and the project it saved in its settings.
  const kept = path.join(root, "kept");
  writeAgySettings(kept, "oauth-business", { project: "acme-gemini" });
  signIn(kept);
  const signedIn = { auth: TOKEN, type: "oauth-business" as const, gcp: { project: "acme-gemini" } };
  expect(agySignInOf(kept)).toEqual(signedIn);
  expect(agySignInOf(path.join(root, "nothing"))).toBeNull();
  // Over the worker link as root sent it; anything else is no grant.
  const grant = grantOf(JSON.parse(JSON.stringify({ kind: "agy_auth", ...signedIn }))) ?? undefined;
  expect(grant).toEqual({ kind: "agy_auth", ...signedIn });
  expect(grantOf({ kind: "agy_auth", auth: "fake-access", type: "oauth-personal" })).toBeNull();
  expect(grantOf({ kind: "agy_auth", auth: TOKEN, type: "api-key" })).toBeNull();

  const worker = path.join(root, "worker");
  const folders: AccountFolders = { accountDir: () => null, agentHome: (k, id) => agentAccountHome(worker, k, id) };
  const own = agentAccountHome(worker, "antigravity", ACCOUNT) as string;
  const file = path.join(own, AGY_SIGN_IN_FILE);
  const one = await accountSignIn(folders, "antigravity", ACCOUNT, grant);
  const two = await accountSignIn(folders, "antigravity", ACCOUNT, grant);
  if (typeof one === "string" || typeof two === "string") throw new Error("no sign-in");
  expect(one.home).toBe(own);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(TOKEN);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(agyAuthOf(own)).toBe("oauth-business");
  const settings = JSON.parse(readFileSync(path.join(own, ".gemini/antigravity-cli/settings.json"), "utf8"));
  expect(settings.gcp).toEqual({ project: "acme-gemini" });
  // The agent's last turn on it takes the copy with it.
  one.release?.();
  one.release?.();
  expect(existsSync(file)).toBe(true);
  two.release?.();
  expect(existsSync(file)).toBe(false);
  expect(await accountSignIn(folders, "antigravity", ACCOUNT, { kind: "none" })).toBe("signed_out");
  // A worker killed mid-turn leaves its copy: the next one to start takes it away, whatever else is there.
  const left = await accountSignIn(folders, "antigravity", ACCOUNT, grant);
  if (typeof left === "string") throw new Error("no sign-in");
  writeFileSync(path.join(agentAccountsDir(worker, "antigravity"), "stray"), "x");
  dropAgySignIns(agentAccountsDir(worker, "antigravity"));
  expect(existsSync(file)).toBe(false);
  expect(agyAuthOf(own)).toBe("oauth-business");
  left.release?.();
  dropAgySignIns(path.join(root, "nothing"));
  // The agent's own shell put a file where the CLI's folder was: the turn that ends still ends as it did.
  const odd = await accountSignIn(folders, "antigravity", ACCOUNT, grant);
  if (typeof odd === "string") throw new Error("no sign-in");
  rmSync(path.dirname(file), { recursive: true, force: true });
  writeFileSync(path.dirname(file), "x");
  expect(() => odd.release?.()).not.toThrow();
});

test.skipIf(!posix)(
  "system mode: one Gemini sign-in for all agents, root's and never lent, tried as a copy, a copy in each agent's turn",
  async () => {
    const home = tempDir("agy-accounts-");
    dirs.push(home);
    const log = path.join(home, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    const m = new AccountManager({
      root: path.join(home, "accounts"),
      orgId: () => ORG,
      platform: "linux",
      commands: { antigravity: [process.execPath, FAKE] },
      lending: { chown: async () => {} },
    });
    managers.push(m);
    const dir = path.join(home, "accounts", "antigravity", ACCOUNT);
    const begun = await m.begin("antigravity", ACCOUNT, false, undefined, undefined, true);
    const aad = accountCodeAad(ACCOUNT, ORG);
    await m.code(ACCOUNT, aad, await sealSecret(begun.publicKey as string, "4/0AbCdEf-code", aad));
    await waitFor(() => m.status(ACCOUNT).state !== "waiting", 8000);
    const account = {
      id: ACCOUNT,
      kind: "antigravity" as const,
      loggedIn: true,
      email: "ana@example.com",
      shared: true,
      authMethod: "cli_login" as const,
    };
    expect(m.status(ACCOUNT)).toEqual({ state: "done", account });
    // Its CLI in root's folder, then a copy of the sign-in in a home of its own, gone after.
    expect(
      logOf(log)
        .filter((l) => l.args[0] === "models")
        .map((l) => l.home),
    ).toEqual([dir, path.join(dir, ".check")]);
    expect(existsSync(path.join(dir, ".check"))).toBe(false);
    expect(await m.lendTo("antigravity", ACCOUNT, 21001)).toBe(false);
    m.invalidate();
    // A later look can't name the account (`agy models`): the server keeps the email the sign-in said.
    const { email: _said, ...looked } = account;
    expect(await m.list()).toEqual([looked]);
    // Its status look, from its CLI in root's folder, which refreshes the sign-in in place meanwhile: a turn's copy is
    // read once the file is whole again, never as an empty one that would sign every agent out.
    process.env.FAKE_AGY_REFRESH_MS = "500";
    m.invalidate();
    const looking = m.list();
    await waitFor(() => statSync(path.join(dir, AGY_SIGN_IN_FILE)).size === 0, 5000);
    const grant = (await m.grant("antigravity", ACCOUNT)) ?? undefined;
    expect(grant).toEqual({ kind: "agy_auth", auth: { ...TOKEN, home: dir }, type: "oauth-personal" });
    await looking;
    delete process.env.FAKE_AGY_REFRESH_MS;
    // Its plan's usage, from its CLI's `/usage` in root's folder.
    m.probeUsage([ACCOUNT]);
    await waitFor(() => m.snapshot()?.[0]?.usage !== undefined, 5000);
    expect(
      logOf(log)
        .filter((l) => l.args.includes("/usage"))
        .map((l) => l.home),
    ).toEqual([dir]);
    expect(m.snapshot()?.[0]?.usage?.windows[0]).toEqual({ kind: "seven_day", usedPercent: 25 });
    const worker = (n: number, given: typeof grant) => {
      const { ctx, home: runner } = turnContext(path.join(home, `agent-${n}`));
      const folders: AccountFolders = { accountDir: () => null, agentHome: (k, id) => agentAccountHome(runner, k, id) };
      return {
        ctx: { ...ctx, accounts: folders, grant: given },
        own: agentAccountHome(runner, "antigravity", ACCOUNT),
      };
    };
    // Two agents, each in its own folder for the account, with a copy only while its turn runs.
    for (const n of [1, 2]) {
      const { ctx, own } = worker(n, grant);
      const events = await run(ctx, turn({ runId: RUN.replace(/1$/, String(n + 1)) }));
      expect(events.at(-1)).toMatchObject({ type: "done" });
      expect(logOf(log).at(-1)?.home).toBe(own as string);
      expect(existsSync(path.join(own as string, AGY_SIGN_IN_FILE))).toBe(false);
    }
    // Refused in a turn: every agent's next turn says it is signed out.
    await m.refused("antigravity", ACCOUNT);
    expect(await m.grant("antigravity", ACCOUNT)).toEqual({ kind: "none" });
    const out = await run(worker(3, { kind: "none" }).ctx, turn());
    expect(out.at(-1)).toEqual({ type: "error", code: "not_logged_in", message: ACCOUNT_SIGNED_OUT, retryable: true });
  },
  30_000,
);

test.skipIf(!posix)(
  "a Gemini sign-in for all agents whose copy doesn't sign in fails and says why; for one agent the same CLI signs in",
  async () => {
    const home = tempDir("agy-accounts-");
    dirs.push(home);
    const m = new AccountManager({
      root: path.join(home, "accounts"),
      orgId: () => ORG,
      platform: "linux",
      commands: { antigravity: [process.execPath, FAKE] },
      lending: { chown: async () => {} },
    });
    managers.push(m);
    const signInAs = async (n: number, shared: boolean, again = false) => {
      const id = `0193eeee-0000-7000-8000-0000000000f${n}`;
      const begun = await m.begin("antigravity", id, again, undefined, undefined, shared);
      const aad = accountCodeAad(id, ORG);
      await m.code(id, aad, await sealSecret(begun.publicKey as string, "4/0AbCdEf-code", aad));
      await waitFor(() => m.status(id).state !== "waiting", 8000);
      return { id, status: m.status(id) };
    };
    // A CLI whose sign-in holds only in the home it signed in from.
    process.env.FAKE_AGY_BOUND = "1";
    const bound = await signInAs(1, true);
    expect(bound.status).toMatchObject({
      state: "failed",
      code: "not_kept",
      message: "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.",
    });
    expect(bound.status.error).toContain("a copy of that sign-in doesn't sign in, so it can't think for every agent");
    await waitFor(() => !existsSync(path.join(home, "accounts", "antigravity", bound.id)), 3000);
    expect((await signInAs(2, false)).status).toMatchObject({ state: "done", account: { loggedIn: true } });
    // A CLI that keeps its sign-in somewhere else than its file, as in a keyring.
    delete process.env.FAKE_AGY_BOUND;
    process.env.FAKE_AGY_KEYRING = "1";
    const elsewhere = await signInAs(3, true);
    expect(elsewhere.status).toMatchObject({ state: "failed", code: "not_kept" });
    expect(elsewhere.status.error).toContain(`no ${AGY_SIGN_IN_FILE}`);
    expect(elsewhere.status.message).toBeUndefined();
    // Signed in again, one whose copy doesn't sign in leaves the account signed out for every agent, never as signed in
    // with a copy that fails each agent's next turn.
    delete process.env.FAKE_AGY_KEYRING;
    expect((await signInAs(4, true)).status).toMatchObject({ state: "done" });
    process.env.FAKE_AGY_BOUND = "1";
    const again = await signInAs(4, true, true);
    expect(again.status).toMatchObject({ state: "failed", code: "not_kept" });
    expect(await m.grant("antigravity", again.id)).toEqual({ kind: "none" });
    m.invalidate();
    expect((await m.list()).find((a) => a.id === again.id)).toMatchObject({ loggedIn: false, shared: true });
  },
  45_000,
);

test.skipIf(!posix)(
  "a Gemini sign-in for all agents whose copy says nothing for sure fails with Try again, and signs no agent out",
  async () => {
    const home = tempDir("agy-accounts-");
    dirs.push(home);
    const m = new AccountManager({
      root: path.join(home, "accounts"),
      orgId: () => ORG,
      platform: "linux",
      commands: { antigravity: [process.execPath, FAKE] },
      lending: { chown: async () => {} },
      statusTimeoutMs: 2000,
    });
    managers.push(m);
    const signInAs = async (n: number, again = false) => {
      const id = `0193eeee-0000-7000-8000-0000000000e${n}`;
      const begun = await m.begin("antigravity", id, again, undefined, undefined, true);
      const aad = accountCodeAad(id, ORG);
      await m.code(id, aad, await sealSecret(begun.publicKey as string, "4/0AbCdEf-code", aad));
      await waitFor(() => m.status(id).state !== "waiting", 8000);
      return { id, status: m.status(id) };
    };
    // Root's own CLI signed in; its copy, in the empty home, didn't answer in time.
    process.env.FAKE_AGY_CHECK = "slow";
    const slow = await signInAs(1);
    expect(slow.status).toMatchObject({ state: "failed", code: "status_unknown" });
    expect(slow.status.error).toContain("a copy of that sign-in didn't answer in time");
    expect(slow.status.error).toContain("Try again.");
    // Signed in again, its copy couldn't reach Google: what each agent's turn gets stays as it was.
    delete process.env.FAKE_AGY_CHECK;
    expect((await signInAs(2)).status).toMatchObject({ state: "done" });
    process.env.FAKE_AGY_CHECK = "offline";
    const offline = await signInAs(2, true);
    expect(offline.status).toMatchObject({
      state: "failed",
      code: "status_unknown",
      message:
        'Error: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host',
    });
    expect(offline.status.error).toContain("a copy of that sign-in didn't say whether it signs in");
    expect(await m.grant("antigravity", offline.id)).toMatchObject({ kind: "agy_auth" });
    m.invalidate();
    expect((await m.list()).find((a) => a.id === offline.id)).toMatchObject({ loggedIn: true, shared: true });
  },
  45_000,
);

test.skipIf(!posix)(
  "a turn names the agent's granted folders to the CLI, so the shared folder is in its workspace",
  async () => {
    const root = tempDir("brain-agy-grants-");
    dirs.push(root);
    const { ctx, accountDir } = turnContext(root);
    signIn(accountDir);
    const shared = path.join(root, "shared");
    mkdirSync(shared, { recursive: true });
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    await run({ ...ctx, grants: [shared] }, turn());
    const args = logOf(log)[0]?.args.join(" ") ?? "";
    expect(args).toContain(`--add-dir ${shared}`);
    expect(args).not.toContain(`--add-dir ${ctx.folder}`);
  },
);

test("1.5.30 features: --settings gating, AGY_WALLET_EMPTY, canPoolAntigravity, antigravityPermission, prepareAgyHome option", () => {
  const withSettings = antigravityTurnArgs({ prompt: "oi", locked: true, version: "agy 1.5.24" });
  expect(withSettings).toContain("--settings");
  expect(antigravityTurnArgs({ prompt: "oi", locked: true, version: "agy 1.5.23" })).not.toContain("--settings");
  expect(antigravityTurnArgs({ prompt: "oi", version: "agy 1.5.24" })).not.toContain("--settings");

  const walletMsg = "Prepaid balance is insufficient.";
  expect(AGY_WALLET_EMPTY.test(walletMsg)).toBe(true);
  const walletErr = parseAgyError(
    `AGY_ERROR: ${JSON.stringify({ status: "FAILED_PRECONDITION", code: 400, message: walletMsg })}\n`,
  );
  expect(antigravityProblem(walletErr?.message ?? "", { limit: true })).toEqual([
    {
      type: "error",
      code: "antigravity_failed",
      message: walletMsg,
      retryable: false,
      cause: "account_disabled",
      httpStatus: 403,
    },
  ]);

  expect(canPoolAntigravity("agy 1.5.26", { chat: false, platform: "linux" })).toBe(true);
  expect(canPoolAntigravity("agy 1.5.30", { chat: false, platform: "darwin" })).toBe(true);
  expect(canPoolAntigravity("agy 1.5.25", { chat: false, platform: "linux" })).toBe(false);
  expect(canPoolAntigravity("agy 1.5.30", { chat: true, platform: "linux" })).toBe(false);
  expect(canPoolAntigravity("agy 1.5.30", { chat: false, platform: "win32" })).toBe(false);

  const permOpts = [
    { optionId: "opt-allow", kind: "allow_once" },
    { optionId: "opt-always", kind: "allow_always" },
    { optionId: "opt-reject", kind: "reject_once" },
  ];
  expect(
    antigravityPermission(
      {
        sessionId: "s1",
        toolCall: {
          toolCallId: "t1",
          name: "call_mcp_tool",
          rawInput: { parameters: { ServerName: CODEX_MCP_SERVER } },
        },
        options: permOpts,
      },
      { sessionId: "s1", profile: "work" },
    ),
  ).toEqual({ outcome: { outcome: "selected", optionId: "opt-allow" } });
  expect(
    antigravityPermission(
      {
        sessionId: "s1",
        toolCall: { toolCallId: "t2", name: "bash", rawInput: { command: "rm -rf /" } },
        options: permOpts,
      },
      { sessionId: "s1", profile: "work" },
    ),
  ).toEqual({ outcome: { outcome: "selected", optionId: "opt-reject" } });
  expect(
    antigravityPermission(
      {
        sessionId: "wrong",
        toolCall: { toolCallId: "t1", name: `mcp__${CODEX_MCP_SERVER}__post_message` },
        options: permOpts,
      },
      { sessionId: "s1", profile: "work" },
    ),
  ).toEqual({ outcome: { outcome: "selected", optionId: "opt-reject" } });

  const home = tempDir("agy-no-mcp-");
  dirs.push(home);
  for (const rel of [".agents/skills/x.md", ".agent/rules.md"]) {
    mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    writeFileSync(path.join(home, rel), "x");
  }
  prepareAgyHome(home, ["/usr/bin/agentes-runner"], { writeMcpConfig: false });
  expect(existsSync(path.join(home, ".agents/skills/x.md"))).toBe(false);
  expect(existsSync(path.join(home, ".agent/rules.md"))).toBe(false);
  expect(JSON.parse(readFileSync(path.join(home, ".gemini/config/mcp_config.json"), "utf8"))).toEqual({
    mcpServers: {},
  });
});

test.skipIf(!posix)(
  "AntigravityServers ACP pool (>=1.5.26): reuses process, eager MCP, HTTP cap, permissions, subagents, fallback, cancelled & watchdog",
  async () => {
    const root = tempDir("brain-agy-acp-");
    dirs.push(root);
    const { ctx, accountDir } = turnContext(root);
    signIn(accountDir);
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    process.env.FAKE_AGY_VERSION = "agy 1.5.30";
    process.env.FAKE_AGY_ACP_HTTP = "1";
    const pool = new AntigravityServers({ runs: new Map() });
    agyPools.push(pool);
    const acpCtx: AntigravityBrainContext = { ...ctx, pool, agyVersion: () => "agy 1.5.30" };

    const e1 = await run(acpCtx, turn({ model: "gemini-3.5-flash", effort: "high" }));
    expect(e1.at(-1)).toMatchObject({
      type: "done",
      text: "ACP ok (accept-edits/gemini-3.5-flash/high)",
      timings: { warm: false },
    });
    expect(pool.warm(`${AGENT.id}:${SESSION}`)).toBe(true);
    expect(pool.idleCandidate(`${AGENT.id}:${SESSION}`)).toMatchObject({ spare: true });
    const httpBypass = await run(
      acpCtx,
      turn({ runId: RUN.replace(/1$/, "c"), mcp: { token: "tok_run", url: "http://127.0.0.1:1/mcp" } }),
    );
    expect(httpBypass.at(-1)).toMatchObject({
      type: "done",
      text: "Let me check. All good.",
      timings: { warm: false },
    });
    const e2 = await run(acpCtx, turn({ runId: RUN.replace(/1$/, "2"), prompt: "second turn" }));
    expect(e2.at(-1)).toMatchObject({
      type: "done",
      text: "ACP ok (accept-edits/model-default/medium)",
      timings: { warm: true },
    });

    const capPool = new AntigravityServers({ runs: new Map(), maxProcesses: 1, spawn: ctx.spawn });
    agyPools.push(capPool);
    const sA = SESSION.replace(/1$/, "d");
    const sB = SESSION.replace(/1$/, "e");
    const warmOpts = {
      chats: new CodexThreads(antigravityChatsFile(ctx.runnerHome)),
      runnerHome: ctx.runnerHome,
      spawn: ctx.spawn,
    };
    expect(
      await capPool.prewarm(
        {
          sessionId: sA,
          agentId: AGENT.id,
          cwd: ctx.folder,
          version: "agy 1.5.30",
          account: { id: ACCOUNT, home: accountDir },
        },
        warmOpts,
      ),
    ).toEqual({ open: true, started: true });
    expect(
      await capPool.prewarm(
        {
          sessionId: sB,
          agentId: AGENT.id,
          cwd: ctx.folder,
          version: "agy 1.5.30",
          account: { id: ACCOUNT, home: accountDir },
        },
        warmOpts,
      ),
    ).toEqual({ open: true, started: true });
    expect(capPool.warm(`${AGENT.id}:${sA}`)).toBe(false);
    expect(capPool.warm(`${AGENT.id}:${sB}`)).toBe(true);

    const acpEntries = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const sessionNew = acpEntries.find((e) => e.acpMethod === "session/new");
    expect(sessionNew?._meta).toEqual({ antigravity: { eagerMcpServers: [CODEX_MCP_SERVER] } });
    expect((sessionNew?.mcpServers as Record<string, unknown>[])?.[0]).toMatchObject({ name: CODEX_MCP_SERVER });

    const permBridge = await run(acpCtx, turn({ runId: RUN.replace(/1$/, "3"), prompt: "ACP_PERMISSION_BRIDGE" }));
    expect(permBridge.at(-1)).toMatchObject({ type: "done", text: "perm:opt-allow" });
    const permOwn = await run(acpCtx, turn({ runId: RUN.replace(/1$/, "4"), prompt: "ACP_PERMISSION_OWN" }));
    expect(permOwn.at(-1)).toMatchObject({ type: "done", text: "perm:opt-reject" });

    const sub = await run(acpCtx, turn({ runId: RUN.replace(/1$/, "5"), prompt: "ACP_SUBAGENT" }));
    expect(sub.some((e) => e.type === "tool_started" && e.name === "spawn_subagent")).toBe(true);
    expect(sub.some((e) => e.type === "tool_progress" && e.kind === "agent")).toBe(true);
    expect(sub.at(-1)).toMatchObject({ type: "done", text: expect.stringContaining("ACP ok") });

    const cancelled = await run(acpCtx, turn({ runId: RUN.replace(/1$/, "6"), prompt: "ACP_CANCELLED" }));
    expect(cancelled.at(-1)).toMatchObject({ type: "error", code: "antigravity_failed", retryable: false });

    process.env.FAKE_AGY_ACP_FAIL_NEW = "1";
    try {
      const preCrash = await run(
        acpCtx,
        turn({
          runId: RUN.replace(/1$/, "7"),
          session: { id: SESSION.replace(/1$/, "f"), resume: false },
          prompt: "fallback check",
        }),
      );
      expect(preCrash.at(-1)).toMatchObject({ type: "done", text: "Let me check. All good." });
    } finally {
      delete process.env.FAKE_AGY_ACP_FAIL_NEW;
    }

    const postCrash = await run(acpCtx, turn({ runId: RUN.replace(/1$/, "8"), prompt: "ACP_CRASH_POST" }));
    expect(postCrash.at(-1)).toMatchObject({ type: "error", code: "antigravity_failed" });

    const headlessSubEvents: CodexBrainEvent[] = [];
    await runAntigravityTurn(
      {
        runId: RUN.replace(/1$/, "9"),
        sessionId: SESSION,
        cwd: ctx.folder,
        system: "You are Dev.",
        prompt: "RICH_SUBAGENT",
        mcp: { token: "tok_run" },
        account: { id: ACCOUNT, home: accountDir },
      },
      {
        chats: new CodexThreads(antigravityChatsFile(ctx.runnerHome)),
        emit: (e) => headlessSubEvents.push(e),
        signal: new AbortController().signal,
        spawn: ctx.spawn,
        mcpCommand: ctx.mcp?.command,
        socketPath: ctx.mcp?.socketPath,
      },
    );
    expect(headlessSubEvents.some((e) => e.type === "tool_started" && e.name === "spawn_subagent")).toBe(true);
    expect(headlessSubEvents.some((e) => e.type === "tool_progress" && e.kind === "agent")).toBe(true);

    const silentHeadless: CodexBrainEvent[] = [];
    await runAntigravityTurn(
      {
        runId: RUN.replace(/1$/, "a"),
        sessionId: SESSION,
        cwd: ctx.folder,
        system: "You are Dev.",
        prompt: "SILENT",
        mcp: { token: "tok_run" },
        account: { id: ACCOUNT, home: accountDir },
      },
      {
        chats: new CodexThreads(antigravityChatsFile(ctx.runnerHome)),
        emit: (e) => silentHeadless.push(e),
        signal: new AbortController().signal,
        spawn: ctx.spawn,
        silence: { thinking: 80, startup: 80 },
      },
    );
    expect(silentHeadless.some((e) => e.type === "stalled")).toBe(true);
    expect(silentHeadless.at(-1)).toMatchObject({ type: "error", code: "antigravity_failed" });

    const silentAcp: CodexBrainEvent[] = [];
    await pool.turn(
      {
        runId: RUN.replace(/1$/, "b"),
        sessionId: SESSION,
        agentId: AGENT.id,
        cwd: ctx.folder,
        version: "agy 1.5.30",
        system: "You are Dev.",
        prompt: "ACP_SILENT",
        mcp: { token: "tok_run" },
        account: { id: ACCOUNT, home: accountDir },
      },
      {
        chats: new CodexThreads(antigravityChatsFile(ctx.runnerHome)),
        runnerHome: ctx.runnerHome,
        emit: (e) => silentAcp.push(e),
        signal: new AbortController().signal,
        spawn: ctx.spawn,
        silence: { thinking: 80, startup: 80 },
      },
    );
    expect(silentAcp.some((e) => e.type === "stalled")).toBe(true);
    expect(silentAcp.at(-1)).toMatchObject({ type: "error", code: "antigravity_failed", retryable: true });

    const subagentStall: CodexBrainEvent[] = [];
    await pool.turn(
      {
        runId: RUN.replace(/1$/, "f"),
        sessionId: SESSION,
        agentId: AGENT.id,
        cwd: ctx.folder,
        version: "agy 1.5.30",
        system: "You are Dev.",
        prompt: "ACP_SUBAGENT ACP_SILENT",
        mcp: { token: "tok_run" },
        account: { id: ACCOUNT, home: accountDir },
      },
      {
        chats: new CodexThreads(antigravityChatsFile(ctx.runnerHome)),
        runnerHome: ctx.runnerHome,
        emit: (e) => subagentStall.push(e),
        signal: new AbortController().signal,
        spawn: ctx.spawn,
        silence: { thinking: 80, startup: 80, subagent: 80 },
      },
    );
    expect(subagentStall.some((e) => e.type === "stalled")).toBe(true);
    expect(subagentStall.at(-1)).toMatchObject({
      type: "error",
      code: "antigravity_failed",
      retryable: false,
      worked: true,
    });
  },
  25_000,
);

test("the pool: keepAccount closes idle processes of other accounts only", () => {
  const pool = new AntigravityServers({ runs: new Map() });
  const mk = (account: string | null, busy = false) => ({
    key: `a:${account}`,
    id: `r:${account}`,
    agentId: "a",
    account,
    busy,
    idleTimer: null,
    bridge: null,
    conn: { close: () => undefined },
    child: { stdin: null, pid: undefined, kill: () => true },
  });
  const map = (pool as unknown as { live: Map<string, unknown> }).live;
  for (const r of [mk("one"), mk("two"), mk("three", true), mk(null)]) map.set(r.key, r);
  pool.keepAccount("one", []);
  expect([...map.keys()].sort()).toEqual(["a:null", "a:one", "a:three"]);
});

test.skipIf(!posix)(
  "200 KB of instructions: Antigravity starts, with their beginning and their end",
  async () => {
    const root = tempDir("brain-agy-");
    dirs.push(root);
    const { ctx, accountDir } = turnContext(root);
    signIn(accountDir);
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;
    const events = await run(ctx, turn({ system: LONG_INSTRUCTIONS }));
    expect(events.at(-1)).toMatchObject({ type: "done" });
    const args = logOf(log)[0]?.args ?? [];
    expect(longestArgument(args)).toBeLessThan(LINUX_ARGUMENT_BYTES);
    expect(promptOf(args)?.startsWith("Rule 0:")).toBe(true);
    expect(promptOf(args)?.endsWith(`${LONG_INSTRUCTIONS.slice(-200)}\n\nrun the tests`)).toBe(true);
  },
  20_000,
);

test("isOurAgyToolCall and antigravityPermission accept ACP rawInput ServerName", () => {
  expect(isOurAgyToolCall("call_mcp_tool", { parameters: { ServerName: CODEX_MCP_SERVER } })).toBe(true);
  expect(isOurAgyToolCall("call_mcp_tool", { ServerName: CODEX_MCP_SERVER })).toBe(true);
  expect(isOurAgyToolCall("call_mcp_tool", { parameters: { ServerName: "other" } })).toBe(false);
  expect(isOurAgyToolCall("call_mcp_tool", { ServerName: "other" })).toBe(false);
  expect(isOurAgyToolCall("call_mcp_tool", {})).toBe(false);

  const permOpts = [
    { optionId: "opt-allow", kind: "allow_once" },
    { optionId: "opt-reject", kind: "reject_once" },
  ];
  expect(
    antigravityPermission(
      {
        sessionId: "s1",
        toolCall: { toolCallId: "t1", name: "call_mcp_tool", rawInput: { ServerName: CODEX_MCP_SERVER } },
        options: permOpts,
      },
      { sessionId: "s1", profile: "work" },
    ),
  ).toEqual({ outcome: { outcome: "selected", optionId: "opt-allow" } });
  expect(
    antigravityPermission(
      {
        sessionId: "s1",
        toolCall: { toolCallId: "t2", name: "run_command", kind: "execute", rawInput: { CommandLine: "ls" } },
        options: permOpts,
      },
      { sessionId: "s1", profile: "work" },
    ),
  ).toEqual({ outcome: { outcome: "selected", optionId: "opt-reject" } });
  expect(
    antigravityPermission(
      {
        sessionId: "s1",
        toolCall: { toolCallId: "t3", name: "call_mcp_tool", rawInput: { ServerName: CODEX_MCP_SERVER } },
        options: [{ optionId: "opt-always", kind: "allow_always" }],
      },
      { sessionId: "s1", profile: "work" },
    ),
  ).toEqual({ outcome: { outcome: "cancelled" } });
});

test.skipIf(!posix)(
  "AntigravityServers: pre-registers bridge, matches prewarm addDirs, recovers refused run_command",
  async () => {
    const root = tempDir("brain-agy-fixes-");
    dirs.push(root);
    const { ctx, accountDir } = turnContext(root);
    signIn(accountDir);
    const repo = path.join(ctx.folder, "repos", "app");
    const shared = path.join(root, "shared");
    mkdirSync(repo, { recursive: true });
    mkdirSync(shared, { recursive: true });
    const log = path.join(root, "agy.log");
    process.env.FAKE_AGY_LOG = log;

    const runs = new Map<string, McpTaskInfo>();
    const seenAtSessionNew: McpTaskInfo[][] = [];
    let acpSpawns = 0;
    const spyingSpawn: Spawn = (file, args, options) => {
      if (args[0] === "acp") acpSpawns++;
      const child = ctx.spawn(file, args, options);
      const origWrite = child.stdin?.write.bind(child.stdin);
      if (child.stdin && origWrite) {
        child.stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
          if (typeof chunk === "string" && chunk.includes('"method":"session/new"')) {
            seenAtSessionNew.push([...runs.values()].map((r) => ({ ...r })));
          }
          return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
        }) as typeof child.stdin.write;
      }
      return child;
    };

    const pool = new AntigravityServers({ runs, spawn: spyingSpawn });
    agyPools.push(pool);
    const acpCtx: AntigravityBrainContext = {
      ...ctx,
      pool,
      grants: [shared],
      spawn: spyingSpawn,
      agyVersion: () => "agy 1.6.6",
    };

    // Cold daemon prewarm before the agent's first turn is dropped so the first turn loads live tools directly.
    const coldWarm = await handleAntigravityBrainWarm(acpCtx, {
      op: "brain.warm",
      kind: "antigravity",
      session: { id: SESSION },
      cwd: "",
      account: ACCOUNT,
      agent: AGENT,
    } as never);
    expect(coldWarm).toEqual({ open: true, started: true });

    const first = await run(acpCtx, turn({ cwd: "repos/app", runId: RUN.replace(/1$/, "2") }));
    expect(first.at(-1)).toMatchObject({ type: "done", timings: { warm: false } });
    const spawnsAfterFirst = acpSpawns;
    expect(seenAtSessionNew.at(-1)).toEqual([
      expect.objectContaining({ running: true, serverToken: "tok_run", runId: RUN.replace(/1$/, "2") }),
    ]);

    // Prewarm after Turn 1 recomputes addDirs for the remembered repo cwd and keeps the warm process alive.
    const warmHit = await handleAntigravityBrainWarm(acpCtx, {
      op: "brain.warm",
      kind: "antigravity",
      session: { id: SESSION },
      cwd: "",
      account: ACCOUNT,
      agent: AGENT,
    } as never);
    expect(warmHit).toEqual({ open: true, started: false });
    const second = await run(acpCtx, turn({ cwd: "repos/app", runId: RUN.replace(/1$/, "3"), prompt: "next" }));
    expect(second.at(-1)).toMatchObject({ type: "done", timings: { warm: true } });
    expect(acpSpawns).toBe(spawnsAfterFirst);

    // Sandbox unavailable: NO_TERMINAL is prepended and rejected run_command continues via REFUSED_COMMAND.
    const sandbox = new AgySandbox(agySandboxFile(ctx.runnerHome));
    sandbox.keep({ starts: false });
    const recovered: CodexBrainEvent[] = [];
    await pool.turn(
      {
        runId: RUN.replace(/1$/, "4"),
        sessionId: SESSION,
        agentId: AGENT.id,
        cwd: repo,
        folder: ctx.folder,
        addDirs: [ctx.folder, shared],
        version: "agy 1.6.6",
        system: "You are Dev.",
        prompt: "ACP_REFUSED_RUN_COMMAND",
        mcp: { token: "tok_run" },
        account: { id: ACCOUNT, home: accountDir },
      },
      {
        chats: new CodexThreads(antigravityChatsFile(ctx.runnerHome)),
        runnerHome: ctx.runnerHome,
        mcpCommand: ctx.mcp.command,
        socketPath: ctx.mcp.socketPath,
        emit: (e) => recovered.push(e),
        signal: new AbortController().signal,
        spawn: spyingSpawn,
        platform: "linux",
        sandbox,
      },
    );
    expect(recovered.at(-1)).toMatchObject({ type: "done", text: "recovered via run_code", timings: { warm: true } });
    const prompts = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { acpMethod?: string; text?: string })
      .filter((l) => l.acpMethod === "session/prompt")
      .map((l) => l.text ?? "");
    expect(prompts.some((t) => t.includes("your own terminal (`run_command`) doesn't run here"))).toBe(true);
    expect(prompts.at(-1)).toContain("your terminal refused that command");

    // Failed session/new deletes the pre-registered bridge entry so runs never leaks.
    process.env.FAKE_AGY_ACP_FAIL_NEW = "1";
    const beforeFail = runs.size;
    try {
      const failed = await run(
        acpCtx,
        turn({
          runId: RUN.replace(/1$/, "5"),
          session: { id: SESSION.replace(/1$/, "9"), resume: false },
          cwd: "repos/app",
        }),
      );
      expect(failed.at(-1)).toMatchObject({ type: "done" });
      expect(runs.size).toBe(beforeFail);
    } finally {
      delete process.env.FAKE_AGY_ACP_FAIL_NEW;
    }
  },
  25_000,
);
