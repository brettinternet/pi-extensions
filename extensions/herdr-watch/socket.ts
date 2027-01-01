import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export type HerdrRuntime = "herdr" | "herdr-core";

export type HerdrAgentStatus =
  | "idle"
  | "working"
  | "blocked"
  | "done"
  | "error"
  | "unknown";

export type HerdrWatchState = HerdrAgentStatus | "absent";

export interface HerdrAgentInfo {
  readonly agent?: string | null;
  readonly agent_status: HerdrAgentStatus;
  readonly focused: boolean;
  readonly name?: string | null;
  readonly pane_id: string;
  readonly state_change_seq?: number;
  readonly state_labels?: Record<string, string>;
  readonly tab_id: string;
  readonly terminal_id?: string;
  readonly title?: string | null;
  readonly workspace_id: string;
}

export type HerdrSubscription =
  | { readonly pane_id: string; readonly type: "pane.agent_status_changed" }
  | { readonly type: "pane.agent_detected" }
  | { readonly type: "pane.closed" }
  | { readonly type: "pane.exited" }
  | { readonly type: "pane.focused" };

export interface HerdrEventEnvelope {
  readonly data: Record<string, unknown>;
  readonly event: string;
}

export interface HerdrSubscriptionHandle {
  close(): void;
}

export interface HerdrSubscriptionHandlers {
  readonly onClose: (error?: Error) => void;
  readonly onEvent: (event: HerdrEventEnvelope) => void;
}

export interface HerdrTransport {
  isAvailable(): boolean;
  listAgents(): Promise<HerdrAgentInfo[]>;
  readonly runtime?: HerdrRuntime;
  subscribe(
    subscriptions: readonly HerdrSubscription[],
    handlers: HerdrSubscriptionHandlers
  ): Promise<HerdrSubscriptionHandle>;
}

export type HerdrEnvironment = Record<string, string | undefined>;

const REQUEST_TIMEOUT_MS = 2_500;
const SUBSCRIBE_TIMEOUT_MS = 3_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeEndpoint(socketPath: string): string {
  if (process.platform === "win32" && !socketPath.startsWith("\\\\.\\pipe\\")) {
    return `\\\\.\\pipe\\${socketPath}`;
  }
  return socketPath;
}

export function herdrSocketEndpoint(env: HerdrEnvironment): string | undefined {
  const socketPath = env.HERDR_SOCKET_PATH;
  if (env.HERDR_ENV !== "1" || !socketPath) return undefined;
  return normalizeEndpoint(socketPath);
}

export function herdrCoreSocketEndpoint(
  env: HerdrEnvironment
): string | undefined {
  const explicit = env.HC_SOCKET?.trim() || env.HC_TERMINAL_SOCKET?.trim();
  if (explicit) return normalizeEndpoint(explicit);
  if (!env.HC_TERMINAL_ID?.trim()) return undefined;
  const session = env.HC_SESSION?.trim() || "default";
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\herdr-core-${session}`;
  }
  const stateHome =
    env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return join(stateHome, "herdr-core", session, `${session}.sock`);
}

export function detectHerdrRuntime(
  env: HerdrEnvironment
): HerdrRuntime | undefined {
  if (herdrSocketEndpoint(env) !== undefined) return "herdr";
  if (herdrCoreSocketEndpoint(env) !== undefined) return "herdr-core";
  return undefined;
}

function nextRequestId(prefix: string): string {
  return `pi-herdr-watch:${prefix}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
}

function parseLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function errorMessageFromResponse(response: Record<string, unknown>): string {
  const error = response.error;
  if (isRecord(error) && typeof error.message === "string") {
    return error.message;
  }
  return "Herdr request failed";
}

function requestOnce(
  endpoint: string,
  request: Record<string, unknown>,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = "";
    const socket = net.createConnection(endpoint);
    socket.unref?.();

    const finish = (
      outcome:
        | { readonly ok: true; readonly value: Record<string, unknown> }
        | { readonly error: Error; readonly ok: false }
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (outcome.ok) resolve(outcome.value);
      else reject(outcome.error);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, error: new Error("Herdr socket request timed out") });
    }, timeoutMs);
    timer.unref?.();

    socket.on("error", (error) => finish({ ok: false, error }));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf-8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline);
      const parsed = parseLine(line);
      if (!parsed) {
        finish({
          ok: false,
          error: new Error("Invalid JSON response from Herdr socket"),
        });
        return;
      }
      if ("error" in parsed && parsed.error !== undefined) {
        finish({ ok: false, error: new Error(errorMessageFromResponse(parsed)) });
        return;
      }
      finish({ ok: true, value: parsed });
    });
    socket.on("end", () => {
      finish({
        ok: false,
        error: new Error("Herdr socket closed before responding"),
      });
    });
  });
}

function normalizeAgent(raw: unknown): HerdrAgentInfo | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.pane_id !== "string" ||
    typeof raw.tab_id !== "string" ||
    typeof raw.workspace_id !== "string"
  ) {
    return undefined;
  }
  const status = raw.agent_status;
  const agent_status: HerdrAgentStatus =
    status === "idle" ||
    status === "working" ||
    status === "blocked" ||
    status === "done" ||
    status === "error" ||
    status === "unknown"
      ? status
      : "unknown";
  return {
    agent: typeof raw.agent === "string" ? raw.agent : null,
    agent_status,
    focused: Boolean(raw.focused),
    name: typeof raw.name === "string" ? raw.name : null,
    pane_id: raw.pane_id,
    state_change_seq:
      typeof raw.state_change_seq === "number"
        ? raw.state_change_seq
        : undefined,
    state_labels: isRecord(raw.state_labels)
      ? (raw.state_labels as Record<string, string>)
      : undefined,
    tab_id: raw.tab_id,
    terminal_id:
      typeof raw.terminal_id === "string" ? raw.terminal_id : undefined,
    title: typeof raw.title === "string" ? raw.title : null,
    workspace_id: raw.workspace_id,
  };
}

const SHELL_NAME_PATTERN = /^-?(?:(?:ba|z|fi|da|k)?sh|nu|pwsh)$/;

/**
 * An agent opened in a shell leaves its terminal live when it exits: core clears
 * the status and the interactive shell returns to the foreground. A cleared
 * status alone is not enough, since agents also clear it while reloading.
 */
function hasExitedToShell(raw: Record<string, unknown>): boolean {
  if (raw.reported !== true || isRecord(raw.status)) return false;
  const foreground = raw.foreground;
  return (
    isRecord(foreground) &&
    typeof foreground.name === "string" &&
    SHELL_NAME_PATTERN.test(foreground.name) &&
    Array.isArray(foreground.argv) &&
    foreground.argv
      .slice(1)
      .every((arg) => typeof arg === "string" && arg.startsWith("-"))
  );
}

function normalizeCoreTerminal(raw: unknown): HerdrAgentInfo | undefined {
  if (!isRecord(raw) || typeof raw.address !== "string") return undefined;
  if (hasExitedToShell(raw)) return undefined;
  const statusObj = isRecord(raw.status) ? raw.status : undefined;
  const rawState = statusObj?.state;
  const agent_status: HerdrAgentStatus =
    rawState === "idle" ||
    rawState === "working" ||
    rawState === "blocked" ||
    rawState === "done" ||
    rawState === "error"
      ? rawState
      : "unknown";
  const labels = isRecord(raw.labels)
    ? (raw.labels as Record<string, string>)
    : undefined;
  const argv0 =
    Array.isArray(raw.argv) && typeof raw.argv[0] === "string"
      ? raw.argv[0]
      : null;
  const agent =
    typeof statusObj?.app === "string"
      ? statusObj.app
      : typeof raw.template === "string"
        ? raw.template
        : argv0;
  return {
    agent,
    agent_status,
    focused: false,
    name:
      typeof raw.name === "string" && raw.name.length > 0 ? raw.name : null,
    pane_id: raw.address,
    state_change_seq:
      typeof raw.turn === "number" ? raw.turn : undefined,
    state_labels: labels,
    tab_id: typeof labels?.["herdr.tab"] === "string" ? labels["herdr.tab"] : "",
    terminal_id: raw.address,
    title:
      typeof raw.title === "string" && raw.title.length > 0 ? raw.title : null,
    workspace_id:
      typeof labels?.["herdr.space"] === "string" ? labels["herdr.space"] : "",
  };
}

function mapCoreEvent(params: Record<string, unknown>): HerdrEventEnvelope | undefined {
  const type = typeof params.type === "string" ? params.type : undefined;
  const terminal =
    typeof params.terminal === "string" ? params.terminal : undefined;
  const data = isRecord(params.data) ? params.data : {};

  if (type === "missed") {
    return {
      data: { pane_id: "*" },
      event: "pane.agent_status_changed",
    };
  }
  if (!terminal) return undefined;

  switch (type) {
    case "foreground":
    case "status":
    case "turn":
      return {
        data: { ...data, pane_id: terminal },
        event: "pane.agent_status_changed",
      };
    case "finished":
      return {
        data: { ...data, pane_id: terminal },
        event: "pane.exited",
      };
    case "removed":
    case "lost":
      return {
        data: { ...data, pane_id: terminal },
        event: "pane.closed",
      };
    case "created":
    case "restarted":
      return {
        data: { ...data, pane_id: terminal },
        event: "pane.agent_detected",
      };
    default:
      return undefined;
  }
}

export function createSocketTransport(
  env: HerdrEnvironment = process.env
): HerdrTransport {
  const resolveTarget = (): {
    readonly endpoint: string;
    readonly runtime: HerdrRuntime;
  } => {
    const herdr = herdrSocketEndpoint(env);
    if (herdr) return { endpoint: herdr, runtime: "herdr" };
    const core = herdrCoreSocketEndpoint(env);
    if (core) return { endpoint: core, runtime: "herdr-core" };
    throw new Error(
      "herdr_watch requires running inside Herdr (HERDR_ENV=1 and HERDR_SOCKET_PATH) or herdr-core (HC_TERMINAL_ID / HC_TERMINAL_SOCKET)"
    );
  };

  return {
    get runtime() {
      return detectHerdrRuntime(env);
    },

    isAvailable: () => detectHerdrRuntime(env) !== undefined,

    async listAgents(): Promise<HerdrAgentInfo[]> {
      const { endpoint, runtime } = resolveTarget();
      if (runtime === "herdr-core") {
        const request = {
          id: nextRequestId("list"),
          jsonrpc: "2.0",
          method: "terminal.list",
          params: { all: false },
        };
        let response: Record<string, unknown>;
        try {
          response = await requestOnce(endpoint, request, REQUEST_TIMEOUT_MS);
        } catch {
          response = await requestOnce(endpoint, request, REQUEST_TIMEOUT_MS);
        }
        const result = response.result;
        if (!isRecord(result) || !Array.isArray(result.terminals)) {
          throw new Error(
            "Unexpected terminal.list response from herdr-core socket"
          );
        }
        const agents: HerdrAgentInfo[] = [];
        for (const item of result.terminals) {
          const normalized = normalizeCoreTerminal(item);
          if (normalized) agents.push(normalized);
        }
        return agents;
      }

      const request = {
        id: nextRequestId("list"),
        method: "agent.list",
        params: {},
      };
      let response: Record<string, unknown>;
      try {
        response = await requestOnce(endpoint, request, REQUEST_TIMEOUT_MS);
      } catch {
        response = await requestOnce(endpoint, request, REQUEST_TIMEOUT_MS);
      }
      const result = response.result;
      if (
        !isRecord(result) ||
        result.type !== "agent_list" ||
        !Array.isArray(result.agents)
      ) {
        throw new Error("Unexpected agent.list response from Herdr socket");
      }
      const agents: HerdrAgentInfo[] = [];
      for (const item of result.agents) {
        const normalized = normalizeAgent(item);
        if (normalized) agents.push(normalized);
      }
      return agents;
    },

    subscribe(
      subscriptions: readonly HerdrSubscription[],
      handlers: HerdrSubscriptionHandlers
    ): Promise<HerdrSubscriptionHandle> {
      const { endpoint, runtime } = resolveTarget();
      const id = nextRequestId("sub");

      return new Promise((resolve, reject) => {
        let acked = false;
        let closedByCaller = false;
        let closeReported = false;
        let buffer = "";

        const socket = net.createConnection(endpoint);
        socket.unref?.();

        const handle: HerdrSubscriptionHandle = {
          close() {
            if (closedByCaller) return;
            closedByCaller = true;
            clearTimeout(ackTimer);
            socket.destroy();
          },
        };

        const reportClose = (error?: Error) => {
          if (closedByCaller || closeReported) return;
          closeReported = true;
          clearTimeout(ackTimer);
          socket.destroy();
          if (!acked) {
            reject(
              error ?? new Error("Herdr subscription closed before starting")
            );
            return;
          }
          handlers.onClose(error);
        };

        const ackTimer = setTimeout(() => {
          reportClose(new Error("Herdr events.subscribe timed out"));
        }, SUBSCRIBE_TIMEOUT_MS);
        ackTimer.unref?.();

        socket.on("error", (error) => reportClose(error));
        socket.on("end", () => reportClose());
        socket.on("close", () => reportClose());

        socket.on("connect", () => {
          if (closedByCaller) {
            socket.destroy();
            return;
          }
          const payload =
            runtime === "herdr-core"
              ? {
                  id,
                  jsonrpc: "2.0",
                  method: "events.subscribe",
                  params: {},
                }
              : {
                  id,
                  method: "events.subscribe",
                  params: { subscriptions },
                };
          socket.write(`${JSON.stringify(payload)}\n`);
        });

        socket.on("data", (chunk) => {
          if (closedByCaller) return;
          buffer += chunk.toString("utf-8");
          let newline = buffer.indexOf("\n");
          while (newline !== -1) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf("\n");

            const parsed = parseLine(line);
            if (!parsed) continue;

            if (!acked) {
              if (parsed.id !== id) continue;
              if ("error" in parsed && parsed.error !== undefined) {
                reportClose(new Error(errorMessageFromResponse(parsed)));
                return;
              }
              const result = parsed.result;
              const isValidAck =
                runtime === "herdr-core"
                  ? isRecord(result) && Array.isArray(result.terminals)
                  : isRecord(result) && result.type === "subscription_started";
              if (isValidAck) {
                acked = true;
                clearTimeout(ackTimer);
                resolve(handle);
                continue;
              }
              reportClose(
                new Error("Unexpected events.subscribe response from Herdr")
              );
              return;
            }

            if (runtime === "herdr-core") {
              if (parsed.method === "event" && isRecord(parsed.params)) {
                const mapped = mapCoreEvent(parsed.params);
                if (mapped) handlers.onEvent(mapped);
              }
              continue;
            }

            if (typeof parsed.event === "string" && isRecord(parsed.data)) {
              handlers.onEvent({
                data: parsed.data,
                event: parsed.event,
              });
            }
          }
        });
      });
    },
  };
}
