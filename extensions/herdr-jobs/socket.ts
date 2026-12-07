import net from "node:net";

import type { HerdrOutputMatch } from "./diff.ts";

export type HerdrReadSource = "visible" | "recent" | "recent_unwrapped";
export type HerdrSplitDirection = "right" | "down";

export interface HerdrPaneInfo {
  readonly cwd?: string | null;
  readonly focused: boolean;
  readonly label?: string | null;
  readonly pane_id: string;
  readonly revision: number;
  readonly tab_id: string;
  readonly title?: string | null;
  readonly workspace_id: string;
}

export interface HerdrPaneRect {
  readonly height: number;
  readonly width: number;
}

export interface HerdrPaneReadResult {
  readonly pane_id: string;
  readonly revision: number;
  readonly text: string;
  readonly truncated: boolean;
}

export type HerdrJobSubscription =
  | { readonly type: "pane.closed" }
  | { readonly type: "pane.exited" }
  | {
      readonly lines?: number;
      readonly match: HerdrOutputMatch;
      readonly pane_id: string;
      readonly source: HerdrReadSource;
      readonly strip_ansi?: boolean;
      readonly type: "pane.output_matched";
    };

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

export interface HerdrJobTransport {
  closePane(paneId: string): Promise<void>;
  createTab(options: {
    readonly cwd: string;
    readonly focus: boolean;
    readonly label: string;
    readonly workspaceId?: string;
  }): Promise<HerdrPaneInfo>;
  getPane(paneId: string): Promise<HerdrPaneInfo | null>;
  getPaneRect(paneId: string): Promise<HerdrPaneRect | null>;
  isAvailable(): boolean;
  readPane(
    paneId: string,
    options: {
      readonly lines?: number;
      readonly source?: HerdrReadSource;
      readonly stripAnsi?: boolean;
    }
  ): Promise<HerdrPaneReadResult>;
  renamePane(paneId: string, label: string): Promise<void>;
  sendInput(
    paneId: string,
    input: { readonly keys?: readonly string[]; readonly text?: string }
  ): Promise<void>;
  splitPane(options: {
    readonly cwd: string;
    readonly direction: HerdrSplitDirection;
    readonly focus: boolean;
    readonly targetPaneId?: string;
  }): Promise<HerdrPaneInfo>;
  subscribe(
    subscriptions: readonly HerdrJobSubscription[],
    handlers: HerdrSubscriptionHandlers
  ): Promise<HerdrSubscriptionHandle>;
}

export type HerdrEnvironment = Record<string, string | undefined>;

const REQUEST_TIMEOUT_MS = 3_000;
const SUBSCRIBE_TIMEOUT_MS = 3_000;
const CANONICAL_RETRY_DEADLINE_MS = 8_000;
const CANONICAL_RETRY_DELAY_MS = 150;

export class HerdrSocketError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "HerdrSocketError";
    this.code = code;
  }
}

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
  return `pi-herdr-jobs:${prefix}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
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

function errorFromResponse(response: Record<string, unknown>): HerdrSocketError {
  const error = response.error;
  if (isRecord(error)) {
    const code = typeof error.code === "string" ? error.code : undefined;
    const message =
      typeof error.message === "string"
        ? error.message
        : "Herdr request failed";
    return new HerdrSocketError(message, code);
  }
  return new HerdrSocketError("Herdr request failed");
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
        finish({ ok: false, error: errorFromResponse(parsed) });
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

function normalizePaneInfo(raw: unknown): HerdrPaneInfo {
  if (
    !isRecord(raw) ||
    typeof raw.pane_id !== "string" ||
    typeof raw.tab_id !== "string" ||
    typeof raw.workspace_id !== "string"
  ) {
    throw new Error("Unexpected pane object in Herdr response");
  }
  return {
    cwd: typeof raw.cwd === "string" ? raw.cwd : null,
    focused: Boolean(raw.focused),
    label: typeof raw.label === "string" ? raw.label : null,
    pane_id: raw.pane_id,
    revision: typeof raw.revision === "number" ? raw.revision : 0,
    tab_id: raw.tab_id,
    title: typeof raw.title === "string" ? raw.title : null,
    workspace_id: raw.workspace_id,
  };
}

export function createJobTransport(
  env: HerdrEnvironment = process.env
): HerdrJobTransport {
  const requireEndpoint = (): string => {
    const endpoint = herdrSocketEndpoint(env);
    if (!endpoint) {
      throw new Error(
        "herdr_job requires running inside Herdr (HERDR_ENV=1 and HERDR_SOCKET_PATH)"
      );
    }
    return endpoint;
  };

  const call = async (
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const endpoint = requireEndpoint();
    return requestOnce(
      endpoint,
      { id: nextRequestId(method), method, params },
      REQUEST_TIMEOUT_MS
    );
  };

  return {
    isAvailable: () => herdrSocketEndpoint(env) !== undefined,

    async getPaneRect(paneId: string): Promise<HerdrPaneRect | null> {
      try {
        const response = await call("pane.layout", { pane_id: paneId });
        const result = response.result;
        if (!isRecord(result) || !isRecord(result.layout)) return null;
        const panes = result.layout.panes;
        if (!Array.isArray(panes)) return null;
        for (const item of panes) {
          if (
            isRecord(item) &&
            item.pane_id === paneId &&
            isRecord(item.rect) &&
            typeof item.rect.width === "number" &&
            typeof item.rect.height === "number"
          ) {
            return { height: item.rect.height, width: item.rect.width };
          }
        }
        return null;
      } catch {
        return null;
      }
    },

    async splitPane(options): Promise<HerdrPaneInfo> {
      const response = await call("pane.split", {
        cwd: options.cwd,
        direction: options.direction,
        focus: options.focus,
        ...(options.targetPaneId
          ? { target_pane_id: options.targetPaneId }
          : {}),
      });
      const result = response.result;
      if (!isRecord(result) || !isRecord(result.pane)) {
        throw new Error("Unexpected pane.split response from Herdr");
      }
      return normalizePaneInfo(result.pane);
    },

    async createTab(options): Promise<HerdrPaneInfo> {
      const response = await call("tab.create", {
        cwd: options.cwd,
        focus: options.focus,
        label: options.label,
        ...(options.workspaceId ? { workspace_id: options.workspaceId } : {}),
      });
      const result = response.result;
      if (!isRecord(result) || !isRecord(result.root_pane)) {
        throw new Error("Unexpected tab.create response from Herdr");
      }
      return normalizePaneInfo(result.root_pane);
    },

    async renamePane(paneId: string, label: string): Promise<void> {
      await call("pane.rename", { label, pane_id: paneId });
    },

    async sendInput(paneId, input): Promise<void> {
      const params: Record<string, unknown> = { pane_id: paneId };
      if (input.text !== undefined) params.text = input.text;
      if (input.keys !== undefined && input.keys.length > 0) {
        params.keys = [...input.keys];
      }
      const deadline = Date.now() + CANONICAL_RETRY_DEADLINE_MS;
      while (true) {
        try {
          await call("pane.send_input", params);
          return;
        } catch (error) {
          const retryable =
            error instanceof HerdrSocketError &&
            error.code === "pane_send_failed" &&
            error.message.toLowerCase().includes("canonical mode") &&
            Date.now() < deadline;
          if (!retryable) throw error;
          await new Promise((resolve) =>
            setTimeout(resolve, CANONICAL_RETRY_DELAY_MS)
          );
        }
      }
    },

    async readPane(paneId, options): Promise<HerdrPaneReadResult> {
      const response = await call("pane.read", {
        format: "text",
        lines: options.lines ?? 80,
        pane_id: paneId,
        source: options.source ?? "recent_unwrapped",
        strip_ansi: options.stripAnsi ?? true,
      });
      const result = response.result;
      if (!isRecord(result) || !isRecord(result.read)) {
        throw new Error("Unexpected pane.read response from Herdr");
      }
      const read = result.read;
      return {
        pane_id: typeof read.pane_id === "string" ? read.pane_id : paneId,
        revision: typeof read.revision === "number" ? read.revision : 0,
        text: typeof read.text === "string" ? read.text : "",
        truncated: Boolean(read.truncated),
      };
    },

    async getPane(paneId: string): Promise<HerdrPaneInfo | null> {
      try {
        const response = await call("pane.get", { pane_id: paneId });
        const result = response.result;
        if (!isRecord(result) || !isRecord(result.pane)) return null;
        return normalizePaneInfo(result.pane);
      } catch (error) {
        if (
          error instanceof HerdrSocketError &&
          error.code === "pane_not_found"
        ) {
          return null;
        }
        throw error;
      }
    },

    async closePane(paneId: string): Promise<void> {
      try {
        await call("pane.close", { pane_id: paneId });
      } catch (error) {
        if (
          error instanceof HerdrSocketError &&
          error.code === "pane_not_found"
        ) {
          return;
        }
        throw error;
      }
    },

    subscribe(
      subscriptions: readonly HerdrJobSubscription[],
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
                reportClose(errorFromResponse(parsed));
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
