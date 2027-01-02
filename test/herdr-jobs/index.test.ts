import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test, vi } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  MessageRenderer,
  MessageRenderOptions,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { diffNewLines } from "../../extensions/herdr-jobs/diff.ts";
import {
  registerHerdrJobs,
  type HerdrJobParameters,
} from "../../extensions/herdr-jobs/index.ts";
import {
  createLocalJobChannelFactory,
  type JobChannelFactory,
  type JobControlChannel,
  type JobLaunchPayload,
} from "../../extensions/herdr-jobs/runner.ts";
import {
  createJobTransport,
  type HerdrEventEnvelope,
  type HerdrJobSubscription,
  type HerdrJobTransport,
  type HerdrPaneInfo,
  type HerdrPaneReadResult,
  type HerdrPaneRect,
  type HerdrSplitDirection,
  type HerdrSubscriptionHandlers,
} from "../../extensions/herdr-jobs/socket.ts";
import { SUSPENDED_JOBS_ENTRY_TYPE } from "../../extensions/herdr-jobs/suspension.ts";
import { renderHerdrJobsWidget } from "../../extensions/herdr-jobs/widget.ts";

interface SentMessage {
  readonly message: {
    readonly content: string;
    readonly customType: string;
    readonly details: Record<string, unknown>;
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

class FakeChannel implements JobControlChannel {
  readonly launchLine = " /usr/bin/node /tmp/fake/boot.mjs";
  startedPayload?: JobLaunchPayload;
  stopped = false;
  detached = false;
  stopExitCode: number | null = 143;
  private exitHandler?: (result: { readonly code: number | null }) => void;

  async waitForConnect(): Promise<void> {}

  async start(payload: JobLaunchPayload): Promise<void> {
    this.startedPayload = payload;
  }

  onExit(handler: (result: { readonly code: number | null }) => void): void {
    this.exitHandler = handler;
  }

  emitExit(code: number | null): void {
    this.exitHandler?.({ code });
  }

  async stop(): Promise<{ readonly code: number | null; readonly confirmed: boolean }> {
    this.stopped = true;
    return { code: this.stopExitCode, confirmed: true };
  }

  detach(): void {
    this.detached = true;
  }
}

class FakeTransport implements HerdrJobTransport {
  available = true;
  paneSeq = 1;
  callerRect: HerdrPaneRect | null = { height: 40, width: 120 };
  splits: Array<{ cwd: string; direction: HerdrSplitDirection; focus: boolean }> = [];
  tabs: Array<{ cwd: string; focus: boolean; label: string }> = [];
  sentInputs: Array<{ keys?: readonly string[]; paneId: string; text?: string }> = [];
  closedPanes: string[] = [];
  paneText = new Map<string, string>();
  paneRevision = new Map<string, number>();
  openPanes = new Set<string>();
  subscriptions: Array<{
    closed: boolean;
    handlers: HerdrSubscriptionHandlers;
    requested: readonly HerdrJobSubscription[];
  }> = [];

  isAvailable(): boolean {
    return this.available;
  }

  async getPaneRect(): Promise<HerdrPaneRect | null> {
    return this.callerRect;
  }

  async splitPane(options: {
    readonly cwd: string;
    readonly direction: HerdrSplitDirection;
    readonly focus: boolean;
  }): Promise<HerdrPaneInfo> {
    this.splits.push(options);
    const paneId = `w1:p${++this.paneSeq}`;
    this.openPanes.add(paneId);
    this.paneText.set(paneId, "");
    this.paneRevision.set(paneId, 1);
    return {
      cwd: options.cwd,
      focused: options.focus,
      pane_id: paneId,
      revision: 1,
      tab_id: "w1:t1",
      workspace_id: "w1",
    };
  }

  async createTab(options: {
    readonly cwd: string;
    readonly focus: boolean;
    readonly label: string;
  }): Promise<HerdrPaneInfo> {
    this.tabs.push(options);
    const paneId = `w1:p${++this.paneSeq}`;
    this.openPanes.add(paneId);
    this.paneText.set(paneId, "");
    this.paneRevision.set(paneId, 1);
    return {
      cwd: options.cwd,
      focused: options.focus,
      pane_id: paneId,
      revision: 1,
      tab_id: `w1:t${this.paneSeq}`,
      workspace_id: "w1",
    };
  }

  async renamePane(): Promise<void> {}

  async sendInput(
    paneId: string,
    input: { readonly keys?: readonly string[]; readonly text?: string }
  ): Promise<void> {
    this.sentInputs.push({ keys: input.keys, paneId, text: input.text });
  }

  async readPane(paneId: string): Promise<HerdrPaneReadResult> {
    return {
      pane_id: paneId,
      revision: this.paneRevision.get(paneId) ?? 1,
      text: this.paneText.get(paneId) ?? "",
      truncated: false,
    };
  }

  async getPane(paneId: string): Promise<HerdrPaneInfo | null> {
    if (!this.openPanes.has(paneId)) return null;
    return {
      focused: false,
      pane_id: paneId,
      revision: this.paneRevision.get(paneId) ?? 1,
      tab_id: "w1:t1",
      workspace_id: "w1",
    };
  }

  async closePane(paneId: string): Promise<void> {
    this.openPanes.delete(paneId);
    this.closedPanes.push(paneId);
  }

  async subscribe(
    requested: readonly HerdrJobSubscription[],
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
}

function createHarness(
  transport: HerdrJobTransport,
  channels: FakeChannel[],
  options?: {
    closeRaceGraceMs?: number;
    entries?: unknown[];
    now?: () => number;
    outputPollMs?: number;
  }
) {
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
  const messageRenderers = new Map<string, MessageRenderer>();
  const messages: SentMessage[] = [];
  const notifications: Array<{ level: string; message: string }> = [];
  const widgets = new Map<string, unknown>();
  const setWidget = vi.fn((key: string, factory: unknown) => {
    if (factory === undefined) widgets.delete(key);
    else widgets.set(key, factory);
  });

  const channelFactory: JobChannelFactory = {
    async create() {
      const next = channels.shift() ?? new FakeChannel();
      return next;
    },
  };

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
    registerMessageRenderer(customType: string, renderer: MessageRenderer) {
      messageRenderers.set(customType, renderer);
    },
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
    cwd: "/workspace/project",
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

  const controller = registerHerdrJobs(pi, {
    channelFactory,
    closeRaceGraceMs: options?.closeRaceGraceMs ?? 20,
    env: {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p1",
      HERDR_SOCKET_PATH: "/tmp/herdr.sock",
      HERDR_WORKSPACE_ID: "w1",
    },
    now: options?.now,
    outputPollMs: options?.outputPollMs ?? 15,
    transport,
  });
  activeCleanups.push(() => controller.cleanup());

  const runTool = async (params: HerdrJobParameters, mode = "tui") => {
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

  return {
    busy,
    busyAtSend,
    commands,
    ctx,
    hooks,
    messageRenderers,
    messages,
    notifications,
    runTool,
    session,
    widgets,
  };
}

const plainTheme = {
  bg: (_color: string, value: string) => value,
  bold: (value: string) => value,
  fg: (_color: string, value: string) => value,
} as unknown as Theme;

describe("pi-herdr-jobs", () => {
  test("diffNewLines handles scrollback eviction and repeated identical lines", () => {
    expect(diffNewLines(["a", "b", "c"], ["a", "b", "c"])).toEqual([]);
    expect(diffNewLines(["a", "b", "c"], ["b", "c", "d", "FAIL"])).toEqual([
      "d",
      "FAIL",
    ]);
    // Repeated identical failure line appended after an earlier failure.
    expect(diffNewLines(["ok", "FAIL"], ["ok", "FAIL", "FAIL"])).toEqual([
      "FAIL",
    ]);
  });

  test("starts a job with auto geometry, captures trailing output before closeOnExit, and wakes with exit code", async () => {
    const transport = new FakeTransport();
    transport.callerRect = { height: 50, width: 80 }; // narrow/tall -> split down
    const channel = new FakeChannel();
    const { messages, runTool, widgets } = createHarness(transport, [channel]);

    const started = await runTool({
      action: "start",
      closeOnExit: true,
      command: "bun test",
      label: "tests",
    });

    expect(transport.splits).toHaveLength(1);
    expect(transport.splits[0]).toMatchObject({
      cwd: "/workspace/project",
      direction: "down",
      focus: false,
    });
    expect(channel.startedPayload).toMatchObject({
      command: "bun test",
      printExitStatus: false,
    });
    const details = started.details as Record<string, unknown>;
    const paneId = details.pane_id as string;
    expect(widgets.has("pi-herdr-jobs")).toBe(true);

    // Output appears in the pane right before exit.
    transport.paneText.set(paneId, "12 pass\n1 fail\n");
    channel.emitExit(1);

    await waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]?.options).toEqual({
      deliverAs: "followUp",
      triggerTurn: true,
    });
    expect(messages[0]?.message.details).toMatchObject({
      event: "exited",
      exit_code: 1,
      pane_closed: true,
      status: "exited",
    });
    expect(messages[0]?.message.content).toContain("1 fail");
    expect(transport.closedPanes).toEqual([paneId]);
    // Auto-closed job removes itself from the live widget.
    expect(widgets.has("pi-herdr-jobs")).toBe(false);
  });

  test("matchMode=once wakes on first output match while keeping the job running", async () => {
    const transport = new FakeTransport();
    const channel = new FakeChannel();
    const { messages, runTool } = createHarness(transport, [channel]);

    const started = await runTool({
      action: "start",
      command: "bun dev",
      label: "dev server",
      match: "Listening on",
      matchMode: "once",
    });
    const paneId = (started.details as Record<string, unknown>).pane_id as string;

    transport.emit({
      data: {
        matched_line: "Listening on http://localhost:3000",
        pane_id: paneId,
        read: { revision: 2, text: "Starting...\nListening on http://localhost:3000\n" },
      },
      event: "pane.output_matched",
    });

    await waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]?.message.details).toMatchObject({
      event: "output_matched",
      match_count: 1,
      matched_lines: ["Listening on http://localhost:3000"],
      monitor_paused: true,
      status: "running",
    });

    // A second matching event is ignored in once mode.
    transport.emit({
      data: {
        matched_line: "Listening on http://localhost:3000",
        pane_id: paneId,
        read: { revision: 3, text: "Listening on http://localhost:3000\n" },
      },
      event: "pane.output_matched",
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(messages).toHaveLength(1);
  });

  test("matchMode=every deduplicates stale lines, enforces cooldown, and pauses at maxWakes", async () => {
    let clock = 10_000;
    const transport = new FakeTransport();
    const channel = new FakeChannel();
    const { messages, runTool } = createHarness(transport, [channel], {
      now: () => clock,
      outputPollMs: 10,
    });

    const started = await runTool({
      action: "start",
      command: "bun test --watch",
      cooldownSeconds: 5,
      label: "watch",
      matchMode: "every",
      maxWakes: 2,
      regex: "FAIL|ERROR",
    });
    const paneId = (started.details as Record<string, unknown>).pane_id as string;

    // First failure arrives via Herdr pane.output_matched.
    const snap1 = "running tests\nFAIL: test A\n";
    transport.paneText.set(paneId, snap1);
    transport.emit({
      data: {
        matched_line: "FAIL: test A",
        pane_id: paneId,
        read: { revision: 2, text: snap1 },
      },
      event: "pane.output_matched",
    });

    await waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]?.message.details).toMatchObject({
      event: "output_matched",
      match_count: 1,
      matched_lines: ["FAIL: test A"],
      monitor_paused: false,
    });

    // No new failure -> poll must NOT re-wake on stale "FAIL: test A".
    clock += 6_000;
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(messages).toHaveLength(1);

    // New failure inside cooldown (only 1s after last wake) is buffered until cooldown expires.
    clock = 11_000;
    transport.paneText.set(paneId, `${snap1}ERROR: test B\n`);
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(messages).toHaveLength(1);

    // Once cooldown expires, buffered match wakes and hits maxWakes=2 -> pauses monitor.
    clock = 16_000;
    await waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1]?.message.details).toMatchObject({
      event: "output_matched",
      match_count: 2,
      matched_lines: ["ERROR: test B"],
      monitor_paused: true,
    });
    expect(messages[1]?.message.content).toContain("maxWakes=2");

    // Further failures do not wake once paused.
    clock = 30_000;
    transport.paneText.set(paneId, `${snap1}ERROR: test B\nFAIL: test C\n`);
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(messages).toHaveLength(2);
  });

  test("stop retains the pane without duplicate wake; close stops and closes; external pane.closed wakes", async () => {
    const transport = new FakeTransport();
    const ch1 = new FakeChannel();
    const ch2 = new FakeChannel();
    const { messages, runTool } = createHarness(transport, [ch1, ch2]);

    const job1 = (
      await runTool({ action: "start", command: "sleep 60", label: "s1" })
    ).details as Record<string, unknown>;
    const id1 = job1.id as string;
    const pane1 = job1.pane_id as string;

    const stopped = await runTool({ action: "stop", id: id1 });
    expect(ch1.stopped).toBe(true);
    expect(stopped.details).toMatchObject({
      exit_code: 143,
      pane_closed: false,
      status: "stopped",
      stop_confirmed: true,
    });
    expect(transport.closedPanes).toEqual([]);
    expect(messages).toHaveLength(0);

    await runTool({ action: "close", id: id1 });
    expect(transport.closedPanes).toEqual([pane1]);

    // Second job closed externally by user in Herdr.
    const job2 = (
      await runTool({ action: "start", command: "sleep 60", label: "s2" })
    ).details as Record<string, unknown>;
    const pane2 = job2.pane_id as string;
    transport.emit({ data: { pane_id: pane2 }, event: "pane.closed" });

    await waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]?.message.details).toMatchObject({
      event: "closed",
      pane_closed: true,
      status: "closed",
    });
  });

  test("stays busy from each kind of wake until the turn that handles it settles", async () => {
    const transport = new FakeTransport();
    const exits = new FakeChannel();
    const dropped = new FakeChannel();
    const { busy, busyAtSend, hooks, messages, runTool, session } = createHarness(
      transport,
      [exits, new FakeChannel(), new FakeChannel(), new FakeChannel(), dropped]
    );
    const start = async (params: Partial<HerdrJobParameters> = {}) =>
      (await runTool({ action: "start", command: "make", ...params }))
        .details as Record<string, string>;
    const expectHeldUntilSettled = async (sends: number) => {
      await waitFor(() => expect(busyAtSend).toHaveLength(sends));
      expect(busyAtSend.at(-1)).toBe(true);
      hooks.get("message_start")!({
        message: { ...messages.at(-1)!.message, role: "custom" },
      });
      expect(busy).toEqual([true]);
      hooks.get("agent_settled")!({});
      expect(busy).toEqual([true, false]);
      busy.length = 0;
    };

    // A failed pane close must neither lose the wake nor hold busy.
    await start({ closeOnExit: true });
    vi.spyOn(transport, "closePane").mockRejectedValueOnce(new Error("no socket"));
    exits.emitExit(0);
    await expectHeldUntilSettled(1);

    const closed = await start();
    transport.emit({ data: { pane_id: closed.pane_id }, event: "pane.closed" });
    await expectHeldUntilSettled(2);

    const matched = await start({ match: "ready", wakeOnExit: false });
    transport.emit({
      data: { matched_line: "ready", pane_id: matched.pane_id },
      event: "pane.output_matched",
    });
    await expectHeldUntilSettled(3);

    await start({ timeoutSeconds: 0.05, wakeOnExit: false });
    expect(busy).toEqual([true]);
    await expectHeldUntilSettled(4);

    // Closing a job while its exit output is still being read drops the wake.
    const job = await start();
    dropped.emitExit(0);
    await runTool({ action: "close", id: job.id });
    expect(busy).toEqual([true, false]);
    expect(busyAtSend).toHaveLength(4);

    session.sendError = new Error("stale session");
    const failed = await start();
    transport.emit({ data: { pane_id: failed.pane_id }, event: "pane.closed" });
    await waitFor(() => expect(busyAtSend).toHaveLength(5));
    expect(busy).toEqual([true, false, true, false]);
  });

  test("unreadable saved jobs stay busy until their failure notice is handled", () => {
    const { busy, busyAtSend, ctx, hooks, messages } = createHarness(
      new FakeTransport(),
      [],
      { entries: [{ customType: SUSPENDED_JOBS_ENTRY_TYPE, data: {}, type: "custom" }] }
    );
    hooks.get("session_start")!({ reason: "reload" }, ctx);
    expect(busyAtSend).toEqual([true]);
    hooks.get("message_start")!({
      message: { ...messages[0]!.message, role: "custom" },
    });
    hooks.get("agent_settled")!({});
    expect(busy).toEqual([true, false]);
  });

  test("jobs survive /reload: core jobs resume their wakes and channel jobs report lost tracking", async () => {
    class CoreTransport extends FakeTransport {
      readonly runtime = "herdr-core" as const;
      startTerminal(options: { cwd: string; focus?: boolean; label: string }) {
        return this.createTab({ ...options, focus: false });
      }
    }
    const transport = new CoreTransport();
    const entries: unknown[] = [];
    const before = createHarness(transport, [], { entries });
    const started = (
      await before.runTool({
        action: "start",
        command: "bun dev",
        label: "dev",
        match: "ready",
        timeoutSeconds: 1,
      })
    ).details as Record<string, unknown>;
    const paneId = started.pane_id as string;

    before.hooks.get("session_shutdown")!({ reason: "reload" });
    transport.paneText.set(paneId, "ready\n");

    const after = createHarness(transport, [], { entries });
    after.hooks.get("session_start")!({ reason: "reload" }, after.ctx);
    await waitFor(() => {
      expect(after.messages.map(({ message }) => message.details)).toMatchObject([
        { event: "output_matched", id: started.id },
      ]);
    });
    await waitFor(() => {
      expect(after.messages[1]?.message.details).toMatchObject({
        event: "timeout",
      });
    });
    transport.emit({
      data: { exit_code: 3, pane_id: paneId },
      event: "pane.exited",
    });
    await waitFor(() => {
      expect(after.messages[2]?.message.details).toMatchObject({
        event: "exited",
        exit_code: 3,
        id: started.id,
      });
    });
    expect(before.messages).toHaveLength(0);

    // Starting another session must not resurrect jobs from the saved entry.
    const resumed = createHarness(transport, [], { entries });
    resumed.hooks.get("session_start")!({ reason: "resume" }, resumed.ctx);
    expect(resumed.widgets.size).toBe(0);

    const classic = new FakeTransport();
    const classicEntries: unknown[] = [];
    const classicBefore = createHarness(classic, [new FakeChannel()], {
      entries: classicEntries,
    });
    await classicBefore.runTool({ action: "start", command: "make" });
    classicBefore.hooks.get("session_shutdown")!({ reason: "reload" });
    const classicAfter = createHarness(classic, [], { entries: classicEntries });
    classicAfter.hooks.get("session_start")!({ reason: "reload" }, classicAfter.ctx);
    expect(classicAfter.messages.map(({ message }) => message.details)).toMatchObject([
      { event: "untracked", status: "untracked" },
    ]);
  });

  test("real local bootstrap round-trips exit codes, hides command from launchLine, and stops cleanly", async () => {
    const factory = createLocalJobChannelFactory();

    // 1. Exact non-zero exit code without exposing command/secrets in launchLine.
    const ch1 = await factory.create();
    activeCleanups.push(() => ch1.detach());
    expect(ch1.launchLine).not.toContain("SUPER_SECRET_TOKEN");

    const proc1 = spawn("/bin/sh", ["-c", ch1.launchLine], { stdio: "ignore" });
    activeCleanups.push(() => proc1.kill("SIGKILL"));

    await ch1.waitForConnect(5_000);
    let reportedExit: number | null | undefined;
    ch1.onExit(({ code }) => {
      reportedExit = code;
    });
    await ch1.start({
      command: "TOKEN=SUPER_SECRET_TOKEN; exit 7",
      cwd: process.cwd(),
      printExitStatus: false,
    });
    await waitFor(() => expect(reportedExit).toBe(7), 3_000);

    // 2. Graceful stop terminates a long-running child.
    const ch2 = await factory.create();
    activeCleanups.push(() => ch2.detach());
    const proc2 = spawn("/bin/sh", ["-c", ch2.launchLine], { stdio: "ignore" });
    activeCleanups.push(() => proc2.kill("SIGKILL"));

    await ch2.waitForConnect(5_000);
    await ch2.start({
      command: "sleep 30",
      cwd: process.cwd(),
      printExitStatus: false,
    });
    const stopResult = await ch2.stop(4_000);
    expect(stopResult.confirmed).toBe(true);
    expect(stopResult.code).not.toBe(0);
  });

  test("round-trips Herdr Unix socket requests and supports /herdr-jobs completions and widget rendering", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-herdr-jobs-test-"));
    cleanupPaths.push(dir);
    const socketPath = join(dir, "herdr.sock");

    const server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf-8");
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
          const req = JSON.parse(line) as { id: string; method: string; params: any };
          if (req.method === "pane.read") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                result: {
                  read: {
                    format: "text",
                    pane_id: req.params.pane_id,
                    revision: 4,
                    source: req.params.source,
                    tab_id: "w1:t1",
                    text: "hello from herdr\n",
                    truncated: false,
                    workspace_id: "w1",
                  },
                  type: "pane_read",
                },
              })}\n`
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    activeCleanups.push(() => server.close());

    const realTransport = createJobTransport({
      HERDR_ENV: "1",
      HERDR_SOCKET_PATH: socketPath,
    });
    const read = await realTransport.readPane("w1:p9", { lines: 20 });
    expect(read).toMatchObject({
      pane_id: "w1:p9",
      revision: 4,
      text: "hello from herdr\n",
    });

    // Verify /herdr-jobs dynamic completions and widget rendering.
    const fakeTransport = new FakeTransport();
    const { commands, runTool } = createHarness(fakeTransport, [
      new FakeChannel(),
    ]);
    const started = (
      await runTool({ action: "start", command: "bun dev", label: "dev" })
    ).details as Record<string, unknown>;
    const jobId = started.id as string;

    const cmd = commands.get("herdr-jobs")!;
    const subCompletions = cmd.getArgumentCompletions?.("st") as Array<{
      value: string;
    }>;
    expect(subCompletions.map((c) => c.value)).toEqual([
      "start ",
      "status",
      "stop ",
    ]);

    const idCompletions = cmd.getArgumentCompletions?.("stop ") as Array<{
      value: string;
    }>;
    expect(idCompletions).toEqual([
      expect.objectContaining({ value: `stop ${jobId}` }),
    ]);

    const lines = renderHerdrJobsWidget(
      [
        {
          exitCode: null,
          id: jobId,
          label: "dev",
          maxWakes: 5,
          monitorActive: true,
          paneId: "w1:p2",
          startedAt: 1_000,
          status: "running",
          wakeCount: 1,
        },
      ],
      16_000,
      72,
      plainTheme
    );
    expect(lines.join("\n")).toContain("HERDR JOBS");
    expect(lines.join("\n")).toContain("dev");
    expect(lines.join("\n")).toContain("[1/5]");
  });

  test("round-trips herdr-core JSON-RPC jobs lifecycle, output match polling, send/read, and exit wake", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-herdr-jobs-core-"));
    cleanupPaths.push(dir);
    const socketPath = join(dir, "hc.sock");

    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let subscriberSocket: net.Socket | undefined;
    let screenText = "starting server...\n";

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
            params: Record<string, unknown>;
          };
          expect(req.jsonrpc).toBe("2.0");
          calls.push({ method: req.method, params: req.params });

          if (req.method === "terminal.run") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: {
                  address: "t42",
                  argv: ["sh", "-c", req.params.line],
                  cols: 200,
                  created_ms: 1,
                  cwd: req.params.cwd,
                  labels: req.params.labels ?? {},
                  name: null,
                  rows: 120,
                  screen: "exact",
                  state: "live",
                  title: "",
                  turn: 0,
                },
              })}\n`
            );
          } else if (req.method === "events.subscribe") {
            subscriberSocket = socket;
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: {
                  channel: null,
                  seq: 1,
                  terminals: [{ address: "t42", state: "live" }],
                },
              })}\n`
            );
          } else if (req.method === "terminal.read") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: { complete: true, how: "screen", text: screenText },
              })}\n`
            );
          } else if (req.method === "terminal.send") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: { started: null, status: null, turn: 0 },
              })}\n`
            );
          } else if (req.method === "terminal.keys") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: { status: null, turn: 0 },
              })}\n`
            );
          } else if (req.method === "terminal.get") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: {
                  address: "t42",
                  cwd: "/tmp",
                  labels: {},
                  state: "live",
                },
              })}\n`
            );
          } else if (req.method === "terminal.kill") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: {
                  address: "t42",
                  exit_code: 0,
                  state: "finished",
                },
              })}\n`
            );
          } else if (req.method === "terminal.rm") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: { removed: "t42" },
              })}\n`
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    activeCleanups.push(() => server.close());

    const coreEnv = {
      HC_TERMINAL_ID: "t1",
      HC_TERMINAL_SOCKET: socketPath,
    };
    const coreTransport = createJobTransport(coreEnv, {
      runHerdrApp: async () => null,
    });
    expect(coreTransport.runtime).toBe("herdr-core");
    expect(coreTransport.isAvailable()).toBe(true);

    const { messages, runTool } = createHarness(coreTransport, [], {
      outputPollMs: 15,
    });

    const started = (
      await runTool({
        action: "start",
        closeOnExit: true,
        command: "bun dev",
        label: "dev",
        match: "Listening on",
        matchMode: "once",
      })
    ).details as Record<string, unknown>;
    const jobId = started.id as string;
    expect(started.pane_id).toBe("t42");
    expect(
      calls.some(
        (call) =>
          call.method === "terminal.run" && call.params.line === "bun dev"
      )
    ).toBe(true);

    screenText = "starting server...\nListening on http://localhost:3000\n";
    await waitFor(() => {
      expect(messages).toHaveLength(1);
    });
    expect(messages[0]?.message.details).toMatchObject({
      event: "output_matched",
      id: jobId,
    });

    await runTool({ action: "send", id: jobId, text: "rs" });
    await runTool({ action: "send", id: jobId, keys: ["ctrl+c"] });
    expect(
      calls.some(
        (call) =>
          call.method === "terminal.send" &&
          call.params.terminal === "t42" &&
          call.params.text === "rs"
      )
    ).toBe(true);
    expect(
      calls.some(
        (call) =>
          call.method === "terminal.keys" &&
          call.params.terminal === "t42" &&
          Array.isArray(call.params.keys) &&
          call.params.keys[0] === "ctrl+c"
      )
    ).toBe(true);

    subscriberSocket!.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: {
          data: { exit_code: 0, finished_ms: 5, reason: "exited", signal: null },
          seq: 2,
          terminal: "t42",
          type: "finished",
        },
      })}\n`
    );

    await waitFor(() => {
      expect(messages).toHaveLength(2);
    });
    expect(messages[1]?.message.details).toMatchObject({
      event: "exited",
      exit_code: 0,
      id: jobId,
      pane_closed: true,
    });
    expect(
      calls.some(
        (call) => call.method === "terminal.rm" && call.params.terminal === "t42"
      )
    ).toBe(true);
  });

  test("uses herdr-app for visible placement when available and falls back to hc-tui labels otherwise", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-herdr-jobs-app-"));
    cleanupPaths.push(dir);
    const socketPath = join(dir, "hc.sock");

    const coreCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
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
            method: string;
            params: Record<string, unknown>;
          };
          coreCalls.push({ method: req.method, params: req.params });
          if (req.method === "terminal.label") {
            socket.write(`${JSON.stringify({ id: req.id, jsonrpc: "2.0", result: {} })}\n`);
          } else if (req.method === "terminal.get") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: {
                  address: "t1",
                  cwd: "/tmp",
                  labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
                  state: "live",
                },
              })}\n`
            );
          } else if (req.method === "terminal.run") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: {
                  address: "t99",
                  cwd: req.params.cwd,
                  labels: req.params.labels ?? {},
                  state: "live",
                },
              })}\n`
            );
          } else if (req.method === "terminal.kill") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: { address: req.params.terminal, exit_code: 0, state: "finished" },
              })}\n`
            );
          } else if (req.method === "terminal.rm") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: { removed: req.params.terminal },
              })}\n`
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    activeCleanups.push(() => server.close());

    const appLsPayload = {
      spaces: [
        {
          active: true,
          id: "sp_focused",
          name: "other-space",
          tabs: [
            {
              active: true,
              id: "tb_focused",
              terminals: [
                { pane: "p_focused", sub_agents: [], terminal: "t_other" },
              ],
            },
          ],
        },
        {
          active: false,
          id: "sp1",
          name: "origin-space",
          tabs: [
            {
              active: true,
              id: "tb1",
              terminals: [
                { pane: "p1", sub_agents: ["t1_sub"], terminal: "t1" },
              ],
            },
          ],
        },
      ],
    };

    const appCalls: Array<readonly string[]> = [];
    const withApp = createJobTransport(
      { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: socketPath },
      {
        runHerdrApp: async (args) => {
          appCalls.push(args);
          if (args[0] === "ls") {
            return JSON.stringify(appLsPayload);
          }
          if (args[1] === "pane.split") {
            return JSON.stringify({ pane: "p12", terminal: "t50" });
          }
          return JSON.stringify({ ok: true });
        },
      }
    );

    const opened = await withApp.startTerminal!({
      command: "bun dev",
      cwd: "/tmp",
      focus: false,
      label: "dev",
      parent: "t1",
      placement: "down",
    });
    expect(opened.pane_id).toBe("t50");
    expect(opened.workspace_id).toBe("sp1");
    expect(opened.tab_id).toBe("tb1");
    const splitCall = appCalls.find((args) => args[1] === "pane.split");
    expect(splitCall).toBeDefined();
    expect(JSON.parse(splitCall![2]!)).toMatchObject({
      direction: "down",
      pane: "p1",
    });
    const renameCall = appCalls.find((args) => args[1] === "pane.rename");
    expect(renameCall).toBeDefined();
    expect(JSON.parse(renameCall![2]!)).toEqual({ name: "dev", pane: "p12" });
    expect(appCalls.some((args) => args[1] === "pane.focus")).toBe(false);
    expect(appCalls.some((args) => args[1] === "terminal.open")).toBe(false);

    await withApp.closePane("t50");
    expect(appCalls.some((args) => args[1] === "pane.close")).toBe(true);

    // placement="tab" targets the originating agent's space rather than the focused space.
    // It must run in core, not through tab.new: that wraps the command in a shell that
    // outlives it, so the job would never report its exit.
    appCalls.length = 0;
    coreCalls.length = 0;
    const tabbed = await withApp.startTerminal!({
      command: "bun dev",
      cwd: "/tmp",
      focus: false,
      label: "dev-tab",
      parent: "t1",
      placement: "tab",
    });
    expect(tabbed.pane_id).toBe("t99");
    expect(tabbed.workspace_id).toBe("sp1");
    expect(appCalls.some((args) => args[1] === "tab.new")).toBe(false);
    const tabRun = coreCalls.find((c) => c.method === "terminal.run");
    expect(tabRun?.params).toMatchObject({
      cwd: "/tmp",
      labels: { "herdr.space": "sp1", "herdr.tab": tabbed.tab_id },
      line: "bun dev",
      no_parent: true,
    });
    await waitFor(() => {
      const tabRename = appCalls.find((args) => args[1] === "tab.rename");
      expect(JSON.parse(tabRename![2]!)).toEqual({
        id: tabbed.tab_id,
        name: "dev-tab",
      });
    });

    // Sub-agents listed under a parent terminal resolve to that parent's pane and space.
    appCalls.length = 0;
    const fromSubAgent = await withApp.startTerminal!({
      command: "bun test",
      cwd: "/tmp",
      focus: true,
      label: "sub-test",
      parent: "t1_sub",
      placement: "right",
    });
    expect(fromSubAgent.pane_id).toBe("t50");
    const subSplitCall = appCalls.find((args) => args[1] === "pane.split");
    expect(JSON.parse(subSplitCall![2]!)).toMatchObject({
      direction: "right",
      pane: "p1",
    });
    expect(appCalls.some((args) => args[1] === "pane.focus")).toBe(true);

    // If the originating terminal is not in `herdr-app ls`, fall back to a tab in its `herdr.space` label.
    const labelOnlyCalls: Array<readonly string[]> = [];
    const withLabelFallback = createJobTransport(
      { HC_TERMINAL_ID: "t_unlisted", HC_TERMINAL_SOCKET: socketPath },
      {
        runHerdrApp: async (args) => {
          labelOnlyCalls.push(args);
          if (args[0] === "ls") return JSON.stringify({ spaces: [] });
          return JSON.stringify({ ok: true });
        },
      }
    );
    const labelOpened = await withLabelFallback.startTerminal!({
      command: "bun test",
      cwd: "/tmp",
      focus: false,
      label: "label-fallback",
      parent: "t_unlisted",
      placement: "right",
    });
    expect(labelOpened.pane_id).toBe("t99");
    expect(labelOpened.workspace_id).toBe("sp1");
    expect(labelOnlyCalls.some((args) => args[1] === "terminal.open")).toBe(false);
    expect(labelOnlyCalls.some((args) => args[1] === "tab.new")).toBe(false);

    // Without herdr-app, explicit placement inherits parent herdr.space/herdr.tab for hc-tui.
    coreCalls.length = 0;
    const withoutApp = createJobTransport(
      { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: socketPath },
      { runHerdrApp: async () => null }
    );
    const fallback = await withoutApp.startTerminal!({
      command: "bun test",
      cwd: "/tmp",
      label: "tests",
      parent: "t1",
      placement: "right",
    });
    expect(fallback.pane_id).toBe("t99");
    const runCall = coreCalls.find((c) => c.method === "terminal.run");
    expect(runCall?.params.labels).toMatchObject({
      "herdr.space": "sp1",
      "herdr.tab": "tb1",
      "pi.herdr_job": "tests",
    });
  });

  test("registers a compact herdr-job message renderer with collapsed previews and expanded output", async () => {
    const transport = new FakeTransport();
    const channel = new FakeChannel();
    const { messageRenderers, messages, runTool } = createHarness(transport, [
      channel,
    ]);
    const renderer = messageRenderers.get("herdr-job");
    expect(renderer).toBeDefined();

    const started = (
      await runTool({
        action: "start",
        command: "mise exec dev",
        label: "paint-dev-fonts",
        match: "5199",
        matchMode: "once",
      })
    ).details as Record<string, unknown>;
    const paneId = started.pane_id as string;

    transport.emit({
      data: {
        matched_line: "Local: http://localhost:5199/",
        pane_id: paneId,
        read: {
          revision: 2,
          text: "starting...\nLocal: http://localhost:5199/\n",
        },
      },
      event: "pane.output_matched",
    });
    await waitFor(() => expect(messages).toHaveLength(1));

    transport.paneText.set(paneId, "line 1\n/bin/sh: mise: command not found\n");
    channel.emitExit(127);
    await waitFor(() => expect(messages).toHaveLength(2));

    const renderOpts = (expanded: boolean): MessageRenderOptions => ({
      expanded,
      keyHint: (_action, desc) => desc,
      keyText: () => "ctrl+o",
      outputPad: 0,
    });
    const toCustomMessage = (
      sent: SentMessage
    ): Parameters<MessageRenderer>[0] => ({
      content: sent.message.content,
      customType: sent.message.customType,
      details: sent.message.details,
      display: sent.message.display,
      role: "custom",
      timestamp: Date.now(),
    });

    const matchCollapsed = renderer!(
      toCustomMessage(messages[0]!),
      renderOpts(false),
      plainTheme
    )!
      .render(120)
      .join("\n");
    expect(matchCollapsed).toContain("paint-dev-fonts");
    expect(matchCollapsed).toContain('matched match="5199" (1/1)');
    expect(matchCollapsed).toContain("Local: http://localhost:5199/");
    expect(matchCollapsed).not.toContain('"event":');
    expect(matchCollapsed).not.toContain("workspace_id");

    const exitCollapsed = renderer!(
      toCustomMessage(messages[1]!),
      renderOpts(false),
      plainTheme
    )!
      .render(120)
      .join("\n");
    expect(exitCollapsed).toContain("paint-dev-fonts");
    expect(exitCollapsed).toContain("exit 127");
    expect(exitCollapsed).toContain("/bin/sh: mise: command not found");
    expect(exitCollapsed).not.toContain('"event":');

    const exitExpanded = renderer!(
      toCustomMessage(messages[1]!),
      renderOpts(true),
      plainTheme
    )!
      .render(120)
      .join("\n");
    expect(exitExpanded).toContain("/workspace/project");
    expect(exitExpanded).toContain("line 1");
    expect(exitExpanded).toContain("/bin/sh: mise: command not found");
  });

  test("deduplicates concurrent exit events and reports immediate herdr-core exit inline without queuing a stale wake", async () => {
    // 1. Concurrent exit events while readPane is still in flight emit only one wake.
    const slowTransport = new FakeTransport();
    let releaseRead: (() => void) | undefined;
    slowTransport.readPane = async (paneId) => {
      await new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      return {
        pane_id: paneId,
        revision: 1,
        text: "boom\n",
        truncated: false,
      };
    };
    const channel = new FakeChannel();
    const { messages, runTool } = createHarness(slowTransport, [channel]);
    await runTool({ action: "start", command: "false", label: "dup-check" });

    channel.emitExit(1);
    channel.emitExit(1);
    await waitFor(() => expect(releaseRead).toBeDefined());
    releaseRead!();

    await waitFor(() => expect(messages).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(messages).toHaveLength(1);

    // 2. A herdr-core command that already exited by the time events.subscribe responds
    // reports the exit immediately in the start result instead of queuing a stale follow-up.
    const dir = mkdtempSync(join(tmpdir(), "pi-herdr-jobs-fast-exit-"));
    cleanupPaths.push(dir);
    const socketPath = join(dir, "hc.sock");

    const server = net.createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf-8");
        let idx = buffer.indexOf("\n");
        while (idx !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf("\n");
          const req = JSON.parse(line) as { id: string; method: string };
          if (req.method === "terminal.run") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: { address: "t77", cwd: "/tmp", labels: {}, state: "live" },
              })}\n`
            );
          } else if (req.method === "events.subscribe") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: {
                  channel: null,
                  seq: 1,
                  terminals: [{ address: "t77", exit_code: 127, state: "finished" }],
                },
              })}\n`
            );
          } else if (req.method === "terminal.read") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: {
                  complete: true,
                  how: "screen",
                  text: "/bin/sh: mise: command not found\n",
                },
              })}\n`
            );
          } else if (req.method === "terminal.get") {
            socket.write(
              `${JSON.stringify({
                id: req.id,
                jsonrpc: "2.0",
                result: {
                  address: "t77",
                  cwd: "/tmp",
                  exit_code: 127,
                  labels: {},
                  state: "finished",
                },
              })}\n`
            );
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    activeCleanups.push(() => server.close());

    const coreTransport = createJobTransport(
      { HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: socketPath },
      { runHerdrApp: async () => null }
    );
    const fastHarness = createHarness(coreTransport, []);
    const result = await fastHarness.runTool({
      action: "start",
      command: "mise exec dev",
      label: "paint-dev-fonts",
    });

    expect((result.content[0] as { text: string }).text).toContain(
      "exited immediately with status 127"
    );
    expect((result.content[0] as { text: string }).text).toContain(
      "/bin/sh: mise: command not found"
    );
    expect(result.details).toMatchObject({ exit_code: 127, status: "exited" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fastHarness.messages).toHaveLength(0);
  });
});
