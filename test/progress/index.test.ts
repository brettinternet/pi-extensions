import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { loadConfig } from "../../extensions/progress/config.ts";
import progressExtension, { RUNTIME_ENTRY } from "../../extensions/progress/index.ts";

type Handler = (
  event: Record<string, unknown>,
  ctx: ExtensionContext,
) => unknown;
type WidgetFactory = (tui: TUI, theme: Theme) => Component;

const theme = {
  fg: (_color: string, text: string) => text,
} as Theme;

function setup() {
  const handlers = new Map<string, Handler>();
  const eventHandlers = new Map<string, Array<(value: unknown) => void>>();
  let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  const shortcuts = new Map<string, Parameters<ExtensionAPI["registerShortcut"]>[1]>();
  const notifications: string[] = [];
  const entries: Array<{ type: string; data: unknown }> = [];
  const widgets: Array<{
    key: string;
    content: WidgetFactory | undefined;
    options?: { placement?: string };
  }> = [];
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerCommand: (_name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
      command = options;
    },
    registerShortcut: (key: string, options: Parameters<ExtensionAPI["registerShortcut"]>[1]) => {
      shortcuts.set(key, options);
    },
    appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
    events: {
      on: (name: string, handler: (value: unknown) => void) => {
        const registered = eventHandlers.get(name) ?? [];
        registered.push(handler);
        eventHandlers.set(name, registered);
        return () => {
          const current = eventHandlers.get(name) ?? [];
          eventHandlers.set(name, current.filter((candidate) => candidate !== handler));
        };
      },
      emit: (name: string, value: unknown) => {
        for (const handler of eventHandlers.get(name) ?? []) handler(value);
      },
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: "/repo",
    hasUI: true,
    ui: {
      setWidget: (
        key: string,
        content: WidgetFactory | undefined,
        options?: { placement?: string },
      ) => widgets.push({ key, content, options }),
      notify: (message: string) => notifications.push(message),
    },
    sessionManager: { getBranch: () => [] },
    modelRegistry: { getAvailable: () => [] },
  } as unknown as ExtensionContext;
  progressExtension(pi);
  return {
    handlers,
    events: (name: string, value: unknown) => {
      for (const handler of eventHandlers.get(name) ?? []) handler(value);
    },
    widgets,
    command: command!,
    shortcut: shortcuts.get("alt+g")!,
    shortcuts,
    notifications,
    entries,
    ctx,
  };
}

async function flushRender(): Promise<void> {
  await new Promise((resolve) => queueMicrotask(resolve));
}

function latestLines(
  widgets: ReturnType<typeof setup>["widgets"],
  width = 120,
): readonly string[] {
  const widget = widgets.at(-1);
  if (!widget?.content) return [];
  return widget.content({} as TUI, theme).render(width);
}

describe("progress extension", () => {
  test("renders observed activity below the editor without context hooks", async () => {
    const { handlers, widgets, ctx } = setup();
    expect(handlers.has("context")).toBeFalse();

    handlers.get("session_start")!({}, ctx);
    expect(latestLines(widgets)).toEqual([]);

    handlers.get("before_agent_start")!({}, ctx);
    await flushRender();
    expect(latestLines(widgets)).toEqual(["progress <1m · ● thinking"]);

    handlers.get("tool_execution_start")!(
      {
        toolCallId: "edit-1",
        toolName: "edit",
        args: { path: "/repo/src/a.ts" },
      },
      ctx,
    );
    await flushRender();
    expect(latestLines(widgets)).toEqual(["progress <1m · ● edit src/a.ts"]);
    expect(widgets.at(-1)?.options).toEqual({ placement: "belowEditor" });

    handlers.get("tool_result")!(
      {
        toolCallId: "edit-1",
        toolName: "edit",
        input: { path: "/repo/src/a.ts" },
        isError: false,
      },
      ctx,
    );
    handlers.get("agent_settled")!({}, ctx);
    await flushRender();
    expect(latestLines(widgets)).toEqual([
      "progress <1m · ✓ settled",
      "touched src/a.ts",
    ]);
  });

  test("tracks activity when Pi supplies a fresh context for each event", async () => {
    const { handlers, widgets, ctx } = setup();

    handlers.get("session_start")!({}, { ...ctx });
    handlers.get("before_agent_start")!({}, { ...ctx });
    handlers.get("tool_execution_start")!(
      {
        toolCallId: "edit-1",
        toolName: "edit",
        args: { path: "/repo/src/a.ts" },
      },
      { ...ctx },
    );
    await flushRender();

    expect(latestLines(widgets)).toEqual(["progress <1m · ● edit src/a.ts"]);
  });

  test("does not render a stale context after session replacement or shutdown", async () => {
    const { handlers, widgets, ctx } = setup();
    let stale = false;
    Object.defineProperty(ctx, "hasUI", {
      get: () => {
        if (stale) throw new Error("stale extension ctx");
        return true;
      },
    });

    handlers.get("session_start")!({}, ctx);
    handlers.get("before_agent_start")!({}, ctx);
    handlers.get("session_before_switch")!({}, ctx);
    stale = true;
    await flushRender();

    stale = false;
    const replacement = { ...ctx, hasUI: true } as ExtensionContext;
    stale = true;
    handlers.get("session_start")!({}, replacement);
    handlers.get("before_agent_start")!({}, replacement);
    await flushRender();
    expect(latestLines(widgets)).toEqual(["progress <1m · ● thinking"]);

    handlers.get("tool_execution_start")!(
      { toolCallId: "edit-1", toolName: "edit", args: { path: "/repo/src/a.ts" } },
      replacement,
    );
    handlers.get("session_shutdown")!({}, replacement);
    Object.defineProperty(replacement, "hasUI", { get: () => { throw new Error("stale extension ctx"); } });
    await flushRender();
    expect(widgets.at(-1)?.content).toBeUndefined();
  });

  test("starts counting runtime at the first prompt", async () => {
    const now = spyOn(Date, "now").mockReturnValue(1_000);
    const { handlers, widgets, ctx } = setup();
    try {
      handlers.get("session_start")!({}, ctx);
      now.mockReturnValue(3_601_000);
      expect(latestLines(widgets)).toEqual([]);

      handlers.get("before_agent_start")!({ messageType: "user", prompt: "Start" }, ctx);
      await flushRender();
      expect(latestLines(widgets)).toEqual(["progress <1m · ● thinking"]);
    } finally {
      handlers.get("session_shutdown")!({}, ctx);
      now.mockRestore();
    }
  });

  test("accumulates active work while excluding idle and UI prompt time", async () => {
    const now = spyOn(Date, "now").mockReturnValue(0);
    const { handlers, widgets, entries, ctx } = setup();
    try {
      handlers.get("session_start")!({}, ctx);
      handlers.get("before_agent_start")!({ messageType: "user", prompt: "First" }, ctx);
      now.mockReturnValue(30_000);
      handlers.get("ui_prompt_start")!({}, ctx);
      now.mockReturnValue(90_000);
      handlers.get("ui_prompt_end")!({}, ctx);
      now.mockReturnValue(120_000);
      handlers.get("agent_settled")!({}, ctx);
      await flushRender();

      expect(latestLines(widgets)).toEqual(["progress 1m · ✓ settled"]);
      expect(entries).toContainEqual({
        type: RUNTIME_ENTRY,
        data: { activeMs: 60_000, agentMs: 0 },
      });

      now.mockReturnValue(420_000);
      expect(latestLines(widgets)).toEqual(["progress 1m · ✓ settled"]);

      handlers.get("before_agent_start")!({ messageType: "user", prompt: "Second" }, ctx);
      now.mockReturnValue(480_000);
      await flushRender();
      expect(latestLines(widgets)).toEqual(["progress 2m · ● thinking"]);
    } finally {
      handlers.get("session_shutdown")!({}, ctx);
      now.mockRestore();
    }
  });

  test("restores accumulated active and subagent work from session metadata", () => {
    const { handlers, widgets, ctx } = setup();
    ctx.sessionManager.getBranch = () => [{
      type: "custom",
      customType: RUNTIME_ENTRY,
      data: { activeMs: 90 * 60_000, agentMs: 125 * 60_000 },
    }] as any;

    handlers.get("session_start")!({}, ctx);
    expect(latestLines(widgets)).toEqual(["progress 1h · agents 2h"]);
    handlers.get("session_shutdown")!({}, ctx);
  });

  test("shows cumulative subagent time separately and hides it when absent", async () => {
    const { handlers, events, widgets, entries, ctx } = setup();
    handlers.get("session_start")!({}, ctx);
    handlers.get("before_agent_start")!({}, ctx);
    await flushRender();
    expect(latestLines(widgets)).toEqual(["progress <1m · ● thinking"]);

    events("prompt-template:subagent:response", {
      requestId: "attempt-1",
      ownerRunId: "workflow-1",
      nodeId: "review",
      usage: { durationMs: 40 * 60_000 },
    });
    events("prompt-template:subagent:response", {
      requestId: "attempt-2",
      ownerRunId: "workflow-1",
      nodeId: "tests",
      usage: { durationMs: 35 * 60_000 },
    });
    events("subagent:foreground-complete", {
      id: "workflow-1",
      mode: "workflow",
      durationMs: 45 * 60_000,
    });
    await flushRender();

    expect(latestLines(widgets)).toEqual([
      "progress <1m · agents 1h · ● thinking",
    ]);
    expect(entries.at(-1)).toEqual({
      type: RUNTIME_ENTRY,
      data: { activeMs: expect.any(Number), agentMs: 75 * 60_000 },
    });
  });

  test("records direct and async subagent completion time", async () => {
    const { handlers, events, widgets, ctx } = setup();
    handlers.get("session_start")!({}, ctx);
    handlers.get("before_agent_start")!({}, ctx);

    events("subagent:foreground-complete", {
      id: "direct-1",
      mode: "single",
      durationMs: 20 * 60_000,
    });
    events("subagent:async-complete", {
      id: "async-1",
      mode: "single",
      durationMs: 25 * 60_000,
    });
    await flushRender();

    expect(latestLines(widgets)).toEqual(["progress <1m · agents 45m · ● thinking"]);
  });

  test("keeps a read-only result until the next request starts", async () => {
    const { handlers, widgets, ctx } = setup();
    handlers.get("session_start")!({}, ctx);
    handlers.get("before_agent_start")!({}, ctx);
    handlers.get("tool_execution_start")!(
      {
        toolCallId: "read-1",
        toolName: "read",
        args: { path: "/repo/src/a.ts" },
      },
      ctx,
    );
    handlers.get("tool_result")!(
      {
        toolCallId: "read-1",
        toolName: "read",
        input: { path: "/repo/src/a.ts" },
        isError: false,
      },
      ctx,
    );
    handlers.get("agent_settled")!({}, ctx);
    await flushRender();
    expect(latestLines(widgets)).toEqual(["progress <1m · ✓ settled"]);

    handlers.get("before_agent_start")!({}, ctx);
    await flushRender();
    expect(latestLines(widgets)).toEqual(["progress <1m · ● thinking"]);
  });

  test("shows check outcomes and clears state for the next request", async () => {
    const { handlers, widgets, ctx } = setup();
    handlers.get("session_start")!({}, ctx);
    handlers.get("before_agent_start")!({}, ctx);
    handlers.get("tool_execution_start")!(
      {
        toolCallId: "check-1",
        toolName: "bash",
        args: { command: "bun test" },
      },
      ctx,
    );
    handlers.get("tool_result")!(
      {
        toolCallId: "check-1",
        toolName: "bash",
        input: { command: "bun test" },
        isError: true,
      },
      ctx,
    );
    await flushRender();
    expect(latestLines(widgets)).toEqual([
      "progress <1m · ● thinking · ✗ bun test",
    ]);

    handlers.get("before_agent_start")!({}, ctx);
    await flushRender();
    expect(latestLines(widgets)).toEqual(["progress <1m · ● thinking"]);
  });

  test("completes steps, status, model, and disabling inference", () => {
    const { command } = setup();
    expect(command.getArgumentCompletions?.("steps a")).toEqual([
      { value: "steps all", label: "steps all", description: "Show the full inferred progress history" },
    ]);
    expect(command.getArgumentCompletions?.("steps r")).toEqual([
      { value: "steps recent", label: "steps recent", description: "Show the latest eight history lines" },
    ]);
    expect(command.getArgumentCompletions?.("sta")).toEqual([
      { value: "status", label: "status", description: "Show inference status and configuration" },
    ]);
    expect(command.getArgumentCompletions?.("model of")).toEqual([
      { value: "model off", label: "off", description: "Disable progress inference" },
    ]);
  });

  test("shows progress history from the command and shortcut without a TUI", async () => {
    const { command, shortcut, notifications, ctx } = setup();
    ctx.sessionManager.getBranch = () => [{
      type: "custom",
      customType: "pi-progress-inference-v1",
      data: {
        phase: "Implementation",
        current: "Updated progress history",
        completed: ["Added the overlay"],
        blocked: [],
        confidence: 0.9,
      },
    }] as any;

    await command.handler("steps", ctx as unknown as ExtensionCommandContext);
    await shortcut.handler(ctx);

    expect(notifications).toEqual([
      "1. Implementation · Updated progress history\n  ✓ Added the overlay",
      "1. Implementation · Updated progress history\n  ✓ Added the overlay",
    ]);
  });

  test("toggles recent and full-width progress history above the TUI editor", async () => {
    const { command, shortcuts, widgets, ctx } = setup();
    (ctx as { mode?: string }).mode = "tui";
    ctx.sessionManager.getBranch = () => [{
      type: "custom",
      customType: "pi-progress-inference-v1",
      data: {
        phase: "Implementation",
        current: "Moved progress history",
        completed: ["Used an above-editor widget"],
        blocked: [],
        confidence: 0.9,
      },
    }] as any;

    await command.handler("steps", ctx as unknown as ExtensionCommandContext);
    expect(widgets.at(-1)?.options).toEqual({ placement: "aboveEditor" });
    expect(latestLines(widgets)).toEqual([
      "Progress history",
      "1. Implementation · Moved progress history",
      "✓ Used an above-editor widget",
      "alt+g or /progress steps to close",
    ]);

    ctx.sessionManager.getBranch = () => Array.from({ length: 9 }, (_, index) => ({
      type: "custom",
      customType: "pi-progress-inference-v1",
      data: {
        phase: `Run ${index + 1}`,
        current: "Done",
        completed: [],
        blocked: [],
        confidence: 0.9,
      },
    })) as any;
    expect(latestLines(widgets)[0]).toBe(
      "Progress history · 1 earlier lines · /progress steps all or alt+shift+g",
    );

    await command.handler("steps all", ctx as unknown as ExtensionCommandContext);
    expect(latestLines(widgets)).toHaveLength(11);
    expect(latestLines(widgets).at(-1)).toBe(
      "alt+shift+g to close · /progress steps recent to collapse",
    );

    await shortcuts.get("alt+shift+g")!.handler(ctx);
    expect(widgets.at(-1)).toMatchObject({
      key: "pi-progress-history",
      content: undefined,
    });
  });

  test("sets, shows, and disables the inference model", async () => {
    const previous = process.env.PI_CODING_AGENT_DIR;
    const directory = await mkdtemp(join(tmpdir(), "pi-progress-command-"));
    process.env.PI_CODING_AGENT_DIR = directory;
    try {
      const { command, notifications, ctx } = setup();
      const commandContext = ctx as unknown as ExtensionCommandContext;
      await command.handler("model openai/gpt-5-nano:minimal", commandContext);
      expect(await loadConfig(join(directory, "pi-progress.jsonc"))).toEqual({
        model: "openai/gpt-5-nano:minimal",
        maxInputChars: 12_000,
        maxTokens: 180,
        timeoutMs: 15_000,
      });

      await command.handler("model", commandContext);
      await command.handler("model off", commandContext);
      expect(notifications).toEqual([
        "Progress model: openai/gpt-5-nano:minimal",
        "Progress model: openai/gpt-5-nano:minimal",
        "Progress model: off",
      ]);
      expect((await loadConfig(join(directory, "pi-progress.jsonc"))).model).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });

  test("removes its widget when the session shuts down", () => {
    const { handlers, widgets, ctx } = setup();
    handlers.get("session_start")!({}, ctx);
    handlers.get("session_shutdown")!({}, ctx);
    expect(widgets.slice(-2)).toEqual([
      { key: "pi-progress", content: undefined, options: undefined },
      { key: "pi-progress-history", content: undefined, options: undefined },
    ]);
  });
});
