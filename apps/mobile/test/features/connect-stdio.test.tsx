import { describe, expect, test } from "bun:test";
import type { CustomConnectStart } from "@agenteschat/client";
import { field, phone, press, pressable, seedState, show, type, until, words } from "../render";

const { AddressScreen } = await import("../../src/features/connectors/AddressScreen");

async function renderStdio(screen: React.ReactNode, { stdio = false, seed }: { stdio?: boolean; seed?: string } = {}) {
  const sent: unknown[] = [];
  let seeded: CustomConnectStart | null = null;
  await show(screen, {
    state: seedState({ connections: [] }),
    server: (server) => {
      const connect = server.customConnectors.connect;
      server.customConnectors = {
        ...server.customConnectors,
        transports: async () => ({ stdio }),
        connect: async (orgId, input): Promise<CustomConnectStart> => {
          if (seed && !seeded) {
            seeded = await connect(orgId, { label: seed, returnTo: "/", stdio: { command: "npx", args: [], env: {} } });
          }
          sent.push(input);
          return connect(orgId, {
            ...input,
            ...(seeded?.status === "connected" && input.connectionId ? { connectionId: seeded.server.id } : {}),
          });
        },
      };
    },
  });
  return { sent };
}

describe("Local · stdio MCP on mobile (ADR 9003)", () => {
  test("switching transport tabs keeps both HTTP and Local · stdio drafts", async () => {
    await renderStdio(<AddressScreen initialUrl="" personal={false} />, { stdio: true });
    await type("Address", "https://mcp.example.com/mcp");
    await press("Local · stdio");
    await until(() => expect(field("Executable").disabled).toBe(false));
    await type("Executable", "my-mcp");
    await press("HTTP");
    expect(field("Address").value).toBe("https://mcp.example.com/mcp");
    await press("Local · stdio");
    expect(field("Executable").value).toBe("my-mcp");
  });

  test("disabled stdio explains execution host and keeps Connect disabled", async () => {
    await renderStdio(<AddressScreen initialUrl="" personal={false} initialTransport="stdio" />, { stdio: false });
    await until(() => expect(words()).toContain("Local programs are disabled here"));
    expect(words()).toContain("Runs where squadchat is installed");
    expect(pressable("Connect")).toBeNull();
  });

  test("validates JSON before submitting, sends env/cwd, and supports reconnecting an existing server", async () => {
    const { sent } = await renderStdio(<AddressScreen initialUrl="" personal={false} initialTransport="stdio" />, {
      stdio: true,
    });
    await until(() => expect(pressable("Connect")).toBeTruthy());
    await type("Name", "Local FS");
    await type("Executable", "node");
    await type("Arguments (JSON array)", "broken");
    await press("Connect");
    expect(sent).toEqual([]);
    expect(words()).toContain("Enter an executable, a JSON array");

    await type("Arguments (JSON array)", '["C:/a path/server.js","mcp"]');
    await type("Working directory (optional)", "/srv/mcp");
    await press("Environment variables");
    await type("Environment (JSON object)", '{"API_KEY":"secret-1"}');
    await press("Connect");
    await until(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      label: "Local FS",
      stdio: {
        command: "node",
        args: ["C:/a path/server.js", "mcp"],
        cwd: "/srv/mcp",
        env: { API_KEY: "secret-1" },
      },
    });
  });

  test("reconnecting an existing stdio server hides transport tabs and sends connectionId", async () => {
    const { sent } = await renderStdio(
      <AddressScreen
        initialUrl=""
        personal={false}
        initialTransport="stdio"
        connectionId="srv-1"
        initialName="Local FS"
      />,
      { stdio: true, seed: "Local FS" },
    );
    await until(() => expect(pressable("Connect")).toBeTruthy());
    expect(words()).toContain("Reconnect Local FS");
    expect(pressable("HTTP")).toBeNull();
    expect(field("Name").value).toBe("Local FS");
    await type("Executable", "node");
    await press("Connect");
    await until(() => expect(phone.back).toBe(1));
    expect(sent[0]).toMatchObject({
      connectionId: "srv-1",
      label: "Local FS",
      stdio: {
        command: "node",
        args: [],
        env: {},
      },
    });
  });
});
