import net from "node:net";

export type HerdrAgentStatus =
  | "idle"
  | "working"
  | "blocked"
  | "done"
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

export function herdrSocketEndpoint(env: HerdrEnvironment): string | undefined {
  const socketPath = env.HERDR_SOCKET_PATH;
  if (env.HERDR_ENV !== "1" || !socketPath) return undefined;
  return process.platform === "win32"
    ? `\\\\.\\pipe\\${socketPath}`
    : socketPath;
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

export function createSocketTransport(
  env: HerdrEnvironment = process.env
): HerdrTransport {
  const requireEndpoint = (): string => {
    const endpoint = herdrSocketEndpoint(env);
    if (!endpoint) {
      throw new Error(
        "herdr_watch requires running inside Herdr (HERDR_ENV=1 and HERDR_SOCKET_PATH)"
      );
    }
    return endpoint;
  };

  return {
    isAvailable: () => herdrSocketEndpoint(env) !== undefined,

    async listAgents(): Promise<HerdrAgentInfo[]> {
      const endpoint = requireEndpoint();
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
      const endpoint = requireEndpoint();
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
          socket.write(
            `${JSON.stringify({
              id,
              method: "events.subscribe",
              params: { subscriptions },
            })}\n`
          );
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
              if (isRecord(result) && result.type === "subscription_started") {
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
