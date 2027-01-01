import { StringEnum } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import { Value } from "typebox/value";

import {
  renderHerdrWatchMessage,
  type HerdrWatchMessageDetails,
} from "./message.ts";
import {
  createSocketTransport,
  type HerdrAgentInfo,
  type HerdrEventEnvelope,
  type HerdrSubscription,
  type HerdrSubscriptionHandle,
  type HerdrTransport,
  type HerdrWatchState,
} from "./socket.ts";
import {
  SUSPENDED_WATCH_ENTRY_TYPE,
  suspendedWatchFrom,
  watchSuspension,
  type PersistedHerdrWatch,
} from "./suspension.ts";
import {
  renderHerdrWatchWidget,
  type WatchedAgentSnapshot,
} from "./widget.ts";

const WIDGET_KEY = "pi-herdr-watch";
const HERDR_WATCH_BUSY_EVENT = "pi-herdr-watch:busy";
const DEFAULT_TIMEOUT_SECONDS = 1_800;
const MAX_TIMEOUT_SECONDS = 86_400;
const DEFAULT_COALESCE_MS = 50;
const WIDGET_REFRESH_MS = 1_000;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000] as const;
const LIVE_NAME_PATTERN =
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31})?$/;

export const DEFAULT_UNTIL_STATES: readonly HerdrWatchState[] = [
  "blocked",
  "done",
  "idle",
  "error",
  "unknown",
];

const stringEnum = <const T extends readonly string[]>(values: T) =>
  Type.Unsafe<T[number]>(StringEnum(values));

export const herdrWatchParameters = Type.Object(
  {
    action: stringEnum(["start", "status", "cancel"]),
    ignoreFocused: Type.Optional(
      Type.Boolean({
        description:
          "Skip waking on agents whose pane is currently focused (default true). Focused agents remain in the live widget and snapshots.",
      })
    ),
    label: Type.Optional(
      Type.String({
        maxLength: 80,
        minLength: 1,
        description: "Short label for the live widget (default: workers).",
      })
    ),
    names: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 65 }), {
        maxItems: 32,
        minItems: 1,
        description:
          "Herdr live agent names or herdr-core terminal names/addresses (e.g. t7, vps/t7) to watch (for action=start).",
      })
    ),
    timeoutSeconds: Type.Optional(
      Type.Number({
        maximum: MAX_TIMEOUT_SECONDS,
        minimum: 1,
        description:
          "Maximum wait in seconds before waking with timed_out=true (default 1800).",
      })
    ),
    until: Type.Optional(
      Type.Array(
        stringEnum(["blocked", "done", "idle", "error", "unknown", "absent"]),
        {
          maxItems: 6,
          minItems: 1,
          description:
            "Agent states that wake Pi (default: blocked, done, idle, error, unknown). absent means the agent exited or its terminal is gone, and always wakes.",
        }
      )
    ),
  },
  { additionalProperties: false }
);

export type HerdrWatchParameters = Static<typeof herdrWatchParameters>;

const bridgeArgumentsSchema = Type.Object(
  {
    ignoreFocused: Type.Optional(Type.Union([Type.Boolean(), Type.String()])),
    names: Type.Optional(
      Type.Union([Type.Array(Type.String()), Type.String()])
    ),
    timeoutSeconds: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    until: Type.Optional(
      Type.Union([Type.Array(Type.String()), Type.String()])
    ),
  },
  { additionalProperties: true }
);

const stringSchema = Type.String();

type PrepareArguments = NonNullable<
  ToolDefinition<typeof herdrWatchParameters>["prepareArguments"]
>;

export const prepareHerdrWatchArguments: PrepareArguments = (input) => {
  if (!Value.Check(bridgeArgumentsSchema, input)) {
    return input as HerdrWatchParameters;
  }
  const prepared = { ...input };
  if (prepared.ignoreFocused === "true") prepared.ignoreFocused = true;
  if (prepared.ignoreFocused === "false") prepared.ignoreFocused = false;
  if (Value.Check(stringSchema, prepared.timeoutSeconds)) {
    const parsed = Number(prepared.timeoutSeconds);
    if (Number.isFinite(parsed)) prepared.timeoutSeconds = parsed;
  }
  for (const key of ["names", "until"] as const) {
    const value = prepared[key];
    if (Value.Check(stringSchema, value)) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (Array.isArray(parsed)) prepared[key] = parsed;
      } catch {
        // Leave invalid JSON intact for standard schema validation.
      }
    }
  }
  return prepared as HerdrWatchParameters;
};

export interface MatchedAgentEvent extends WatchedAgentSnapshot {
  readonly event: HerdrWatchState;
}

export interface WatchResultPayload {
  readonly agents: Record<string, WatchedAgentSnapshot>;
  readonly matched: readonly MatchedAgentEvent[];
  readonly timed_out: boolean;
}

export interface HerdrWatchOptions {
  readonly coalesceMs?: number;
  readonly env?: Record<string, string | undefined>;
  readonly now?: () => number;
  readonly reconnectDelaysMs?: readonly number[];
  readonly transport?: HerdrTransport;
}

interface Evaluation {
  readonly agents: Record<string, WatchedAgentSnapshot>;
  readonly anyFocused: boolean;
  readonly matched: MatchedAgentEvent[];
  readonly ordered: WatchedAgentSnapshot[];
  readonly paneIds: Set<string>;
}

interface ActiveWatch {
  coalesceTimer?: ReturnType<typeof setTimeout>;
  readonly expiresAt: number;
  readonly generation: number;
  readonly ignoreFocused: boolean;
  readonly label: string;
  readonly names: readonly string[];
  paneIds: Set<string>;
  reconnectAttempt: number;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  reconnecting: boolean;
  refreshing: boolean;
  refreshPending: boolean;
  snapshots: WatchedAgentSnapshot[];
  anyFocused: boolean;
  readonly startedAt: number;
  subscription?: HerdrSubscriptionHandle;
  readonly targets: ReadonlySet<HerdrWatchState>;
  timeoutTimer?: ReturnType<typeof setTimeout>;
}

function dedupeNames(names: readonly string[] | undefined): string[] {
  if (!names || names.length === 0) {
    throw new Error("names is required for action=start");
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (!LIVE_NAME_PATTERN.test(name)) {
      throw new Error(
        `invalid Herdr agent name ${JSON.stringify(raw)}; expected ${LIVE_NAME_PATTERN.source}`
      );
    }
    if (!seen.has(name)) {
      seen.add(name);
      unique.push(name);
    }
  }
  return unique;
}

function evaluateAgents(
  names: readonly string[],
  liveAgents: readonly HerdrAgentInfo[],
  targets: ReadonlySet<HerdrWatchState>,
  ignoreFocused: boolean
): Evaluation {
  const byName = new Map<string, HerdrAgentInfo>();
  const byAddress = new Map<string, HerdrAgentInfo>();
  for (const agent of liveAgents) {
    if (agent.name && names.includes(agent.name)) {
      if (byName.has(agent.name)) {
        throw new Error(
          `Multiple Herdr agents share live name ${JSON.stringify(agent.name)}; refusing to guess`
        );
      }
      byName.set(agent.name, agent);
    }
    const address = agent.terminal_id ?? agent.pane_id;
    if (names.includes(address) && !byAddress.has(address)) {
      byAddress.set(address, agent);
    }
  }

  const agents: Record<string, WatchedAgentSnapshot> = {};
  const ordered: WatchedAgentSnapshot[] = [];
  const matched: MatchedAgentEvent[] = [];
  const paneIds = new Set<string>();
  let anyFocused = false;

  for (const name of names) {
    const info = byName.get(name) ?? byAddress.get(name);
    if (!info) {
      const snapshot: WatchedAgentSnapshot = {
        agent_status: null,
        focused: false,
        name,
        present: false,
      };
      agents[name] = snapshot;
      ordered.push(snapshot);
      matched.push({ ...snapshot, event: "absent" });
      continue;
    }

    paneIds.add(info.pane_id);
    if (info.focused) anyFocused = true;

    const snapshot: WatchedAgentSnapshot = {
      agent: info.agent ?? null,
      agent_status: info.agent_status,
      focused: info.focused,
      name,
      pane_id: info.pane_id,
      present: true,
      state_change_seq: info.state_change_seq,
      tab_id: info.tab_id,
      workspace_id: info.workspace_id,
    };
    agents[name] = snapshot;
    ordered.push(snapshot);

    if (targets.has(info.agent_status) && (!ignoreFocused || !info.focused)) {
      matched.push({ ...snapshot, event: info.agent_status });
    }
  }

  return { agents, anyFocused, matched, ordered, paneIds };
}

function buildSubscriptions(paneIds: ReadonlySet<string>): HerdrSubscription[] {
  const subscriptions: HerdrSubscription[] = [];
  for (const pane_id of paneIds) {
    subscriptions.push({ pane_id, type: "pane.agent_status_changed" });
  }
  subscriptions.push(
    { type: "pane.closed" },
    { type: "pane.exited" },
    { type: "pane.focused" },
    { type: "pane.agent_detected" }
  );
  return subscriptions;
}

function formatWakeMessage(
  label: string,
  payload: WatchResultPayload
): string {
  const headline = payload.timed_out
    ? `Herdr watch (${label}) timed out with no matching unfocused agent transitions.`
    : `Herdr watch (${label}) matched: ${payload.matched
        .map((item) => `${item.name}=${item.event}`)
        .join(", ")}.`;
  return `${headline}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

function formatStatusText(watch: ActiveWatch | undefined): string {
  if (!watch) return "No active Herdr watch.";
  const items = watch.snapshots
    .map((agent) => {
      const state = agent.present ? agent.agent_status : "absent";
      return `${agent.name}=${state}${agent.focused ? "(focused)" : ""}`;
    })
    .join(", ");
  return `Watching ${watch.label} (${watch.names.length}): ${items}${watch.reconnecting ? " [reconnecting]" : ""}`;
}

export function registerHerdrWatch(
  pi: ExtensionAPI,
  options: HerdrWatchOptions = {}
): { cancel: () => void } {
  const transport =
    options.transport ?? createSocketTransport(options.env ?? process.env);
  const now = options.now ?? Date.now;
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
  const reconnectDelays = options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS;

  let currentContext: ExtensionContext | undefined;
  let active: ActiveWatch | undefined;
  let lastBusy = false;
  let generation = 0;
  let widgetMounted = false;
  let requestWidgetRender: (() => void) | undefined;

  const syncBusy = () => {
    const busy = active !== undefined;
    if (busy === lastBusy) return;
    lastBusy = busy;
    pi.events?.emit(HERDR_WATCH_BUSY_EVENT, busy);
  };

  const unmountWidget = () => {
    if (widgetMounted && currentContext?.mode === "tui") {
      currentContext.ui.setWidget(WIDGET_KEY, undefined);
    }
    widgetMounted = false;
    requestWidgetRender = undefined;
  };

  const syncWidget = () => {
    syncBusy();
    const ctx = currentContext;
    if (ctx?.mode !== "tui") return;
    if (!active) {
      unmountWidget();
      return;
    }
    if (!widgetMounted) {
      widgetMounted = true;
      ctx.ui.setWidget(WIDGET_KEY, (tui, theme) => {
        const requestRender = () => tui.requestRender();
        requestWidgetRender = requestRender;
        const timer = setInterval(requestRender, WIDGET_REFRESH_MS);
        timer.unref?.();
        return {
          dispose() {
            clearInterval(timer);
            if (requestWidgetRender === requestRender) {
              requestWidgetRender = undefined;
            }
          },
          invalidate() {},
          render(width: number) {
            if (!active) return [];
            return renderHerdrWatchWidget(
              {
                agents: active.snapshots,
                label: active.label,
                reconnecting: active.reconnecting,
                startedAt: active.startedAt,
              },
              now(),
              width,
              theme
            );
          },
        };
      });
      return;
    }
    requestWidgetRender?.();
  };

  const teardownWatch = (target?: ActiveWatch) => {
    const watch = target ?? active;
    if (!watch) return;
    if (active === watch) {
      active = undefined;
    }
    if (watch.coalesceTimer) clearTimeout(watch.coalesceTimer);
    if (watch.reconnectTimer) clearTimeout(watch.reconnectTimer);
    if (watch.timeoutTimer) clearTimeout(watch.timeoutTimer);
    watch.coalesceTimer = undefined;
    watch.reconnectTimer = undefined;
    watch.timeoutTimer = undefined;
    watch.subscription?.close();
    watch.subscription = undefined;
    syncBusy();
    if (!active) unmountWidget();
  };

  const wakeAgent = (watch: ActiveWatch, payload: WatchResultPayload) => {
    if (active !== watch) return;
    teardownWatch(watch);
    pi.sendMessage<HerdrWatchMessageDetails>(
      {
        content: formatWakeMessage(watch.label, payload),
        customType: "herdr-watch",
        details: {
          elapsed_ms: now() - watch.startedAt,
          label: watch.label,
          ...payload,
        },
        display: true,
      },
      { deliverAs: "followUp", triggerTurn: true }
    );
  };

  const isRelevantEvent = (
    watch: ActiveWatch,
    envelope: HerdrEventEnvelope
  ): boolean => {
    const paneId =
      typeof envelope.data.pane_id === "string"
        ? envelope.data.pane_id
        : undefined;
    if (paneId === "*") return true;
    if (envelope.event === "pane.focused") {
      // Focusing a different pane can unfocus a previously focused watched agent.
      return watch.anyFocused || (paneId !== undefined && watch.paneIds.has(paneId));
    }
    return paneId !== undefined && watch.paneIds.has(paneId);
  };

  const scheduleRefresh = (watch: ActiveWatch, delayMs = coalesceMs) => {
    if (active !== watch || watch.coalesceTimer) return;
    watch.coalesceTimer = setTimeout(() => {
      watch.coalesceTimer = undefined;
      void refreshWatch(watch);
    }, delayMs);
    watch.coalesceTimer.unref?.();
  };

  const refreshWatch = async (watch: ActiveWatch): Promise<void> => {
    if (active !== watch) return;
    if (watch.refreshing) {
      watch.refreshPending = true;
      return;
    }
    watch.refreshing = true;
    try {
      const liveAgents = await transport.listAgents();
      if (active !== watch) return;
      const evaluation = evaluateAgents(
        watch.names,
        liveAgents,
        watch.targets,
        watch.ignoreFocused
      );
      watch.snapshots = evaluation.ordered;
      watch.anyFocused = evaluation.anyFocused;
      watch.paneIds = evaluation.paneIds;
      syncWidget();

      if (evaluation.matched.length > 0) {
        wakeAgent(watch, {
          agents: evaluation.agents,
          matched: evaluation.matched,
          timed_out: false,
        });
      }
    } catch {
      // The event that prompted this refresh will not repeat, so retry it.
      scheduleRefresh(watch, reconnectDelays[0] ?? 1_000);
    } finally {
      watch.refreshing = false;
      if (active === watch && watch.refreshPending) {
        watch.refreshPending = false;
        void refreshWatch(watch);
      }
    }
  };

  const scheduleReconnect = (watch: ActiveWatch) => {
    if (active !== watch || watch.reconnectTimer) return;
    watch.reconnecting = true;
    syncWidget();
    const index = Math.min(watch.reconnectAttempt, reconnectDelays.length - 1);
    const delayMs = reconnectDelays[index] ?? 5_000;
    watch.reconnectAttempt += 1;
    watch.reconnectTimer = setTimeout(() => {
      watch.reconnectTimer = undefined;
      void connectSubscription(watch);
    }, delayMs);
    watch.reconnectTimer.unref?.();
  };

  const connectSubscription = async (
    watch: ActiveWatch
  ): Promise<HerdrSubscriptionHandle | undefined> => {
    if (active !== watch) return undefined;
    try {
      const handle = await transport.subscribe(
        buildSubscriptions(watch.paneIds),
        {
          onClose: () => {
            if (active !== watch) return;
            watch.subscription = undefined;
            scheduleReconnect(watch);
          },
          onEvent: (envelope) => {
            if (active !== watch) return;
            if (isRelevantEvent(watch, envelope)) {
              scheduleRefresh(watch);
            }
          },
        }
      );
      if (active !== watch) {
        handle.close();
        return undefined;
      }
      watch.subscription = handle;
      watch.reconnecting = false;
      watch.reconnectAttempt = 0;
      syncWidget();
      // Catch any transition that occurred while connecting/reconnecting.
      await refreshWatch(watch);
      return handle;
    } catch {
      if (active === watch) {
        scheduleReconnect(watch);
      }
      return undefined;
    }
  };

  const armTimeout = (watch: ActiveWatch) => {
    watch.timeoutTimer = setTimeout(() => {
      if (active !== watch) return;
      void (async () => {
        let agents: Record<string, WatchedAgentSnapshot> = Object.fromEntries(
          watch.snapshots.map((snapshot) => [snapshot.name, snapshot])
        );
        let matched: MatchedAgentEvent[] = [];
        try {
          const finalList = await transport.listAgents();
          if (active !== watch) return;
          const finalEval = evaluateAgents(
            watch.names,
            finalList,
            watch.targets,
            watch.ignoreFocused
          );
          agents = finalEval.agents;
          matched = finalEval.matched;
        } catch {
          // Use last known snapshots on timeout if list fails.
        }
        wakeAgent(watch, {
          agents,
          matched,
          timed_out: matched.length === 0,
        });
      })();
    }, Math.max(0, watch.expiresAt - now()));
    watch.timeoutTimer.unref?.();
  };

  const suspendWatch = (watch: ActiveWatch): PersistedHerdrWatch => ({
    agents: watch.snapshots,
    expiresAt: watch.expiresAt,
    ignoreFocused: watch.ignoreFocused,
    label: watch.label,
    names: [...watch.names],
    startedAt: watch.startedAt,
    until: [...watch.targets],
  });

  /** Resume the watch suspended by the previous extension instance on `/reload`. */
  const resumeWatch = (ctx: ExtensionContext) => {
    const saved = suspendedWatchFrom(ctx.sessionManager.getBranch());
    if (saved === null) return;
    if (!saved) {
      pi.sendMessage(
        {
          content:
            "The Herdr watch from before the reload could not be restored and will not wake Pi. Start it again if it is still needed.",
          customType: "herdr-watch",
          display: true,
        },
        { deliverAs: "followUp", triggerTurn: true }
      );
      return;
    }
    generation += 1;
    const watch: ActiveWatch = {
      anyFocused: saved.agents.some((agent) => agent.focused),
      expiresAt: saved.expiresAt,
      generation,
      ignoreFocused: saved.ignoreFocused,
      label: saved.label,
      names: saved.names,
      paneIds: new Set(saved.agents.flatMap((agent) => agent.pane_id ?? [])),
      reconnectAttempt: 0,
      reconnecting: false,
      refreshPending: false,
      refreshing: false,
      snapshots: saved.agents,
      startedAt: saved.startedAt,
      targets: new Set(saved.until),
    };
    active = watch;
    armTimeout(watch);
    syncWidget();
    // Connecting re-evaluates every agent, so changes made during the reload wake.
    void connectSubscription(watch);
  };

  const startWatch = async (
    params: {
      readonly ignoreFocused: boolean;
      readonly label: string;
      readonly names: readonly string[];
      readonly timeoutSeconds: number;
      readonly until: readonly HerdrWatchState[];
    },
    ctx: ExtensionContext
  ): Promise<
    | {
        readonly matched: readonly MatchedAgentEvent[];
        readonly payload: WatchResultPayload;
        readonly watching: false;
      }
    | {
        readonly agents: Record<string, WatchedAgentSnapshot>;
        readonly watch: ActiveWatch;
        readonly watching: true;
      }
  > => {
    currentContext = ctx;
    if (ctx.mode === "print" || ctx.mode === "json") {
      throw new Error("herdr_watch is unavailable in print or json mode");
    }
    if (!transport.isAvailable()) {
      throw new Error(
        "herdr_watch requires running inside Herdr (HERDR_ENV=1 and HERDR_SOCKET_PATH) or herdr-core (HC_TERMINAL_ID / HC_TERMINAL_SOCKET)"
      );
    }

    teardownWatch();

    const targets = new Set<HerdrWatchState>(params.until);
    const initialList = await transport.listAgents();
    const initial = evaluateAgents(
      params.names,
      initialList,
      targets,
      params.ignoreFocused
    );

    if (initial.matched.length > 0) {
      return {
        matched: initial.matched,
        payload: {
          agents: initial.agents,
          matched: initial.matched,
          timed_out: false,
        },
        watching: false,
      };
    }

    generation += 1;
    const startedAt = now();
    const watch: ActiveWatch = {
      anyFocused: initial.anyFocused,
      expiresAt: startedAt + params.timeoutSeconds * 1_000,
      generation,
      ignoreFocused: params.ignoreFocused,
      label: params.label,
      names: [...params.names],
      paneIds: initial.paneIds,
      reconnectAttempt: 0,
      reconnecting: false,
      refreshPending: false,
      refreshing: false,
      snapshots: initial.ordered,
      startedAt,
      targets,
    };
    active = watch;

    try {
      const handle = await transport.subscribe(
        buildSubscriptions(watch.paneIds),
        {
          onClose: () => {
            if (active !== watch) return;
            watch.subscription = undefined;
            scheduleReconnect(watch);
          },
          onEvent: (envelope) => {
            if (active !== watch) return;
            if (isRelevantEvent(watch, envelope)) {
              scheduleRefresh(watch);
            }
          },
        }
      );

      if (active !== watch) {
        handle.close();
        throw new Error("herdr_watch was superseded while connecting");
      }
      watch.subscription = handle;

      // Close the connect race window before returning to the caller.
      const verifiedList = await transport.listAgents();
      if (active !== watch) {
        throw new Error("herdr_watch was superseded while verifying");
      }
      const verified = evaluateAgents(
        watch.names,
        verifiedList,
        watch.targets,
        watch.ignoreFocused
      );
      watch.snapshots = verified.ordered;
      watch.anyFocused = verified.anyFocused;
      watch.paneIds = verified.paneIds;

      if (verified.matched.length > 0) {
        teardownWatch(watch);
        return {
          matched: verified.matched,
          payload: {
            agents: verified.agents,
            matched: verified.matched,
            timed_out: false,
          },
          watching: false,
        };
      }

      armTimeout(watch);
      syncWidget();
      return { agents: verified.agents, watch, watching: true };
    } catch (error) {
      teardownWatch(watch);
      throw error;
    }
  };

  pi.registerMessageRenderer("herdr-watch", renderHerdrWatchMessage);

  pi.registerTool({
    description:
      "Subscribe to Herdr socket events to watch sibling Herdr agents in parallel without blocking or polling, showing a live status widget and waking Pi as soon as any unfocused watched agent matches a target state or disappears.",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      currentContext = ctx;
      if (params.action === "status") {
        const text = formatStatusText(active);
        return {
          content: [{ text, type: "text" }],
          details: active
            ? {
                agents: Object.fromEntries(
                  active.snapshots.map((item) => [item.name, item])
                ),
                label: active.label,
                reconnecting: active.reconnecting,
                watching: true,
              }
            : { watching: false },
        };
      }

      if (params.action === "cancel") {
        const hadActive = active !== undefined;
        teardownWatch();
        return {
          content: [
            {
              text: hadActive
                ? "Cancelled active Herdr watch."
                : "No active Herdr watch.",
              type: "text",
            },
          ],
          details: { cancelled: hadActive, watching: false },
        };
      }

      const names = dedupeNames(params.names);
      const until =
        params.until && params.until.length > 0
          ? [...new Set(params.until)]
          : [...DEFAULT_UNTIL_STATES];
      const ignoreFocused = params.ignoreFocused ?? true;
      const timeoutSeconds = params.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
      const label = params.label?.trim() || "workers";

      const started = await startWatch(
        { ignoreFocused, label, names, timeoutSeconds, until },
        ctx
      );

      if (!started.watching) {
        return {
          content: [
            {
              text: `${formatWakeMessage(label, started.payload)}`,
              type: "text",
            },
          ],
          details: { watching: false, ...started.payload },
        };
      }

      return {
        content: [
          {
            text: `Watching ${names.length} Herdr ${names.length === 1 ? "agent" : "agents"} (${names.join(", ")}) for ${until.join("/")}${ignoreFocused ? " (ignoring focused)" : ""}. End this turn; Herdr events will wake you automatically.`,
            type: "text",
          },
        ],
        details: {
          agents: started.agents,
          ignore_focused: ignoreFocused,
          label,
          names,
          timeout_seconds: timeoutSeconds,
          until,
          watching: true,
        },
      };
    },
    label: "Herdr Watch",
    name: "herdr_watch",
    parameters: herdrWatchParameters,
    prepareArguments: prepareHerdrWatchArguments,
    promptGuidelines: [
      "Inside Herdr, prefer herdr_watch action=start over polling bash commands or until loops when waiting on sibling Herdr agents. End your turn after starting a watch; socket events wake you automatically with the matched and current agent snapshots.",
      "Leave ignoreFocused=true (default) so panes the user is actively viewing do not spin the supervisor; focused panes still appear in snapshots and the live widget.",
      "Calling herdr_watch action=start replaces any prior active Herdr watch for this session.",
    ],
    promptSnippet:
      "Watch sibling Herdr agents over the Herdr socket without blocking or polling",
  });

  const commandUsage =
    "Usage: /herdr-watch <watch <name...> | status | cancel>";

  pi.registerCommand("herdr-watch", {
    description: "[watch <name...> | status | cancel] — Watch Herdr agents",
    getArgumentCompletions: (prefix) => {
      const query = prefix.trimStart().toLowerCase();
      const candidates = [
        {
          description: "Watch one or more live Herdr agent names",
          label: "watch <name...>",
          value: "watch ",
        },
        {
          description: "Show current watched Herdr agents",
          label: "status",
          value: "status",
        },
        {
          description: "Stop the active Herdr watch",
          label: "cancel",
          value: "cancel",
        },
      ];
      const matches = candidates.filter((candidate) =>
        candidate.value.toLowerCase().startsWith(query)
      );
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, ctx) => {
      currentContext = ctx;
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const subcommand = tokens[0];
      if (!subcommand) {
        ctx.ui.notify(
          active ? formatStatusText(active) : commandUsage,
          active ? "info" : "warning"
        );
        return;
      }

      try {
        if (subcommand === "status") {
          ctx.ui.notify(formatStatusText(active), "info");
          return;
        }
        if (subcommand === "cancel") {
          const hadActive = active !== undefined;
          teardownWatch();
          ctx.ui.notify(
            hadActive
              ? "Cancelled active Herdr watch."
              : "No active Herdr watch.",
            "info"
          );
          return;
        }
        if (subcommand === "watch") {
          const names = dedupeNames(tokens.slice(1));
          const started = await startWatch(
            {
              ignoreFocused: true,
              label: "workers",
              names,
              timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
              until: DEFAULT_UNTIL_STATES,
            },
            ctx
          );
          if (!started.watching) {
            ctx.ui.notify(
              `Already matched: ${started.matched
                .map((item) => `${item.name}=${item.event}`)
                .join(", ")}`,
              "info"
            );
            return;
          }
          ctx.ui.notify(`Watching ${names.join(", ")}`, "info");
          return;
        }
        ctx.ui.notify(commandUsage, "warning");
      } catch (error) {
        ctx.ui.notify(
          error instanceof Error ? error.message : String(error),
          "error"
        );
      }
    },
  });

  const reset = (_event: unknown, ctx?: ExtensionContext) => {
    if (ctx) currentContext = ctx;
    teardownWatch();
  };

  pi.on("session_start", (event, ctx) => {
    reset(event, ctx);
    // Only a reload continues the same session in the same process.
    if (event.reason === "reload") resumeWatch(ctx);
  });
  pi.on("session_before_switch", reset);
  pi.on("session_before_fork", reset);
  pi.on("session_shutdown", (event) => {
    try {
      if (event.reason === "reload") {
        // Written even when empty so the newest entry always wins.
        pi.appendEntry(
          SUSPENDED_WATCH_ENTRY_TYPE,
          watchSuspension(active ? suspendWatch(active) : null)
        );
      }
    } finally {
      teardownWatch();
    }
  });

  return { cancel: () => teardownWatch() };
}

export default function herdrWatchExtension(pi: ExtensionAPI): void {
  registerHerdrWatch(pi);
}
