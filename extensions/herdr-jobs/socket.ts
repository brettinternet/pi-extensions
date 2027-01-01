import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

import type { HerdrOutputMatch } from "./diff.ts";

export type HerdrRuntime = "herdr" | "herdr-core";
export type HerdrReadSource = "visible" | "recent" | "recent_unwrapped";
export type HerdrSplitDirection = "right" | "down";
export type HerdrPlacement = "auto" | "right" | "down" | "tab";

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
  | { readonly pane_id?: string; readonly type: "pane.closed" }
  | { readonly pane_id?: string; readonly type: "pane.exited" }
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
  readonly runtime?: HerdrRuntime;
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
  startTerminal?(options: {
    readonly command: string;
    readonly cwd: string;
    readonly focus?: boolean;
    readonly label: string;
    readonly parent?: string;
    readonly placement?: HerdrPlacement;
  }): Promise<HerdrPaneInfo>;
  stopTerminal?(paneId: string): Promise<{
    readonly code: number | null;
    readonly confirmed: boolean;
  }>;
  subscribe(
    subscriptions: readonly HerdrJobSubscription[],
    handlers: HerdrSubscriptionHandlers
  ): Promise<HerdrSubscriptionHandle>;
}

export type HerdrEnvironment = Record<string, string | undefined>;

const REQUEST_TIMEOUT_MS = 3_000;
const SUBSCRIBE_TIMEOUT_MS = 3_000;
const HERDR_APP_TIMEOUT_MS = 2_500;
const CANONICAL_RETRY_DEADLINE_MS = 8_000;
const CANONICAL_RETRY_DELAY_MS = 150;
const TAB_ADOPT_ATTEMPTS = 20;
const TAB_ADOPT_DELAY_MS = 100;

export interface JobTransportOptions {
  readonly runHerdrApp?: (args: readonly string[]) => Promise<string | null>;
}

interface HerdrAppOrigin {
  readonly paneId?: string;
  readonly spaceId?: string;
  readonly tabId?: string;
}

function shellArgv(command: string): string[] {
  if (process.platform === "win32") {
    return [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", command];
  }
  return ["/bin/sh", "-c", command];
}

function shellArgvInDir(command: string, cwd: string): string[] {
  if (process.platform === "win32") {
    const escapedCwd = cwd.replace(/"/g, '""');
    return [
      process.env.ComSpec || "cmd.exe",
      "/d",
      "/s",
      "/c",
      `cd /d "${escapedCwd}" && ${command}`,
    ];
  }
  return [
    "/bin/sh",
    "-c",
    'cd -- "$1" && exec /bin/sh -c "$2"',
    "sh",
    cwd,
    command,
  ];
}

function findOriginInAppLs(
  lsData: Record<string, unknown>,
  terminalId: string
): HerdrAppOrigin | undefined {
  const spaces = lsData.spaces;
  if (!Array.isArray(spaces)) return undefined;

  let subAgentMatch: HerdrAppOrigin | undefined;

  for (const space of spaces) {
    if (!isRecord(space) || typeof space.id !== "string") continue;
    const tabs = space.tabs;
    if (!Array.isArray(tabs)) continue;
    for (const tab of tabs) {
      if (!isRecord(tab) || typeof tab.id !== "string") continue;
      const terminals = tab.terminals;
      if (!Array.isArray(terminals)) continue;
      for (const term of terminals) {
        if (!isRecord(term)) continue;
        const paneId =
          typeof term.pane === "string" && term.pane.length > 0
            ? term.pane
            : undefined;
        if (term.terminal === terminalId) {
          return { paneId, spaceId: space.id, tabId: tab.id };
        }
        if (
          !subAgentMatch &&
          Array.isArray(term.sub_agents) &&
          term.sub_agents.includes(terminalId)
        ) {
          subAgentMatch = { paneId, spaceId: space.id, tabId: tab.id };
        }
      }
    }
  }

  return subAgentMatch;
}

function defaultRunHerdrApp(args: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "herdr-app",
      [...args],
      { encoding: "utf-8", timeout: HERDR_APP_TIMEOUT_MS },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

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
    const dataKind =
      isRecord(error.data) && typeof error.data.kind === "string"
        ? error.data.kind
        : undefined;
    const code =
      dataKind ?? (typeof error.code === "string" ? error.code : undefined);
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

function normalizeCoreTerminalAsPane(
  raw: unknown,
  fallbackLabel?: string
): HerdrPaneInfo {
  if (!isRecord(raw) || typeof raw.address !== "string") {
    throw new Error("Unexpected terminal object in herdr-core response");
  }
  const labels = isRecord(raw.labels)
    ? (raw.labels as Record<string, string>)
    : undefined;
  return {
    cwd: typeof raw.cwd === "string" ? raw.cwd : null,
    focused: false,
    label:
      typeof labels?.["pi.herdr_job"] === "string"
        ? labels["pi.herdr_job"]
        : typeof raw.name === "string" && raw.name.length > 0
          ? raw.name
          : (fallbackLabel ?? null),
    pane_id: raw.address,
    revision: 0,
    tab_id: typeof labels?.["herdr.tab"] === "string" ? labels["herdr.tab"] : "",
    title:
      typeof raw.title === "string" && raw.title.length > 0 ? raw.title : null,
    workspace_id:
      typeof labels?.["herdr.space"] === "string" ? labels["herdr.space"] : "",
  };
}

function mapCoreJobEvent(
  params: Record<string, unknown>
): HerdrEventEnvelope | undefined {
  const type = typeof params.type === "string" ? params.type : undefined;
  const terminal =
    typeof params.terminal === "string" ? params.terminal : undefined;
  if (!terminal) return undefined;
  const data = isRecord(params.data) ? params.data : {};
  if (type === "finished") {
    return {
      data: {
        exit_code: typeof data.exit_code === "number" ? data.exit_code : null,
        pane_id: terminal,
      },
      event: "pane.exited",
    };
  }
  if (type === "removed" || type === "lost") {
    return {
      data: { pane_id: terminal },
      event: "pane.closed",
    };
  }
  return undefined;
}

export function createJobTransport(
  env: HerdrEnvironment = process.env,
  transportOptions: JobTransportOptions = {}
): HerdrJobTransport {
  const runHerdrApp = transportOptions.runHerdrApp ?? defaultRunHerdrApp;
  const appPanesByTerminal = new Map<string, string>();

  const resolveTarget = (): {
    readonly endpoint: string;
    readonly runtime: HerdrRuntime;
  } => {
    const herdr = herdrSocketEndpoint(env);
    if (herdr) return { endpoint: herdr, runtime: "herdr" };
    const core = herdrCoreSocketEndpoint(env);
    if (core) return { endpoint: core, runtime: "herdr-core" };
    throw new Error(
      "herdr_job requires running inside Herdr (HERDR_ENV=1 and HERDR_SOCKET_PATH) or herdr-core (HC_TERMINAL_ID / HC_TERMINAL_SOCKET)"
    );
  };

  const call = async (
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    const { endpoint, runtime } = resolveTarget();
    const payload =
      runtime === "herdr-core"
        ? { id: nextRequestId(method), jsonrpc: "2.0", method, params }
        : { id: nextRequestId(method), method, params };
    return requestOnce(endpoint, payload, REQUEST_TIMEOUT_MS);
  };

  const resolveHerdrAppOrigin = async (
    parent?: string
  ): Promise<{
    readonly appAvailable: boolean;
    readonly origin?: HerdrAppOrigin;
  }> => {
    if (!parent) return { appAvailable: true };

    const lsOut = await runHerdrApp(["ls"]);
    if (lsOut === null) return { appAvailable: false };

    const lsData = parseLine(lsOut);
    if (lsData) {
      const found = findOriginInAppLs(lsData, parent);
      if (found) return { appAvailable: true, origin: found };
    }

    try {
      const response = await call("terminal.get", { terminal: parent });
      const result = response.result;
      if (isRecord(result)) {
        if (lsData && typeof result.parent === "string" && result.parent) {
          const fromParent = findOriginInAppLs(lsData, result.parent);
          if (fromParent) return { appAvailable: true, origin: fromParent };
        }
        if (isRecord(result.labels)) {
          const spaceId =
            typeof result.labels["herdr.space"] === "string" &&
            result.labels["herdr.space"].length > 0
              ? result.labels["herdr.space"]
              : undefined;
          const tabId =
            typeof result.labels["herdr.tab"] === "string" &&
            result.labels["herdr.tab"].length > 0
              ? result.labels["herdr.tab"]
              : undefined;
          if (spaceId) {
            return { appAvailable: true, origin: { spaceId, tabId } };
          }
        }
      }
    } catch {
      // Non-fatal; fall back to default placement.
    }

    return { appAvailable: true };
  };

  const nameAppTab = async (
    tabId: string,
    terminalId: string,
    options: { readonly focus?: boolean; readonly label: string }
  ): Promise<void> => {
    // The app adopts labelled terminals asynchronously, so the tab may not exist yet.
    for (let attempt = 0; attempt < TAB_ADOPT_ATTEMPTS; attempt += 1) {
      const renamed = await runHerdrApp([
        "do",
        "tab.rename",
        JSON.stringify({ id: tabId, name: options.label }),
      ]);
      if (renamed !== null) {
        if (options.focus) {
          await runHerdrApp([
            "do",
            "pane.focus",
            JSON.stringify({ terminal: terminalId }),
          ]);
        }
        return;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, TAB_ADOPT_DELAY_MS).unref?.();
      });
    }
  };

  /**
   * The app's own `tab.new` runs argv inside an interactive shell that outlives
   * it, so the terminal never finishes and the exit code is lost. Run the command
   * directly in core and let the app adopt it as a tab through its labels.
   */
  const startInAppTab = async (
    options: {
      readonly command: string;
      readonly cwd: string;
      readonly focus?: boolean;
      readonly label: string;
    },
    spaceId: string
  ): Promise<HerdrPaneInfo> => {
    const tabId = `pi-job-${randomBytes(6).toString("hex")}`;
    const response = await call("terminal.run", {
      cwd: options.cwd,
      labels: {
        "herdr.space": spaceId,
        "herdr.tab": tabId,
        "pi.herdr_job": options.label,
      },
      line: options.command,
      no_parent: true,
    });
    const pane = normalizeCoreTerminalAsPane(response.result, options.label);
    void nameAppTab(tabId, pane.pane_id, options);
    return pane;
  };

  const tryStartInHerdrApp = async (options: {
    readonly command: string;
    readonly cwd: string;
    readonly focus?: boolean;
    readonly label: string;
    readonly parent?: string;
    readonly placement?: HerdrPlacement;
  }): Promise<HerdrPaneInfo | undefined> => {
    const { appAvailable, origin } = await resolveHerdrAppOrigin(
      options.parent
    );
    if (!appAvailable) return undefined;

    const placement = options.placement ?? "auto";
    const argv = shellArgv(options.command);

    let parsed: Record<string, unknown> | undefined;
    let usedSplit = false;

    if (placement !== "tab" && origin?.paneId) {
      const stdout = await runHerdrApp([
        "do",
        "pane.split",
        JSON.stringify({
          argv: shellArgvInDir(options.command, options.cwd),
          direction: placement === "down" ? "down" : "right",
          pane: origin.paneId,
        }),
      ]);
      if (stdout) {
        const splitParsed = parseLine(stdout);
        if (
          splitParsed &&
          typeof splitParsed.terminal === "string" &&
          splitParsed.terminal
        ) {
          parsed = splitParsed;
          usedSplit = true;
        }
      }
    }
    if (!parsed && origin?.spaceId) {
      return startInAppTab(options, origin.spaceId);
    }
    if (!parsed) {
      const stdout = await runHerdrApp([
        "do",
        "terminal.open",
        JSON.stringify({
          argv,
          folder: options.cwd,
          name: options.label,
          place: placement === "down" ? "down" : "right",
        }),
      ]);
      if (stdout) {
        const openParsed = parseLine(stdout);
        if (
          openParsed &&
          typeof openParsed.terminal === "string" &&
          openParsed.terminal
        ) {
          parsed = openParsed;
        }
      }
    }

    if (!parsed || typeof parsed.terminal !== "string" || !parsed.terminal) {
      return undefined;
    }

    const terminalId = parsed.terminal;
    const paneId =
      typeof parsed.pane === "string" && parsed.pane ? parsed.pane : undefined;
    if (paneId) {
      appPanesByTerminal.set(terminalId, paneId);
    }
    if (usedSplit && paneId) {
      if (options.label) {
        await runHerdrApp([
          "do",
          "pane.rename",
          JSON.stringify({ name: options.label, pane: paneId }),
        ]);
      }
      if (options.focus) {
        await runHerdrApp([
          "do",
          "pane.focus",
          JSON.stringify({ pane: paneId }),
        ]);
      }
    }
    try {
      await call("terminal.label", {
        labels: { "pi.herdr_job": options.label },
        terminal: terminalId,
      });
    } catch {
      // Non-fatal if labeling fails.
    }

    return {
      cwd: options.cwd,
      focused: Boolean(options.focus),
      label: options.label,
      pane_id: terminalId,
      revision: 0,
      tab_id:
        typeof parsed.tab === "string" && parsed.tab
          ? parsed.tab
          : usedSplit
            ? (origin?.tabId ?? "")
            : "",
      title: options.label,
      workspace_id:
        typeof parsed.space === "string" && parsed.space
          ? parsed.space
          : (origin?.spaceId ?? ""),
    };
  };

  const resolveFallbackLabels = async (options: {
    readonly label: string;
    readonly parent?: string;
    readonly placement?: HerdrPlacement;
  }): Promise<Record<string, string>> => {
    const labels: Record<string, string> = { "pi.herdr_job": options.label };
    const placement = options.placement ?? "auto";
    if (!options.parent || placement === "auto") return labels;
    try {
      const response = await call("terminal.get", { terminal: options.parent });
      const result = response.result;
      if (!isRecord(result) || !isRecord(result.labels)) return labels;
      const parentSpace =
        typeof result.labels["herdr.space"] === "string"
          ? result.labels["herdr.space"]
          : undefined;
      const parentTab =
        typeof result.labels["herdr.tab"] === "string"
          ? result.labels["herdr.tab"]
          : undefined;
      if (parentSpace) {
        labels["herdr.space"] = parentSpace;
        if (placement === "tab") {
          labels["herdr.tab"] = options.label;
        } else if (parentTab) {
          labels["herdr.tab"] = parentTab;
        }
      }
    } catch {
      // Fall back to plain child terminal labels.
    }
    return labels;
  };

  return {
    get runtime() {
      return detectHerdrRuntime(env);
    },

    isAvailable: () => detectHerdrRuntime(env) !== undefined,

    async startTerminal(options): Promise<HerdrPaneInfo> {
      const appPane = await tryStartInHerdrApp(options);
      if (appPane) return appPane;

      const labels = await resolveFallbackLabels(options);
      const response = await call("terminal.run", {
        cwd: options.cwd,
        labels,
        line: options.command,
        no_notify: true,
        ...(options.parent
          ? { caller: options.parent, parent: options.parent }
          : {}),
      });
      return normalizeCoreTerminalAsPane(response.result, options.label);
    },

    async stopTerminal(paneId: string): Promise<{
      readonly code: number | null;
      readonly confirmed: boolean;
    }> {
      try {
        const response = await call("terminal.kill", { terminal: paneId });
        const result = response.result;
        if (!isRecord(result)) {
          return { code: null, confirmed: false };
        }
        return {
          code: typeof result.exit_code === "number" ? result.exit_code : null,
          confirmed: result.state === "finished",
        };
      } catch (error) {
        if (
          error instanceof HerdrSocketError &&
          error.code === "not_found"
        ) {
          return { code: null, confirmed: true };
        }
        throw error;
      }
    },

    async getPaneRect(paneId: string): Promise<HerdrPaneRect | null> {
      if (detectHerdrRuntime(env) === "herdr-core") return null;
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
      if (resolveTarget().runtime === "herdr-core") {
        await call("terminal.label", {
          labels: { "pi.herdr_job": label },
          terminal: paneId,
        });
        return;
      }
      await call("pane.rename", { label, pane_id: paneId });
    },

    async sendInput(paneId, input): Promise<void> {
      if (resolveTarget().runtime === "herdr-core") {
        if (input.text !== undefined) {
          await call("terminal.send", {
            force: true,
            terminal: paneId,
            text: input.text,
          });
          const extraKeys = (input.keys ?? []).filter(
            (key, index) => !(index === 0 && key.toLowerCase() === "enter")
          );
          if (extraKeys.length > 0) {
            await call("terminal.keys", {
              keys: extraKeys,
              terminal: paneId,
            });
          }
          return;
        }
        if (input.keys !== undefined && input.keys.length > 0) {
          await call("terminal.keys", {
            keys: [...input.keys],
            terminal: paneId,
          });
        }
        return;
      }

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
      if (resolveTarget().runtime === "herdr-core") {
        const lines =
          options.source === "visible" ? 0 : (options.lines ?? 80);
        const response = await call("terminal.read", {
          lines,
          terminal: paneId,
        });
        const result = response.result;
        if (!isRecord(result) || typeof result.text !== "string") {
          throw new Error(
            "Unexpected terminal.read response from herdr-core"
          );
        }
        return {
          pane_id: paneId,
          revision: 0,
          text: result.text,
          truncated: result.complete === false,
        };
      }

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
      if (resolveTarget().runtime === "herdr-core") {
        try {
          const response = await call("terminal.get", { terminal: paneId });
          if (!isRecord(response.result)) return null;
          return normalizeCoreTerminalAsPane(response.result);
        } catch (error) {
          if (
            error instanceof HerdrSocketError &&
            error.code === "not_found"
          ) {
            return null;
          }
          throw error;
        }
      }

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
      if (resolveTarget().runtime === "herdr-core") {
        const appPaneId = appPanesByTerminal.get(paneId);
        if (appPaneId) {
          appPanesByTerminal.delete(paneId);
          await runHerdrApp([
            "do",
            "pane.close",
            JSON.stringify({ pane: appPaneId }),
          ]);
        }
        try {
          await call("terminal.kill", { terminal: paneId });
        } catch (error) {
          if (
            !(
              error instanceof HerdrSocketError &&
              error.code === "not_found"
            )
          ) {
            throw error;
          }
        }
        try {
          await call("terminal.rm", { terminal: paneId });
        } catch (error) {
          if (
            !(
              error instanceof HerdrSocketError &&
              error.code === "not_found"
            )
          ) {
            throw error;
          }
        }
        return;
      }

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
      const { endpoint, runtime } = resolveTarget();
      const id = nextRequestId("sub");
      const targetTerminal = subscriptions.find(
        (sub) => typeof sub.pane_id === "string" && sub.pane_id.length > 0
      )?.pane_id;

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
          if (runtime === "herdr-core") {
            socket.write(
              `${JSON.stringify({
                id,
                jsonrpc: "2.0",
                method: "events.subscribe",
                params: targetTerminal ? { terminal: targetTerminal } : {},
              })}\n`
            );
            return;
          }
          const wireSubscriptions = subscriptions.map((sub) =>
            sub.type === "pane.closed" || sub.type === "pane.exited"
              ? { type: sub.type }
              : sub
          );
          socket.write(
            `${JSON.stringify({
              id,
              method: "events.subscribe",
              params: { subscriptions: wireSubscriptions },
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
              if (runtime === "herdr-core") {
                if (isRecord(result) && Array.isArray(result.terminals)) {
                  acked = true;
                  clearTimeout(ackTimer);
                  resolve(handle);
                  for (const item of result.terminals) {
                    if (
                      isRecord(item) &&
                      typeof item.address === "string" &&
                      item.state === "finished" &&
                      (!targetTerminal || item.address === targetTerminal)
                    ) {
                      const exitCode =
                        typeof item.exit_code === "number"
                          ? item.exit_code
                          : null;
                      const address = item.address;
                      queueMicrotask(() => {
                        if (!closedByCaller) {
                          handlers.onEvent({
                            data: { exit_code: exitCode, pane_id: address },
                            event: "pane.exited",
                          });
                        }
                      });
                    }
                  }
                  continue;
                }
                reportClose(
                  new Error(
                    "Unexpected events.subscribe response from herdr-core"
                  )
                );
                return;
              }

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

            if (runtime === "herdr-core") {
              if (parsed.method === "event" && isRecord(parsed.params)) {
                if (parsed.params.type === "missed") {
                  // Events were dropped; resubscribing replays current state.
                  reportClose();
                  return;
                }
                const mapped = mapCoreJobEvent(parsed.params);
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
