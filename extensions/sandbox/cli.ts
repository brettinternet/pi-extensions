import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";

import { SandboxManager } from "@anthropic-ai/sandbox-runtime";

import {
  isSandboxProfile,
  loadSandboxUserConfig,
  type SandboxProfileName,
} from "./config.ts";
import { resolveWorkspaceGitLayout } from "./git.ts";
import { prepareIsolatedPiState, type IsolatedPiState } from "./pi-state.ts";
import { formatProbeReport, runSandboxProbeSuite } from "./probe.ts";
import { buildSandboxRuntimeConfig, shellQuote } from "./settings.ts";

interface ParsedCli {
  readonly mode: "run" | "probe" | "help";
  readonly profile: SandboxProfileName;
  readonly cwd: string;
  readonly configPath?: string;
  readonly isolatePi?: boolean;
  readonly enableMasking: boolean;
  readonly dryRun: boolean;
  readonly json: boolean;
  readonly includeNetwork: boolean;
  readonly command: readonly string[];
}

const USAGE = `Usage:
  pi-sandbox [--profile worker|dev|ops] [--cwd DIR] [--config PATH]
             [--isolate-pi | --no-isolate-pi] [--no-mask] [--dry-run]
             -- <command> [args...]

  pi-sandbox probe [--profile worker|dev] [--config PATH] [--no-network] [--json]
`;

function parseArgs(argv: readonly string[]): ParsedCli {
  let mode: "run" | "probe" | "help" = "run";
  let profile: SandboxProfileName = "worker";
  let cwd = process.cwd();
  let configPath: string | undefined;
  let isolatePi: boolean | undefined;
  let enableMasking = true;
  let dryRun = false;
  let json = false;
  let includeNetwork = true;

  let i = 0;
  if (argv[0] === "probe") {
    mode = "probe";
    i = 1;
  } else if (argv[0] === "-h" || argv[0] === "--help" || argv.length === 0) {
    return {
      mode: "help",
      profile,
      cwd,
      enableMasking,
      dryRun,
      json,
      includeNetwork,
      command: [],
    };
  }

  let command: string[] = [];
  for (; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      command = argv.slice(i + 1);
      break;
    }
    if (arg === "-h" || arg === "--help") {
      mode = "help";
      break;
    }
    if (arg === "--profile" || arg === "-p") {
      const next = argv[++i];
      if (!isSandboxProfile(next)) {
        throw new Error(`Invalid --profile "${next ?? ""}" (expected worker, dev, or ops)`);
      }
      profile = next;
      continue;
    }
    if (arg.startsWith("--profile=")) {
      const next = arg.slice("--profile=".length);
      if (!isSandboxProfile(next)) {
        throw new Error(`Invalid --profile "${next}" (expected worker, dev, or ops)`);
      }
      profile = next;
      continue;
    }
    if (arg === "--cwd") {
      const next = argv[++i];
      if (!next) throw new Error("--cwd requires a path");
      cwd = next;
      continue;
    }
    if (arg === "--config") {
      const next = argv[++i];
      if (!next) throw new Error("--config requires a path");
      configPath = next;
      continue;
    }
    if (arg === "--isolate-pi") {
      isolatePi = true;
      continue;
    }
    if (arg === "--no-isolate-pi") {
      isolatePi = false;
      continue;
    }
    if (arg === "--no-mask") {
      enableMasking = false;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--no-network") {
      includeNetwork = false;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (mode === "run") {
      command = argv.slice(i);
      break;
    }
    throw new Error(`Unexpected argument for probe: ${arg}`);
  }

  return {
    mode,
    profile,
    cwd,
    configPath,
    isolatePi,
    enableMasking,
    dryRun,
    json,
    includeNetwork,
    command,
  };
}

function shouldIsolatePi(parsed: ParsedCli): boolean {
  if (parsed.isolatePi !== undefined) return parsed.isolatePi;
  if (parsed.profile !== "worker" || parsed.command.length === 0) return false;
  return basename(parsed.command[0]!) === "pi";
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let parsed: ParsedCli;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`pi-sandbox: ${(error as Error).message}\n${USAGE}`);
    return 2;
  }

  if (parsed.mode === "help") {
    process.stdout.write(USAGE);
    return 0;
  }

  if (parsed.mode === "probe") {
    const report = await runSandboxProbeSuite({
      profile: parsed.profile,
      configPath: parsed.configPath,
      includeNetwork: parsed.includeNetwork,
    });
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatProbeReport(report)}\n`);
    }
    return report.passed ? 0 : 1;
  }

  if (parsed.command.length === 0) {
    process.stderr.write(`pi-sandbox: missing command\n${USAGE}`);
    return 2;
  }

  const resolvedCwd = existsSync(parsed.cwd) ? realpathSync(parsed.cwd) : resolve(parsed.cwd);
  const loaded = loadSandboxUserConfig(parsed.configPath);
  const gitLayout = resolveWorkspaceGitLayout(resolvedCwd);

  let piState: IsolatedPiState | null = null;
  if (shouldIsolatePi(parsed)) {
    piState = prepareIsolatedPiState(resolvedCwd, {
      sessionDirOverride: process.env.PI_CODING_AGENT_SESSION_DIR || undefined,
    });
  }

  const built = buildSandboxRuntimeConfig({
    profile: parsed.profile,
    workspace: resolvedCwd,
    userConfig: loaded.config,
    gitLayout,
    extraAllowRead: piState ? piState.allowRead : [],
    extraAllowWrite: piState ? piState.allowWrite : [],
    enableCredentialMasking: parsed.enableMasking,
  });

  const childEnv: Record<string, string> = {
    ...built.env,
    ...(piState
      ? {
          PI_CODING_AGENT_DIR: piState.agentDir,
          PI_CODING_AGENT_SESSION_DIR: piState.sessionDir,
        }
      : {}),
  };

  if (parsed.dryRun) {
    const plan = {
      profile: parsed.profile,
      workspace: resolvedCwd,
      configPath: loaded.path,
      configExists: loaded.exists,
      gitLayout,
      isolatedPi: piState
        ? { agentDir: piState.agentDir, sessionDir: piState.sessionDir }
        : null,
      activeMaskedVars: built.activeMaskedVars,
      removedEnvKeys: built.removedEnvKeys,
      srtConfig: built.srtConfig,
      command: parsed.command,
    };
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    piState?.cleanup();
    return 0;
  }

  try {
    await SandboxManager.initialize(built.srtConfig);
    const wrapped = await SandboxManager.wrapWithSandbox(
      shellQuote(parsed.command),
      "/bin/sh"
    );

    const exitCode = await new Promise<number>((resolveExit) => {
      const child = spawn("/bin/sh", ["-c", wrapped], {
        cwd: resolvedCwd,
        env: childEnv,
        stdio: "inherit",
      });

      const forwardSignal = (sig: NodeJS.Signals) => {
        if (!child.killed) {
          try {
            child.kill(sig);
          } catch {
            // ignore
          }
        }
      };

      const onSigInt = () => forwardSignal("SIGINT");
      const onSigTerm = () => forwardSignal("SIGTERM");
      const onSigHup = () => forwardSignal("SIGHUP");
      process.on("SIGINT", onSigInt);
      process.on("SIGTERM", onSigTerm);
      process.on("SIGHUP", onSigHup);

      child.on("close", (code, signal) => {
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
        process.off("SIGHUP", onSigHup);
        if (typeof code === "number") {
          resolveExit(code);
        } else if (signal) {
          const signalNum = signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : 1;
          resolveExit(128 + signalNum);
        } else {
          resolveExit(1);
        }
      });

      child.on("error", (err) => {
        process.stderr.write(`pi-sandbox: spawn failed: ${err.message}\n`);
        resolveExit(127);
      });
    });

    return exitCode;
  } finally {
    await SandboxManager.reset();
    piState?.cleanup();
  }
}
