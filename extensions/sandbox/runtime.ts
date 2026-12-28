import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

import { SandboxManager } from "@anthropic-ai/sandbox-runtime";

import {
  loadSandboxUserConfig,
  type SandboxProfileName,
  type SandboxUserConfig,
} from "./config.ts";
import { resolveWorkspaceGitLayout } from "./git.ts";
import { buildSandboxRuntimeConfig } from "./settings.ts";

export type SandboxMode = "off" | "dev" | "ops" | "worker-external";

export interface ActiveSandboxWrapResult {
  readonly command: string;
  readonly env: Record<string, string>;
  readonly removedEnvKeys: readonly string[];
  readonly sandboxed: boolean;
}

export interface WrapCommandOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly extraAllowWrite?: readonly string[];
  readonly unsetInShell?: boolean;
  readonly signal?: AbortSignal;
}

export type ActiveSandboxWrapper = (
  command: string,
  cwd: string,
  options?: WrapCommandOptions
) => Promise<ActiveSandboxWrapResult>;

const REGISTRY_SYMBOL = Symbol.for("pi.sandbox.activeWrapper.v1");

interface GlobalSandboxRegistry {
  wrapper: ActiveSandboxWrapper | null;
}

function getRegistry(): GlobalSandboxRegistry {
  const g = globalThis as Record<symbol, GlobalSandboxRegistry | undefined>;
  if (!g[REGISTRY_SYMBOL]) {
    g[REGISTRY_SYMBOL] = { wrapper: null };
  }
  return g[REGISTRY_SYMBOL]!;
}

export function setActiveSandboxWrapper(wrapper: ActiveSandboxWrapper | null): void {
  getRegistry().wrapper = wrapper;
}

export function getActiveSandboxWrapper(): ActiveSandboxWrapper | null {
  return getRegistry().wrapper;
}

/**
 * Wraps a shell command with the active session sandbox (when running in `dev` or `ops`).
 * Returns the original command untouched when sandboxing is off or whole-process (`worker`).
 */
export async function wrapCommandWithActiveSandbox(
  command: string,
  cwd: string,
  options?: WrapCommandOptions
): Promise<ActiveSandboxWrapResult> {
  const wrapper = getActiveSandboxWrapper();
  if (!wrapper) {
    const passthroughEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(options?.env ?? process.env)) {
      if (v !== undefined) passthroughEnv[k] = v;
    }
    return {
      command,
      env: passthroughEnv,
      removedEnvKeys: [],
      sandboxed: false,
    };
  }
  return wrapper(command, cwd, options);
}

const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

function prependUnsetEnv(command: string, keys: readonly string[]): string {
  const valid = keys.filter((k) => SAFE_ENV_KEY.test(k));
  if (valid.length === 0) return command;
  return `unset ${valid.join(" ")}; ${command}`;
}

export class SessionSandboxRuntime {
  private mode: SandboxMode;
  private initialized = false;
  private configPath: string | undefined;
  private userConfigOverride: SandboxUserConfig | undefined;
  private home: string;

  constructor(options: {
    readonly initialMode?: SandboxMode;
    readonly configPath?: string;
    readonly userConfig?: SandboxUserConfig;
    readonly home?: string;
  } = {}) {
    this.mode = options.initialMode ?? "off";
    this.configPath = options.configPath;
    this.userConfigOverride = options.userConfig;
    this.home = options.home ?? homedir();
  }

  getMode(): SandboxMode {
    return this.mode;
  }

  isShellSandboxingActive(): boolean {
    return this.mode === "dev" || this.mode === "ops";
  }

  setMode(next: "off" | "dev" | "ops"): void {
    if (this.mode === "worker-external") {
      throw new Error("Cannot change sandbox mode inside a whole-process worker sandbox.");
    }
    this.mode = next;
  }

  loadConfig(): { readonly path: string; readonly exists: boolean; readonly config: SandboxUserConfig } {
    if (this.userConfigOverride) {
      return { path: this.configPath ?? "<inline>", exists: true, config: this.userConfigOverride };
    }
    return loadSandboxUserConfig(this.configPath, process.env, this.home);
  }

  async wrapCommand(
    command: string,
    cwd: string,
    options: WrapCommandOptions = {}
  ): Promise<ActiveSandboxWrapResult> {
    const sourceEnv = options.env ?? process.env;
    if (!this.isShellSandboxingActive()) {
      const passthroughEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(sourceEnv)) {
        if (v !== undefined) passthroughEnv[k] = v;
      }
      return {
        command,
        env: passthroughEnv,
        removedEnvKeys: [],
        sandboxed: false,
      };
    }

    const profile: SandboxProfileName = this.mode === "ops" ? "ops" : "dev";
    const workspace = existsSync(cwd) ? realpathSync(cwd) : resolve(cwd);
    const loaded = this.loadConfig();
    const gitLayout = resolveWorkspaceGitLayout(workspace);

    const built = buildSandboxRuntimeConfig({
      profile,
      workspace,
      userConfig: loaded.config,
      gitLayout,
      extraAllowWrite: options.extraAllowWrite ?? [],
      env: sourceEnv,
      home: this.home,
      enableCredentialMasking: false,
    });

    if (!this.initialized || !SandboxManager.isSandboxingEnabled()) {
      await SandboxManager.reset();
      await SandboxManager.initialize(built.srtConfig);
      this.initialized = true;
    } else {
      SandboxManager.updateConfig(built.srtConfig);
    }

    const innerCommand = options.unsetInShell
      ? prependUnsetEnv(command, built.removedEnvKeys)
      : command;

    const wrapped = await SandboxManager.wrapWithSandbox(
      innerCommand,
      "/bin/sh",
      built.srtConfig,
      options.signal
    );

    return {
      command: wrapped,
      env: built.env,
      removedEnvKeys: built.removedEnvKeys,
      sandboxed: true,
    };
  }

  async dispose(): Promise<void> {
    if (this.initialized) {
      this.initialized = false;
      await SandboxManager.reset();
    }
  }
}
