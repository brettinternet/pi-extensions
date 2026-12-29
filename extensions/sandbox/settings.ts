import { existsSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";

import {
  DEFAULT_DEV_MACH_LOOKUP,
  DEFAULT_MASKED_ENV_VARS,
  DEFAULT_WORKER_ALLOWED_DOMAINS,
  DEFAULT_WORKER_TLS_EXCLUDE_DOMAINS,
  DEFAULT_WORKSPACE_ENV_ALLOW,
  expandTilde,
  type CredentialMaskSpec,
  type SandboxProfileName,
  type SandboxUserConfig,
} from "./config.ts";
import { scrubSandboxEnv } from "./env.ts";
import {
  appendGitConfigEnv,
  gitWriteRulesForLayout,
  resolveWorkspaceGitLayout,
  type WorkspaceGitLayout,
} from "./git.ts";

export interface BuildSandboxConfigOptions {
  readonly profile: SandboxProfileName;
  readonly workspace: string;
  readonly userConfig: SandboxUserConfig;
  readonly gitLayout?: WorkspaceGitLayout | null;
  readonly extraAllowRead?: readonly string[];
  readonly extraAllowWrite?: readonly string[];
  readonly extraDenyRead?: readonly string[];
  readonly extraDenyWrite?: readonly string[];
  readonly env?: Record<string, string | undefined>;
  readonly enableCredentialMasking?: boolean;
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  readonly tempDir?: string;
}

export interface BuiltSandboxConfig {
  readonly srtConfig: SandboxRuntimeConfig;
  readonly activeMaskedVars: readonly CredentialMaskSpec[];
  readonly env: Record<string, string>;
  readonly removedEnvKeys: readonly string[];
}

function dedupe(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function canonicalExisting(pathValue: string): string {
  const abs = resolve(pathValue);
  try {
    return existsSync(abs) ? realpathSync(abs) : abs;
  } catch {
    return abs;
  }
}

function resolveDcgReadPaths(home: string): string[] {
  const dcgDir = join(home, ".config", "dcg");
  const paths = [dcgDir];
  const cfgPath = join(dcgDir, "config.toml");
  if (existsSync(cfgPath)) {
    try {
      const target = realpathSync(cfgPath);
      paths.push(dirname(target), target);
    } catch {
      // Best-effort symlink target resolution.
    }
  }
  return paths;
}

function defaultTempWritePaths(platform: NodeJS.Platform, tempDir: string): string[] {
  const resolvedTmp = canonicalExisting(tempDir);
  const paths = ["/tmp", resolvedTmp];
  if (platform === "darwin") {
    paths.push("/private/tmp");
    if (resolvedTmp.startsWith("/private/var/folders/")) {
      paths.push(dirname(resolvedTmp));
    } else {
      paths.push("/private/var/folders");
    }
  }
  return paths;
}

function expandPathList(list: readonly string[] | undefined, home: string): string[] {
  if (!list) return [];
  return list.map((p) => expandTilde(p, home));
}

export function buildSandboxRuntimeConfig(
  options: BuildSandboxConfigOptions
): BuiltSandboxConfig {
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  const tempDir = options.tempDir ?? tmpdir();
  const sourceEnv = options.env ?? process.env;
  const workspace = canonicalExisting(options.workspace);
  const gitLayout =
    options.gitLayout === undefined ? resolveWorkspaceGitLayout(workspace) : options.gitLayout;
  const userConfig = options.userConfig;

  const gitRules = gitWriteRulesForLayout(gitLayout, options.profile, platform);

  // Requirement 7 / Decision C: allow only the active workspace's .env and .env.local
  // while envDenyGlobs keep every other repo and sibling worktree denied.
  const workspaceEnvNames = userConfig.workspaceEnvAllow ?? DEFAULT_WORKSPACE_ENV_ALLOW;
  const workspaceEnvCarveOuts = workspaceEnvNames.map((name) => join(workspace, name));

  const dcgReadPaths = resolveDcgReadPaths(home);

  const profileConfig = userConfig.profiles?.[options.profile];

  const denyRead = dedupe([
    // Only worker uses deny-default $HOME; dev/ops use targeted secret denyRead +
    // envDenyGlobs so arbitrary tool configs under $HOME never silently break.
    ...(options.profile === "worker" ? [home] : []),
    join(workspace, ".env*"),
    ...expandPathList(userConfig.envDenyGlobs, home),
    ...expandPathList(userConfig.denyRead, home),
    ...expandPathList(options.extraDenyRead, home),
  ]);

  const allowRead = dedupe([
    workspace,
    ...gitRules.allowRead,
    ...dcgReadPaths,
    ...expandPathList(userConfig.allowRead, home),
    ...expandPathList(profileConfig?.allowRead, home),
    ...workspaceEnvCarveOuts,
    ...expandPathList(options.extraAllowRead, home),
  ]);

  const allowWrite = dedupe([
    workspace,
    ...gitRules.allowWrite,
    ...defaultTempWritePaths(platform, tempDir),
    ...expandPathList(userConfig.allowWriteCaches, home),
    ...expandPathList(profileConfig?.allowWrite, home),
    ...expandPathList(options.extraAllowWrite, home),
  ]);

  const denyWrite = dedupe([
    ...gitRules.denyWrite,
    ...expandPathList(options.extraDenyWrite, home),
  ]);

  // Credential masking + network config
  let network: SandboxRuntimeConfig["network"];
  let credentials: SandboxRuntimeConfig["credentials"] | undefined;
  let activeMaskedVars: CredentialMaskSpec[] = [];

  if (options.profile === "worker") {
    const workerCfg = userConfig.profiles?.worker;
    const configuredMasked = workerCfg?.maskedEnvVars ?? DEFAULT_MASKED_ENV_VARS;
    const shouldMask = options.enableCredentialMasking !== false;

    if (shouldMask) {
      activeMaskedVars = configuredMasked.filter((spec) => {
        const val = sourceEnv[spec.name];
        return typeof val === "string" && val.length > 0;
      });
    }

    const baseAllowedDomains = workerCfg?.allowedDomains ?? DEFAULT_WORKER_ALLOWED_DOMAINS;
    const maskHosts = activeMaskedVars.flatMap((spec) => spec.injectHosts);
    const allowedDomains = dedupe([...baseAllowedDomains, ...maskHosts]);
    const deniedDomains = dedupe([...(workerCfg?.deniedDomains ?? [])]);
    const tlsExcludeDomains = dedupe([
      ...(workerCfg?.tlsExcludeDomains ?? DEFAULT_WORKER_TLS_EXCLUDE_DOMAINS),
    ]);

    network = {
      allowedDomains,
      deniedDomains,
      allowLocalBinding: workerCfg?.allowLocalBinding ?? true,
      allowAllUnixSockets: false,
      ...(activeMaskedVars.length > 0
        ? {
            tlsTerminate: {
              excludeDomains: tlsExcludeDomains,
            },
          }
        : {}),
    };

    if (activeMaskedVars.length > 0) {
      credentials = {
        envVars: activeMaskedVars.map((spec) => ({
          name: spec.name,
          mode: "mask" as const,
          injectHosts: [...spec.injectHosts],
        })),
      };
    }
  } else if (options.profile === "dev") {
    const devCfg = userConfig.profiles?.dev;
    const allowMachLookup = dedupe([
      ...DEFAULT_DEV_MACH_LOOKUP,
      ...(devCfg?.allowMachLookup ?? []),
    ]);
    // Omit allowedDomains so SRT runs in library mode (direct network, no proxy)
    // while keeping macOS (deny default) Mach & filesystem confinement intact.
    // SRT's SandboxRuntimeConfig TS type marks allowedDomains required (Zod output
    // type), while SandboxManager.initialize checks `allowedDomains !== undefined`.
    network = {
      ...(devCfg?.allowedDomains ? { allowedDomains: [...devCfg.allowedDomains] } : {}),
      ...(devCfg?.deniedDomains ? { deniedDomains: [...devCfg.deniedDomains] } : {}),
      allowAllUnixSockets: true,
      allowLocalBinding: true,
      ...(platform === "darwin" && allowMachLookup.length > 0 ? { allowMachLookup } : {}),
    } as unknown as SandboxRuntimeConfig["network"];
  } else {
    // ops profile: filesystem confinement only, direct network & sockets
    const opsCfg = userConfig.profiles?.ops;
    const allowMachLookup = dedupe([
      ...DEFAULT_DEV_MACH_LOOKUP,
      ...(opsCfg?.allowMachLookup ?? []),
    ]);
    network = {
      allowAllUnixSockets: true,
      allowLocalBinding: true,
      ...(platform === "darwin" && allowMachLookup.length > 0 ? { allowMachLookup } : {}),
    } as unknown as SandboxRuntimeConfig["network"];
  }

  const srtConfig: SandboxRuntimeConfig = {
    network,
    filesystem: {
      denyRead,
      allowRead,
      allowWrite,
      denyWrite,
    },
    ...(credentials ? { credentials } : {}),
    allowPty: true,
  };

  // Requirement 6: scrub environment before spawning sandboxed child.
  const opsInherit = options.profile === "ops" ? userConfig.profiles?.ops?.inheritEnv ?? true : false;
  const scrubbed = scrubSandboxEnv(sourceEnv, {
    profile: options.profile,
    extraScrubPatterns: userConfig.scrubEnvVars,
    allowEnvVars: profileConfig?.allowEnvVars,
    maskedEnvVarNames: activeMaskedVars.map((spec) => spec.name),
    inheritEnv: opsInherit,
  });

  let childEnv: Record<string, string | undefined> = {
    ...scrubbed.env,
    PI_SANDBOX_PROFILE: options.profile,
  };

  if (options.profile === "worker") {
    // Requirement 5: disable agent-broker inside worker so unattended workers never
    // prompt or reach broker sockets/config.
    childEnv.AGENT_BROKER_ENABLED = "0";
    // Requirement 3: suppress background git gc trying to rewrite read-only packed-refs.
    childEnv = appendGitConfigEnv(childEnv, "gc.auto", "0");
  } else if (
    platform === "darwin" &&
    !childEnv.SSL_CERT_FILE &&
    existsSync("/etc/ssl/cert.pem")
  ) {
    // Let Go TLS clients (gh, bl) verify certificates in userspace against Apple's
    // system CA bundle without opening com.apple.trustd.agent.
    childEnv.SSL_CERT_FILE = "/etc/ssl/cert.pem";
  }

  const finalEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(childEnv)) {
    if (v !== undefined) finalEnv[k] = v;
  }

  return {
    srtConfig,
    activeMaskedVars,
    env: finalEnv,
    removedEnvKeys: scrubbed.removedKeys,
  };
}

export function shellQuote(argv: readonly string[]): string {
  return argv
    .map((arg) => {
      if (arg.length === 0) return "''";
      if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
      return `'${arg.replace(/'/g, "'\\''")}'`;
    })
    .join(" ");
}
