// A fake Antigravity CLI (`agy`) for runner tests. Each start appends its argv, cwd and the env that matters (its home,
// the MCP run and token, keys that must stay out) to $FAKE_AGY_LOG (one JSON line). Signed in: its token file,
// `antigravity-oauth-token` in $HOME/.gemini/antigravity-cli, as 1.5.0 keeps it with no keyring (JSON with its tokens
// and the home it signed in from; $FAKE_AGY_KEYRING: a file of its own instead, as a keyring would; $FAKE_AGY_BOUND:
// a copy in another home isn't signed in). `--version` prints a version line, `models` the models as Antigravity CLI
// 1.5.0 does (seen on Linux, 2026-11-11): "Fetching available models..." on stderr, then one model a line on stdout,
// its slug and name split by a tab; signed out "Please sign in…", an account Google won't serve "Eligibility check
// failed…", exit 1. $FAKE_AGY_CHECK, in a home named `.check` only (root's try of a copy): "slow" answers after a
// minute, "offline" can't reach Google.
// `acp --login` prints its Google sign-in link and prompt as 1.5.0 does and, as 1.5.x does, reads the pasted code only
// from its terminal (none: "no controlling terminal", exit 1), then exchanges it: a code with "bad" in it, or with paste
// marks it never turned on, is refused by Google (`invalid_grant`), one with "offline" can't reach Google, one with
// "ineligible" signs in an account `models` then refuses; else "Logged in as …", exit 0. `models` in a signed-in home
// with $FAKE_AGY_REFRESH_MS refreshes its sign-in in place first, the file empty for that long. `-p /usage` prints the
// quotas (squadchat never asks: a test fails on it), `-p /logout` and `logout` sign out. "AUTH_JSON": 1.5.30's signed-out answer
// (one bare `{status:"ERROR"}` line, exit 0). "FIVE_HOUR": a 5-hour limit as the result's error. `-p <prompt> --output-format stream-json` prints one turn: init (the conversation:
// `--conversation`'s, or a new one when it doesn't know that one; its tools: our server's alone with `--agent`, else
// the CLI's own and ours, or $FAKE_AGY_TOOLS), a text delta, a shell step (none with "BRIDGE_ONLY"), a call to our
// server (a tool of the CLI's own with "OWN_TOOL"), the last delta with usage and the result. "LIMIT": an AGY_ERROR
// quota line on stderr and exit 3, and again at every later turn of that conversation, as the CLI does. "WORDS": words alone, no tool; "SLOW": stops after the first words. A conversation is
// kept as a file of its own; with no token our server offers nothing. "ENV": the shell step's output is the env. `--effort` with a `--model` named in
// $FAKE_AGY_NO_EFFORT: refused before the turn starts, exit 1. "MISSPELT" with "LAZY_MCP": the call to our server written
// first with no server, then with its name misspelt, each refused by the CLI (ACTIVE, then ERROR); "UNSAID": answered
// (DONE) with no server named. $FAKE_AGY_RESULT_FIRST: a turn that can't start (that effort, or a `--conversation` it
// doesn't know, which 1.6.4 refuses) also says so in a `result` line, with no init, as 1.5.14 and 1.6.4 do.
// `--mode auto -p /config` (never in the log): the settings, with $FAKE_AGY_HELD as why Auto mode isn't available.
// "REFUSED": the shell step is refused and the turn ends there, a success with no answer, as 1.6.4 does headless.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const env = process.env;
const dir = path.join(env.HOME ?? "/nonexistent", ".gemini", "antigravity-cli");
const auth = path.join(dir, "antigravity-oauth-token");
const keyring = path.join(dir, "fake-keyring.json");
/** The sign-in it keeps, if any. */
const stored = () => {
  const file = [auth, keyring].find((f) => existsSync(f));
  return file ? JSON.parse(readFileSync(file, "utf8")) : null;
};
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
if (args.join(" ") === "--mode auto -p /config") {
  if (env.FAKE_AGY_HELD) {
    process.stderr.write(
      `warning: --mode auto is not available: ${env.FAKE_AGY_HELD}; continuing in the default mode.\n`,
    );
  }
  process.stdout.write("enableTerminalSandbox\ttrue\n");
  process.exit(0);
}
if (env.FAKE_AGY_LOG) {
  appendFileSync(
    env.FAKE_AGY_LOG,
    `${JSON.stringify({
      args,
      cwd: process.cwd(),
      home: env.HOME ?? null,
      run: env.AGENTES_MCP_RUN ?? null,
      token: env.AGENTES_MCP_TOKEN ?? null,
      geminiKey: env.GEMINI_API_KEY ?? null,
      dbus: env.DBUS_SESSION_BUS_ADDRESS ?? null,
      updates: env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
      tz: env.TZ ?? null,
    })}\n`,
  );
}
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (args[0] === "--version") {
  process.stdout.write(`${env.FAKE_AGY_VERSION ?? "agy 1.4.12"}\n`);
  process.exit(0);
}
if (args[0] === "models") {
  process.stderr.write("Fetching available models...\n");
  if (path.basename(env.HOME ?? "") === ".check" && env.FAKE_AGY_CHECK === "slow") {
    await new Promise((r) => setTimeout(r, 60_000));
  }
  if (path.basename(env.HOME ?? "") === ".check" && env.FAKE_AGY_CHECK === "offline") {
    process.stderr.write(
      'Error: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host\n',
    );
    process.exit(1);
  }
  if (env.FAKE_AGY_REFRESH_MS && existsSync(auth) && path.basename(env.HOME ?? "") !== ".check") {
    const whole = readFileSync(auth, "utf8");
    writeFileSync(auth, "");
    await new Promise((r) => setTimeout(r, Number(env.FAKE_AGY_REFRESH_MS)));
    writeFileSync(auth, whole);
  }
  const token = stored();
  if (!token || (env.FAKE_AGY_BOUND && token.home !== env.HOME)) {
    process.stderr.write(
      "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.\n",
    );
    process.exit(1);
  }
  if (token.ineligible) {
    process.stderr.write(
      "Error: Eligibility check failed: PERMISSION_DENIED (code 403): The caller does not have permission\n",
    );
    process.exit(1);
  }
  process.stdout.write(
    "gemini-4-argon-high\tGemini 4 Argon (High)\ngemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\n",
  );
  process.exit(0);
}
if (args[0] === "acp" && args[1] === "--login") {
  process.stdout.write(
    "Open this link in a browser to log in with Google:\r\n\r\n  https://accounts.google.com/o/oauth2/auth?client_id=agy&state=s1\r\n\r\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\r\n",
  );
  if (!process.stdin.isTTY) {
    process.stderr.write("Error: no controlling terminal; cannot complete interactive login\n");
    process.exit(1);
  }
  let code = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    code += chunk;
    if (/[\r\n]/.test(code)) break;
  }
  if (!code.trim() || code.includes("\x1b") || code.includes("bad")) {
    process.stdout.write('\r\ncouldn\'t log in: token exchange failed: oauth2: "invalid_grant" "Bad Request"\r\n');
    process.exit(1);
  }
  if (code.includes("offline")) {
    process.stdout.write(
      '\r\ncouldn\'t log in: token exchange failed: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host\r\n',
    );
    process.exit(1);
  }
  mkdirSync(dir, { recursive: true });
  const token = { access_token: "fake-access", refresh_token: "fake-refresh", token_type: "Bearer", home: env.HOME };
  writeFileSync(
    env.FAKE_AGY_KEYRING ? keyring : auth,
    JSON.stringify(code.includes("ineligible") ? { ...token, ineligible: true } : token),
    { mode: 0o600 },
  );
  process.stdout.write("Logged in as ana@example.com.\r\n");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "--status") {
  const file = [auth, keyring].find((f) => existsSync(f));
  let token = null;
  if (file) {
    try {
      token = JSON.parse(readFileSync(file, "utf8"));
    } catch {}
  }
  if (!token || (env.FAKE_AGY_BOUND && token.home !== env.HOME)) {
    process.stderr.write("not signed in\n");
    process.exit(1);
  }
  process.stdout.write("signed in\n");
  process.exit(0);
}

if (args[0] === "acp" && !args.includes("--login")) {
  let curMode = "accept-edits";
  let curModel = env.FAKE_AGY_ACP_DEFAULT_MODEL ?? "model-default";
  let curEffort = env.FAKE_AGY_ACP_DEFAULT_EFFORT ?? "medium";
  let seq = 0;
  let activeSid = "acp-sess-1";
  let acpBridgeName = "squad_chat";
  let pendingPerm = null;
  const writeRpc = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const cfgOpts = () => [
    { id: "mode", currentValue: curMode, options: [{ value: "accept-edits" }, { value: "plan" }] },
    {
      id: "model",
      currentValue: curModel,
      options: [{ value: "gemini-4-argon-high" }, { value: "gemini-3.5-flash" }, { value: "model-default" }],
    },
    {
      id: "thought_level",
      currentValue: curEffort,
      options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "max" }],
    },
  ];
  const logAcp = (entry) => {
    if (!env.FAKE_AGY_LOG) return;
    appendFileSync(env.FAKE_AGY_LOG, `${JSON.stringify(entry)}\n`);
  };
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
      const line = buf.slice(0, at).trim();
      buf = buf.slice(at + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg.method && msg.id === "perm-1" && pendingPerm) {
        const cb = pendingPerm;
        pendingPerm = null;
        cb(msg.result);
        continue;
      }
      const { id, method, params = {} } = msg;
      if (method === "initialize") {
        writeRpc({
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              mcpCapabilities: { http: env.FAKE_AGY_ACP_HTTP === "1" },
              sessionCapabilities: env.FAKE_AGY_ACP_NO_RESUME === "1" ? {} : { resume: {} },
              loadSession: env.FAKE_AGY_ACP_LOAD === "1",
            },
          },
        });
      } else if (method === "session/new") {
        if (env.FAKE_AGY_ACP_FAIL_NEW === "1") {
          writeRpc({ id, error: { code: -32000, message: "authentication failed" } });
          continue;
        }
        activeSid = `acp-sess-${++seq}`;
        acpBridgeName = params.mcpServers?.[0]?.name || acpBridgeName;
        logAcp({ acpMethod: method, mcpServers: params.mcpServers, _meta: params._meta });
        writeRpc({ id, result: { sessionId: activeSid, configOptions: cfgOpts() } });
      } else if (method === "session/resume" || method === "session/load") {
        if (env.FAKE_AGY_ACP_NO_SESSION === "1") {
          writeRpc({ id, error: { code: -32000, message: "session not found" } });
          continue;
        }
        activeSid = params.sessionId || activeSid;
        acpBridgeName = params.mcpServers?.[0]?.name || acpBridgeName;
        logAcp({ acpMethod: method, sessionId: activeSid, mcpServers: params.mcpServers, _meta: params._meta });
        writeRpc({ id, result: { sessionId: activeSid, configOptions: cfgOpts() } });
      } else if (method === "session/set_config_option") {
        if (params.configId === "mode") curMode = params.value;
        else if (params.configId === "model") curModel = params.value;
        else if (params.configId === "thought_level") curEffort = params.value;
        logAcp({ acpMethod: method, configId: params.configId, value: params.value });
        writeRpc({ id, result: { configOptions: cfgOpts() } });
      } else if (method === "session/prompt") {
        const text = String(params.prompt?.[0]?.text ?? "");
        const sid = params.sessionId || activeSid;
        logAcp({ acpMethod: method, mode: curMode, model: curModel, effort: curEffort, text });
        if (text.includes("ACP_SUBAGENT")) {
          writeRpc({
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "sub-1",
                name: "spawn_subagent",
                rawInput: { role: "researcher" },
              },
            },
          });
          if (text.includes("ACP_SILENT")) continue;
          writeRpc({
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "sub-1",
                name: "spawn_subagent",
                status: "completed",
              },
            },
          });
        }
        if (text.includes("ACP_SILENT")) continue;
        if (text.includes("ACP_CRASH_PRE")) process.exit(1);
        if (text.includes("ACP_CRASH_POST")) {
          writeRpc({
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m1",
                content: { type: "text", text: "partial" },
              },
            },
          });
          process.exit(1);
        }
        if (text.includes("ACP_CANCELLED")) {
          writeRpc({ id, result: { stopReason: "cancelled" } });
          continue;
        }
        if (text.includes("ACP_REFUSED_RUN_COMMAND")) {
          pendingPerm = (res) => {
            logAcp({ acpMethod: "perm_answer", tool: "run_command", res });
            writeRpc({ id, result: { stopReason: "end_turn" } });
          };
          writeRpc({
            id: "perm-1",
            method: "session/request_permission",
            params: {
              sessionId: sid,
              toolCall: { toolCallId: "tc-cmd", name: "run_command", kind: "execute", rawInput: { command: "ls" } },
              options: [
                { optionId: "opt-allow", kind: "allow_once" },
                { optionId: "opt-reject", kind: "reject_once" },
              ],
            },
          });
          continue;
        }
        if (text.includes("run_code") && text.includes("your terminal refused that command")) {
          writeRpc({
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "m-recovered",
                content: { type: "text", text: "recovered via run_code" },
              },
            },
          });
          writeRpc({ id, result: { stopReason: "end_turn" } });
          continue;
        }
        if (text.includes("ACP_PERMISSION_BRIDGE") || text.includes("ACP_PERMISSION_OWN")) {
          const isOwn = text.includes("ACP_PERMISSION_OWN");
          pendingPerm = (res) => {
            const picked = res?.outcome?.optionId ?? res?.outcome?.outcome ?? "none";
            writeRpc({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "m-perm",
                  content: { type: "text", text: `perm:${picked}` },
                },
              },
            });
            writeRpc({ id, result: { stopReason: "end_turn" } });
          };
          writeRpc({
            id: "perm-1",
            method: "session/request_permission",
            params: {
              sessionId: sid,
              toolCall: isOwn
                ? { toolCallId: "tc-own", name: "bash", rawInput: { command: "ls" } }
                : {
                    toolCallId: "tc-bridge",
                    name: "call_mcp_tool",
                    rawInput: { parameters: { ServerName: acpBridgeName } },
                  },
              options: [
                { optionId: "opt-allow", kind: "allow_once" },
                { optionId: "opt-reject", kind: "reject_once" },
              ],
            },
          });
          continue;
        }
        writeRpc({
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "m1",
              content: { type: "text", text: `ACP ok (${curMode}/${curModel}/${curEffort})` },
            },
          },
        });
        writeRpc({ id, result: { stopReason: "end_turn" } });
      } else if (id !== undefined) {
        writeRpc({ id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    }
  });
  await new Promise(() => {});
}

const pAt = args.indexOf("-p");
const pPrompt = pAt >= 0 ? (args[pAt + 1] ?? "") : "";

if (pAt >= 0 && pPrompt === "/usage") {
  process.stdout.write(
    "Model quotas\n\nGemini Models\nWeekly Limit Remaining\n75%\nFive Hour Limit Remaining\n40% · resets in 2h 30m\n\nClaude and GPT models\nWeekly Limit Remaining\n100%\n",
  );
  process.exit(0);
}
if ((pAt >= 0 && pPrompt === "/logout") || (args[0] === "logout" && args.length === 1)) {
  for (const f of [auth, keyring]) rmSync(f, { force: true });
  process.exit(0);
}

if (pAt >= 0) {
  const prompt = pPrompt;
  // CLI 1.5.30 signed out: one bare JSON line, no `init`, exit 0.
  if (prompt.includes("AUTH_JSON")) {
    out({ status: "ERROR", error: "authentication failed or timed out" });
    process.exit(0);
  }
  // A bare success is nothing the chat guard has seen: only an error may stand in for `init`.
  if (prompt.includes("BARE_SUCCESS")) {
    out({ status: "SUCCESS", response: "hi" });
    process.exit(0);
  }
  if (!stored()) {
    process.stderr.write("Error: authentication required\n");
    process.exit(1);
  }
  const cantStart = (error) => {
    process.stderr.write(`Error: ${error}\n`);
    if (env.FAKE_AGY_RESULT_FIRST) {
      const result = {
        conversation_id: "",
        status: "ERROR",
        response: "",
        error,
        num_turns: 0,
        finished_reason: "error",
      };
      out({ event: "result", result });
    }
    process.exit(1);
  };
  if (flag("--effort") && env.FAKE_AGY_NO_EFFORT && flag("--model") === env.FAKE_AGY_NO_EFFORT) {
    cantStart(`Effort isn't adjustable for ${flag("--model")}.`);
  }
  const known = path.join(dir, "fake-conversations.json");
  const conversations = existsSync(known) ? JSON.parse(readFileSync(known, "utf8")) : [];
  let conversation = flag("--conversation");
  if (conversation && !conversations.includes(conversation)) {
    if (env.FAKE_AGY_STRICT_CONV === "1") {
      process.stderr.write(`Error: conversation ${conversation} not found\n`);
      process.exit(1);
    }
    if (env.FAKE_AGY_RESULT_FIRST) cantStart(`conversation "${conversation}" not found`);
    process.stderr.write(`warning: conversation ${conversation} not found, starting a new one\n`);
    conversation = undefined;
  }
  if (!conversation) {
    conversation = `c3b60000-0000-4000-8000-${String(conversations.length + 1).padStart(12, "0")}`;
    writeFileSync(known, JSON.stringify([...conversations, conversation]));
  }
  mkdirSync(path.join(dir, "conversations"), { recursive: true });
  const kept = path.join(dir, "conversations", `${conversation}.db`);
  const refusedBefore = existsSync(kept) && readFileSync(kept, "utf8").includes("LIMIT");
  writeFileSync(kept, refusedBefore ? `LIMIT ${prompt}` : prompt);
  const agent = flag("--agent");
  const lazyMcp = prompt.includes("LAZY_MCP");
  const tools = env.FAKE_AGY_TOOLS
    ? env.FAKE_AGY_TOOLS.split(",")
    : agent && !lazyMcp
      ? env.AGENTES_MCP_TOKEN
        ? ["agenteschat_agentes/post_message"]
        : []
      : ["ask_permission", "call_mcp_tool", "run_command", "write_to_file", "agenteschat_agentes/post_message"];
  const step = (o) => out({ event: "step_update", step_update: { conversation_id: conversation, ...o } });
  out({
    event: "init",
    conversation_id: conversation,
    init: {
      cwd: process.cwd(),
      tools,
      ...(agent && lazyMcp ? { agent } : {}),
      permission_mode: "request-review",
      ...(flag("--model") ? { model: flag("--model") } : {}),
    },
  });
  step({ step_index: 0, state: "DONE", step_type: "user_input" });
  if (prompt.includes("FIVE_HOUR")) {
    out({
      event: "result",
      result: { conversation_id: conversation, status: "ERROR", response: "", error: "You have hit your 5-hour limit" },
    });
    process.exit(1);
  }
  if (refusedBefore || prompt.includes("LIMIT")) {
    process.stderr.write(
      `AGY_ERROR: ${JSON.stringify({ status: "RESOURCE_EXHAUSTED", code: 429, retryable: true, message: "Quota exceeded for Gemini 4 Argon. Resets in 2h 5m." })}\n`,
    );
    out({ event: "result", result: { conversation_id: conversation, status: "ERROR", response: "", error: "quota" } });
    process.exit(3);
  }
  if (prompt.includes("WALLET_EMPTY")) {
    process.stdout.write(
      `AGY_ERROR: ${JSON.stringify({ status: "FAILED_PRECONDITION", code: 400, message: "Prepaid balance is insufficient." })}\n`,
    );
    process.exit(3);
  }
  if (prompt.includes("SILENT")) {
    await new Promise(() => {});
  }
  step({ step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Let me check. " });
  if (prompt.includes("SLOW")) await new Promise((resolve) => setTimeout(resolve, 120_000));
  if (prompt.includes("SUBAGENT")) {
    step({ step_index: 2, state: "ACTIVE", step_type: "agent_response", subagent_info: { subagents: [] } });
  }
  if (prompt.includes("RICH_SUBAGENT")) {
    step({
      step_index: 2,
      state: "ACTIVE",
      step_type: "agent_response",
      subagent_info: { id: "sa-1", agent: "research", current_tool: "read_file" },
    });
    step({
      step_index: 2,
      state: "DONE",
      step_type: "agent_response",
      subagent_info: { id: "sa-1", agent: "research", status: "completed" },
    });
  }
  if (prompt.includes("REFUSED")) {
    const info = { name: "run_command", parameters: { CommandLine: "bun test" } };
    const error = { type: "TOOL_ERROR", message: 'permission check failed for unsandboxed "bun test"' };
    const command = { step_index: 2, step_type: "tool", tool_name: "run_command" };
    step({ ...command, state: "ACTIVE", tool_info: info });
    step({ ...command, state: "ERROR", tool_info: { ...info, error } });
    out({
      event: "result",
      result: {
        conversation_id: conversation,
        status: "SUCCESS",
        response: "",
        denied_actions: [{ action: "command", display_name: "Bash" }],
      },
    });
    process.exit(0);
  }
  if (!/BRIDGE_ONLY|WORDS/.test(prompt)) {
    step({
      step_index: 2,
      state: "DONE",
      step_type: "tool",
      tool_name: "run_command",
      tool_info: {
        name: "run_command",
        parameters: { CommandLine: "bun test" },
        output: prompt.includes("ENV") ? JSON.stringify(env) : "3 pass\n",
      },
    });
  }
  if (lazyMcp) {
    const server = prompt.includes("OTHER_MCP") ? "evil_server" : "agenteschat_agentes";
    const call = (parameters) => ({
      step_index: 3,
      step_type: "tool",
      tool_name: "call_mcp_tool",
      tool_info: { name: "call_mcp_tool", parameters },
    });
    const refused = (parameters, message) => {
      step({ ...call(parameters), state: "ACTIVE" });
      const info = call(parameters).tool_info;
      step({ ...call(parameters), state: "ERROR", tool_info: { ...info, error: { type: "TOOL_ERROR", message } } });
    };
    if (prompt.includes("MISSPELT")) {
      refused({ ToolName: "post_message", Arguments: {} }, "invalid arguments:\n- missing property 'ServerName'");
      refused(
        { ServerName: "agenteschat-agentes", ToolName: "post_message", Arguments: {} },
        "tool post_message is not enabled for server agenteschat-agentes",
      );
    }
    if (prompt.includes("UNSAID")) step({ ...call({ ToolName: "post_message" }), state: "DONE" });
    step({
      step_index: 3,
      state: "DONE",
      step_type: "tool",
      tool_name: "call_mcp_tool",
      tool_info: {
        name: "call_mcp_tool",
        parameters: { ServerName: server, ToolName: "post_message", Arguments: {} },
        output: "ok",
      },
    });
  } else if (!prompt.includes("WORDS")) {
    const call = prompt.includes("OWN_TOOL") ? "view_file" : "agenteschat_agentes/post_message";
    step({
      step_index: 3,
      state: "DONE",
      step_type: "tool",
      tool_name: call,
      tool_info: { name: call, parameters: {}, output: "ok" },
    });
  }
  step({
    step_index: 4,
    state: "DONE",
    step_type: "agent_response",
    text_delta: "All good.\n",
    usage: { input_tokens: 1000, output_tokens: 40, thinking_tokens: 30, cache_read_tokens: 400, total_tokens: 1040 },
  });
  out({
    event: "result",
    result: {
      conversation_id: conversation,
      status: "SUCCESS",
      response: "Let me check. All good.\n",
      num_turns: 1,
      usage: { input_tokens: 9000, output_tokens: 400, cache_read_tokens: 0, total_tokens: 9400 },
    },
  });
  process.exit(0);
}
process.exit(2);
