import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test, vi } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import {
  registerHerdrWatch,
  type HerdrWatchParameters,
  type WatchResultPayload,
} from "../../extensions/herdr-watch/index.ts";
import {
  createSocketTransport,
  type HerdrAgentInfo,
  type HerdrEventEnvelope,
  type HerdrSubscription,
  type HerdrSubscriptionHandlers,
  type HerdrTransport,
} from "../../extensions/herdr-watch/socket.ts";
import { SUSPENDED_WATCH_ENTRY_TYPE } from "../../extensions/herdr-watch/suspension.ts";
import { renderHerdrWatchWidget } from "../../extensions/herdr-watch/widget.ts";

interface SentMessage {
  readonly message: {
    readonly content: string;
    readonly customType: string;
    readonly details: unknown;
    readonly display: boolean;
  };
  readonly options: Record<string, unknown>;
}

const cleanupPaths: string[] = [];
const activeCleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of activeCleanups.splice(0)) cleanup();
  for (const dir of cleanupPaths.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

async function waitFor(check: () => void, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

function makeAgent(
  name: string,
  overrides: Partial<HerdrAgentInfo> = {}
): HerdrAgentInfo {
  return {
    agent: "pi",
    agent_status: "working",
    focused: false,
    name,
    pane_id: `w1:p-${name}`,
    state_change_seq: 1,
    tab_id: `w1:t-${name}`,
    workspace_id: "w1",
    ...overrides,
  };
}

class FakeTransport implements HerdrTransport {
  available = true;
  agents: HerdrAgentInfo[] = [];
  subscriptions: Array<{
    closed: boolean;
    handlers: HerdrSubscriptionHandlers;
    requested: readonly HerdrSubscription[];
  }> = [];

  isAvailable(): boolean {
    return this.available;
  }

  async listAgents(): Promise<HerdrAgentInfo[]> {
    return this.agents.map((agent) => ({ ...agent }));
  }

  async subscribe(
    requested: readonly HerdrSubscription[],
    handlers: HerdrSubscriptionHandlers
  ) {
    const entry = { closed: false, handlers, requested };
    this.subscriptions.push(entry);
    return {
      close() {
        entry.closed = true;
      },
    };
  }

  emit(event: HerdrEventEnvelope): void {
    for (const entry of this.subscriptions) {
      if (!entry.closed) entry.handlers.onEvent(event);
    }
  }

  dropLatest(error?: Error): void {
    const latest = this.subscriptions.at(-1);
    if (latest && !latest.closed) {
      latest.closed = true;
      latest.handlers.onClose(error);
    }
  }
}

function createHarness(transport: HerdrTransport, options?: { coalesceMs?: number; entries?: unknown[]; reconnectDelaysMs?: readonly number[] }) {
  const entries = options?.entries ?? [];
  const hooks = new Map<string, (event: unknown, ctx?: ExtensionContext) => unknown>();
  const commands = new Map<
    string,
    {
      description: string;
      getArgumentCompletions?: (prefix: string) => unknown;
      handler: (args: string, ctx: ExtensionContext) => Promise<void>;
    }
  >();
  let tool: ToolDefinition | undefined;
  const messages: SentMessage[] = [];
  const notifications: Array<{ level: string; message: string }> = [];
  const widgets = new Map<string, unknown>();
  const setWidget = vi.fn((key: string, factory: unknown) => {
    if (factory === undefined) widgets.delete(key);
    else widgets.set(key, factory);
  });

  const busy: boolean[] = [];
  const busyAtSend: Array<boolean | undefined> = [];
  const session = { idle: true, sendError: undefined as Error | undefined };
  const pi = {
    appendEntry(customType: string, data: unknown) {
      entries.push({ customType, data, type: "custom" });
    },
    events: { emit: (_channel: string, value: boolean) => busy.push(value) },
    on(name: string, handler: (event: unknown, ctx?: ExtensionContext) => unknown) {
      hooks.set(name, handler);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    registerMessageRenderer() {},
    registerTool(def: ToolDefinition) {
      tool = def;
    },
    sendMessage(message: SentMessage["message"], sendOptions: Record<string, unknown>) {
      busyAtSend.push(busy.at(-1));
      if (session.sendError) throw session.sendError;
      messages.push({ message, options: sendOptions });
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    isIdle: () => session.idle,
    mode: "tui",
    sessionManager: { getBranch: () => entries },
    ui: {
      notify(message: string, level = "info") {
        notifications.push({ level, message });
      },
      setWidget,
    },
  } as unknown as ExtensionContext;

  const controller = registerHerdrWatch(pi, {
    coalesceMs: options?.coalesceMs ?? 5,
    reconnectDelaysMs: options?.reconnectDelaysMs ?? [15, 25],
    transport,
  });
  activeCleanups.push(() => controller.cancel());

  const runTool = async (params: HerdrWatchParameters, mode = "tui") => {
    const context = { ...ctx, mode } as unknown as Parameters<
      ToolDefinition["execute"]
    >[4];
    return tool!.execute(
      "call-1",
      params,
      new AbortController().signal,
      undefined,
      context
    );
  };

  return { busy, busyAtSend, commands, ctx, hooks, messages, notifications, runTool, session, setWidget, widgets };
}

const plainTheme = {
  bold: (value: string) => value,
  fg: (_color: string, value: string) => value,
} as unknown as Theme;

describe("pi-herdr-watch", () => {
  test("returns immediately when a watched agent already matches without opening a subscription", async () => {
    const transport = new FakeTransport();
    transport.agents = [
      makeAgent("bl-1", { agent_status: "working" }),
      makeAgent("bl-2", { agent_status: "blocked" }),
    ];
    const { messages, runTool, widgets } = createHarness(transport);

    const result = await runTool({
      action: "start",
      names: ["bl-1", "bl-2"],
    });

    expect(transport.subscriptions).toHaveLength(0);
    expect(messages).toHaveLength(0);
    expect(widgets.size).toBe(0);
    expect(result.details).toMatchObject({
      matched: [expect.objectContaining({ event: "blocked", name: "bl-2" })],
      timed_out: false,
      watching: false,
    });
  });

  test("wakes on socket status transition and coalesces simultaneous transitions into one follow-up", async () => {
    const transport = new FakeTransport();
    transport.agents = [
      makeAgent("bl-1", { agent_status: "working" }),
      makeAgent("bl-2", { agent_status: "working" }),
    ];
    const { messages, runTool, widgets } = createHarness(transport, {
      coalesceMs: 20,
    });

    const started = await runTool({
      action: "start",
      label: "watch-repo",
      names: ["bl-1", "bl-2"],
    });
    expect(started.details).toMatchObject({ watching: true });
    expect(transport.subscriptions).toHaveLength(1);
    expect(widgets.has("pi-herdr-watch")).toBe(true);

    // Unrelated pane events do not wake or tear down the watch.
    transport.emit({
      data: { agent_status: "done", pane_id: "w1:p-other" },
      event: "pane.agent_status_changed",
    });
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(messages).toHaveLength(0);

    // Both watched agents transition inside the coalesce window.
    transport.agents = [
      makeAgent("bl-1", { agent_status: "blocked" }),
      makeAgent("bl-2", { agent_status: "done" }),
    ];
    transport.emit({
      data: { agent_status: "blocked", pane_id: "w1:p-bl-1" },
      event: "pane.agent_status_changed",
    });
    transport.emit({
      data: { agent_status: "done", pane_id: "w1:p-bl-2" },
      event: "pane.agent_status_changed",
    });

    await waitFor(() => {
      expect(messages).toHaveLength(1);
    });
    const [wake] = messages;
    expect(wake?.message.customType).toBe("herdr-watch");
    expect(wake?.options).toEqual({ deliverAs: "followUp", triggerTurn: true });
    const details = wake?.message.details as WatchResultPayload;
    expect(details.timed_out).toBe(false);
    expect(details.matched.map((item) => `${item.name}:${item.event}`)).toEqual([
      "bl-1:blocked",
      "bl-2:done",
    ]);
    expect(transport.subscriptions[0]?.closed).toBe(true);
    expect(widgets.size).toBe(0);
  });

  test("ignores focused agents while focused and wakes once focus moves elsewhere", async () => {
    const transport = new FakeTransport();
    transport.agents = [
      makeAgent("bl-1", { agent_status: "idle", focused: true }),
      makeAgent("bl-2", { agent_status: "working", focused: false }),
    ];
    const { messages, runTool } = createHarness(transport);

    const started = await runTool({
      action: "start",
      names: ["bl-1", "bl-2"],
    });
    expect(started.details).toMatchObject({ watching: true });
    expect(messages).toHaveLength(0);

    // User switches focus back to the supervisor pane -> bl-1 is now unfocused + idle.
    transport.agents = [
      makeAgent("bl-1", { agent_status: "idle", focused: false }),
      makeAgent("bl-2", { agent_status: "working", focused: false }),
    ];
    transport.emit({
      data: { pane_id: "w1:p-supervisor", workspace_id: "w1" },
      event: "pane.focused",
    });

    await waitFor(() => {
      expect(messages).toHaveLength(1);
    });
    const details = messages[0]?.message.details as WatchResultPayload;
    expect(details.matched.map((item) => `${item.name}:${item.event}`)).toEqual([
      "bl-1:idle",
    ]);
  });

  test("reconnects after socket drop and catches transitions missed while disconnected", async () => {
    const transport = new FakeTransport();
    transport.agents = [makeAgent("bl-1", { agent_status: "working" })];
    const { messages, runTool } = createHarness(transport, {
      reconnectDelaysMs: [15],
    });

    await runTool({ action: "start", names: ["bl-1"] });
    expect(transport.subscriptions).toHaveLength(1);

    // Agent disappears while socket is dropped.
    transport.agents = [];
    transport.dropLatest(new Error("socket reset"));

    await waitFor(() => {
      expect(transport.subscriptions.length).toBeGreaterThanOrEqual(2);
      expect(messages).toHaveLength(1);
    });
    const details = messages[0]?.message.details as WatchResultPayload;
    expect(details.matched.map((item) => `${item.name}:${item.event}`)).toEqual([
      "bl-1:absent",
    ]);
  });

  test("retries a failed refresh instead of losing the transition that triggered it", async () => {
    const transport = new FakeTransport();
    transport.agents = [makeAgent("bl-1", { agent_status: "working" })];
    const { messages, runTool } = createHarness(transport);
    await runTool({ action: "start", names: ["bl-1"] });

    transport.agents = [makeAgent("bl-1", { agent_status: "done" })];
    vi.spyOn(transport, "listAgents").mockRejectedValueOnce(
      new Error("Herdr socket request timed out")
    );
    transport.emit({
      data: { pane_id: "w1:p-bl-1" },
      event: "pane.agent_status_changed",
    });

    await waitFor(() => {
      expect(messages).toHaveLength(1);
    });
  });

  test("a watch survives /reload, keeps its deadline, and wakes for changes made meanwhile", async () => {
    const transport = new FakeTransport();
    transport.agents = [makeAgent("bl-1"), makeAgent("bl-2")];
    const reload = (from: ReturnType<typeof createHarness>, entries: unknown[]) => {
      from.hooks.get("session_shutdown")!({ reason: "reload" });
      const next = createHarness(transport, { entries });
      next.hooks.get("session_start")!({ reason: "reload" }, next.ctx);
      return next;
    };

    const entries: unknown[] = [];
    const first = createHarness(transport, { entries });
    await first.runTool({
      action: "start",
      names: ["bl-1", "bl-2"],
      until: ["blocked"],
    });
    const second = reload(first, entries);
    await waitFor(() => {
      expect(transport.subscriptions).toHaveLength(2);
    });
    expect(second.messages).toHaveLength(0);

    second.hooks.get("session_shutdown")!({ reason: "reload" });
    transport.agents = [
      makeAgent("bl-1", { agent_status: "done" }),
      makeAgent("bl-2", { agent_status: "blocked" }),
    ];
    const third = createHarness(transport, { entries });
    third.hooks.get("session_start")!({ reason: "reload" }, third.ctx);
    await waitFor(() => {
      expect(third.messages).toHaveLength(1);
    });
    expect(third.messages[0]?.message.details).toMatchObject({
      matched: [{ event: "blocked", name: "bl-2" }],
    });

    // A finished watch must not come back on the next reload.
    const fourth = reload(third, entries);
    expect(fourth.widgets.size).toBe(0);

    transport.agents = [makeAgent("bl-1")];
    await fourth.runTool({ action: "start", names: ["bl-1"], timeoutSeconds: 1 });
    const fifth = reload(fourth, entries);
    await waitFor(() => {
      expect(fifth.messages[0]?.message.details).toMatchObject({
        timed_out: true,
      });
    });
  });

  test("stays busy from the wake until the turn that handles it settles", async () => {
    const transport = new FakeTransport();
    const { busy, busyAtSend, ctx, hooks, messages, notifications, runTool, session } =
      createHarness(transport);
    const wake = async () => {
      transport.agents = [makeAgent("bl-1")];
      await runTool({ action: "start", names: ["bl-1"] });
      const sends = busyAtSend.length;
      transport.agents = [makeAgent("bl-1", { agent_status: "done" })];
      transport.emit({
        data: { pane_id: "w1:p-bl-1" },
        event: "pane.agent_status_changed",
      });
      await waitFor(() => expect(busyAtSend).toHaveLength(sends + 1));
      expect(busyAtSend.at(-1)).toBe(true);
    };

    await wake();
    // Pi defers a wake sent while another run is settling.
    hooks.get("agent_settled")!({});
    expect(busy).toEqual([true]);
    hooks.get("message_start")!({
      message: { ...messages[0]!.message, role: "custom" },
    });
    expect(busy).toEqual([true]);
    hooks.get("agent_settled")!({});
    expect(busy).toEqual([true, false]);

    // Pi can drop a wake queued into an active run without delivering it.
    session.idle = false;
    await wake();
    expect(busy).toEqual([true, false, true]);
    hooks.get("agent_settled")!({});
    expect(busy).toEqual([true, false, true, false]);

    session.idle = true;
    session.sendError = new Error("stale session");
    await wake();
    expect(busy).toEqual([true, false, true, false, true, false]);
    expect(notifications.at(-1)?.message).toContain("stale session");

    session.sendError = undefined;
    await wake();
    hooks.get("session_start")!({ reason: "new" }, ctx);
    expect(busy.at(-1)).toBe(false);
  });

  test("an unreadable saved watch stays busy until its failure notice is handled", () => {
    const { busy, busyAtSend, ctx, hooks, messages } = createHarness(
      new FakeTransport(),
      { entries: [{ customType: SUSPENDED_WATCH_ENTRY_TYPE, data: {}, type: "custom" }] }
    );
    hooks.get("session_start")!({ reason: "reload" }, ctx);
    expect(busyAtSend).toEqual([true]);
    hooks.get("message_start")!({
      message: { ...messages[0]!.message, role: "custom" },
    });
    hooks.get("agent_settled")!({});
    expect(busy).toEqual([true, false]);
  });

  test("cancel and session_shutdown tear down cleanly without waking", async () => {
    const transport = new FakeTransport();
    transport.agents = [makeAgent("bl-1", { agent_status: "working" })];
    const { hooks, messages, runTool, widgets } = createHarness(transport);

    await runTool({ action: "start", names: ["bl-1"] });
    expect(widgets.size).toBe(1);

    const cancelled = await runTool({ action: "cancel" });
    expect(cancelled.details).toEqual({ cancelled: true, watching: false });
    expect(transport.subscriptions[0]?.closed).toBe(true);
    expect(widgets.size).toBe(0);

    await runTool({ action: "start", names: ["bl-1"] });
    hooks.get("session_shutdown")?.({});
    expect(transport.subscriptions[1]?.closed).toBe(true);
    expect(widgets.size).toBe(0);
    expect(messages).toHaveLength(0);
  });

  test("round-trips agent.list and events.subscribe over a real Unix domain socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-herdr-watch-sock-"));
    cleanupPaths.push(dir);
    const socketPath = join(dir, "herdr.sock");

    let liveAgents: HerdrAgentInfo[] = [
      makeAgent("bl-1", { agent_status: "working" }),
    ];
    let subscriberSocket: net.Socket | undefined;

    const server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf-8");
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const req = JSON.parse(buffer.slice(0, nl)) as {
            id: string;
            method: string;
          };
          buffer = buffer.slice(nl + 1);
          nl = buffer.indexOf("\n");

          if (req.method === "agent.list") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                result: { agents: liveAgents, type: "agent_list" },
              })}\n`
            );
          } else if (req.method === "events.subscribe") {
            subscriberSocket = socket;
            socket.write(
              `${JSON.stringify({
                id: req.id,
                result: { type: "subscription_started" },
              })}\n`
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    activeCleanups.push(() => server.close());

    const transport = createSocketTransport({
      HERDR_ENV: "1",
      HERDR_SOCKET_PATH: socketPath,
    });
    const { messages, runTool } = createHarness(transport);

    const started = await runTool({ action: "start", names: ["bl-1"] });
    expect(started.details).toMatchObject({ watching: true });
    await waitFor(() => {
      expect(subscriberSocket).toBeDefined();
    });

    liveAgents = [makeAgent("bl-1", { agent_status: "done" })];
    subscriberSocket!.write(
      `${JSON.stringify({
        data: { agent_status: "done", pane_id: "w1:p-bl-1", workspace_id: "w1" },
        event: "pane.agent_status_changed",
      })}\n`
    );

    await waitFor(() => {
      expect(messages).toHaveLength(1);
    });
    const details = messages[0]?.message.details as WatchResultPayload;
    expect(details.matched).toEqual([
      expect.objectContaining({ event: "done", name: "bl-1" }),
    ]);
  });

  test("round-trips herdr-core JSON-RPC terminal.list and events.subscribe with error state and addresses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-herdr-watch-core-"));
    cleanupPaths.push(dir);
    const socketPath = join(dir, "hc.sock");

    let liveTerminals: Array<Record<string, unknown>> = [
      {
        address: "t7",
        argv: ["pi"],
        cols: 200,
        created_ms: 1,
        cwd: "/tmp",
        labels: {},
        name: "review.1",
        rows: 120,
        screen: "exact",
        state: "live",
        status: { app: "pi", state: "working" },
        turn: 1,
      },
      {
        address: "vps/t3",
        argv: ["claude"],
        cols: 200,
        created_ms: 1,
        cwd: "/srv",
        labels: {},
        name: null,
        rows: 120,
        screen: "exact",
        state: "live",
        status: { app: "claude", state: "working" },
        turn: 2,
      },
    ];
    let subscriberSocket: net.Socket | undefined;

    const server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf-8");
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
          const req = JSON.parse(line) as {
            id: string;
            jsonrpc: string;
            method: string;
          };
          expect(req.jsonrpc).toBe("2.0");
          if (req.method === "terminal.list") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: {
                  hidden_finished: 0,
                  machines: [],
                  terminals: liveTerminals,
                },
              })}\n`
            );
          } else if (req.method === "events.subscribe") {
            subscriberSocket = socket;
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: { channel: null, seq: 10, terminals: liveTerminals },
              })}\n`
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    activeCleanups.push(() => server.close());

    const transport = createSocketTransport({
      HC_TERMINAL_ID: "t1",
      HC_TERMINAL_SOCKET: socketPath,
    });
    expect(transport.runtime).toBe("herdr-core");
    expect(transport.isAvailable()).toBe(true);

    const { messages, runTool } = createHarness(transport);
    const started = await runTool({
      action: "start",
      names: ["review.1", "vps/t3"],
    });
    expect(started.details).toMatchObject({ watching: true });
    await waitFor(() => {
      expect(subscriberSocket).toBeDefined();
    });

    liveTerminals = [
      { ...liveTerminals[0], status: { app: "pi", state: "error" }, turn: 2 },
      liveTerminals[1]!,
    ];
    subscriberSocket!.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: {
          data: { status: { app: "pi", state: "error" } },
          seq: 11,
          terminal: "t7",
          type: "status",
        },
      })}\n`
    );

    await waitFor(() => {
      expect(messages).toHaveLength(1);
    });
    const details = messages[0]?.message.details as WatchResultPayload;
    expect(details.matched).toEqual([
      expect.objectContaining({
        event: "error",
        name: "review.1",
        pane_id: "t7",
      }),
    ]);

    // An agent opened in a shell leaves its terminal live when it exits. That must wake
    // even when `until` omits unknown, but a cleared status while it reloads must not.
    messages.length = 0;
    const shellAgent = {
      ...liveTerminals[0],
      foreground: { argv: ["pi"], name: "pi" },
      reported: true,
      status: { app: "pi", state: "working" },
    };
    const sendEvent = (type: string) =>
      subscriberSocket!.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "event",
          params: { data: {}, seq: 12, terminal: "t7", type },
        })}\n`
      );
    liveTerminals = [shellAgent];
    subscriberSocket = undefined;
    await runTool({
      action: "start",
      names: ["review.1"],
      until: ["blocked", "error", "absent"],
    });
    await waitFor(() => {
      expect(subscriberSocket).toBeDefined();
    });

    liveTerminals = [{ ...shellAgent, status: null }];
    sendEvent("status");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(messages).toHaveLength(0);

    liveTerminals = [
      {
        ...shellAgent,
        foreground: { argv: ["/bin/zsh", "-li"], name: "zsh" },
        status: null,
      },
    ];
    sendEvent("foreground");
    await waitFor(() => {
      expect(messages).toHaveLength(1);
    });
    expect(messages[0]?.message.details).toMatchObject({
      matched: [{ event: "absent", name: "review.1" }],
    });
  });

  test("renders live widget states and supports /herdr-watch completions and subcommands", async () => {
    const lines = renderHerdrWatchWidget(
      {
        agents: [
          { agent_status: "working", focused: false, name: "bl-1", present: true },
          { agent_status: "blocked", focused: false, name: "bl-2", present: true },
          { agent_status: "idle", focused: true, name: "bl-3", present: true },
        ],
        label: "watch",
        reconnecting: true,
        startedAt: 1_000,
      },
      66_000,
      72,
      plainTheme
    );
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain("HERDR WATCH · watch · 1m05s · reconnecting");
    expect(lines[1]).toContain("1 working · 1 blocked · 1 idle · 1 focused");
    expect(lines[2]).toContain("bl-3 (focused)");

    const transport = new FakeTransport();
    transport.agents = [makeAgent("bl-1", { agent_status: "working" })];
    const { commands, ctx, notifications } = createHarness(transport);
    const command = commands.get("herdr-watch");
    expect(command).toBeDefined();
    expect(command?.getArgumentCompletions?.("")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: "watch " }),
        expect.objectContaining({ value: "status" }),
        expect.objectContaining({ value: "cancel" }),
      ])
    );

    await command!.handler("watch bl-1", ctx);
    await command!.handler("status", ctx);
    await command!.handler("cancel", ctx);
    expect(notifications.map((entry) => entry.message)).toEqual([
      "Watching bl-1",
      "Watching workers (1): bl-1=working",
      "Cancelled active Herdr watch.",
    ]);
  });
});
