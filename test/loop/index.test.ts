import { afterEach, describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import loopExtension, {
  DEFAULT_LOOP_RETRIES,
  LOOP_RUN_ID_ENV,
  LOOP_STATE_ENTRY,
  formatLoopStatus,
  formatLoopWidget,
  parseLoopCommand,
  parseLoopDuration,
  parseLoopTimeframe,
  readLoopState,
  type LoopState,
} from "../../extensions/loop/index.ts";
import { registerHerdrJobs } from "../../extensions/herdr-jobs/index.ts";
import { registerHerdrWatch } from "../../extensions/herdr-watch/index.ts";

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

type TestEntry = { type: "custom"; customType: string; data: unknown };

type Manager = {
  id: string;
  file: string;
  entries: TestEntry[];
  getSessionId: () => string;
  getSessionFile: () => string;
  getBranch: () => TestEntry[];
  appendCustomEntry: (customType: string, data: unknown) => void;
};

type Harness = ReturnType<typeof createHarness>;
const harnessCleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of harnessCleanups.splice(0)) cleanup(); });

function manager(id: string, file: string, entries: TestEntry[] = []): Manager {
  const value: Manager = {
    id,
    file,
    entries,
    getSessionId: () => value.id,
    getSessionFile: () => value.file,
    getBranch: () => value.entries,
    appendCustomEntry: (customType, data) => value.entries.push({ type: "custom", customType, data }),
  };
  return value;
}

function stateOf(value: Manager): LoopState | undefined {
  return readLoopState(value.entries);
}

function createHarness(options: {
  cancelReplacement?: boolean;
  beforeWithSession?: (manager: Manager, replacementNumber: number) => void;
  modelAvailable?: boolean;
  subagents?: boolean;
} = {}) {
  delete (globalThis as any)[Symbol.for("@agegr/pi-web/session-liveness/v1")];
  const handlers = new Map<string, (...args: any[]) => any>();
  let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const notifications: string[] = [];
  const widgets: Array<{ key: string; value: unknown }> = [];
  const prompts: string[] = [];
  const promptOptions: Array<{ expandPromptTemplates?: boolean; deliverAs?: "followUp" | "steer" } | undefined> = [];
  const parents: Array<string | undefined> = [];
  const herdrEvents: unknown[] = [];
  const eventListeners = new Map<string, Array<(value: unknown) => void>>();
  let current = manager("session-0", "/tmp/session-0.jsonl", [
    { type: "custom", customType: "unrelated", data: { keep: true } },
  ]);
  let replacementNumber = 0;
  let idle = true;
  let pendingMessages = false;
  let subagentProvider = options.subagents === true;
  let subagentQueries = 0;
  const subagentWork = new Map<string, string[]>();
  let abortCount = 0;
  let widgetRenderRequests = 0;
  let activeContext: ExtensionCommandContext;
  let selectedModel: { provider: string; id: string } | undefined;
  const models = [{ provider: "test", id: "default" }, { provider: "test", id: "custom" }];
  const selectedModels: string[] = [];
  let thinkingLevel: "off" | "low" | "high" = "low";
  const selectedThinkingLevels: string[] = [];

  const ui = {
    setWidget: (key: string, value: unknown) => widgets.push({ key, value }),
    notify: (message: string) => notifications.push(message),
    setEditorText: () => {},
  };

  const contextFor = (value: Manager): ExtensionCommandContext => ({
    cwd: "/repo",
    mode: "tui",
    hasUI: true,
    ui,
    sessionManager: value,
    modelRegistry: { find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id) },
    get model() { return selectedModel; },
    scopedModels: [],
    isIdle: () => idle,
    isProjectTrusted: () => true,
    signal: undefined,
    abort: () => { abortCount += 1; },
    hasPendingMessages: () => pendingMessages,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: () => {},
    getSystemPrompt: () => "",
    getSystemPromptOptions: () => ({ cwd: "/repo" }),
    sendUserMessage: async (
      content: string,
      options?: { expandPromptTemplates?: boolean },
    ) => {
      if (options?.expandPromptTemplates && content.startsWith("/loop ")) {
        await command?.handler(content.slice("/loop ".length), activeContext);
        return;
      }
      prompts.push(content);
      promptOptions.push(options);
    },
    waitForIdle: async () => {},
    newSession: async () => ({ cancelled: false }),
    fork: async () => ({ cancelled: false }),
    navigateTree: async () => ({ cancelled: false }),
    switchSession: async () => ({ cancelled: false }),
    reload: async () => {},
  } as unknown as ExtensionCommandContext);

  const pi = {
    on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
    events: {
      on: (name: string, listener: (value: unknown) => void) => {
        const listeners = eventListeners.get(name) ?? [];
        listeners.push(listener);
        eventListeners.set(name, listeners);
        return () => { eventListeners.set(name, listeners.filter((item) => item !== listener)); };
      },
      emit: (name: string, value: unknown) => {
        if (name === "herdr:blocked") herdrEvents.push(value);
        for (const listener of eventListeners.get(name) ?? []) listener(value);
      },
    },
    registerCommand: (_name: string, value: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
      command = value;
    },
    registerTool: (value: Parameters<ExtensionAPI["registerTool"]>[0]) => {
      tools.set(value.name, value);
    },
    appendEntry: (customType: string, data: unknown) => current.entries.push({ type: "custom", customType, data }),
    setModel: async (model: { provider: string; id: string }) => {
      if (options.modelAvailable === false && model.id === "custom") return false;
      selectedModel = model;
      thinkingLevel = "low"; // Model selection applies the new session's default effort.
      selectedModels.push(model.id);
      return true;
    },
    getThinkingLevel: () => thinkingLevel,
    setThinkingLevel: (level: "off" | "low" | "high") => {
      thinkingLevel = level;
      selectedThinkingLevels.push(level);
    },
    sendUserMessage: (content: string, opts?: { expandPromptTemplates?: boolean }) => {
      if (opts?.expandPromptTemplates && content.startsWith("/loop ")) {
        const [, ...args] = content.slice(1).split(" ");
        void command?.handler(args.join(" "), activeContext);
      } else {
        prompts.push(content);
        promptOptions.push(opts);
      }
    },
  } as unknown as ExtensionAPI;

  const originalNewSession = async (opts?: {
    parentSession?: string;
    setup?: (sessionManager: Manager) => Promise<void>;
    withSession?: (ctx: ExtensionCommandContext) => Promise<void>;
  }) => {
    parents.push(opts?.parentSession);
    if (options.cancelReplacement) return { cancelled: true };
    const next = manager(`session-${++replacementNumber}`, `/tmp/session-${replacementNumber}.jsonl`);
    selectedModel = models[0];
    thinkingLevel = "low";
    const nextContext = contextFor(next);
    (nextContext as any).newSession = originalNewSession;
    current = next;
    activeContext = nextContext;
    registerSubagentProvider();
    handlers.get("session_start")?.({ reason: "new" }, nextContext);
    await opts?.setup?.(next);
    options.beforeWithSession?.(next, replacementNumber);
    await opts?.withSession?.(nextContext);
    return { cancelled: false };
  };

  loopExtension(pi);
  const registry = (globalThis as any)[Symbol.for("@agegr/pi-web/session-liveness/v1")];
  let releaseSubagentProvider: (() => void) | undefined;
  function registerSubagentProvider() {
    releaseSubagentProvider?.();
    releaseSubagentProvider = undefined;
    if (!subagentProvider) return;
    const sessionId = current.id;
    releaseSubagentProvider = registry.register({
      name: "pi-subagents", sessionId,
      isActive: () => { subagentQueries++; return (subagentWork.get(sessionId)?.length ?? 0) > 0; },
    });
  }
  registerSubagentProvider();
  harnessCleanups.push(() => {
    handlers.get("session_shutdown")?.({ reason: "quit" }, activeContext);
    releaseSubagentProvider?.();
  });
  const initialContext = contextFor(current);
  activeContext = initialContext;
  (initialContext as any).newSession = originalNewSession;

  return {
    handlers,
    command: command!,
    tool: tools.get("loop_pause")!,
    resumeTool: tools.get("loop_resume")!,
    context: initialContext,
    get current() {
      return current;
    },
    notifications,
    widgets,
    prompts,
    promptOptions,
    parents,
    herdrEvents,
    emit: (name: string, value: unknown) => pi.events.emit(name, value),
    selectedModels,
    selectedThinkingLevels,
    get thinkingLevel() { return thinkingLevel; },
    selectThinkingLevel: (level: "off" | "low" | "high") => { thinkingLevel = level; },
    selectModel: (id: string) => { selectedModel = models.find((model) => model.id === id); },
    get abortCount() {
      return abortCount;
    },
    get widgetRenderRequests() {
      return widgetRenderRequests;
    },
    requestWidgetRender: () => { widgetRenderRequests += 1; },
    get subagentQueries() { return subagentQueries; },
    setSubagentWork: (work: string[], sessionId = current.id, announce = true) => {
      subagentWork.set(sessionId, work);
      if (announce) pi.events.emit("subagent:async-complete", { sessionId });
    },
    setSubagentProvider: (available: boolean) => { subagentProvider = available; registerSubagentProvider(); },
    setPendingMessages: (pending: boolean) => { pendingMessages = pending; },
    settle: async () => {
      idle = true;
      handlers.get("agent_settled")?.({}, activeContext);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    agentStart: () => {
      idle = false;
      const result = handlers.get("before_agent_start")?.({
        prompt: prompts.at(-1) ?? "",
        systemPrompt: "base prompt",
        systemPromptOptions: {},
      }, activeContext);
      handlers.get("agent_start")?.({}, activeContext);
      return result;
    },
    setIdle: (value: boolean) => { idle = value; },
    messageEnd: (stopReason: "stop" | "error" | "aborted", errorMessage?: string) =>
      handlers.get("message_end")?.({ message: { role: "assistant", stopReason, errorMessage } }, activeContext),
    agentEnd: (stopReason: "stop" | "error" | "aborted", errorMessage?: string) =>
      handlers.get("agent_end")?.({ messages: [{ role: "assistant", stopReason, errorMessage }] }, activeContext),
    sessionStart: async (reason: "startup" | "reload" | "resume") => {
      handlers.get("session_start")?.({ reason }, activeContext);
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    sessionShutdown: (reason: "quit" | "reload") => {
      handlers.get("session_shutdown")?.({ reason }, activeContext);
    },
    setState: (patch: Partial<LoopState>) => {
      const state = stateOf(current);
      if (!state) throw new Error("loop state is unavailable");
      current.appendCustomEntry(LOOP_STATE_ENTRY, { ...state, ...patch });
    },
    commandContext: () => activeContext,
    state: () => stateOf(current),
  };
}

// The harness above cannot override the method created as an object literal in
// a type-safe way, so use a small adapter that installs the new-session method
// before command execution.
function commandContext(harness: Harness): ExtensionCommandContext {
  return harness.commandContext();
}

function latestWidgetLines(harness: Harness, width = 80): string[] | undefined {
  const value = harness.widgets.at(-1)?.value;
  if (Array.isArray(value)) return value as string[];
  if (typeof value !== "function") return undefined;
  return (value({ requestRender: harness.requestWidgetRender }, plainTheme) as { render: (width: number) => string[] }).render(width);
}

describe("loop parser and state", () => {
  test("parses starts, retunes, controls, and rejects ambiguous input", () => {
    expect(parseLoopCommand("3 fix the failing tests")).toEqual({
      kind: "start",
      count: 3,
      delay: 0,
      prompt: "fix the failing tests",
    });
    expect(parseLoopCommand("3 --delay 2s fix the failing tests")).toEqual({
      kind: "start",
      count: 3,
      delay: 2_000,
      prompt: "fix the failing tests",
    });
    expect(parseLoopCommand("for 4h --delay 5m watch the queue")).toEqual({
      kind: "startTimed",
      duration: 4 * 60 * 60 * 1_000,
      delay: 5 * 60 * 1_000,
      prompt: "watch the queue",
    });
    expect(parseLoopCommand("time 2h")).toEqual({ kind: "time", duration: 2 * 60 * 60 * 1_000 });
    expect(parseLoopCommand("delay 1m")).toEqual({ kind: "delay", delay: 60_000 });
    expect(parseLoopCommand("delay off")).toEqual({ kind: "delay", delay: 0 });
    expect(parseLoopDuration("1000ms")).toBe(1_000);
    expect(parseLoopDuration("1.5s")).toBe(1_500);
    expect(parseLoopTimeframe("2d")).toBe(2 * 24 * 60 * 60 * 1_000);
    expect(parseLoopCommand("4")).toEqual({ kind: "retune", count: 4 });
    expect(parseLoopCommand("+2")).toEqual({ kind: "adjust", delta: 2 });
    expect(parseLoopCommand("-1")).toEqual({ kind: "adjust", delta: -1 });
    expect(parseLoopCommand("prompt focus on tests")).toEqual({
      kind: "replacePrompt",
      prompt: "focus on tests",
    });
    expect(parseLoopCommand("append preserve the public API")).toEqual({
      kind: "appendPrompt",
      prompt: "preserve the public API",
    });
    expect(parseLoopCommand("status")).toEqual({ kind: "status" });
    expect(parseLoopCommand("pause")).toEqual({ kind: "pauseAtBoundary" });
    expect(parseLoopCommand("next")).toEqual({ kind: "next" });
    expect(parseLoopCommand("end")).toEqual({ kind: "end" });
    expect(parseLoopCommand("")).toEqual({ kind: "end" });
    expect(() => parseLoopCommand("stop")).toThrow("expected a positive count or a loop command");
    expect(() => parseLoopCommand("0 prompt")).toThrow("positive integer");
    expect(() => parseLoopCommand("+0")).toThrow("positive integer");
    expect(() => parseLoopCommand("-2 prompt")).toThrow("adjustment");
    expect(() => parseLoopCommand("2.5 prompt")).toThrow("positive integer");
    expect(() => parseLoopCommand("status now")).toThrow("does not accept");
    expect(() => parseLoopCommand("pause now")).toThrow("does not accept");
    expect(() => parseLoopCommand("next now")).toThrow("does not accept");
    expect(() => parseLoopCommand("prompt")).toThrow("requires text");
    expect(() => parseLoopCommand("append")).toThrow("requires text");
    expect(() => parseLoopCommand("time")).toThrow("requires one duration");
    expect(() => parseLoopCommand("time 31d")).toThrow("30d");
    expect(() => parseLoopCommand("delay")).toThrow("requires one duration");
    expect(() => parseLoopCommand("delay 999ms")).toThrow("at least 1s");
    expect(() => parseLoopCommand("delay 25h")).toThrow("24h");
    expect(() => parseLoopCommand("3 --delay nope fix")).toThrow("duration");
    expect(() => parseLoopCommand("3 --delay 1s")).toThrow("prompt");
    for (const args of ["for 4h watch the queue", "for 4h --delay off watch the queue", "for 4h --delay=off watch the queue"]) {
      expect(parseLoopCommand(args)).toEqual({
        kind: "startTimed",
        duration: 4 * 60 * 60 * 1_000,
        delay: 0,
        prompt: "watch the queue",
      });
    }
    expect(() => parseLoopCommand("for 4h")).toThrow("<prompt>");
    expect(() => parseLoopCommand("for 4h --delay")).toThrow("duration and prompt");
    expect(() => parseLoopCommand("for 4h --delay=off")).toThrow("prompt");
    expect(() => parseLoopCommand("for 4h --delay nope work")).toThrow("duration");
    expect(() => parseLoopCommand("for 31d work")).toThrow("30d");
    expect(() => parseLoopCommand("for 31d --delay 1h watch the queue")).toThrow("30d");
  });

  test("completes public controls and common iteration counts", () => {
    const { command } = createHarness();
    expect(command.getArgumentCompletions?.("st")).toEqual([
      { value: "status", label: "status", description: "Show the current loop state" },
    ]);
    expect(command.getArgumentCompletions?.("")).toContainEqual(
      { value: "end", label: "end", description: "End the loop gracefully" },
    );
    expect(command.getArgumentCompletions?.("pa")).toEqual([
      { value: "pause", label: "pause", description: "Pause after the active iteration settles" },
    ]);
    expect(command.getArgumentCompletions?.("3")).toEqual([
      { value: "3 ", label: "3 <prompt>", description: "Run a prompt three times" },
    ]);
    expect(command.getArgumentCompletions?.("+")).toEqual([
      { value: "+1", label: "+1", description: "Add one future iteration" },
    ]);
    expect(command.getArgumentCompletions?.("ap")).toEqual([
      { value: "append ", label: "append <text>", description: "Append to the future loop prompt" },
    ]);
    expect(command.getArgumentCompletions?.("ne")).toEqual([
      { value: "next", label: "next", description: "Skip a paused iteration and start the next one" },
    ]);
    expect(command.getArgumentCompletions?.("time ")).toContainEqual({
      value: "time 4h",
      label: "time 4h",
      description: "Switch to timed mode or reset the remaining time",
    });
    expect(command.getArgumentCompletions?.("delay ")).toContainEqual({
      value: "delay off",
      label: "delay off",
      description: "Set the delay between settled iterations",
    });
    expect(command.getArgumentCompletions?.("3 --delay ")).toContainEqual({
      value: "3 --delay 1s",
      label: "3 --delay 1s",
      description: "Set the delay between settled iterations",
    });
    expect(command.getArgumentCompletions?.("fo")).toContainEqual({
      value: "for ",
      label: "for <duration> [--delay <duration>] <prompt>",
      description: "Run until a wall-clock deadline",
    });
    expect(command.getArgumentCompletions?.("for 4h ")).toEqual([{
      value: "for 4h ",
      label: "for 4h <prompt>",
      description: "Run until 4h elapses",
    }, {
      value: "for 4h --delay ",
      label: "for 4h --delay <duration> <prompt>",
      description: "Set the delay between settled iterations",
    }]);
    expect(command.getArgumentCompletions?.("for 4h --delay ")).toContainEqual({
      value: "for 4h --delay 5m",
      label: "for 4h --delay 5m",
      description: "Set the delay between settled iterations",
    });
    expect(command.getArgumentCompletions?.("for 4h --delay ")).toContainEqual(
      expect.objectContaining({ value: "for 4h --delay off" }),
    );
    expect(command.getArgumentCompletions?.("for 4h --delay=")).toContainEqual({
      value: "for 4h --delay=5m",
      label: "for 4h --delay=5m",
      description: "Set the delay between settled iterations",
    });
    expect(command.getArgumentCompletions?.("__")).toBeNull();
  });

  test("formats persisted status without exposing the prompt", () => {
    const state: LoopState = {
      version: 1,
      runId: "run-1",
      prompt: "secret prompt",
      currentIteration: 2,
      remainingBudget: 3,
      pendingRetune: 5,
      delay: 2_000,
      status: "paused",
    };
    expect(formatLoopStatus(state)).toContain("loop: paused");
    expect(formatLoopStatus(state)).toContain("pending retune: 5");
    expect(formatLoopStatus(state)).toContain("delay: 2s");
    expect(formatLoopStatus(state)).not.toContain("secret prompt");
  });

  test("formats a one-line countdown and truncates the prompt to the available width", () => {
    const state: LoopState = {
      version: 1,
      runId: "run-1",
      prompt: "inspect the repository\nand fix the failing tests",
      currentIteration: 1,
      remainingBudget: 3,
      pendingRetune: null,
      delay: 0,
      status: "active",
    };
    expect(formatLoopWidget(state, 120)).toBe(
      "↻ LOOP 4/4 · inspect the repository and fix the failing tests · /loop pause · /loop end",
    );
    const narrow = formatLoopWidget(state, 32);
    expect(stripTerminalSequences(narrow)).toBe("↻ LOOP 4/4 · inspect the reposi…");
    expect(visibleWidth(narrow)).toBe(32);

    expect(formatLoopWidget({ ...state, status: "stopping" }, 80)).toBe(
      "■ LOOP stopping · inspect the repository and fix the failing tests",
    );
    expect(formatLoopWidget({ ...state, status: "pausing" }, 80)).toBe(
      "⏸ LOOP pausing · inspect the repository and fix the failing tests",
    );
    expect(formatLoopWidget({ ...state, delay: 2_000 }, 120)).toBe(
      "↻ LOOP 4/4 · delay 2s · inspect the repository and fix the failing tests · /loop pause · /loop end",
    );
    expect(formatLoopWidget({ ...state, status: "paused" }, 120)).toBe(
      "⏸ LOOP paused 4/4 · inspect the repository and fix the failing tests · /loop resume · /loop end",
    );
    const themed = formatLoopWidget(state, 120, Date.now(), {
      fg: (color: string, text: string) => `[${color}]${text}`,
      bold: (text: string) => `*${text}*`,
    });
    expect(themed.startsWith("[accent]↻ [accent]*LOOP* [muted]4/4")).toBe(true);
    expect(formatLoopWidget({ ...state, retryCount: 2 }, 120)).toBe(
      "↻ LOOP 4/4 · retry 2/3 · inspect the repository and fix the failing tests · /loop pause · /loop end",
    );
  });

  test("defaults delay to zero when loading an older persisted state", () => {
    expect(readLoopState([{
      type: "custom",
      customType: LOOP_STATE_ENTRY,
      data: {
        version: 1,
        runId: "run-older",
        prompt: "old prompt",
        currentIteration: 1,
        remainingBudget: 0,
        pendingRetune: null,
        status: "completed",
      },
    }])).toMatchObject({ delay: 0, retryCount: 0, phase: "running" });
  });
});

describe("loop lifecycle", () => {
  test("exposes one full stable run ID to child commands and restores the prior environment", async () => {
    const originalValue = process.env[LOOP_RUN_ID_ENV];
    const inheritedValue = "outer-loop-run";
    process.env[LOOP_RUN_ID_ENV] = inheritedValue;
    let firstHarness: Harness | undefined;
    let secondHarness: Harness | undefined;

    try {
      firstHarness = createHarness();
      await firstHarness.command.handler("2 inspect the repository", commandContext(firstHarness));
      const firstRunId = firstHarness.state()?.runId;
      if (!firstRunId) throw new Error("first loop did not create a run ID");
      expect(firstRunId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(process.env[LOOP_RUN_ID_ENV]).toBe(firstRunId);
      expect(Bun.spawnSync({
        cmd: [
          process.execPath,
          "-e",
          `process.stdout.write(process.env.${LOOP_RUN_ID_ENV} ?? "")`,
        ],
        env: { ...process.env },
      }).stdout.toString()).toBe(firstRunId);

      firstHarness.sessionShutdown("reload");
      expect(process.env[LOOP_RUN_ID_ENV]).toBe(firstRunId);
      await firstHarness.sessionStart("reload");
      expect(process.env[LOOP_RUN_ID_ENV]).toBe(firstRunId);

      await firstHarness.command.handler("pause", commandContext(firstHarness));
      expect(firstHarness.state()?.status).toBe("pausing");
      expect(process.env[LOOP_RUN_ID_ENV]).toBe(firstRunId);
      await firstHarness.settle();
      expect(firstHarness.state()?.status).toBe("paused");
      expect(process.env[LOOP_RUN_ID_ENV]).toBe(firstRunId);
      await firstHarness.command.handler("resume", commandContext(firstHarness));
      expect(firstHarness.state()?.currentIteration).toBe(2);
      expect(process.env[LOOP_RUN_ID_ENV]).toBe(firstRunId);

      await firstHarness.settle();
      expect(firstHarness.state()?.status).toBe("completed");
      expect(process.env[LOOP_RUN_ID_ENV]).toBe(inheritedValue);

      delete process.env[LOOP_RUN_ID_ENV];
      secondHarness = createHarness();
      await secondHarness.command.handler("1 inspect the repository", commandContext(secondHarness));
      const secondRunId = secondHarness.state()?.runId;
      if (!secondRunId) throw new Error("second loop did not create a run ID");
      expect(secondRunId).not.toBe(firstRunId);
      expect(process.env[LOOP_RUN_ID_ENV]).toBe(secondRunId);
      await secondHarness.command.handler("end", commandContext(secondHarness));
      expect(secondHarness.state()?.status).toBe("stopping");
      expect(process.env[LOOP_RUN_ID_ENV]).toBe(secondRunId);
      await secondHarness.settle();
      expect(secondHarness.state()?.status).toBe("stopped");
      expect(process.env[LOOP_RUN_ID_ENV]).toBeUndefined();
    } finally {
      firstHarness?.sessionShutdown("quit");
      secondHarness?.sessionShutdown("quit");
      if (originalValue === undefined) delete process.env[LOOP_RUN_ID_ENV];
      else process.env[LOOP_RUN_ID_ENV] = originalValue;
    }
  });

  test("starts the first counted iteration in a fresh session", async () => {
    const harness = createHarness();
    await harness.command.handler("2 inspect the repository", harness.context);
    expect(harness.current.getSessionId()).toBe("session-1");
    expect(harness.parents).toEqual(["/tmp/session-0.jsonl"]);
    expect(harness.prompts).toEqual(["inspect the repository"]);
    expect(harness.promptOptions).toEqual([{ expandPromptTemplates: true }]);
    expect(harness.current.entries.every((entry) => entry.customType === LOOP_STATE_ENTRY)).toBeTrue();
    expect(stateOf(harness.current)).toMatchObject({ currentIteration: 1, remainingBudget: 1, status: "active" });
    expect(latestWidgetLines(harness)).toEqual(["↻ LOOP 2/2 · inspect the repository · /loop pause · /loop end"]);
  });

  test("preserves the selected model across fresh sessions and follows mid-loop changes", async () => {
    const harness = createHarness();
    harness.selectModel("custom");
    await harness.command.handler("3 inspect the repository", harness.context);
    expect(harness.state()?.model).toEqual({ provider: "test", id: "custom" });
    expect(harness.selectedModels).toEqual(["custom"]);

    await harness.settle();
    expect(harness.state()?.model).toEqual({ provider: "test", id: "custom" });
    expect(harness.selectedModels).toEqual(["custom", "custom"]);

    harness.selectModel("default");
    await harness.settle();
    expect(harness.state()?.model).toEqual({ provider: "test", id: "default" });
    expect(harness.selectedModels).toEqual(["custom", "custom", "default"]);
    expect(harness.prompts).toEqual(Array(3).fill("inspect the repository"));
  });

  test("preserves thinking level from the invoking session and follows mid-loop changes", async () => {
    const harness = createHarness();
    harness.selectModel("custom");
    harness.selectThinkingLevel("high");
    await harness.command.handler("3 inspect the repository", harness.context);
    expect(harness.state()?.thinkingLevel).toBe("high");
    expect(harness.thinkingLevel).toBe("high");
    expect(harness.selectedThinkingLevels).toEqual(["high"]);

    await harness.settle();
    expect(harness.state()?.thinkingLevel).toBe("high");
    expect(harness.thinkingLevel).toBe("high");

    harness.selectThinkingLevel("off");
    await harness.settle();
    expect(harness.state()?.thinkingLevel).toBe("off");
    expect(harness.thinkingLevel).toBe("off");
    expect(harness.selectedThinkingLevels).toEqual(["high", "high", "off"]);
    expect(harness.prompts).toHaveLength(3);
  });

  test("pauses rather than running on the default when the selected model is unavailable", async () => {
    const harness = createHarness({ modelAvailable: false });
    harness.selectModel("custom");
    await harness.command.handler("2 inspect the repository", harness.context);
    expect(harness.state()?.status).toBe("paused");
    expect(harness.prompts).toEqual([]);
    expect(harness.notifications.some((message) => message.includes("loop model unavailable: test/custom"))).toBeTrue();
  });

  test("runs timed loops until their persisted deadline", async () => {
    const harness = createHarness();
    await harness.command.handler("for 4h --delay 5m watch the queue", harness.context);

    expect(harness.state()).toMatchObject({
      currentIteration: 1,
      remainingBudget: 0,
      delay: 5 * 60 * 1_000,
      status: "active",
    });
    expect(harness.state()?.endsAt).toBeGreaterThan(Date.now() + 3 * 60 * 60 * 1_000);
    expect(formatLoopStatus(harness.state())).toContain("ends at:");
    expect(formatLoopWidget(harness.state()!, 100, harness.state()!.endsAt! - 4 * 60 * 60 * 1_000)).toBe(
      "↻ LOOP #1 · 4h left · delay 5m · watch the queue · /loop pause · /loop end",
    );

    const first = harness.state()!;
    await harness.command.handler(`__continue ${first.runId} 1`, harness.commandContext());
    expect(harness.state()).toMatchObject({ status: "active", currentIteration: 2, remainingBudget: 0 });

    harness.setState({ endsAt: Date.now() - 1 });
    await harness.settle();
    expect(harness.state()).toMatchObject({ status: "completed", currentIteration: 2 });
    expect(harness.prompts).toEqual(["watch the queue", "watch the queue"]);
  });

  test("advances zero-delay timed loops at settlement and stops at the deadline", async () => {
    const harness = createHarness();
    await harness.command.handler("for 4h work", harness.context);
    const endsAt = harness.state()!.endsAt;
    expect(endsAt).toBeGreaterThan(Date.now());
    expect(harness.state()).toMatchObject({ delay: 0, remainingBudget: 0 });

    await harness.settle();
    expect(harness.state()).toMatchObject({ status: "active", currentIteration: 2, endsAt });
    expect(harness.current.getSessionId()).toBe("session-2");
    expect(harness.prompts).toEqual(["work", "work"]);

    harness.setState({ endsAt: Date.now() - 1 });
    await harness.settle();
    expect(harness.state()).toMatchObject({ status: "completed", currentIteration: 2 });
    expect(harness.prompts).toHaveLength(2);
  });

  test("turns off a timed loop's delay while waiting", async () => {
    const harness = createHarness();
    await harness.command.handler("for 4h --delay 5m work", harness.context);
    await harness.settle();
    expect(harness.state()?.phase).toBe("waiting");
    const endsAt = harness.state()!.endsAt;

    await harness.command.handler("delay off", commandContext(harness));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.state()).toMatchObject({ status: "active", currentIteration: 2, delay: 0, endsAt });
    expect(harness.prompts).toEqual(["work", "work"]);
    await harness.settle();
    expect(harness.prompts).toHaveLength(3);
  });

  test("updates a timed loop's remaining time from now", async () => {
    const harness = createHarness();
    await harness.command.handler("for 4h --delay 5m watch the queue", harness.context);
    const before = Date.now();

    await harness.command.handler("time 2h", commandContext(harness));

    expect(harness.state()?.endsAt).toBeGreaterThanOrEqual(before + 2 * 60 * 60 * 1_000);
    expect(harness.state()?.endsAt).toBeLessThanOrEqual(Date.now() + 2 * 60 * 60 * 1_000);
    expect(harness.notifications.at(-1)).toBe("loop time left set to 2h");
    expect(latestWidgetLines(harness, 100)?.[0]).toContain("2h left");

    const countedWithoutDelay = createHarness();
    await countedWithoutDelay.command.handler("2 watch the queue", countedWithoutDelay.context);
    await countedWithoutDelay.command.handler("time 2h", commandContext(countedWithoutDelay));
    expect(countedWithoutDelay.notifications.at(-1)).toBe(
      "loop changed to timed mode with 2h left",
    );
    expect(countedWithoutDelay.state()?.endsAt).toBeGreaterThanOrEqual(before + 2 * 60 * 60 * 1_000);
    await countedWithoutDelay.settle();
    expect(countedWithoutDelay.state()).toMatchObject({ status: "active", currentIteration: 2, delay: 0 });
  });

  test("switches a counted loop to a timed loop", async () => {
    const harness = createHarness();
    await harness.command.handler("3 --delay 5m watch the queue", harness.context);
    await harness.settle();
    const before = Date.now();

    await harness.command.handler("time 1s", commandContext(harness));

    expect(harness.state()).toMatchObject({ remainingBudget: 0, pendingRetune: null });
    expect(harness.state()?.endsAt).toBeGreaterThanOrEqual(before + 1_000);
    expect(harness.state()?.nextActionAt).toBe(harness.state()?.endsAt);
    expect(harness.notifications.at(-1)).toBe("loop changed to timed mode with 1s left");
    await harness.command.handler("end", commandContext(harness));
  });

  test("switches a timed loop to a counted loop", async () => {
    const harness = createHarness();
    await harness.command.handler("for 4h --delay 5m watch the queue", harness.context);
    await harness.settle();
    const settledAt = harness.state()?.settledAt;

    await harness.command.handler("3", commandContext(harness));

    expect(harness.state()?.endsAt).toBeUndefined();
    expect(harness.state()).toMatchObject({ remainingBudget: 0, pendingRetune: 3 });
    expect(harness.state()?.nextActionAt).toBe((settledAt ?? 0) + 5 * 60 * 1_000);
    expect(harness.notifications.at(-1)).toBe("loop changed to 3 future iterations");
    await harness.command.handler("end", commandContext(harness));
  });

  test("switches a paused timed loop to a counted loop without resuming it", async () => {
    const harness = createHarness();
    await harness.command.handler("for 4h --delay 5m watch the queue", harness.context);
    await harness.command.handler("pause", commandContext(harness));
    await harness.settle();

    await harness.command.handler("2", commandContext(harness));

    expect(harness.state()?.endsAt).toBeUndefined();
    expect(harness.state()).toMatchObject({ status: "paused", pendingRetune: 2 });
    expect(harness.notifications.at(-1)).toBe("loop changed to 2 future iterations; resume will use it");
  });

  test("reschedules a timed loop wait when its remaining time changes", async () => {
    const harness = createHarness();
    await harness.command.handler("for 4h --delay 5m watch the queue", harness.context);
    await harness.settle();
    const before = Date.now();

    await harness.command.handler("time 1s", commandContext(harness));

    expect(harness.state()?.nextActionAt).toBe(harness.state()?.endsAt);
    expect(harness.state()?.endsAt).toBeGreaterThanOrEqual(before + 1_000);
    await harness.command.handler("end", commandContext(harness));
  });

  test("does not dispatch an iteration whose deadline expires during session replacement", async () => {
    const harness = createHarness({
      beforeWithSession: (replacement) => {
        const entry = replacement.entries.at(-1);
        if (entry?.customType === LOOP_STATE_ENTRY) {
          (entry.data as LoopState).endsAt = Date.now() - 1;
        }
      },
    });

    await harness.command.handler("for 1s --delay 1s watch the queue", harness.context);

    expect(harness.state()).toMatchObject({ status: "completed", currentIteration: 1 });
    expect(harness.prompts).toEqual([]);
  });

  test("makes active loop sessions aware of semantic pause without cache-varying iteration data", async () => {
    const harness = createHarness();
    await harness.command.handler("2 perform unattended work", harness.context);

    const promptResult = harness.agentStart() as { systemPrompt?: string };
    expect(promptResult.systemPrompt).toContain("active unattended loop");
    expect(promptResult.systemPrompt).toContain("loop_pause");
    expect(promptResult.systemPrompt).not.toContain("iteration 1");

    const result = await (harness.tool.execute as any)(
      "tool-1",
      { reason: "deployment credentials are required" },
      undefined,
      undefined,
      harness.commandContext(),
    );
    expect(result.terminate).toBeTrue();
    expect(harness.tool.executionMode).toBe("sequential");
    expect(harness.abortCount).toBe(1);
    expect(harness.state()).toMatchObject({
      status: "paused",
      pauseReason: "deployment credentials are required",
      currentIteration: 1,
      remainingBudget: 1,
    });
    expect(harness.herdrEvents).toEqual([{
      active: true,
      label: "Loop paused: deployment credentials are required",
      scope: "root",
    }]);
    await harness.settle();
    expect(harness.prompts).toEqual(["perform unattended work"]);
  });

  test("agent resume preserves the current iteration and rejects duplicate or absent resumes", async () => {
    const harness = createHarness();
    const resume = (reason = "User said credentials are fixed; continue") =>
      (harness.resumeTool.execute as any)("resume", { reason }, undefined, undefined, harness.commandContext());
    expect((await resume()).details.resumed).toBeFalse();
    expect(harness.state()).toBeUndefined();
    await harness.command.handler("3 work", harness.context);
    await (harness.tool.execute as any)("pause", { reason: "credentials needed" }, undefined, undefined, harness.commandContext());
    await harness.settle();
    const session = harness.current;
    const runId = harness.state()?.runId;
    harness.agentStart();
    await expect(resume("  ")).rejects.toThrow("instruction");
    expect(harness.state()?.status).toBe("paused");
    expect((await resume()).details.resumed).toBeTrue();
    expect(harness.current).toBe(session);
    expect(harness.state()).toMatchObject({ runId, status: "active", currentIteration: 1, remainingBudget: 2 });
    expect(harness.state()?.pauseReason).toBeUndefined();
    expect(harness.promptOptions.at(-1)).toEqual({ deliverAs: "followUp" });
    expect(harness.prompts.at(-1)).toContain("Current loop instructions:\nwork");
    const promptCount = harness.prompts.length;
    expect((await resume()).details.resumed).toBeFalse();
    expect(harness.prompts).toHaveLength(promptCount);
  });

  test.each([false, true])("agent boundary resume waits for settlement and respects deadline (expired=%s)", async (expired) => {
    const harness = createHarness();
    await harness.command.handler(expired ? "for 4h work" : "3 work", harness.context);
    harness.agentStart();
    await harness.command.handler("pause", harness.commandContext());
    await harness.settle();
    expect(harness.state()).toMatchObject({ status: "paused", phase: "waiting" });
    if (expired) harness.setState({ endsAt: Date.now() - 1 });
    const session = harness.current;
    harness.agentStart();
    const result = await (harness.resumeTool.execute as any)("resume", { reason: "User asked to continue" }, undefined, undefined, harness.commandContext());
    expect(result.details.resumed).toBeTrue();
    expect(harness.current).toBe(session);
    expect(harness.prompts).toEqual(["work"]);
    await harness.settle();
    expect(harness.state()).toMatchObject(expired
      ? { status: "completed", currentIteration: 1 }
      : { status: "active", currentIteration: 2, remainingBudget: 1 });
    expect(harness.prompts).toEqual(expired ? ["work"] : ["work", "work"]);
  });

  test("completes an expired timed loop instead of resuming blocked work", async () => {
    const harness = createHarness();
    await harness.command.handler("for 4h --delay 5m watch the queue", harness.context);
    await (harness.tool.execute as any)(
      "tool-1",
      { reason: "human approval is required" },
      undefined,
      undefined,
      harness.commandContext(),
    );
    harness.setState({ endsAt: Date.now() - 1 });

    await harness.command.handler("resume", harness.commandContext());

    expect(harness.state()).toMatchObject({ status: "completed", currentIteration: 1 });
    expect(harness.prompts).toEqual(["watch the queue"]);
    expect(harness.herdrEvents.at(-1)).toEqual({ active: false, scope: "root" });
  });

  test("dispatches a nested slash command on every iteration", async () => {
    const harness = createHarness();
    await harness.command.handler("2 /wait 10m /skill:myskill skill argument here", harness.context);

    expect(harness.prompts).toEqual(["/wait 10m /skill:myskill skill argument here"]);
    expect(harness.promptOptions).toEqual([{ expandPromptTemplates: true }]);

    await harness.settle();
    expect(harness.prompts).toEqual([
      "/wait 10m /skill:myskill skill argument here",
      "/wait 10m /skill:myskill skill argument here",
    ]);
    expect(harness.promptOptions).toEqual([
      { expandPromptTemplates: true },
      { expandPromptTemplates: true },
    ]);
  });

  test("continues exactly once at the settled boundary", async () => {
    const harness = createHarness();
    await harness.command.handler("2 do the work", harness.context);
    harness.agentStart();
    await harness.settle();
    expect(harness.prompts).toEqual(["do the work", "do the work"]);
    expect(harness.current.getSessionId()).toBe("session-2");
    expect(harness.state()).toMatchObject({ currentIteration: 2, remainingBudget: 0, status: "active" });
    await harness.settle();
    await harness.settle();
    expect(harness.prompts).toHaveLength(2);
    expect(harness.state()).toMatchObject({ status: "completed", currentIteration: 2 });
  });

  test("waits after settlement, then applies updates made during the wait", async () => {
    const harness = createHarness();
    await harness.command.handler("2 --delay 2s original prompt", harness.context);
    await harness.settle();
    expect(harness.prompts).toEqual(["original prompt"]);

    await harness.command.handler("prompt updated prompt", commandContext(harness));
    await harness.command.handler("delay 1s", commandContext(harness));
    expect(harness.state()).toMatchObject({ delay: 1_000, currentIteration: 1, status: "active" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(harness.prompts).toHaveLength(1);

    await harness.command.handler("delay off", commandContext(harness));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.prompts).toEqual(["original prompt", "updated prompt"]);
  });

  test("stops immediately during a delay and does not wait after a pending stop", async () => {
    const waiting = createHarness();
    await waiting.command.handler("2 --delay 1s work", waiting.context);
    await waiting.settle();
    await waiting.command.handler("end", commandContext(waiting));
    expect(waiting.state()?.status).toBe("stopped");
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    expect(waiting.prompts).toHaveLength(1);

    const stopping = createHarness();
    await stopping.command.handler("2 --delay 1s work", stopping.context);
    await stopping.command.handler("end", commandContext(stopping));
    await stopping.command.handler("delay 2s", commandContext(stopping));
    expect(stopping.state()).toMatchObject({ status: "stopping", delay: 2_000 });
    await stopping.settle();
    expect(stopping.state()?.status).toBe("stopped");
  });

  test("keeps the iteration alive for until, wait, and herdr wake-ups", async () => {
    const harness = createHarness();
    await harness.command.handler("2 check the backlog", harness.context);
    harness.emit("pi-until:busy", true);
    harness.emit("pi-wait:busy", true);
    harness.emit("pi-herdr-jobs:busy", true);
    harness.emit("pi-herdr-watch:busy", true);
    await harness.settle();
    expect(harness.prompts).toEqual(["check the backlog"]);
    harness.emit("pi-until:busy", false);
    harness.emit("pi-wait:busy", false);
    harness.emit("pi-herdr-jobs:busy", false);
    expect(harness.prompts).toHaveLength(1);
    harness.emit("pi-herdr-watch:busy", false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.prompts).toHaveLength(2);
    expect(harness.state()?.currentIteration).toBe(2);
  });

  test("does not replace a session before a pending wake-up turn settles", async () => {
    const harness = createHarness();
    await harness.command.handler("2 check the backlog", harness.context);
    harness.emit("pi-wait:busy", true);
    await harness.settle();
    harness.setIdle(false);
    harness.emit("pi-wait:busy", false);
    expect(harness.prompts).toHaveLength(1);
    harness.setIdle(true);
    await harness.settle();
    expect(harness.prompts).toHaveLength(2);
  });

  test.each(["watch", "job"] as const)("handles the last herdr %s wake in the same session", async (kind) => {
    const harness = createHarness();
    const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
    let execute!: (...args: any[]) => Promise<unknown>;
    const wakes: any[] = [];
    const pi = {
      appendEntry: () => {},
      events: { emit: harness.emit },
      // Both extensions share the session, so each sees every event.
      on: (name: string, handler: (...args: any[]) => any) => {
        const loopHandler = harness.handlers.get(name);
        harness.handlers.set(name, (...args) => {
          const result = loopHandler?.(...args);
          handler(...args);
          return result;
        });
      },
      registerCommand: () => {},
      registerMessageRenderer: () => {},
      registerTool: (tool: any) => { execute = tool.execute; },
      // Pi marks the run active at once, then starts the turn asynchronously.
      sendMessage: (message: unknown) => {
        wakes.push({ message, session: harness.current });
        harness.setIdle(false);
      },
    } as unknown as ExtensionAPI;

    let emit!: (event: any) => void;
    const subscribe = async (_requested: unknown, handlers: { onEvent: (event: any) => void }) => {
      emit = handlers.onEvent;
      return { close: () => {} };
    };
    const pane = { focused: false, pane_id: "p1", tab_id: "t1", workspace_id: "w1" };
    let agentStatus = "working";
    if (kind === "watch") {
      registerHerdrWatch(pi, {
        coalesceMs: 1,
        transport: {
          isAvailable: () => true,
          listAgents: async () => [{ ...pane, agent_status: agentStatus, name: "worker" }],
          subscribe,
        } as any,
      });
    } else {
      registerHerdrJobs(pi, {
        env: {},
        transport: {
          getPane: async () => pane,
          isAvailable: () => true,
          readPane: async () => { await tick(); return { text: "done" }; },
          runtime: "herdr-core",
          startTerminal: async () => pane,
          subscribe,
        } as any,
      });
    }

    await harness.command.handler("2 supervise", harness.context);
    const origin = harness.current;
    harness.agentStart();
    await execute(
      "call-1",
      kind === "watch" ? { action: "start", names: ["worker"] } : { action: "start", command: "make" },
      undefined,
      undefined,
      harness.commandContext(),
    );
    await harness.settle();
    expect(harness.current).toBe(origin);

    agentStatus = "done";
    emit(kind === "watch"
      ? { event: "pane.agent_status_changed", data: { pane_id: "p1" } }
      : { event: "pane.exited", data: { exit_code: 0, pane_id: "p1" } });
    for (let tries = 0; wakes.length === 0 && tries < 50; tries += 1) await tick();
    await tick();
    expect(harness.current).toBe(origin);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].session).toBe(origin);

    harness.agentStart();
    harness.handlers.get("message_start")?.({ message: { ...wakes[0].message, role: "custom" } }, harness.commandContext());
    harness.agentEnd("stop");
    expect(harness.current).toBe(origin);
    await harness.settle();
    expect(harness.parents).toHaveLength(2);
    expect(harness.state()?.currentIteration).toBe(2);
  });

  test("async review keeps its session through yield, completion delivery, and parent result processing", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 finish the ticket", harness.context);
    const origin = harness.current;
    harness.agentStart();
    harness.setSubagentWork(["review:running"]);
    harness.agentEnd("stop"); // “Review is running.” This is a yield, not an iteration boundary.
    await harness.settle();
    expect(harness.current).toBe(origin);
    expect(harness.parents).toHaveLength(1);
    expect(harness.state()).toMatchObject({ currentIteration: 1, remainingBudget: 1, phase: "running" });

    // A terminal child is still owned while its result is discovered/batched.
    harness.setSubagentWork(["review:delivery"]);
    harness.emit("subagent:async-complete", { id: "review", sessionId: origin.file });
    await harness.settle();
    expect(harness.current).toBe(origin);
    // Pi may accept a wake during settlement while reporting idle and no queued messages.
    harness.setSubagentWork(["review:queued-wake"]);
    await harness.settle();
    expect(harness.current).toBe(origin);

    harness.agentStart(); // The parent receives the completion in the originating session.
    harness.setSubagentWork([]); // Provider releases the handoff at message_start, not send acceptance.
    expect(harness.current).toBe(origin);
    harness.setIdle(true); // Even an early idle observation cannot substitute for parent settlement.
    harness.emit("subagent:async-complete", { sessionId: origin.id });
    expect(harness.parents).toHaveLength(1);
    harness.agentEnd("stop"); // Parent has reviewed the result, applied fixes, and committed.
    await harness.settle();
    expect(harness.current).not.toBe(origin);
    expect(harness.parents).toHaveLength(2);
    expect(harness.state()?.currentIteration).toBe(2);
  });

  test("completion before yield cannot consume an iteration before its queued wake", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 work", harness.context);
    const origin = harness.current;
    harness.agentStart();
    harness.setSubagentWork(["review:running"]);
    harness.setSubagentWork(["review:queued-wake"]);
    await harness.settle();
    expect(harness.current).toBe(origin);
    harness.agentStart();
    harness.setSubagentWork([]);
    await harness.settle();
    expect(harness.parents).toHaveLength(2);
  });

  test("multiple children, supervisor waits, failed delivery, and cancellation retain ownership", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 work", harness.context);
    const origin = harness.current;
    harness.setSubagentWork(["review:running", "audit:supervisor"]);
    await harness.settle();
    harness.setSubagentWork(["review:send-failed", "audit:supervisor"]);
    await harness.settle();
    expect(harness.current).toBe(origin);
    harness.agentStart();
    harness.setSubagentWork(["audit:supervisor"]);
    await harness.settle();
    expect(harness.current).toBe(origin);
    harness.setSubagentWork(["audit:cancel-requested"]);
    expect(harness.current).toBe(origin);
    harness.setSubagentWork(["audit:stopped-wake"]);
    harness.agentStart();
    harness.setSubagentWork([]);
    await harness.settle();
    expect(harness.parents).toHaveLength(2);
  });

  test("silent registry changes resume a held boundary without completion events", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 work", harness.context);
    harness.setSubagentWork(["review"]);
    await harness.settle();
    const checked = harness.subagentQueries;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(harness.subagentQueries).toBeGreaterThan(checked);
    expect(harness.parents).toHaveLength(1);
    harness.setIdle(false); // Compaction without a new agent_start.
    await new Promise((resolve) => setTimeout(resolve, 300));
    harness.setIdle(true);
    harness.setSubagentWork([], harness.current.id, false);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(harness.parents).toHaveLength(2);
  });

  test("a new parent turn or shutdown cancels the registry check timer", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 work", harness.context);
    harness.setSubagentWork(["review"]);
    await harness.settle();
    harness.agentStart();
    let checked = harness.subagentQueries;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(harness.subagentQueries).toBe(checked);
    await harness.settle();
    harness.handlers.get("session_shutdown")?.({ reason: "reload" }, harness.commandContext());
    checked = harness.subagentQueries;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(harness.subagentQueries).toBe(checked);
    expect(harness.parents).toHaveLength(1);
  });

  test("quiet completion resumes an idle boundary but cannot bypass wait/until", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 work", harness.context);
    harness.setSubagentWork(["quiet:running"]);
    harness.emit("pi-wait:busy", true);
    harness.emit("pi-until:busy", true);
    await harness.settle();
    harness.emit("pi-wait:busy", false);
    expect(harness.parents).toHaveLength(1);
    harness.setSubagentWork([]);
    expect(harness.parents).toHaveLength(1);
    harness.emit("pi-until:busy", false);
    await Promise.resolve();
    expect(harness.parents).toHaveLength(2);
  });

  test("wait cancellation cannot bypass a live child or queued parent messages", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 work", harness.context);
    harness.setSubagentWork(["review"]);
    harness.emit("pi-wait:busy", true);
    await harness.settle();
    harness.emit("pi-wait:busy", false);
    expect(harness.parents).toHaveLength(1);
    harness.setPendingMessages(true);
    harness.setSubagentWork([]);
    expect(harness.parents).toHaveLength(1);
    harness.setPendingMessages(false);
    harness.agentStart();
    await harness.settle();
    expect(harness.parents).toHaveLength(2);
  });

  test("rechecks liveness at replacement after work starts during a loop delay", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 --delay 1s work", harness.context);
    await harness.settle();
    harness.setSubagentWork(["review"]);
    await harness.command.handler(`__continue ${harness.state()!.runId} 1`, commandContext(harness));
    expect(harness.parents).toHaveLength(1);
    await harness.command.handler("delay off", commandContext(harness));
    expect(harness.parents).toHaveLength(1);
    harness.agentStart();
    harness.setSubagentWork([]);
    await harness.settle();
    expect(harness.parents).toHaveLength(2);
  });

  test("ignores stale session changes and clears waiting state on shutdown", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 work", harness.context);
    const origin = harness.current;
    harness.setSubagentWork(["review"]);
    await harness.settle();
    harness.setSubagentWork([], "foreign-session");
    expect(harness.parents).toHaveLength(1);
    harness.sessionShutdown("quit");
    harness.setSubagentWork([], origin.id);
    expect(harness.parents).toHaveLength(1);
    await harness.command.handler("2 new work", commandContext(harness));
    harness.setSubagentWork(["late-old-work"], origin.id);
    await harness.settle();
    expect(harness.state()?.currentIteration).toBe(2);
  });

  test("reload recovery waits for restored work instead of prompting a duplicate reviewer", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 finish the ticket", harness.context);
    const origin = harness.current;
    harness.setSubagentWork(["review"]);
    await harness.settle();
    harness.sessionShutdown("reload");
    await harness.sessionStart("reload");
    expect(harness.prompts).toEqual(["finish the ticket"]);
    expect(harness.current).toBe(origin);
    harness.agentStart();
    harness.setSubagentWork([]);
    await harness.settle();
    expect(harness.parents).toHaveLength(2);
  });

  test("quiet completion during recovery continues the interrupted iteration in its session", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 finish the ticket", harness.context);
    const origin = harness.current;
    harness.setSubagentWork(["review"]);
    await harness.sessionStart("reload");
    expect(harness.prompts).toHaveLength(1);
    harness.setSubagentWork([]);
    await Promise.resolve();
    expect(harness.current).toBe(origin);
    expect(harness.parents).toHaveLength(1);
    expect(harness.prompts).toHaveLength(2);
    expect(harness.prompts[1]).toContain("Current loop instructions:");
  });

  test("quiet completion cannot bypass a failed parent turn's retry", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 finish the ticket", harness.context);
    harness.setSubagentWork(["review"]);
    await harness.settle();
    harness.agentStart();
    harness.agentEnd("error", "provider unavailable");
    await harness.settle();
    expect(harness.state()?.phase).toBe("retrying");
    harness.setSubagentWork([]);
    expect(harness.parents).toHaveLength(1);
    expect(harness.state()?.phase).toBe("retrying");
    harness.sessionShutdown("quit");
  });

  test("pauses rather than guessing when a required liveness provider disappears", async () => {
    const harness = createHarness({ subagents: true });
    await harness.command.handler("2 work", harness.context);
    harness.setSubagentWork(["review"]);
    await harness.settle();
    harness.setSubagentProvider(false);
    harness.setSubagentWork([]);
    expect(harness.parents).toHaveLength(1);
    expect(harness.state()?.status).toBe("paused");
    expect(harness.state()?.pauseReason).toContain("session-liveness registry unavailable");
  });

  test("unregistered subagents pause with a diagnostic instead of silently rolling over", async () => {
    const harness = createHarness();
    await harness.command.handler("2 work", harness.context);
    harness.emit("subagent:async-started", { id: "review", sessionId: harness.current.file });
    await harness.settle();
    expect(harness.parents).toHaveLength(1);
    expect(harness.state()?.status).toBe("paused");
    expect(harness.notifications.at(-1)).toContain("reload compatible pi-subagents");
  });

  test("ignores duplicate and stale settlement callbacks", async () => {
    const harness = createHarness();
    await harness.command.handler("2 do the work", harness.context);
    const oldContext = harness.context;
    const settled = harness.handlers.get("agent_settled")!;
    settled({}, harness.commandContext());
    settled({}, harness.commandContext());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.prompts).toHaveLength(2);
    settled({}, oldContext);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.prompts).toHaveLength(2);
  });

  test("retunes only future iterations at the next boundary", async () => {
    const harness = createHarness();
    await harness.command.handler("2 repeat the check", harness.context);
    await harness.command.handler("4", commandContext(harness));
    expect(harness.state()).toMatchObject({ remainingBudget: 1, pendingRetune: 4 });
    expect(latestWidgetLines(harness)).toEqual(["↻ LOOP 5/5 · repeat the check · /loop pause · /loop end"]);
    await harness.settle();
    expect(harness.state()).toMatchObject({ currentIteration: 2, remainingBudget: 3, pendingRetune: null });
    expect(latestWidgetLines(harness)).toEqual(["↻ LOOP 4/5 · repeat the check · /loop pause · /loop end"]);
  });

  test("replaces and cumulatively appends to future iteration prompts", async () => {
    const harness = createHarness();
    await harness.command.handler("3 broad review", harness.context);
    expect(latestWidgetLines(harness)).toEqual(["↻ LOOP 3/3 · broad review · /loop pause · /loop end"]);
    const mountedWidgetCount = harness.widgets.length;

    await harness.command.handler("prompt fix the failing tests", commandContext(harness));
    expect(harness.widgets).toHaveLength(mountedWidgetCount + 1);
    expect(harness.widgetRenderRequests).toBe(0);
    expect(latestWidgetLines(harness)).toEqual(["↻ LOOP 3/3 · fix the failing tests · /loop pause · /loop end"]);
    await harness.command.handler("append preserve public APIs", commandContext(harness));
    await harness.command.handler("append update relevant docs", commandContext(harness));

    expect(harness.prompts).toEqual(["broad review"]);
    expect(harness.state()).toMatchObject({
      prompt: "fix the failing tests\n\npreserve public APIs\n\nupdate relevant docs",
      remainingBudget: 2,
      pendingRetune: null,
      status: "active",
    });
    expect(harness.notifications.at(-1)).toBe("future loop prompt extended; active iteration unchanged");

    await harness.settle();
    expect(harness.prompts).toEqual([
      "broad review",
      "fix the failing tests\n\npreserve public APIs\n\nupdate relevant docs",
    ]);
    expect(harness.state()).toMatchObject({ currentIteration: 2, remainingBudget: 1 });
  });

  test("pauses at the settled boundary and resumes with the next iteration", async () => {
    const harness = createHarness();
    await harness.command.handler("2 do the work", harness.context);

    await harness.command.handler("pause", commandContext(harness));
    expect(harness.state()).toMatchObject({ status: "pausing", currentIteration: 1 });
    expect(harness.notifications.at(-1)).toBe("loop will pause after the active iteration");

    await harness.settle();
    expect(harness.state()).toMatchObject({
      status: "paused",
      phase: "waiting",
      pauseReason: "paused by user",
      currentIteration: 1,
      remainingBudget: 1,
    });
    expect(harness.prompts).toEqual(["do the work"]);

    await harness.command.handler("resume", commandContext(harness));
    expect(harness.state()).toMatchObject({ status: "active", currentIteration: 2, remainingBudget: 0 });
    expect(harness.prompts).toEqual(["do the work", "do the work"]);
  });

  test("pauses immediately between iterations", async () => {
    const harness = createHarness();
    await harness.command.handler("2 --delay 1s do the work", harness.context);
    await harness.settle();
    expect(harness.state()).toMatchObject({ status: "active", phase: "waiting" });

    await harness.command.handler("pause", commandContext(harness));
    expect(harness.state()).toMatchObject({ status: "paused", phase: "waiting" });
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    expect(harness.prompts).toEqual(["do the work"]);

    await harness.command.handler("resume", commandContext(harness));
    expect(harness.prompts).toEqual(["do the work", "do the work"]);
  });

  test("advances a paused iteration with next into a fresh session", async () => {
    const harness = createHarness();
    await harness.command.handler("3 retry this", harness.context);
    harness.setState({ retryCount: DEFAULT_LOOP_RETRIES });
    harness.agentEnd("error");
    await harness.settle();
    expect(harness.state()).toMatchObject({ status: "paused", currentIteration: 1, remainingBudget: 2 });

    const pausedSession = harness.current.getSessionId();
    await harness.command.handler("next", commandContext(harness));

    expect(harness.current.getSessionId()).not.toBe(pausedSession);
    expect(harness.prompts).toEqual(["retry this", "retry this"]);
    expect(harness.state()).toMatchObject({ status: "active", currentIteration: 2, remainingBudget: 1 });
  });

  test("completes a paused final iteration with next without creating a session", async () => {
    const harness = createHarness();
    await harness.command.handler("1 finish this", harness.context);
    harness.setState({ retryCount: DEFAULT_LOOP_RETRIES });
    harness.agentEnd("error");
    await harness.settle();
    const pausedSession = harness.current.getSessionId();

    await harness.command.handler("next", commandContext(harness));

    expect(harness.current.getSessionId()).toBe(pausedSession);
    expect(harness.prompts).toEqual(["finish this"]);
    expect(harness.state()).toMatchObject({ status: "completed", currentIteration: 1, remainingBudget: 0 });
  });

  test("rejects next unless the loop is paused", async () => {
    const harness = createHarness();
    await harness.command.handler("2 keep working", harness.context);
    const session = harness.current.getSessionId();

    await harness.command.handler("next", commandContext(harness));

    expect(harness.current.getSessionId()).toBe(session);
    expect(harness.state()).toMatchObject({ status: "active", currentIteration: 1, remainingBudget: 1 });
    expect(harness.notifications.at(-1)).toBe("loop is active; /loop next is only available while paused");
  });

  test("updates the prompt while paused and uses it on resume", async () => {
    const harness = createHarness();
    await harness.command.handler("2 retry this", harness.context);
    harness.setState({ retryCount: DEFAULT_LOOP_RETRIES });
    harness.agentEnd("error");
    await harness.settle();

    await harness.command.handler("prompt use the new approach", commandContext(harness));
    expect(harness.state()).toMatchObject({
      prompt: "use the new approach",
      status: "paused",
      currentIteration: 1,
      remainingBudget: 1,
    });
    expect(harness.notifications.at(-1)).toBe("loop prompt replaced; resume will use it");

    const pausedSession = harness.current.getSessionId();
    await harness.command.handler("resume", commandContext(harness));
    expect(harness.current.getSessionId()).toBe(pausedSession);
    expect(harness.prompts).toEqual([
      "retry this",
      "Continue the current loop iteration from where you left off without repeating completed work.\n\nCurrent loop instructions:\nuse the new approach",
    ]);
  });

  test("continues an iteration in the same session when a mid-run edit interrupts it", async () => {
    const harness = createHarness();
    await harness.command.handler("2 inspect the repository", harness.context);
    const activeSession = harness.current.getSessionId();

    harness.setIdle(false);
    await harness.command.handler("append preserve completed work", commandContext(harness));
    harness.messageEnd("aborted");
    harness.agentEnd("aborted");
    harness.setIdle(true);
    await harness.settle();

    expect(harness.current.getSessionId()).toBe(activeSession);
    expect(harness.state()).toMatchObject({ status: "active", currentIteration: 1, remainingBudget: 1 });
    expect(harness.prompts.at(-1)).toBe(
      "Continue the current loop iteration from where you left off without repeating completed work.\n\nCurrent loop instructions:\ninspect the repository\n\npreserve completed work",
    );

    await harness.settle();
    expect(harness.current.getSessionId()).not.toBe(activeSession);
    expect(harness.prompts.at(-1)).toBe("inspect the repository\n\npreserve completed work");
    expect(harness.state()).toMatchObject({ status: "active", currentIteration: 2, remainingBudget: 0 });
  });

  test("still pauses a genuine abort after an uninterrupted mid-run command", async () => {
    const harness = createHarness();
    await harness.command.handler("2 work", harness.context);
    harness.setIdle(false);
    await harness.command.handler("status", commandContext(harness));
    harness.setIdle(true);
    await harness.settle();

    harness.agentEnd("aborted");
    await harness.settle();
    expect(harness.state()).toMatchObject({ status: "paused", currentIteration: 2, remainingBudget: 0 });
  });

  test("prompt updates preserve stopping state and reject terminal runs", async () => {
    const harness = createHarness();
    await harness.command.handler("2 work", harness.context);
    await harness.command.handler("end", commandContext(harness));
    await harness.command.handler("append if resumed, focus on tests", commandContext(harness));

    expect(harness.state()).toMatchObject({
      prompt: "work\n\nif resumed, focus on tests",
      status: "stopping",
      remainingBudget: 1,
    });
    expect(harness.notifications.at(-1)).toBe("loop prompt extended; loop is still stopping");

    await harness.settle();
    expect(harness.state()?.status).toBe("stopped");
    await harness.command.handler("prompt cannot apply", commandContext(harness));
    expect(harness.state()?.prompt).toBe("work\n\nif resumed, focus on tests");
    expect(harness.notifications.at(-1)).toContain("must be active, stopping, or paused");
  });

  test("adds and subtracts future iterations while active", async () => {
    const harness = createHarness();
    await harness.command.handler("3 repeat the check", harness.context);
    await harness.command.handler("+2", commandContext(harness));
    expect(harness.state()?.pendingRetune).toBe(4);
    expect(latestWidgetLines(harness)).toEqual(["↻ LOOP 5/5 · repeat the check · /loop pause · /loop end"]);

    await harness.command.handler("-4", commandContext(harness));
    expect(harness.state()?.pendingRetune).toBe(0);
    await harness.command.handler("-1", commandContext(harness));
    expect(harness.state()?.pendingRetune).toBe(0);
    expect(harness.notifications.at(-1)).toContain("cannot subtract more");

    await harness.settle();
    expect(harness.state()).toMatchObject({ status: "completed", currentIteration: 1 });
  });

  test("stops gracefully and stops paused runs immediately", async () => {
    const harness = createHarness();
    await harness.command.handler("2 work", harness.context);
    await harness.command.handler("end", commandContext(harness));
    expect(harness.state()?.status).toBe("stopping");
    expect(latestWidgetLines(harness)).toEqual(["■ LOOP stopping · work"]);
    await harness.settle();
    expect(harness.state()?.status).toBe("stopped");

    const paused = createHarness();
    await paused.command.handler("2 work", paused.context);
    paused.setState({ retryCount: DEFAULT_LOOP_RETRIES });
    paused.agentEnd("error");
    await paused.settle();
    expect(paused.state()?.status).toBe("paused");
    await paused.command.handler("end", commandContext(paused));
    expect(paused.state()?.status).toBe("stopped");
  });

  test("can resume or retune while a graceful stop is pending", async () => {
    const resumed = createHarness();
    await resumed.command.handler("2 work", resumed.context);
    await resumed.command.handler("end", commandContext(resumed));
    await resumed.command.handler("resume", commandContext(resumed));
    expect(resumed.state()).toMatchObject({ status: "active", pendingRetune: null });
    expect(resumed.prompts).toHaveLength(1);
    await resumed.settle();
    expect(resumed.state()).toMatchObject({ status: "active", currentIteration: 2 });

    const retuned = createHarness();
    await retuned.command.handler("2 work", retuned.context);
    await retuned.command.handler("end", commandContext(retuned));
    await retuned.command.handler("3", commandContext(retuned));
    expect(retuned.state()).toMatchObject({ status: "active", pendingRetune: 3 });
    expect(latestWidgetLines(retuned)).toEqual(["↻ LOOP 4/4 · work · /loop pause · /loop end"]);
    await retuned.settle();
    expect(retuned.state()).toMatchObject({ status: "active", currentIteration: 2, remainingBudget: 2 });
  });

  test("retries settled provider errors with bounded exponential backoff", async () => {
    const harness = createHarness();
    await harness.command.handler("2 retry this", harness.context);

    harness.agentEnd("error", "WebSocket error");
    await harness.settle();

    expect(harness.state()).toMatchObject({
      status: "active",
      currentIteration: 1,
      retryCount: 1,
    });
    expect(harness.notifications.at(-1)).toContain(
      "retrying iteration 1 in 30s after WebSocket error (1/3)",
    );
    expect(formatLoopStatus(harness.state())).toContain("retries: 1/3");

    await harness.command.handler("end", commandContext(harness));
    expect(harness.state()?.status).toBe("stopped");
  });

  test("pauses with diagnostics after retries are exhausted", async () => {
    const harness = createHarness();
    await harness.command.handler("2 retry this", harness.context);
    harness.setState({ retryCount: DEFAULT_LOOP_RETRIES });

    harness.agentEnd("error", "servers overloaded");
    await harness.settle();

    expect(harness.state()).toMatchObject({
      status: "paused",
      retryCount: DEFAULT_LOOP_RETRIES,
      pauseReason: "servers overloaded",
    });
    expect(harness.state()?.pausedAt).toBeNumber();
    expect(formatLoopStatus(harness.state())).toContain("pause reason: servers overloaded");
  });

  test("recovers persisted active iterations after startup and reload", async () => {
    const startup = createHarness();
    await startup.command.handler("2 keep working", startup.context);
    await startup.sessionStart("startup");
    expect(startup.prompts.at(-1)).toContain(
      "Continue the current loop iteration from where you left off",
    );
    expect(startup.notifications.at(-2)).toBe("loop recovering interrupted iteration 1");

    const reload = createHarness();
    await reload.command.handler("2 keep working", reload.context);
    reload.sessionShutdown("reload");
    expect(reload.state()?.status).toBe("active");
    await reload.sessionStart("reload");
    expect(reload.prompts.at(-1)).toContain(
      "Continue the current loop iteration from where you left off",
    );
  });

  test("restores pending boundary and retry timers without repeating completed work", async () => {
    const boundary = createHarness();
    await boundary.command.handler("2 --delay 1s next task", boundary.context);
    await boundary.settle();
    boundary.setState({ phase: "waiting", nextActionAt: Date.now() - 1, settledAt: undefined });

    await boundary.sessionStart("startup");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(boundary.prompts).toEqual(["next task", "next task"]);
    expect(boundary.state()).toMatchObject({ currentIteration: 2, phase: "running" });

    const retry = createHarness();
    await retry.command.handler("2 retry task", retry.context);
    retry.setState({ retryCount: 2, phase: "retrying", nextActionAt: Date.now() - 1 });

    await retry.sessionStart("startup");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(retry.prompts.at(-1)).toContain(
      "Continue the current loop iteration from where you left off",
    );
    expect(retry.state()).toMatchObject({ currentIteration: 1, retryCount: 2, phase: "running" });
  });

  test("updates a restored boundary deadline before recovery dispatches", async () => {
    const harness = createHarness();
    await harness.command.handler("2 --delay 1s keep working", harness.context);
    await harness.settle();
    const settledAt = Date.now() - 2_000;
    const originalDeadline = Date.now() + 10_000;
    harness.setState({ phase: "waiting", settledAt, nextActionAt: originalDeadline });

    const startup = harness.sessionStart("startup");
    await harness.command.handler("delay 2s", commandContext(harness));
    expect(harness.state()?.nextActionAt).toBe(settledAt + 2_000);
    await harness.command.handler("end", commandContext(harness));
    await startup;
  });

  test("end cancels startup recovery before it can dispatch", async () => {
    const harness = createHarness();
    await harness.command.handler("2 keep working", harness.context);

    const startup = harness.sessionStart("startup");
    await harness.command.handler("end", commandContext(harness));
    await startup;

    expect(harness.state()?.status).toBe("stopped");
    expect(harness.prompts).toEqual(["keep working"]);
  });

  test("does not recover a loop after an intentional process exit", async () => {
    const harness = createHarness();
    await harness.command.handler("2 keep working", harness.context);
    harness.sessionShutdown("quit");
    expect(harness.state()?.status).toBe("inactive");

    await harness.sessionStart("startup");
    expect(harness.prompts).toEqual(["keep working"]);
  });

  test("does not pause failures recovered before the agent settles", async () => {
    for (const stopReason of ["error", "aborted"] as const) {
      const harness = createHarness();
      await harness.command.handler("2 retry this", harness.context);

      harness.agentEnd(stopReason);
      expect(harness.state()).toMatchObject({ status: "active", currentIteration: 1 });

      harness.messageEnd("stop");
      harness.agentEnd("stop");
      await harness.settle();

      expect(harness.prompts).toEqual(["retry this", "retry this"]);
      expect(harness.state()).toMatchObject({ status: "active", currentIteration: 2, remainingBudget: 0 });
    }
  });

  test("pauses on terminal errors and resume continues in the current session", async () => {
    const harness = createHarness();
    await harness.command.handler("2 retry this", harness.context);
    harness.agentEnd("aborted");
    await harness.settle();
    expect(harness.state()).toMatchObject({
      status: "paused",
      currentIteration: 1,
      remainingBudget: 1,
      pauseReason: "assistant aborted",
    });
    await harness.settle();
    expect(harness.prompts).toHaveLength(1);
    await harness.command.handler("resume", commandContext(harness));
    expect(harness.prompts).toHaveLength(2);
    expect(harness.current.getSessionId()).toBe("session-1");
    expect(harness.state()).toMatchObject({ status: "active", currentIteration: 1, remainingBudget: 1 });
  });

  test("cancellation leaves a paused owner and cannot start a stale continuation", async () => {
    const harness = createHarness({ cancelReplacement: true });
    await harness.command.handler("2 work", harness.context);
    expect(harness.current.getSessionId()).toBe("session-0");
    expect(harness.state()?.status).toBe("paused");
    await harness.settle();
    expect(harness.prompts).toHaveLength(0);
  });

  test("marks the old owner inactive when transferring state", async () => {
    const harness = createHarness();
    const old = harness.current;
    await harness.command.handler("2 work", harness.context);
    expect(stateOf(old)?.status).toBe("inactive");
    expect(stateOf(harness.current)?.ownerSessionId).toBe("session-1");
    expect(stateOf(harness.current)?.ownerSessionId).not.toBe(old.id);
  });
});
