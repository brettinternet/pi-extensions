import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

import {
  createBashToolDefinition,
  createLocalBashOperations,
  type BashOperations,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
  ACCESS_SESSION_ENTRY,
  appendSandboxPromptTelemetry,
  canonicalizeTargetPath,
  defaultPromptTelemetryFile,
  grantRootForPath,
  isDeniedEnvRead,
  isSensitivePath,
  isWithinRoot,
  readSessionAccessRoots,
} from "./access-roots.ts";
import { DEFAULT_WORKSPACE_ENV_ALLOW, expandTilde, type SandboxUserConfig } from "./config.ts";
import {
  SessionSandboxRuntime,
  setActiveSandboxWrapper,
  type SandboxMode,
} from "./runtime.ts";

export interface SandboxExtensionOptions {
  readonly env?: Record<string, string | undefined>;
  readonly configPath?: string;
  readonly userConfig?: SandboxUserConfig;
  readonly telemetryFile?: string;
  readonly home?: string;
  readonly localOperations?: BashOperations;
}

const EPERM_PATTERN = /\b(?:Operation not permitted|Permission denied|EPERM|Read-only file system)\b/i;

function initialModeFromEnv(env: Record<string, string | undefined>): SandboxMode {
  const raw = env.PI_SANDBOX_PROFILE?.trim();
  if (raw === "worker") return "worker-external";
  if (raw === "dev") return "dev";
  if (raw === "ops") return "ops";
  return "off";
}

function canonicalExisting(pathValue: string): string {
  const abs = resolve(pathValue);
  try {
    return existsSync(abs) ? realpathSync(abs) : abs;
  } catch {
    return abs;
  }
}

function defaultTempWriteRoots(home: string): string[] {
  const resolvedTmp = canonicalExisting(tmpdir());
  const roots = ["/tmp", resolvedTmp];
  if (process.platform === "darwin") {
    roots.push("/private/tmp");
    if (resolvedTmp.startsWith("/private/var/folders/")) {
      roots.push(dirname(resolvedTmp));
    } else {
      roots.push("/private/var/folders");
    }
  }
  void home;
  return roots;
}

export function registerSandboxExtension(
  pi: ExtensionAPI,
  options: SandboxExtensionOptions = {}
): { readonly runtime: SessionSandboxRuntime; dispose(): Promise<void> } {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const telemetryFile = options.telemetryFile ?? defaultPromptTelemetryFile(env, home);
  const localOps = options.localOperations ?? createLocalBashOperations();

  const runtime = new SessionSandboxRuntime({
    initialMode: initialModeFromEnv(env),
    configPath: options.configPath,
    userConfig: options.userConfig,
    home,
  });

  let currentCtx: ExtensionContext | undefined;

  const sessionWriteGrants = (ctx: ExtensionContext | undefined): string[] =>
    readSessionAccessRoots(ctx?.sessionManager?.getEntries?.() ?? []);

  const syncGlobalWrapper = () => {
    if (runtime.isShellSandboxingActive()) {
      setActiveSandboxWrapper((command, cwd, wrapOpts) => {
        const grants = sessionWriteGrants(currentCtx);
        const mergedWrite = [
          ...grants,
          ...(wrapOpts?.extraAllowWrite ?? []),
        ];
        return runtime.wrapCommand(command, cwd, {
          ...wrapOpts,
          extraAllowWrite: mergedWrite,
        });
      });
    } else {
      setActiveSandboxWrapper(null);
    }
  };

  syncGlobalWrapper();

  // Override built-in bash tool via custom BashOperations so Pi still runs
  // tool_call hooks (including dcg-guard.ts) on the raw agent command BEFORE wrapping.
  const sandboxedOperations: BashOperations = {
    async exec(command, cwd, execOpts) {
      if (!runtime.isShellSandboxingActive()) {
        return localOps.exec(command, cwd, execOpts);
      }
      const grants = sessionWriteGrants(currentCtx);
      const wrapped = await runtime.wrapCommand(command, cwd, {
        env: execOpts.env ?? process.env,
        extraAllowWrite: grants,
        signal: execOpts.signal,
      });
      return localOps.exec(wrapped.command, cwd, {
        ...execOpts,
        env: wrapped.env,
      });
    },
  };

  pi.registerTool(
    createBashToolDefinition(process.cwd(), {
      operations: sandboxedOperations,
    })
  );

  pi.on("session_start", async (_event, ctx) => {
    currentCtx = ctx;
    syncGlobalWrapper();
  });

  pi.on("session_shutdown", async () => {
    setActiveSandboxWrapper(null);
    await runtime.dispose();
  });

  // Decision A & H: apply matching sensitive-path + write-root checks to read/edit/write
  // when Pi runs on the host in dev or ops mode.
  pi.on("tool_call", async (event, ctx) => {
    currentCtx = ctx;
    if (!runtime.isShellSandboxingActive()) return;

    const toolName = event.toolName;
    if (toolName !== "read" && toolName !== "edit" && toolName !== "write") return;

    const input = event.input as Record<string, unknown> | undefined;
    const rawPath = typeof input?.path === "string" ? input.path.trim() : "";
    if (!rawPath) return;

    const workspace = canonicalExisting(ctx.cwd || process.cwd());
    const target = canonicalizeTargetPath(rawPath, workspace, home);
    const loaded = runtime.loadConfig();
    const sensitive = isSensitivePath(target, home);

    if (toolName === "read") {
      if (sensitive) {
        return {
          block: true,
          reason: `Blocked by sandbox (${runtime.getMode()}): cannot read sensitive path ${target}.`,
        };
      }
      if (
        isDeniedEnvRead(
          target,
          workspace,
          loaded.config.envDenyGlobs,
          loaded.config.workspaceEnvAllow ?? DEFAULT_WORKSPACE_ENV_ALLOW,
          home
        )
      ) {
        return {
          block: true,
          reason: `Blocked by sandbox (${runtime.getMode()}): ${target} is outside this workspace's .env/.env.local carve-out.`,
        };
      }
      return;
    }

    // edit / write: allow inside workspace, temp dir, configured caches and profile write
    // roots, or session /access grants.
    const grants = sessionWriteGrants(ctx);
    const profile = runtime.getMode() === "ops" ? "ops" : "dev";
    const configuredRoots = [
      ...(loaded.config.allowWriteCaches ?? []),
      ...(loaded.config.profiles?.[profile]?.allowWrite ?? []),
    ].map((p) => canonicalExisting(expandTilde(p, home)));
    const writeRoots = [
      workspace,
      ...defaultTempWriteRoots(home),
      ...configuredRoots,
      ...grants,
    ];

    if (!sensitive && writeRoots.some((root) => isWithinRoot(target, root))) {
      return;
    }

    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `Blocked by sandbox (${runtime.getMode()}): write outside allowed roots (${target}). Use /access allow <dir> to grant write access for this session.`,
      };
    }

    const grantRoot = grantRootForPath(target, home);
    const choices = ["Deny", "Allow once", "Allow for this session"];

    const startedAt = Date.now();
    const title = sensitive
      ? `Allow ${toolName} to sensitive path ${target}?`
      : `Allow ${toolName} outside workspace (${grantRoot})?`;

    const choice = await ctx.ui.select(title, choices);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    appendSandboxPromptTelemetry(
      {
        ts: new Date().toISOString(),
        session_id: ctx.sessionManager?.getSessionId?.() ?? "",
        profile: runtime.getMode(),
        cwd: workspace,
        source: "sandbox:write-access",
        target: grantRoot,
        options: choices,
        answer: choice ?? null,
        latency_ms: latencyMs,
        channel: choice === undefined ? "cancelled" : "tui",
      },
      telemetryFile
    );

    if (choice === "Allow once") return;
    if (choice === "Allow for this session") {
      const existing = readSessionAccessRoots(ctx.sessionManager?.getEntries?.() ?? []);
      const next = [...new Set([...existing, grantRoot])].sort();
      pi.appendEntry(ACCESS_SESSION_ENTRY, { version: 1, roots: next });
      return;
    }
    return {
      block: true,
      reason: `Blocked by user: write access to ${grantRoot} denied.`,
    };
  });

  // Decision H: when a sandboxed bash command fails with EPERM, append an actionable /access hint.
  pi.on("tool_result", async (event) => {
    if (!runtime.isShellSandboxingActive()) return;
    if (event.toolName !== "bash" || !event.isError) return;
    const text = event.content
      .filter((item): item is { type: "text"; text: string } => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text)
      .join("\n");
    if (!EPERM_PATTERN.test(text)) return;
    const hint = `\n[sandbox(${runtime.getMode()}): write outside allowed roots was denied by the OS sandbox. Run \`/access allow <dir>\` to add a write root for this session.]`;
    return {
      content: [...event.content, { type: "text", text: hint }],
    };
  });

  // /sandbox status | dev | ops | off
  pi.registerCommand("sandbox", {
    description: "Inspect or toggle OS shell sandboxing (/sandbox [status|dev|ops|off])",
    getArgumentCompletions: (prefix) => {
      const options = ["status", "dev", "ops", "off"];
      const filtered = options
        .filter((opt) => opt.startsWith(prefix.trim().toLowerCase()))
        .map((opt) => ({ value: opt, label: opt }));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      currentCtx = ctx;
      const arg = args.trim().toLowerCase() || "status";
      if (arg === "status") {
        const mode = runtime.getMode();
        const loaded = runtime.loadConfig();
        const grants = sessionWriteGrants(ctx);
        const lines = [
          `Sandbox mode: ${mode === "worker-external" ? "worker (whole-process)" : mode}`,
          `Workspace: ${canonicalExisting(ctx.cwd || process.cwd())}`,
          `Config: ${loaded.path}${loaded.exists ? "" : " (not found; using defaults)"}`,
          `Session write grants (/access): ${grants.length > 0 ? grants.join(", ") : "(none)"}`,
        ];
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }
      if (arg === "dev" || arg === "ops" || arg === "off") {
        try {
          runtime.setMode(arg);
          if (arg === "off") {
            delete env.PI_SANDBOX_PROFILE;
            await runtime.dispose();
          } else {
            env.PI_SANDBOX_PROFILE = arg;
          }
          syncGlobalWrapper();
          ctx.ui.notify(`Sandbox mode set to ${arg}.`, "info");
        } catch (err) {
          ctx.ui.notify((err as Error).message, "error");
        }
        return;
      }
      ctx.ui.notify("Usage: /sandbox [status|dev|ops|off]", "error");
    },
  });

  return {
    runtime,
    async dispose() {
      setActiveSandboxWrapper(null);
      await runtime.dispose();
    },
  };
}

export default function sandboxExtension(pi: ExtensionAPI): void {
  registerSandboxExtension(pi);
}
