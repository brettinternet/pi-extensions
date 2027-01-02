import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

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
  compileOutputMatcher,
  diffNewLines,
  normalizeSnapshotLines,
  truncateTail,
  type CompiledOutputMatcher,
} from "./diff.ts";
import {
  createLocalJobChannelFactory,
  type JobChannelFactory,
  type JobControlChannel,
} from "./runner.ts";
import { createWakeSender } from "../herdr-watch/wake.ts";
import { wrapCommandWithActiveSandbox } from "../sandbox/runtime.ts";
import { renderHerdrJobMessage } from "./message.ts";
import {
  createJobTransport,
  HerdrSocketError,
  type HerdrEnvironment,
  type HerdrEventEnvelope,
  type HerdrJobSubscription,
  type HerdrJobTransport,
  type HerdrReadSource,
  type HerdrSplitDirection,
  type HerdrSubscriptionHandle,
} from "./socket.ts";
import {
  jobSuspension,
  SUSPENDED_JOBS_ENTRY_TYPE,
  suspendedJobsFrom,
  type PersistedJob,
} from "./suspension.ts";
import {
  renderHerdrJobsWidget,
  type HerdrJobStatus,
  type HerdrJobWidgetEntry,
} from "./widget.ts";

const WIDGET_KEY = "pi-herdr-jobs";
const HERDR_JOBS_BUSY_EVENT = "pi-herdr-jobs:busy";
const WIDGET_REFRESH_MS = 1_000;
const MAX_ACTIVE_JOBS = 16;
const DEFAULT_READ_LINES = 80;
const MAX_READ_LINES = 500;
const WAKE_TAIL_LINES = 40;
const WAKE_TAIL_MAX_CHARS = 4_000;
const READ_MAX_CHARS = 16_000;
const DEFAULT_COOLDOWN_SECONDS = 5;
const DEFAULT_EVERY_MAX_WAKES = 5;
const MAX_OUTPUT_WAKES = 20;
const MAX_TIMEOUT_SECONDS = 86_400;
const CLOSE_RACE_GRACE_MS = 60;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000] as const;

const stringEnum = <const T extends readonly string[]>(values: T) =>
  Type.Unsafe<T[number]>(StringEnum(values));

export const herdrJobParameters = Type.Object(
  {
    action: stringEnum(["start", "status", "read", "send", "stop", "close"]),
    closeOnExit: Type.Optional(
      Type.Boolean({
        description:
          "Close the Herdr pane automatically after the command exits (default false; pane output stays visible).",
      })
    ),
    command: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Shell command to run in the new Herdr pane (for action=start).",
      })
    ),
    cooldownSeconds: Type.Optional(
      Type.Number({
        maximum: 3_600,
        minimum: 1,
        description:
          "Minimum seconds between repeated output wakes when matchMode=every (default 5).",
      })
    ),
    cwd: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Working directory for the new pane (default: Pi cwd).",
      })
    ),
    focus: Type.Optional(
      Type.Boolean({
        description: "Focus the new pane on launch (default false).",
      })
    ),
    id: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Job ID or unique prefix (optional for status; required for send/stop/close; optional for read when paneId is set).",
      })
    ),
    keys: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        maxItems: 32,
        minItems: 1,
        description:
          'Logical keys to send via Herdr (for action=send), e.g. ["enter"] or ["ctrl+c"].',
      })
    ),
    label: Type.Optional(
      Type.String({
        maxLength: 80,
        minLength: 1,
        description: "Short pane title and widget label.",
      })
    ),
    lines: Type.Optional(
      Type.Number({
        maximum: MAX_READ_LINES,
        minimum: 1,
        description: "Trailing lines to read (for action=read, default 80).",
      })
    ),
    match: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Literal substring in pane output that wakes Pi without blocking (mutually exclusive with regex).",
      })
    ),
    matchMode: Type.Optional(
      stringEnum(["once", "every"])
    ),
    maxWakes: Type.Optional(
      Type.Number({
        maximum: MAX_OUTPUT_WAKES,
        minimum: 1,
        description:
          "Maximum output wakes before pausing output monitoring (default 1 for once, 5 for every).",
      })
    ),
    paneId: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Explicit Herdr pane ID (for action=read).",
      })
    ),
    placement: Type.Optional(
      stringEnum(["auto", "right", "down", "tab"])
    ),
    regex: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Regular expression in pane output that wakes Pi without blocking (mutually exclusive with match).",
      })
    ),
    source: Type.Optional(
      stringEnum(["recent_unwrapped", "recent", "visible"])
    ),
    text: Type.Optional(
      Type.String({
        description: "Literal text to send to the pane (for action=send).",
      })
    ),
    timeoutSeconds: Type.Optional(
      Type.Number({
        maximum: MAX_TIMEOUT_SECONDS,
        minimum: 1,
        description:
          "Optional deadline in seconds; wakes Pi once with timed_out=true if still running.",
      })
    ),
    wakeOnExit: Type.Optional(
      Type.Boolean({
        description:
          "Wake Pi automatically when the command exits or its pane closes (default true).",
      })
    ),
  },
  { additionalProperties: false }
);

export type HerdrJobParameters = Static<typeof herdrJobParameters>;

const bridgeArgumentsSchema = Type.Object(
  {
    closeOnExit: Type.Optional(Type.Union([Type.Boolean(), Type.String()])),
    cooldownSeconds: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    focus: Type.Optional(Type.Union([Type.Boolean(), Type.String()])),
    keys: Type.Optional(Type.Union([Type.Array(Type.String()), Type.String()])),
    lines: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    maxWakes: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    timeoutSeconds: Type.Optional(Type.Union([Type.Number(), Type.String()])),
    wakeOnExit: Type.Optional(Type.Union([Type.Boolean(), Type.String()])),
  },
  { additionalProperties: true }
);

const stringSchema = Type.String();

type PrepareArguments = NonNullable<
  ToolDefinition<typeof herdrJobParameters>["prepareArguments"]
>;

export const prepareHerdrJobArguments: PrepareArguments = (input) => {
  if (!Value.Check(bridgeArgumentsSchema, input)) {
    return input as HerdrJobParameters;
  }
  const prepared = { ...input };
  for (const key of ["closeOnExit", "focus", "wakeOnExit"] as const) {
    if (prepared[key] === "true") prepared[key] = true;
    if (prepared[key] === "false") prepared[key] = false;
  }
  for (const key of [
    "cooldownSeconds",
    "lines",
    "maxWakes",
    "timeoutSeconds",
  ] as const) {
    if (Value.Check(stringSchema, prepared[key])) {
      const parsed = Number(prepared[key]);
      if (Number.isFinite(parsed)) prepared[key] = parsed;
    }
  }
  if (Value.Check(stringSchema, prepared.keys)) {
    try {
      const parsed: unknown = JSON.parse(prepared.keys);
      if (Array.isArray(parsed)) prepared.keys = parsed;
    } catch {
      // Leave invalid JSON intact for standard schema validation.
    }
  }
  return prepared as HerdrJobParameters;
};

export interface HerdrJobsOptions {
  readonly channelFactory?: JobChannelFactory;
  readonly closeRaceGraceMs?: number;
  readonly connectTimeoutMs?: number;
  readonly env?: HerdrEnvironment;
  readonly now?: () => number;
  readonly outputPollMs?: number;
  readonly reconnectDelaysMs?: readonly number[];
  readonly transport?: HerdrJobTransport;
}

interface ManagedJob {
  readonly channel?: JobControlChannel;
  readonly closeOnExit: boolean;
  closeGraceTimer?: ReturnType<typeof setTimeout>;
  readonly command: string;
  readonly cooldownMs: number;
  readonly cwd: string;
  exitCode: number | null;
  /** The command exited but its outcome has not been reported yet. */
  exitPending: boolean;
  exitPromise?: Promise<void>;
  finishedAt?: number;
  readonly id: string;
  initialExitTail?: string;
  readonly label: string;
  lastSnapshotLines: string[];
  lastWakeAt: number;
  readonly matchMode: "once" | "every";
  readonly matcher?: CompiledOutputMatcher;
  readonly maxWakes: number;
  monitorActive: boolean;
  outputPollTimer?: ReturnType<typeof setInterval>;
  outputPolling: boolean;
  outputWakesPending: number;
  paneClosed: boolean;
  readonly paneId: string;
  pendingMatchedLines: string[];
  reconnectAttempt: number;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  readonly startedAt: number;
  starting: boolean;
  status: HerdrJobStatus;
  stopRequested: boolean;
  subscription?: HerdrSubscriptionHandle;
  readonly tabId: string;
  timeoutAt?: number;
  readonly timeoutSeconds?: number;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  wakeCount: number;
  readonly wakeOnExit: boolean;
  readonly workspaceId: string;
}

function defaultLabel(command: string): string {
  const singleLine = command.trim().replace(/\s+/g, " ");
  return singleLine.length <= 36 ? singleLine : `${singleLine.slice(0, 33)}...`;
}

function makeJobId(existing: ReadonlyMap<string, ManagedJob>): string {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const id = randomBytes(3).toString("hex");
    if (!existing.has(id)) return id;
  }
  return randomBytes(4).toString("hex");
}

function jobSummary(job: ManagedJob, now: number) {
  return {
    close_on_exit: job.closeOnExit,
    cwd: job.cwd,
    elapsed_ms: Math.max(0, (job.finishedAt ?? now) - job.startedAt),
    exit_code: job.exitCode,
    id: job.id,
    label: job.label,
    match_count: job.wakeCount,
    max_wakes: job.maxWakes,
    monitor_active: job.monitorActive,
    pane_closed: job.paneClosed,
    pane_id: job.paneId,
    status: job.status,
    tab_id: job.tabId,
    wake_on_exit: job.wakeOnExit,
    workspace_id: job.workspaceId,
  };
}

function toPersistedJob(job: ManagedJob): PersistedJob {
  const wireMatch = job.matcher?.wireMatch;
  return {
    closeOnExit: job.closeOnExit,
    command: job.command,
    cooldownMs: job.cooldownMs,
    cwd: job.cwd,
    exitCode: job.exitCode,
    finishedAt: job.finishedAt,
    hasChannel: job.channel !== undefined,
    id: job.id,
    label: job.label,
    lastSnapshotLines: job.monitorActive ? job.lastSnapshotLines : [],
    lastWakeAt: job.lastWakeAt,
    match: wireMatch?.type === "substring" ? wireMatch.value : undefined,
    matchMode: job.matchMode,
    maxWakes: job.maxWakes,
    monitorActive: job.monitorActive,
    paneClosed: job.paneClosed,
    paneId: job.paneId,
    pendingMatchedLines: job.pendingMatchedLines,
    regex: wireMatch?.type === "regex" ? wireMatch.value : undefined,
    startedAt: job.startedAt,
    // Resubscribing replays an exit that was not reported before the reload.
    status: job.exitPending ? "running" : job.status,
    tabId: job.tabId,
    timeoutAt: job.timeoutAt,
    timeoutSeconds: job.timeoutSeconds,
    wakeCount: job.wakeCount,
    wakeOnExit: job.wakeOnExit,
    workspaceId: job.workspaceId,
  };
}

function fromPersistedJob(saved: PersistedJob): ManagedJob {
  const { hasChannel: _hasChannel, match, regex, ...fields } = saved;
  return {
    ...fields,
    exitPending: false,
    matcher: compileOutputMatcher({ match, regex }),
    outputPolling: false,
    outputWakesPending: 0,
    reconnectAttempt: 0,
    starting: false,
    stopRequested: false,
  };
}

function toWidgetEntry(job: ManagedJob): HerdrJobWidgetEntry {
  return {
    exitCode: job.exitCode,
    finishedAt: job.finishedAt,
    id: job.id,
    label: job.label,
    maxWakes: job.maxWakes,
    monitorActive: job.monitorActive,
    paneId: job.paneId,
    startedAt: job.startedAt,
    status: job.status,
    wakeCount: job.wakeCount,
  };
}

function buildSubscriptions(job: ManagedJob): HerdrJobSubscription[] {
  const subs: HerdrJobSubscription[] = [
    { pane_id: job.paneId, type: "pane.closed" },
    { pane_id: job.paneId, type: "pane.exited" },
  ];
  if (job.matcher && job.monitorActive && job.wakeCount === 0) {
    subs.push({
      lines: 200,
      match: job.matcher.wireMatch,
      pane_id: job.paneId,
      source: "recent_unwrapped",
      strip_ansi: true,
      type: "pane.output_matched",
    });
  }
  return subs;
}

function formatWakeMessage(
  headline: string,
  payload: Record<string, unknown>,
  tail?: string
): string {
  const parts = [
    headline,
    "",
    `\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``,
  ];
  if (tail && tail.trim().length > 0) {
    parts.push("", "Trailing pane output:", `\`\`\`text\n${tail}\n\`\`\``);
  }
  return parts.join("\n");
}

function formatJobsStatusText(jobs: readonly ManagedJob[], now: number): string {
  if (jobs.length === 0) return "No Herdr jobs in this session.";
  return jobs
    .map((job) => {
      const elapsedSec = Math.max(
        0,
        Math.floor(((job.finishedAt ?? now) - job.startedAt) / 1_000)
      );
      const code =
        job.status === "exited" && job.exitCode !== null
          ? ` exit=${job.exitCode}`
          : "";
      const monitor = job.monitorActive
        ? ` monitor=${job.wakeCount}/${job.maxWakes}`
        : "";
      return `${job.id} [${job.status}${code}] ${job.label} (${job.paneId}, ${elapsedSec}s${monitor})`;
    })
    .join("\n");
}

export function registerHerdrJobs(
  pi: ExtensionAPI,
  options: HerdrJobsOptions = {}
): { cleanup: () => void } {
  const env = options.env ?? process.env;
  const transport = options.transport ?? createJobTransport(env);
  const channelFactory =
    options.channelFactory ?? createLocalJobChannelFactory();
  const now = options.now ?? Date.now;
  const closeRaceGraceMs = options.closeRaceGraceMs ?? CLOSE_RACE_GRACE_MS;
  const reconnectDelays = options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS;

  const jobs = new Map<string, ManagedJob>();
  let currentContext: ExtensionContext | undefined;
  let lastBusy = false;
  let widgetMounted = false;
  let requestWidgetRender: (() => void) | undefined;

  const syncBusy = () => {
    const busy =
      wakes.isPending() ||
      [...jobs.values()].some(
        (job) =>
          job.outputWakesPending > 0 ||
          (job.exitPending && job.wakeOnExit && !job.stopRequested) ||
          (job.status === "running" &&
            (job.wakeOnExit ||
              job.monitorActive ||
              job.timeoutAt !== undefined))
      );
    if (busy === lastBusy) return;
    lastBusy = busy;
    pi.events?.emit(HERDR_JOBS_BUSY_EVENT, busy);
  };

  const wakes = createWakeSender(pi, {
    customType: "herdr-job",
    getContext: () => currentContext,
    onChange: syncBusy,
  });

  const unmountWidget = () => {
    if (widgetMounted && currentContext?.mode === "tui") {
      currentContext.ui.setWidget(WIDGET_KEY, undefined);
    }
    widgetMounted = false;
    requestWidgetRender = undefined;
  };

  const visibleWidgetJobs = (): HerdrJobWidgetEntry[] => {
    const list: HerdrJobWidgetEntry[] = [];
    for (const job of jobs.values()) {
      if (job.status === "running" || !job.paneClosed) {
        list.push(toWidgetEntry(job));
      }
    }
    return list;
  };

  const syncWidget = () => {
    syncBusy();
    const ctx = currentContext;
    if (ctx?.mode !== "tui") return;
    const entries = visibleWidgetJobs();
    if (entries.length === 0) {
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
            const current = visibleWidgetJobs();
            if (current.length === 0) return [];
            return renderHerdrJobsWidget(current, now(), width, theme);
          },
        };
      });
      return;
    }
    requestWidgetRender?.();
  };

  const teardownJobWatchers = (job: ManagedJob) => {
    if (job.closeGraceTimer) clearTimeout(job.closeGraceTimer);
    if (job.outputPollTimer) clearInterval(job.outputPollTimer);
    if (job.reconnectTimer) clearTimeout(job.reconnectTimer);
    if (job.timeoutTimer) clearTimeout(job.timeoutTimer);
    job.closeGraceTimer = undefined;
    job.outputPollTimer = undefined;
    job.reconnectTimer = undefined;
    job.timeoutTimer = undefined;
    job.subscription?.close();
    job.subscription = undefined;
    job.monitorActive = false;
  };

  const detachAllJobs = () => {
    for (const job of jobs.values()) {
      teardownJobWatchers(job);
      job.channel?.detach();
    }
    jobs.clear();
    syncBusy();
    unmountWidget();
  };

  const stopJobProcess = async (
    job: ManagedJob
  ): Promise<{ readonly code: number | null; readonly confirmed: boolean }> => {
    if (job.channel) {
      return job.channel.stop();
    }
    if (transport.stopTerminal) {
      return transport.stopTerminal(job.paneId);
    }
    return { code: null, confirmed: false };
  };

  const resolveJob = (idInput: string | undefined): ManagedJob => {
    const query = idInput?.trim();
    if (!query) {
      throw new Error("id is required");
    }
    const exact = jobs.get(query);
    if (exact) return exact;
    const matches = [...jobs.values()].filter((job) =>
      job.id.startsWith(query)
    );
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      throw new Error(
        `Ambiguous job id prefix ${JSON.stringify(query)}: matches ${matches
          .map((job) => job.id)
          .join(", ")}`
      );
    }
    throw new Error(`Unknown Herdr job id ${JSON.stringify(query)}`);
  };

  const readTailSafe = async (
    paneId: string,
    lines = WAKE_TAIL_LINES,
    maxChars = WAKE_TAIL_MAX_CHARS
  ): Promise<string> => {
    try {
      const read = await transport.readPane(paneId, {
        lines,
        source: "recent_unwrapped",
        stripAnsi: true,
      });
      return truncateTail(read.text.trimEnd(), maxChars);
    } catch {
      return "";
    }
  };

  const emitWake = (
    job: ManagedJob,
    eventType: string,
    headline: string,
    extra: Record<string, unknown>,
    tail?: string,
    renderMeta?: Record<string, unknown>
  ) => {
    // Work still in flight after a reload or close belongs to nobody here.
    if (jobs.get(job.id) !== job) return;
    const payload = {
      event: eventType,
      ...jobSummary(job, now()),
      ...extra,
    };
    const trimmedTail = tail && tail.trim().length > 0 ? tail : undefined;
    wakes.send(formatWakeMessage(headline, payload, trimmedTail), {
      ...payload,
      ...renderMeta,
      ...(trimmedTail ? { tail: trimmedTail } : {}),
    });
  };

  const flushMatchedLines = async (
    job: ManagedJob,
    matchedLines: readonly string[],
    snapshotText?: string
  ) => {
    if (job.status !== "running" || !job.monitorActive) return;
    if (matchedLines.length === 0) return;

    job.wakeCount += 1;
    job.lastWakeAt = now();
    const hitLimit =
      job.matchMode === "once" || job.wakeCount >= job.maxWakes;
    if (hitLimit) {
      job.monitorActive = false;
      if (job.outputPollTimer) {
        clearInterval(job.outputPollTimer);
        job.outputPollTimer = undefined;
      }
    }
    job.outputWakesPending += 1;
    syncWidget();

    const tail =
      snapshotText !== undefined
        ? truncateTail(snapshotText.trimEnd(), WAKE_TAIL_MAX_CHARS)
        : await readTailSafe(job.paneId);
    job.outputWakesPending -= 1;

    const pausedNote =
      job.matchMode === "every" && hitLimit
        ? ` Output monitor paused after reaching maxWakes=${job.maxWakes}; job is still running.`
        : "";
    const headline = `Herdr job ${job.id} (${job.label}) matched ${
      job.matcher?.description ?? "output"
    } (${job.wakeCount}/${job.maxWakes}).${pausedNote}`;

    emitWake(
      job,
      "output_matched",
      headline,
      {
        matched_lines: matchedLines.slice(-10),
        monitor_paused: !job.monitorActive,
      },
      tail,
      job.matcher ? { matcher: job.matcher.description } : undefined
    );
  };

  const startOutputPoller = (job: ManagedJob, immediate = false) => {
    if (
      job.status !== "running" ||
      !job.monitorActive ||
      !job.matcher ||
      job.outputPollTimer
    ) {
      return;
    }
    const pollMs =
      options.outputPollMs ??
      (job.matchMode === "once"
        ? 500
        : Math.max(1_000, Math.min(job.cooldownMs, 2_000)));

    const pollOnce = async () => {
      if (job.status !== "running" || !job.monitorActive || !job.matcher) {
        if (job.outputPollTimer) {
          clearInterval(job.outputPollTimer);
          job.outputPollTimer = undefined;
        }
        return;
      }
      if (job.outputPolling) return;
      job.outputPolling = true;
      try {
        const read = await transport.readPane(job.paneId, {
          lines: 200,
          source: "recent_unwrapped",
          stripAnsi: true,
        });
        if (job.status !== "running" || !job.monitorActive) return;

        const currentLines = normalizeSnapshotLines(read.text);
        const added = diffNewLines(job.lastSnapshotLines, currentLines);
        job.lastSnapshotLines = currentLines;

        for (const line of added) {
          if (job.matcher.matches(line)) {
            job.pendingMatchedLines.push(line);
          }
        }

        const cooldownReady =
          job.matchMode === "once" ||
          job.lastWakeAt === 0 ||
          now() - job.lastWakeAt >= job.cooldownMs;
        if (job.pendingMatchedLines.length > 0 && cooldownReady) {
          const batch = job.pendingMatchedLines.splice(0);
          await flushMatchedLines(job, batch, read.text);
        }
      } catch {
        // Transient read failure; pane.closed or next poll will recover.
      } finally {
        job.outputPolling = false;
      }
    };

    job.outputPollTimer = setInterval(() => {
      void pollOnce();
    }, pollMs);
    job.outputPollTimer.unref?.();
    if (immediate) {
      void pollOnce();
    }
  };

  const handleJobExit = (
    job: ManagedJob,
    code: number | null
  ): Promise<void> => {
    if (job.status !== "running") return job.exitPromise ?? Promise.resolve();
    const exitedDuringStart = job.starting;
    job.exitCode = code;
    job.exitPending = true;
    job.finishedAt = now();
    job.status = job.stopRequested ? "stopped" : "exited";
    teardownJobWatchers(job);
    syncWidget();

    const finish = (async () => {
      const tail = job.paneClosed ? "" : await readTailSafe(job.paneId);
      if (jobs.get(job.id) !== job) return;
      if (job.closeOnExit && !job.paneClosed) {
        try {
          await transport.closePane(job.paneId);
          job.paneClosed = true;
        } catch {
          // The pane stays open; the exit must still be reported.
        }
        syncWidget();
      }
      job.exitPending = false;

      if (exitedDuringStart) {
        job.initialExitTail = tail;
        return;
      }

      if (job.wakeOnExit && !job.stopRequested) {
        const codeLabel = code === null ? "unknown" : String(code);
        const headline = `Herdr job ${job.id} (${job.label}) exited with status ${codeLabel}.`;
        emitWake(job, "exited", headline, {}, tail);
      }
    })();

    job.exitPromise = finish;
    return finish;
  };

  const handlePaneClosed = (job: ManagedJob) => {
    if (job.status !== "running" || job.closeGraceTimer) return;
    // Allow a racing control-socket exit status to arrive before reporting closure.
    job.closeGraceTimer = setTimeout(() => {
      job.closeGraceTimer = undefined;
      if (job.status !== "running") return;
      teardownJobWatchers(job);
      job.channel?.detach();
      job.paneClosed = true;
      job.finishedAt = now();
      job.status = "closed";

      if (job.wakeOnExit && !job.stopRequested) {
        const headline = `Herdr job ${job.id} (${job.label}) pane ${job.paneId} was closed.`;
        // Send first: syncing reports not busy unless the wake is already pending.
        emitWake(job, "closed", headline, {});
      }
      syncWidget();
    }, closeRaceGraceMs);
    job.closeGraceTimer.unref?.();
  };

  const handleHerdrEvent = (job: ManagedJob, envelope: HerdrEventEnvelope) => {
    if (job.status !== "running") return;
    const paneId =
      typeof envelope.data.pane_id === "string"
        ? envelope.data.pane_id
        : undefined;
    if (paneId !== job.paneId) return;

    if (envelope.event === "pane.exited") {
      if (!job.channel && "exit_code" in envelope.data) {
        const exitCode =
          typeof envelope.data.exit_code === "number"
            ? envelope.data.exit_code
            : null;
        void handleJobExit(job, exitCode);
        return;
      }
      handlePaneClosed(job);
      return;
    }

    if (envelope.event === "pane.closed") {
      handlePaneClosed(job);
      return;
    }

    if (
      envelope.event === "pane.output_matched" &&
      job.monitorActive &&
      job.matcher
    ) {
      const matchedLine =
        typeof envelope.data.matched_line === "string"
          ? envelope.data.matched_line
          : undefined;
      const readObj = envelope.data.read;
      const snapshotText =
        typeof readObj === "object" &&
        readObj !== null &&
        typeof (readObj as Record<string, unknown>).text === "string"
          ? ((readObj as Record<string, unknown>).text as string)
          : undefined;

      let newMatches: string[] = [];
      if (snapshotText !== undefined) {
        const currentLines = normalizeSnapshotLines(snapshotText);
        const added = diffNewLines(job.lastSnapshotLines, currentLines);
        job.lastSnapshotLines = currentLines;
        newMatches = added.filter((line) => job.matcher!.matches(line));
      }
      if (newMatches.length === 0 && matchedLine) {
        newMatches = [matchedLine];
      }

      void flushMatchedLines(job, newMatches, snapshotText).then(() => {
        if (
          job.status === "running" &&
          job.monitorActive &&
          job.matchMode === "every"
        ) {
          startOutputPoller(job);
        }
      });
    }
  };

  const scheduleReconnect = (job: ManagedJob) => {
    if (job.status !== "running" || job.reconnectTimer) return;
    const index = Math.min(job.reconnectAttempt, reconnectDelays.length - 1);
    const delayMs = reconnectDelays[index] ?? 5_000;
    job.reconnectAttempt += 1;
    job.reconnectTimer = setTimeout(() => {
      job.reconnectTimer = undefined;
      void connectSubscription(job);
    }, delayMs);
    job.reconnectTimer.unref?.();
  };

  const connectSubscription = async (
    job: ManagedJob
  ): Promise<HerdrSubscriptionHandle | undefined> => {
    if (job.status !== "running") return undefined;
    try {
      const handle = await transport.subscribe(buildSubscriptions(job), {
        onClose: () => {
          if (job.status !== "running") return;
          job.subscription = undefined;
          scheduleReconnect(job);
        },
        onEvent: (envelope) => handleHerdrEvent(job, envelope),
      });
      if (job.status !== "running") {
        handle.close();
        return undefined;
      }
      job.subscription = handle;
      job.reconnectAttempt = 0;

      // Catch pane closure that may have happened while reconnecting.
      const existing = await transport.getPane(job.paneId);
      if (job.status === "running" && existing === null) {
        handlePaneClosed(job);
      }
      return handle;
    } catch (error) {
      if (error instanceof HerdrSocketError && error.code === "not_found") {
        handlePaneClosed(job);
      } else if (job.status === "running") {
        scheduleReconnect(job);
      }
      return undefined;
    }
  };

  const armTimeout = (job: ManagedJob) => {
    if (job.timeoutAt === undefined || job.status !== "running") return;
    job.timeoutTimer = setTimeout(() => {
      job.timeoutTimer = undefined;
      if (job.status !== "running") return;
      void readTailSafe(job.paneId).then((tail) => {
        if (job.status !== "running") return;
        job.timeoutAt = undefined;
        const headline = `Herdr job ${job.id} (${job.label}) reached timeout (${job.timeoutSeconds}s) while still running.`;
        emitWake(
          job,
          "timeout",
          headline,
          { timed_out: true },
          tail,
          { timeout_seconds: job.timeoutSeconds }
        );
      });
    }, Math.max(0, job.timeoutAt - now()));
    job.timeoutTimer.unref?.();
  };

  /** Resume jobs suspended by the previous extension instance on `/reload`. */
  const resumeJobs = (ctx: ExtensionContext) => {
    const suspended = suspendedJobsFrom(ctx.sessionManager.getBranch());
    if (!suspended) {
      wakes.send(
        "Herdr jobs from before the reload could not be restored and will not wake Pi. Check their terminals directly."
      );
      return;
    }
    for (const saved of suspended) {
      const job = fromPersistedJob(saved);
      jobs.set(job.id, job);
      if (job.status !== "running") continue;
      if (saved.hasChannel) {
        const expectsWake =
          job.wakeOnExit || job.monitorActive || job.timeoutAt !== undefined;
        job.status = "untracked";
        job.monitorActive = false;
        job.finishedAt = now();
        if (expectsWake) {
          emitWake(
            job,
            "untracked",
            `Herdr job ${job.id} (${job.label}) can no longer be tracked after the reload and will not wake Pi again. Read pane ${job.paneId} to check it.`,
            {}
          );
        }
        continue;
      }
      armTimeout(job);
      void connectSubscription(job).then(() => startOutputPoller(job, true));
    }
    syncWidget();
  };

  const pickSplitDirection = async (
    placement: "auto" | "right" | "down"
  ): Promise<HerdrSplitDirection> => {
    if (placement === "right" || placement === "down") return placement;
    const callerPaneId = env.HERDR_PANE_ID;
    if (!callerPaneId) return "right";
    const rect = await transport.getPaneRect(callerPaneId);
    if (!rect) return "right";
    // Terminal cells are roughly twice as tall as wide.
    return rect.width >= rect.height * 2.2 ? "right" : "down";
  };

  const startJob = async (
    params: HerdrJobParameters,
    ctx: ExtensionContext
  ): Promise<ManagedJob> => {
    currentContext = ctx;
    if (ctx.mode === "print" || ctx.mode === "json") {
      throw new Error("herdr_job is unavailable in print or json mode");
    }
    if (!transport.isAvailable()) {
      throw new Error(
        "herdr_job requires running inside Herdr (HERDR_ENV=1 and HERDR_SOCKET_PATH) or herdr-core (HC_TERMINAL_ID / HC_TERMINAL_SOCKET)"
      );
    }
    const command = params.command?.trim();
    if (!command) {
      throw new Error("command is required for action=start");
    }

    const runningCount = [...jobs.values()].filter(
      (job) => job.status === "running"
    ).length;
    if (runningCount >= MAX_ACTIVE_JOBS) {
      throw new Error(
        `Maximum of ${MAX_ACTIVE_JOBS} running Herdr jobs reached; stop or close an existing job first`
      );
    }

    const matcher = compileOutputMatcher({
      match: params.match,
      regex: params.regex,
    });
    const matchMode = params.matchMode ?? "once";
    const maxWakes = matcher
      ? (params.maxWakes ??
          (matchMode === "every" ? DEFAULT_EVERY_MAX_WAKES : 1))
      : 0;
    const cooldownMs =
      (params.cooldownSeconds ?? DEFAULT_COOLDOWN_SECONDS) * 1_000;
    const label = params.label?.trim() || defaultLabel(command);
    const cwd = params.cwd
      ? resolve(ctx.cwd, params.cwd)
      : ctx.cwd || process.cwd();
    const placement = params.placement ?? "auto";
    const focus = params.focus ?? false;
    const closeOnExit = params.closeOnExit ?? false;
    const wakeOnExit = params.wakeOnExit ?? true;

    const useCoreNative =
      transport.runtime === "herdr-core" &&
      typeof transport.startTerminal === "function";
    const wrappedLaunch = await wrapCommandWithActiveSandbox(command, cwd, {
      env,
      unsetInShell: useCoreNative,
    });
    const launchCommand = wrappedLaunch.command;
    const launchEnv = wrappedLaunch.sandboxed ? wrappedLaunch.env : undefined;
    const channel = useCoreNative ? undefined : await channelFactory.create();
    let createdPaneId: string | undefined;
    let createdJob: ManagedJob | undefined;

    try {
      const pane = useCoreNative
        ? await transport.startTerminal!({
            command: launchCommand,
            cwd,
            focus,
            label,
            parent: env.HC_TERMINAL_ID,
            placement,
          })
        : placement === "tab"
          ? await transport.createTab({
              cwd,
              focus,
              label,
              workspaceId: env.HERDR_WORKSPACE_ID,
            })
          : await transport.splitPane({
              cwd,
              direction: await pickSplitDirection(placement),
              focus,
              targetPaneId: env.HERDR_PANE_ID,
            });
      createdPaneId = pane.pane_id;

      if (!useCoreNative) {
        try {
          await transport.renamePane(pane.pane_id, label);
        } catch {
          // Non-fatal if pane rename fails.
        }
      }

      const id = makeJobId(jobs);
      const job: ManagedJob = {
        channel,
        closeOnExit,
        command,
        cooldownMs,
        cwd,
        exitCode: null,
        exitPending: false,
        id,
        label,
        lastSnapshotLines: [],
        lastWakeAt: 0,
        matchMode,
        matcher,
        maxWakes,
        monitorActive: matcher !== undefined,
        outputPolling: false,
        outputWakesPending: 0,
        paneClosed: false,
        paneId: pane.pane_id,
        pendingMatchedLines: [],
        reconnectAttempt: 0,
        startedAt: now(),
        starting: true,
        status: "running",
        stopRequested: false,
        tabId: pane.tab_id,
        timeoutSeconds: params.timeoutSeconds,
        wakeCount: 0,
        wakeOnExit,
        workspaceId: pane.workspace_id,
      };

      if (channel) {
        await transport.sendInput(pane.pane_id, {
          keys: ["enter"],
          text: channel.launchLine,
        });
        await channel.waitForConnect(options.connectTimeoutMs);

        // Snapshot initial pane lines (prompt + launch line) before starting the command
        // so output monitors only evaluate lines emitted by the command itself.
        if (job.matcher) {
          try {
            const initialRead = await transport.readPane(job.paneId, {
              lines: 200,
              source: "recent_unwrapped",
              stripAnsi: true,
            });
            job.lastSnapshotLines = normalizeSnapshotLines(initialRead.text);
          } catch {
            job.lastSnapshotLines = [];
          }
        }
      }

      createdJob = job;
      jobs.set(id, job);
      channel?.onExit(({ code }) => {
        void handleJobExit(job, code);
      });

      await connectSubscription(job);

      if (channel) {
        // Hand the real command over the Unix socket AFTER subscribing to Herdr events:
        // zero startup-before-subscribe race and zero command text echoed in PTY scrollback.
        await channel.start({
          command: launchCommand,
          cwd,
          ...(launchEnv ? { env: launchEnv } : {}),
          label,
          printExitStatus: !closeOnExit,
        });
      } else if (job.matcher && job.monitorActive && job.status === "running") {
        startOutputPoller(job, true);
      }

      if (params.timeoutSeconds !== undefined) {
        job.timeoutAt = now() + params.timeoutSeconds * 1_000;
        armTimeout(job);
      }

      if (job.exitPromise) {
        await job.exitPromise;
      }
      job.starting = false;
      syncWidget();
      return job;
    } catch (error) {
      if (createdJob) {
        teardownJobWatchers(createdJob);
        jobs.delete(createdJob.id);
      }
      channel?.detach();
      if (createdPaneId) {
        await transport.closePane(createdPaneId).catch(() => {});
      }
      syncWidget();
      throw error;
    }
  };

  pi.registerMessageRenderer("herdr-job", renderHerdrJobMessage);

  pi.registerTool({
    description:
      "Run and monitor observable background commands in visible Herdr panes without blocking Pi. Supports exact exit-code wakes, Claude-Code-Monitor-style output matching (once or repeated with dedup/cooldown/flood protection), reading pane output, sending interactive input/keys, graceful stop, and closing panes.",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      currentContext = ctx;

      if (params.action === "status") {
        if (params.id) {
          const job = resolveJob(params.id);
          const summary = jobSummary(job, now());
          return {
            content: [
              {
                text: formatJobsStatusText([job], now()),
                type: "text",
              },
            ],
            details: { job: summary },
          };
        }
        const list = [...jobs.values()];
        return {
          content: [
            { text: formatJobsStatusText(list, now()), type: "text" },
          ],
          details: {
            jobs: list.map((job) => jobSummary(job, now())),
          },
        };
      }

      if (params.action === "read") {
        if (!transport.isAvailable()) {
          throw new Error(
            "herdr_job requires running inside Herdr (HERDR_ENV=1 and HERDR_SOCKET_PATH) or herdr-core (HC_TERMINAL_ID / HC_TERMINAL_SOCKET)"
          );
        }
        let targetPaneId = params.paneId?.trim();
        let job: ManagedJob | undefined;
        if (params.id) {
          job = resolveJob(params.id);
          targetPaneId = job.paneId;
        }
        if (!targetPaneId) {
          throw new Error("Specify id or paneId for action=read");
        }
        const source: HerdrReadSource = params.source ?? "recent_unwrapped";
        const lines = params.lines ?? DEFAULT_READ_LINES;
        const read = await transport.readPane(targetPaneId, {
          lines,
          source,
          stripAnsi: true,
        });
        const text = truncateTail(read.text.trimEnd(), READ_MAX_CHARS);
        return {
          content: [
            {
              text:
                text.length > 0
                  ? text
                  : `(pane ${targetPaneId} has no output)`,
              type: "text",
            },
          ],
          details: {
            ...(job ? { id: job.id, status: job.status } : {}),
            pane_id: targetPaneId,
            revision: read.revision,
            source,
            truncated: read.truncated || text.length !== read.text.trimEnd().length,
          },
        };
      }

      if (params.action === "send") {
        if (!transport.isAvailable()) {
          throw new Error(
            "herdr_job requires running inside Herdr (HERDR_ENV=1 and HERDR_SOCKET_PATH) or herdr-core (HC_TERMINAL_ID / HC_TERMINAL_SOCKET)"
          );
        }
        const job = resolveJob(params.id);
        if (job.paneClosed) {
          throw new Error(`Herdr pane ${job.paneId} for job ${job.id} is closed`);
        }
        if (
          params.text === undefined &&
          (!params.keys || params.keys.length === 0)
        ) {
          throw new Error("Specify text and/or keys for action=send");
        }
        await transport.sendInput(job.paneId, {
          keys: params.keys,
          text: params.text,
        });
        return {
          content: [
            {
              text: `Sent input to Herdr job ${job.id} (${job.paneId}).`,
              type: "text",
            },
          ],
          details: {
            id: job.id,
            keys: params.keys ?? [],
            pane_id: job.paneId,
            text_length: params.text?.length ?? 0,
          },
        };
      }

      if (params.action === "stop") {
        const job = resolveJob(params.id);
        if (job.status !== "running") {
          return {
            content: [
              {
                text: `Herdr job ${job.id} (${job.label}) is already ${job.status}.`,
                type: "text",
              },
            ],
            details: {
              already_stopped: true,
              ...jobSummary(job, now()),
            },
          };
        }
        job.stopRequested = true;
        teardownJobWatchers(job);
        const stopped = await stopJobProcess(job);
        const tail = job.paneClosed ? "" : await readTailSafe(job.paneId);
        job.exitCode = stopped.code;
        job.finishedAt = now();
        job.status = "stopped";
        syncWidget();

        const detail = stopped.confirmed
          ? `Stopped Herdr job ${job.id} (${job.label}, pane ${job.paneId} retained, exit=${stopped.code ?? "unknown"}).`
          : `Stop sent to Herdr job ${job.id} (${job.label}, pane ${job.paneId} retained; exit not confirmed).`;
        return {
          content: [
            {
              text: tail ? `${detail}\n\n${tail}` : detail,
              type: "text",
            },
          ],
          details: {
            stop_confirmed: stopped.confirmed,
            ...jobSummary(job, now()),
          },
        };
      }

      if (params.action === "close") {
        const job = resolveJob(params.id);
        job.stopRequested = true;
        if (job.status === "running") {
          teardownJobWatchers(job);
          await stopJobProcess(job);
          job.status = "stopped";
          job.finishedAt = now();
        } else {
          teardownJobWatchers(job);
          job.channel?.detach();
        }
        if (!job.paneClosed) {
          await transport.closePane(job.paneId);
          job.paneClosed = true;
        }
        jobs.delete(job.id);
        syncWidget();
        return {
          content: [
            {
              text: `Closed Herdr job ${job.id} (${job.label}, pane ${job.paneId}).`,
              type: "text",
            },
          ],
          details: {
            closed: true,
            id: job.id,
            label: job.label,
            pane_id: job.paneId,
          },
        };
      }

      const job = await startJob(params, ctx);
      if (job.status !== "running") {
        const codeLabel =
          job.exitCode === null ? "unknown" : String(job.exitCode);
        const headline = `Herdr job ${job.id} (${job.label}) in pane ${job.paneId} exited immediately with status ${codeLabel}.`;
        const tail = job.initialExitTail?.trim();
        return {
          content: [
            {
              text: tail ? `${headline}\n\n${tail}` : headline,
              type: "text",
            },
          ],
          details: jobSummary(job, now()),
        };
      }
      const watchNote = job.matcher
        ? ` Monitoring output for ${job.matcher.description} (${job.matchMode}, max ${job.maxWakes}).`
        : "";
      const exitNote = job.wakeOnExit
        ? " Pi will wake automatically on exit."
        : "";
      return {
        content: [
          {
            text: `Started Herdr job ${job.id} (${job.label}) in pane ${job.paneId}.${watchNote}${exitNote}`,
            type: "text",
          },
        ],
        details: jobSummary(job, now()),
      };
    },
    label: "Herdr Job",
    name: "herdr_job",
    parameters: herdrJobParameters,
    prepareArguments: prepareHerdrJobArguments,
    promptGuidelines: [
      "Inside Herdr, prefer herdr_job action=start over bash or until for observable or interactive background commands (dev servers, watchers, long builds, deploys). The command runs visibly in a Herdr pane and wakes Pi automatically on exit or output matches.",
      "Use match or regex with matchMode=once to wake when a service is ready (e.g. Listening on), or matchMode=every to monitor repeated events (e.g. FAIL|ERROR) with automatic deduplication, cooldown, and maxWakes flood protection.",
      "Use herdr_watch for sibling Herdr agents, and until for external polling predicates or recurring scheduled follow-ups.",
      "Close Herdr job panes you created with herdr_job action=close when finished unless the user wants to keep them open.",
    ],
    promptSnippet:
      "Run and monitor observable background commands in visible Herdr panes with event-driven wakes",
  });

  const commandUsage =
    "Usage: /herdr-jobs <start <cmd> | status [id] | stop <id> | close <id> | clear>";

  pi.registerCommand("herdr-jobs", {
    description:
      "[start <cmd> | status | stop <id> | close <id> | clear] — Manage Herdr background jobs",
    getArgumentCompletions: (prefix) => {
      const trimmedStart = prefix.trimStart();
      const parts = trimmedStart.split(/\s+/);
      const endsWithSpace = /\s$/.test(prefix);

      if (parts.length <= 1 && !endsWithSpace) {
        const query = (parts[0] ?? "").toLowerCase();
        const subcommands = [
          {
            description: "Run a background command in a new Herdr pane",
            label: "start <command>",
            value: "start ",
          },
          {
            description: "Show running and finished Herdr jobs",
            label: "status",
            value: "status",
          },
          {
            description: "Stop a running Herdr job (keeps pane open)",
            label: "stop <id>",
            value: "stop ",
          },
          {
            description: "Stop if running and close a Herdr job pane",
            label: "close <id>",
            value: "close ",
          },
          {
            description: "Remove finished jobs from the widget",
            label: "clear",
            value: "clear",
          },
        ];
        const matches = subcommands.filter((item) =>
          item.value.toLowerCase().startsWith(query)
        );
        return matches.length > 0 ? matches : null;
      }

      const sub = parts[0]?.toLowerCase();
      if (sub === "stop" || sub === "close" || sub === "status") {
        const idPrefix = endsWithSpace ? "" : (parts[1] ?? "").toLowerCase();
        const candidates = [...jobs.values()]
          .filter((job) => (sub === "stop" ? job.status === "running" : true))
          .filter((job) => job.id.toLowerCase().startsWith(idPrefix))
          .map((job) => ({
            description: `${job.label} (${job.status}, ${job.paneId})`,
            label: job.id,
            value: `${sub} ${job.id}`,
          }));
        return candidates.length > 0 ? candidates : null;
      }

      return null;
    },
    handler: async (args, ctx) => {
      currentContext = ctx;
      const trimmed = args.trim();
      if (!trimmed) {
        ctx.ui.notify(
          jobs.size > 0
            ? formatJobsStatusText([...jobs.values()], now())
            : commandUsage,
          jobs.size > 0 ? "info" : "warning"
        );
        return;
      }

      const spaceIndex = trimmed.indexOf(" ");
      const sub = (
        spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex)
      ).toLowerCase();
      const rest = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex + 1).trim();

      try {
        if (sub === "status") {
          const list = rest ? [resolveJob(rest)] : [...jobs.values()];
          ctx.ui.notify(formatJobsStatusText(list, now()), "info");
          return;
        }
        if (sub === "clear") {
          let removed = 0;
          for (const [id, job] of jobs.entries()) {
            if (job.status !== "running") {
              jobs.delete(id);
              removed += 1;
            }
          }
          syncWidget();
          ctx.ui.notify(
            removed > 0
              ? `Cleared ${removed} finished Herdr ${removed === 1 ? "job" : "jobs"}.`
              : "No finished Herdr jobs to clear.",
            "info"
          );
          return;
        }
        if (sub === "start") {
          if (!rest) {
            ctx.ui.notify("Usage: /herdr-jobs start <command>", "warning");
            return;
          }
          const job = await startJob({ action: "start", command: rest }, ctx);
          if (job.status !== "running") {
            const codeLabel =
              job.exitCode === null ? "unknown" : String(job.exitCode);
            ctx.ui.notify(
              `Herdr job ${job.id} (${job.label}) exited immediately with status ${codeLabel}.`,
              job.exitCode === 0 ? "info" : "error"
            );
            return;
          }
          ctx.ui.notify(
            `Started Herdr job ${job.id} (${job.label}) in pane ${job.paneId}.`,
            "info"
          );
          return;
        }
        if (sub === "stop") {
          const job = resolveJob(rest);
          if (job.status !== "running") {
            ctx.ui.notify(`Job ${job.id} is already ${job.status}.`, "info");
            return;
          }
          job.stopRequested = true;
          teardownJobWatchers(job);
          const stopped = await stopJobProcess(job);
          job.exitCode = stopped.code;
          job.finishedAt = now();
          job.status = "stopped";
          syncWidget();
          ctx.ui.notify(
            `Stopped Herdr job ${job.id} (${job.paneId} retained).`,
            "info"
          );
          return;
        }
        if (sub === "close") {
          const job = resolveJob(rest);
          job.stopRequested = true;
          if (job.status === "running") {
            teardownJobWatchers(job);
            await stopJobProcess(job);
          } else {
            teardownJobWatchers(job);
            job.channel?.detach();
          }
          if (!job.paneClosed) {
            await transport.closePane(job.paneId);
            job.paneClosed = true;
          }
          jobs.delete(job.id);
          syncWidget();
          ctx.ui.notify(
            `Closed Herdr job ${job.id} (${job.paneId}).`,
            "info"
          );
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
    detachAllJobs();
  };

  pi.on("session_start", (event, ctx) => {
    wakes.reset();
    reset(event, ctx);
    // Only a reload continues the same session in the same process.
    if (event.reason === "reload") resumeJobs(ctx);
  });
  pi.on("session_before_switch", reset);
  pi.on("session_before_fork", reset);
  pi.on("session_shutdown", (event) => {
    try {
      if (event.reason === "reload") {
        // Written even when empty so the newest entry always wins.
        pi.appendEntry(
          SUSPENDED_JOBS_ENTRY_TYPE,
          jobSuspension([...jobs.values()].map(toPersistedJob))
        );
      }
    } finally {
      wakes.reset();
      detachAllJobs();
    }
  });

  return { cleanup: () => detachAllJobs() };
}

export default function herdrJobsExtension(pi: ExtensionAPI): void {
  registerHerdrJobs(pi);
}
