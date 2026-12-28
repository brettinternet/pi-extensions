import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type SandboxProfileName = "worker" | "dev" | "ops";

export interface CredentialMaskSpec {
  readonly name: string;
  readonly injectHosts: readonly string[];
}

export interface WorkerProfilePolicy {
  readonly allowedDomains?: readonly string[];
  readonly deniedDomains?: readonly string[];
  readonly tlsExcludeDomains?: readonly string[];
  readonly allowLocalBinding?: boolean;
  readonly maskedEnvVars?: readonly CredentialMaskSpec[];
  readonly allowEnvVars?: readonly string[];
  readonly allowRead?: readonly string[];
  readonly allowWrite?: readonly string[];
}

export interface DevProfilePolicy {
  readonly allowRead?: readonly string[];
  readonly allowWrite?: readonly string[];
  readonly allowMachLookup?: readonly string[];
  readonly allowEnvVars?: readonly string[];
  readonly allowedDomains?: readonly string[];
  readonly deniedDomains?: readonly string[];
}

export interface OpsProfilePolicy {
  readonly allowRead?: readonly string[];
  readonly allowWrite?: readonly string[];
  readonly allowMachLookup?: readonly string[];
  readonly allowEnvVars?: readonly string[];
  readonly inheritEnv?: boolean;
}

export interface SandboxUserConfig {
  readonly version: 1;
  readonly allowRead?: readonly string[];
  readonly denyRead?: readonly string[];
  readonly allowWriteCaches?: readonly string[];
  readonly envDenyGlobs?: readonly string[];
  readonly workspaceEnvAllow?: readonly string[];
  readonly scrubEnvVars?: readonly string[];
  readonly profiles?: {
    readonly worker?: WorkerProfilePolicy;
    readonly dev?: DevProfilePolicy;
    readonly ops?: OpsProfilePolicy;
  };
}

export const DEFAULT_WORKSPACE_ENV_ALLOW: readonly string[] = [
  ".env",
  ".env.local",
];

export const DEFAULT_WORKER_ALLOWED_DOMAINS: readonly string[] = [
  "api.anthropic.com",
  "openrouter.ai",
  "api.github.com",
  "github.com",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
];

export const DEFAULT_WORKER_TLS_EXCLUDE_DOMAINS: readonly string[] = [
  "github.com",
  "api.github.com",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
];

export const DEFAULT_MASKED_ENV_VARS: readonly CredentialMaskSpec[] = [
  { name: "ANTHROPIC_API_KEY", injectHosts: ["api.anthropic.com"] },
  { name: "OPENROUTER_API_KEY", injectHosts: ["openrouter.ai"] },
];

export const DEFAULT_DEV_MACH_LOOKUP: readonly string[] = [
  "com.apple.TrustEvaluationAgent",
];

export function isSandboxProfile(value: unknown): value is SandboxProfileName {
  return value === "worker" || value === "dev" || value === "ops";
}

export function expandTilde(pathValue: string, home = homedir()): string {
  if (pathValue === "~") return home;
  if (pathValue.startsWith("~/")) return join(home, pathValue.slice(2));
  return pathValue;
}

export function defaultSandboxConfigPath(
  env: Record<string, string | undefined> = process.env,
  home = homedir()
): string {
  const override = env.PI_SANDBOX_CONFIG?.trim();
  if (override) return resolve(expandTilde(override, home));
  return join(home, ".config", "pi-sandbox", "config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertOptionalStringArray(
  obj: Record<string, unknown>,
  key: string,
  path: string
): readonly string[] | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) {
    throw new Error(`Invalid sandbox config at ${path}: "${key}" must be an array of strings`);
  }
  return val;
}

function assertOptionalMaskedEnvVars(
  obj: Record<string, unknown>,
  path: string
): readonly CredentialMaskSpec[] | undefined {
  const val = obj.maskedEnvVars;
  if (val === undefined) return undefined;
  if (!Array.isArray(val)) {
    throw new Error(`Invalid sandbox config at ${path}: "maskedEnvVars" must be an array`);
  }
  return val.map((entry, idx) => {
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      !entry.name.trim() ||
      !Array.isArray(entry.injectHosts) ||
      entry.injectHosts.length === 0 ||
      !entry.injectHosts.every((host) => typeof host === "string" && host.trim().length > 0)
    ) {
      throw new Error(
        `Invalid sandbox config at ${path}: "maskedEnvVars[${idx}]" requires non-empty "name" and "injectHosts"`
      );
    }
    return { name: entry.name.trim(), injectHosts: entry.injectHosts as string[] };
  });
}

export function validateSandboxUserConfig(raw: unknown, sourcePath = "<config>"): SandboxUserConfig {
  if (!isRecord(raw)) {
    throw new Error(`Invalid sandbox config at ${sourcePath}: expected JSON object`);
  }
  if (raw.version !== 1) {
    throw new Error(`Invalid sandbox config at ${sourcePath}: expected version 1`);
  }
  assertOptionalStringArray(raw, "allowRead", sourcePath);
  assertOptionalStringArray(raw, "denyRead", sourcePath);
  assertOptionalStringArray(raw, "allowWriteCaches", sourcePath);
  assertOptionalStringArray(raw, "envDenyGlobs", sourcePath);
  assertOptionalStringArray(raw, "workspaceEnvAllow", sourcePath);
  assertOptionalStringArray(raw, "scrubEnvVars", sourcePath);

  if (raw.profiles !== undefined) {
    if (!isRecord(raw.profiles)) {
      throw new Error(`Invalid sandbox config at ${sourcePath}: "profiles" must be an object`);
    }
    for (const profileKey of ["worker", "dev", "ops"] as const) {
      const p = raw.profiles[profileKey];
      if (p === undefined) continue;
      if (!isRecord(p)) {
        throw new Error(`Invalid sandbox config at ${sourcePath}: "profiles.${profileKey}" must be an object`);
      }
      assertOptionalStringArray(p, "allowedDomains", sourcePath);
      assertOptionalStringArray(p, "deniedDomains", sourcePath);
      assertOptionalStringArray(p, "tlsExcludeDomains", sourcePath);
      assertOptionalStringArray(p, "allowEnvVars", sourcePath);
      assertOptionalStringArray(p, "allowRead", sourcePath);
      assertOptionalStringArray(p, "allowWrite", sourcePath);
      assertOptionalStringArray(p, "allowMachLookup", sourcePath);
      if (profileKey === "worker") {
        assertOptionalMaskedEnvVars(p, sourcePath);
        if (p.allowLocalBinding !== undefined && typeof p.allowLocalBinding !== "boolean") {
          throw new Error(`Invalid sandbox config at ${sourcePath}: "profiles.worker.allowLocalBinding" must be boolean`);
        }
      }
      if (profileKey === "ops" && p.inheritEnv !== undefined && typeof p.inheritEnv !== "boolean") {
        throw new Error(`Invalid sandbox config at ${sourcePath}: "profiles.ops.inheritEnv" must be boolean`);
      }
    }
  }

  return raw as unknown as SandboxUserConfig;
}

export function loadSandboxUserConfig(
  configPath?: string,
  env: Record<string, string | undefined> = process.env,
  home = homedir()
): { readonly path: string; readonly exists: boolean; readonly config: SandboxUserConfig } {
  const path = configPath ? resolve(expandTilde(configPath, home)) : defaultSandboxConfigPath(env, home);
  if (!existsSync(path)) {
    return {
      path,
      exists: false,
      config: { version: 1 },
    };
  }
  const text = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Malformed sandbox config JSON at ${path}: ${String(error)}`);
  }
  return {
    path,
    exists: true,
    config: validateSandboxUserConfig(parsed, path),
  };
}
