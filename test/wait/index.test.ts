import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import waitExtension, {
  WAIT_STATE_ENTRY,
  WAIT_WIDGET_KEY,
  formatRemaining,
  formatWaitWidget,
  parseWaitCommand,
  parseWaitDuration,
  parseWaitState,
  readWaitState,
} from "../../extensions/wait/index.ts";

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

type WaitEntry = { type: "custom"; customType: string; data: unknown };

function createHarness(entries: WaitEntry[] = []) {
  const handlers = new Map<string, (...args: any[]) => any>();
  const tools = new Map<string, any>();
  let autocomplete: AutocompleteProvider | undefined;
  const notifications: string[] = [];
  const widgets: Array<{ key: string; value: unknown }> = [];
  let widgetRenderRequests = 0;
  const messages: Array<{
    content: string;
    options?: {
      deliverAs?: "steer" | "followUp";
      expandPromptTemplates?: boolean;
    };
  }> = [];
  let idle = true;

  const context = {
    mode: "tui",
    hasUI: true,
    ui: {
      setWidget: (key: string, value: unknown) => {
        widgets.push({ key, value });
        if (typeof value === "function") value({ requestRender: () => { widgetRenderRequests += 1; } }, plainTheme);
      },
      notify: (message: string) => notifications.push(message),
      addAutocompleteProvider: (factory: (current: AutocompleteProvider) => AutocompleteProvider) => {
        autocomplete = factory({
          getSuggestions: async () => null,
          applyCompletion: () => { throw new Error("not used"); },
        });
      },
    },
    sessionManager: { getBranch: () => entries },
    isIdle: () => idle,
  } as unknown as ExtensionContext;

  const busyEvents: boolean[] = [];
  const pi = {
    events: { emit: (name: string, value: unknown) => {
      if (name === "pi-wait:busy") busyEvents.push(value as boolean);
    } },
    on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
    registerTool: (tool: any) => tools.set(tool.name, tool),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
    sendUserMessage: (
      content: string,
      options?: {
        deliverAs?: "steer" | "followUp";
        expandPromptTemplates?: boolean;
      },
    ) => {
      messages.push({ content, options });
    },
  } as unknown as ExtensionAPI;

  waitExtension(pi);
  handlers.get("session_start")?.({ reason: "startup" }, context);

  return {
    get autocomplete() { return autocomplete!; },
    context,
    entries,
    handlers,
    tools,
    notifications,
    widgets,
    get widgetRenderRequests() { return widgetRenderRequests; },
    messages,
    busyEvents,
    submit: (args: string, streamingBehavior?: "steer" | "followUp") => handlers.get("input")?.({
      text: `/wait${args ? ` ${args}` : ""}`,
      source: "interactive",
      streamingBehavior,
    }, context),
    settle: () => handlers.get("agent_settled")?.({}, context),
    setIdle: (value: boolean) => { idle = value; },
  };
}

function latestWidgetLines(harness: ReturnType<typeof createHarness>, width = 80): string[] | undefined {
  const value = [...harness.widgets].reverse().find(({ key }) => key === WAIT_WIDGET_KEY)?.value;
  if (Array.isArray(value)) return value as string[];
  if (typeof value !== "function") return undefined;
  return (value({ requestRender: () => {} }, plainTheme) as { render: (width: number) => string[] }).render(width);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

describe("wait parser and formatting", () => {
  test("parses durations, scheduling, and controls", () => {
    expect(parseWaitDuration("500ms")).toBe(500);
    expect(parseWaitDuration("1.5m")).toBe(90_000);
    expect(parseWaitDuration("2h")).toBe(7_200_000);
    expect(parseWaitDuration("1d")).toBe(86_400_000);
    expect(parseWaitCommand("5m check the deployment")).toEqual({
      kind: "schedule",
      delay: 300_000,
      prompt: "check the deployment",
    });
    expect(parseWaitCommand("5m")).toEqual({ kind: "schedule", delay: 300_000 });
    expect(parseWaitCommand("now")).toEqual({ kind: "now" });
    expect(parseWaitCommand("pause")).toEqual({ kind: "pause" });
    expect(parseWaitCommand("resume")).toEqual({ kind: "resume" });
    expect(parseWaitCommand("status")).toEqual({ kind: "status" });
    expect(parseWaitCommand("")).toEqual({ kind: "status" });
    expect(parseWaitCommand("cancel")).toEqual({ kind: "cancel" });
    expect(() => parseWaitDuration("5")).toThrow("duration");
    expect(() => parseWaitDuration("0.5ms")).toThrow("1ms");
    expect(() => parseWaitDuration("25d")).toThrow("24d");
  });

  test("formats the countdown and truncates the queued prompt", () => {
    expect(formatRemaining(61_000)).toBe("1m 1s");
    expect(formatRemaining(3_600_000)).toBe("1h");
    const line = formatWaitWidget({ prompt: "check\nall deployment environments", dueAt: 62_000 }, 36, 1_000);
    expect(stripTerminalSequences(line)).toBe("◷ WAIT 1m 1s · check all deployment…");
    expect(visibleWidth(line)).toBe(36);

    const themed = formatWaitWidget({ prompt: "check", dueAt: 62_000 }, 200, 1_000, {
      fg: (color: string, text: string) => `[${color}]${text}`,
      bold: (text: string) => `*${text}*`,
    });
    expect(themed.startsWith("[warning]◷ [accent]*WAIT* [muted]1m 1s")).toBe(true);

    const paused = formatWaitWidget({ prompt: "check again", remaining: 61_000, paused: true }, 80);
    expect(stripTerminalSequences(paused)).toBe("⏸ WAIT paused 1m 1s · check again · /wait resume · /wait cancel");
  });

  test("reads the latest persisted state", () => {
    const pending = {
      version: 1 as const,
      pending: { prompt: "check deployment", remaining: 5_000, paused: true as const },
    };
    expect(parseWaitState(pending)).toEqual(pending);
    expect(readWaitState([
      { type: "custom", customType: WAIT_STATE_ENTRY, data: pending },
      { type: "custom", customType: WAIT_STATE_ENTRY, data: { version: 1, pending: null } },
    ])).toEqual({ version: 1, pending: null });
  });

  test("completes the command, controls, and common durations", async () => {
    const { autocomplete } = createHarness();
    const options = { signal: new AbortController().signal } as any;
    expect(await autocomplete.getSuggestions(["/wa"], 0, 3, options)).toEqual({
      prefix: "/wa",
      items: [{
        value: "/wait ",
        label: "/wait",
        description: "Send a queued message after a timeout",
      }],
    });
    expect(await autocomplete.getSuggestions(["/wait ca"], 0, 8, options)).toEqual({
      prefix: "ca",
      items: [{ value: "cancel", label: "cancel", description: "Cancel the queued message" }],
    });
    expect(await autocomplete.getSuggestions(["/wait no"], 0, 8, options)).toEqual({
      prefix: "no",
      items: [{ value: "now", label: "now", description: "Send the queued message now" }],
    });
    expect(await autocomplete.getSuggestions(["/wait pa"], 0, 8, options)).toEqual({
      prefix: "pa",
      items: [{ value: "pause", label: "pause", description: "Pause the active countdown" }],
    });
    expect(await autocomplete.getSuggestions(["/wait re"], 0, 8, options)).toEqual({
      prefix: "re",
      items: [{ value: "resume", label: "resume", description: "Resume the paused countdown" }],
    });
    expect(await autocomplete.getSuggestions(["/wait 5"], 0, 7, options)).toEqual({
      prefix: "5",
      items: [{ value: "5m ", label: "5m <prompt>", description: "Send a message after 5m" }],
    });
    expect(await autocomplete.getSuggestions(["/wait 1d"], 0, 8, options)).toEqual({
      prefix: "1d",
      items: [{ value: "1d ", label: "1d <prompt>", description: "Send a message after 1d" }],
    });
  });
});

describe("wait lifecycle", () => {
  test("updates the countdown without re-registering and reordering its widget", async () => {
    const harness = createHarness();

    await harness.submit("2s keep widget position stable");
    expect(harness.widgets.filter(({ value }) => value !== undefined)).toHaveLength(1);
    await sleep(1_050);

    expect(harness.widgets.filter(({ value }) => value !== undefined)).toHaveLength(1);
    expect(harness.widgetRenderRequests).toBeGreaterThan(0);
    await harness.submit("cancel");
  });

  test("delivers when idle and clears the widget", async () => {
    const harness = createHarness();

    await harness.submit("5ms run the checks");
    expect(latestWidgetLines(harness)?.[0]).toContain("/wait cancel");
    await sleep(15);

    expect(harness.messages).toEqual([{
      content: "run the checks",
      options: { expandPromptTemplates: true },
    }]);
    expect(harness.widgets.at(-1)).toEqual({ key: WAIT_WIDGET_KEY, value: undefined });
  });

  test("holds a loop boundary until the delivered turn settles", async () => {
    const harness = createHarness();
    await harness.submit("5ms check later");
    await Promise.resolve();
    expect(harness.busyEvents.at(-1)).toBe(true);
    await sleep(15);
    harness.settle(); // The preceding turn may settle before the follow-up starts.
    await Promise.resolve();
    expect(harness.busyEvents.at(-1)).toBe(true);
    harness.handlers.get("before_agent_start")?.({}, harness.context);
    harness.settle();
    await Promise.resolve();
    expect(harness.busyEvents.at(-1)).toBe(false);
  });

  test("releases the loop when the run it was queued into settles", async () => {
    const harness = createHarness();
    harness.setIdle(false);
    await harness.submit("5ms check later", "steer");
    await sleep(15);
    expect(harness.messages).toHaveLength(1);
    expect(harness.busyEvents.at(-1)).toBe(true);
    harness.settle(); // Pi runs it in the active run, without before_agent_start.
    await Promise.resolve();
    expect(harness.busyEvents.at(-1)).toBe(false);
  });

  test("starts an Enter-steered timer immediately while busy", async () => {
    const harness = createHarness();
    harness.setIdle(false);

    await harness.submit("5ms inspect the result", "steer");
    await sleep(15);

    expect(harness.messages).toEqual([
      {
        content: "inspect the result",
        options: { deliverAs: "followUp", expandPromptTemplates: true },
      },
    ]);
  });

  test("does not start a queued follow-up timer until the agent settles", async () => {
    const harness = createHarness();
    harness.setIdle(false);

    await harness.submit("10ms inspect after settling", "followUp");
    expect(latestWidgetLines(harness)?.[0]).toContain("WAIT queued");
    await sleep(15);
    expect(harness.messages).toEqual([]);

    harness.setIdle(true);
    harness.settle();
    await sleep(15);

    expect(harness.messages).toEqual([{
      content: "inspect after settling",
      options: { expandPromptTemplates: true },
    }]);
  });

  test("lets an agent defer same-session continuation and terminates its turn", async () => {
    const harness = createHarness();
    const tool = harness.tools.get("wait_then_continue");

    const result = await tool.execute(
      "call-1",
      { duration: "10ms", prompt: "  check for review feedback  " },
      new AbortController().signal,
      () => {},
      harness.context,
    );

    expect(result).toEqual({
      content: [{ type: "text", text: "Continuation scheduled in 1s." }],
      details: { duration: "10ms", delay: 10, prompt: "check for review feedback" },
      terminate: true,
    });
    expect(latestWidgetLines(harness)?.[0]).toContain("WAIT queued");
    await sleep(15);
    expect(harness.messages).toEqual([]);

    harness.settle();
    await sleep(15);
    expect(harness.messages).toEqual([{
      content: "check for review feedback",
      options: { expandPromptTemplates: true },
    }]);
  });

  test("lets the agent cancel a deferred wait without ending its turn", async () => {
    const harness = createHarness();
    const start = harness.tools.get("wait_then_continue");
    const stop = harness.tools.get("cancel_wait");

    await start.execute("call-1", { duration: "5ms", prompt: "do not send" }, new AbortController().signal, () => {}, harness.context);
    await Promise.resolve();
    expect(harness.busyEvents.at(-1)).toBe(true);

    const result = await stop.execute("call-2", {}, new AbortController().signal, () => {}, harness.context);
    expect(result).toEqual({
      content: [{ type: "text", text: "Queued wait cancelled." }],
      details: { cancelled: true },
    });
    expect(readWaitState(harness.entries)).toEqual({ version: 1, pending: null });
    expect(harness.widgets.at(-1)).toEqual({ key: WAIT_WIDGET_KEY, value: undefined });
    await Promise.resolve();
    expect(harness.busyEvents.at(-1)).toBe(false);
    harness.settle();
    await sleep(15);
    expect(harness.messages).toEqual([]);

    expect(await stop.execute("call-3", {}, new AbortController().signal, () => {}, harness.context)).toEqual({
      content: [{ type: "text", text: "No wait is queued." }],
      details: { cancelled: false },
    });
  });

  test("lets the agent cancel an active or paused countdown", async () => {
    const harness = createHarness();
    const stop = harness.tools.get("cancel_wait");

    await harness.submit("10ms active prompt");
    await stop.execute("call-1", {}, new AbortController().signal, () => {}, harness.context);
    await sleep(15);
    expect(harness.messages).toEqual([]);

    await harness.submit("10ms paused prompt");
    await harness.submit("pause");
    await stop.execute("call-2", {}, new AbortController().signal, () => {}, harness.context);
    expect(readWaitState(harness.entries)).toEqual({ version: 1, pending: null });
    await sleep(15);
    expect(harness.messages).toEqual([]);
  });

  test("rejects invalid agent wait arguments", async () => {
    const harness = createHarness();
    const tool = harness.tools.get("wait_then_continue");

    expect(tool.description).toContain("During an active /loop");
    await expect(tool.execute(
      "call-1",
      { duration: "forever", prompt: "continue" },
      new AbortController().signal,
      () => {},
      harness.context,
    )).rejects.toThrow("duration");
    await expect(tool.execute(
      "call-2",
      { duration: "1m", prompt: "   " },
      new AbortController().signal,
      () => {},
      harness.context,
    )).rejects.toThrow("continuation prompt");
  });

  test("dispatches a queued slash command with skill arguments", async () => {
    const harness = createHarness();

    await harness.submit("5ms /skill:myskill skill argument here");
    await sleep(15);

    expect(harness.messages).toEqual([{
      content: "/skill:myskill skill argument here",
      options: { expandPromptTemplates: true },
    }]);
  });

  test("resets a queued message timeout without replacing its prompt", async () => {
    const harness = createHarness();

    await harness.submit("100ms original prompt");
    await harness.submit("5ms");
    expect(harness.notifications.at(-1)).toBe("updated wait; waiting 1s");
    await sleep(15);

    expect(harness.messages).toEqual([{
      content: "original prompt",
      options: { expandPromptTemplates: true },
    }]);
  });

  test("keeps a deferred timer deferred when updating its timeout", async () => {
    const harness = createHarness();
    harness.setIdle(false);

    await harness.submit("100ms after settling", "followUp");
    await harness.submit("5ms", "followUp");
    expect(harness.notifications.at(-1)).toBe("updated queued message; timer starts after the agent settles");
    await sleep(15);
    expect(harness.messages).toEqual([]);

    harness.setIdle(true);
    harness.settle();
    await sleep(15);
    expect(harness.messages[0]?.content).toBe("after settling");
  });

  test("pauses and resumes an active countdown", async () => {
    const harness = createHarness();

    await harness.submit("80ms send after resuming");
    await sleep(10);
    await harness.submit("pause");
    expect(harness.notifications.at(-1)).toContain("wait paused with");
    expect(latestWidgetLines(harness)?.[0]).toContain("/wait resume");

    await sleep(90);
    expect(harness.messages).toEqual([]);
    await harness.submit("status");
    expect(harness.notifications.at(-1)).toContain("wait: paused with");

    await harness.submit("resume");
    expect(harness.notifications.at(-1)).toContain("wait resumed");
    await sleep(90);
    expect(harness.messages).toEqual([{
      content: "send after resuming",
      options: { expandPromptTemplates: true },
    }]);
  });

  test("reports invalid pause and resume states", async () => {
    const harness = createHarness();

    await harness.submit("pause");
    expect(harness.notifications.at(-1)).toBe("wait: no queued message");
    await harness.submit("100ms queued", "followUp");
    await harness.submit("pause");
    expect(harness.notifications.at(-1)).toBe("wait: timer has not started yet");
    await harness.submit("resume");
    expect(harness.notifications.at(-1)).toBe("wait: not paused");
  });

  test("resets a paused countdown without resuming it", async () => {
    const harness = createHarness();

    await harness.submit("100ms original prompt");
    await harness.submit("pause");
    await harness.submit("5ms");
    expect(harness.notifications.at(-1)).toBe("updated paused wait; 1s remaining");
    await sleep(15);
    expect(harness.messages).toEqual([]);

    await harness.submit("resume");
    await sleep(15);
    expect(harness.messages[0]?.content).toBe("original prompt");
  });

  test("sends the queued message now", async () => {
    const harness = createHarness();
    harness.setIdle(false);

    await harness.submit("100ms send me");
    await harness.submit("now", "followUp");

    expect(harness.messages).toEqual([{
      content: "send me",
      options: { deliverAs: "followUp", expandPromptTemplates: true },
    }]);
    await sleep(110);
    expect(harness.messages).toHaveLength(1);
  });

  test("reports duration-only and now commands when no message is queued", async () => {
    const harness = createHarness();

    await harness.submit("10ms");
    expect(harness.notifications.at(-1)).toBe("wait: no queued message; provide a prompt");
    await harness.submit("now");
    expect(harness.notifications.at(-1)).toBe("wait: no queued message");
  });

  test("cancels and replaces queued messages", async () => {
    const harness = createHarness();

    await harness.submit("100ms first");
    await harness.submit("15ms second");
    expect(harness.notifications.at(-1)).toContain("replaced queued message");
    await harness.submit("cancel");
    await sleep(25);

    expect(harness.messages).toEqual([]);
    expect(harness.notifications.at(-1)).toBe("queued message cancelled");
  });

  test("cancels pending delivery on session shutdown", async () => {
    const harness = createHarness();

    await harness.submit("5ms should not send");
    harness.handlers.get("session_shutdown")?.({ reason: "quit" }, harness.context);
    await sleep(15);

    expect(harness.messages).toEqual([]);
  });

  test("restores a paused prompt after reload", async () => {
    const before = createHarness();
    await before.submit("10m check deployment");
    await before.submit("pause");
    before.handlers.get("session_shutdown")?.({ reason: "reload" }, before.context);

    const after = createHarness(before.entries);
    after.handlers.get("session_start")?.({ reason: "reload" }, after.context);
    await after.submit("status");

    expect(after.notifications.at(-1)).toContain("wait: paused with 10m remaining");
    expect(after.notifications.at(-1)).toContain("check deployment");
    after.handlers.get("session_shutdown")?.({ reason: "quit" }, after.context);
  });

  test("delivers an elapsed prompt after reload", async () => {
    const entries: WaitEntry[] = [{
      type: "custom",
      customType: WAIT_STATE_ENTRY,
      data: { version: 1, pending: { prompt: "check deployment", dueAt: Date.now() - 1 } },
    }];
    const harness = createHarness(entries);
    harness.handlers.get("session_start")?.({ reason: "reload" }, harness.context);
    await sleep(10);

    expect(harness.messages).toEqual([{
      content: "check deployment",
      options: { expandPromptTemplates: true },
    }]);
    expect(readWaitState(entries)).toEqual({ version: 1, pending: null });
    harness.handlers.get("session_shutdown")?.({ reason: "quit" }, harness.context);
  });
});
