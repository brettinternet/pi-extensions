import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { DEFAULT_WORKSPACE_ENV_ALLOW, expandTilde } from "./config.ts";

export const ACCESS_SESSION_ENTRY = "dcg-directory-access";

export interface SessionEntryLike {
  readonly type: string;
  readonly customType?: string;
  readonly data?: unknown;
}

const SENSITIVE_HOME_SUBPATHS: readonly string[] = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".config/sops",
  ".config/agent-broker",
  ".config/gh",
  ".codex",
  ".claude",
  ".claude.json",
  ".npmrc",
  ".netrc",
  ".docker/config.json",
  ".pi/agent/auth.json",
  ".pi/agent/access.json",
  ".pi/agent/mcp-auth.json",
  ".zsh_history",
  ".bash_history",
  "Library/Keychains",
];

const SENSITIVE_SYSTEM_ROOTS: readonly string[] = [
  "/etc",
  "/private/etc",
];

export function defaultAccessFile(
  env: Record<string, string | undefined> = process.env,
  home = homedir()
): string {
  const agentDir = env.PI_CODING_AGENT_DIR?.trim();
  return join(agentDir || join(home, ".pi", "agent"), "access.json");
}

export function defaultPromptTelemetryFile(
  env: Record<string, string | undefined> = process.env,
  home = homedir()
): string {
  const stateHome = env.XDG_STATE_HOME?.trim() || join(home, ".local", "state");
  return join(stateHome, "pi-dcg", "prompts.jsonl");
}

/**
 * Canonicalize an existing or not-yet-existing path by resolving its deepest existing
 * ancestor through symlinks, then re-attaching missing trailing segments.
 */
export function canonicalizeTargetPath(rawPath: string, cwd: string, home = homedir()): string {
  const expanded = expandTilde(rawPath, home);
  const abs = resolve(cwd, expanded);
  if (existsSync(abs)) {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const missing: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    missing.unshift(cursor.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
    cursor = parent;
  }
  try {
    const resolvedBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
    return missing.length > 0 ? join(resolvedBase, ...missing) : resolvedBase;
  } catch {
    return abs;
  }
}

export function isWithinRoot(targetPath: string, rootPath: string): boolean {
  const normRoot = existsSync(rootPath) ? (() => {
    try {
      return realpathSync(rootPath);
    } catch {
      return resolve(rootPath);
    }
  })() : resolve(rootPath);
  const rel = relative(normRoot, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function isSensitivePath(canonicalTarget: string, home = homedir()): boolean {
  const canonicalHome = existsSync(home)
    ? (() => {
        try {
          return realpathSync(home);
        } catch {
          return resolve(home);
        }
      })()
    : resolve(home);

  for (const rel of SENSITIVE_HOME_SUBPATHS) {
    if (isWithinRoot(canonicalTarget, join(canonicalHome, rel))) return true;
  }
  for (const sysRoot of SENSITIVE_SYSTEM_ROOTS) {
    if (isWithinRoot(canonicalTarget, sysRoot)) return true;
  }
  return false;
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0DOUBLE\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\0DOUBLE\0/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/**
 * Checks whether reading `canonicalTarget` violates the active workspace's `.env*` carve-out
 * (Decision C / Requirement 7).
 */
export function isDeniedEnvRead(
  canonicalTarget: string,
  workspace: string,
  envDenyGlobs: readonly string[] | undefined,
  workspaceEnvAllow: readonly string[] = DEFAULT_WORKSPACE_ENV_ALLOW,
  home = homedir()
): boolean {
  const resolvedWorkspace = canonicalizeTargetPath(workspace, workspace, home);
  for (const allowedName of workspaceEnvAllow) {
    if (canonicalTarget === join(resolvedWorkspace, allowedName)) {
      return false;
    }
  }
  // Check explicit envDenyGlobs from config
  for (const glob of envDenyGlobs ?? []) {
    const expanded = expandTilde(glob, home);
    if (globToRegex(expanded).test(canonicalTarget)) {
      return true;
    }
  }
  // Also deny .env* files (e.g. .env.production, .env.secrets) in the active workspace
  // or other repos if not in workspaceEnvAllow.
  const base = canonicalTarget.slice(canonicalTarget.lastIndexOf("/") + 1);
  if (/^\.env(?:\..+)?$/.test(base) && !/^\.env\.(?:example|sample|template)$/.test(base)) {
    return true;
  }
  return false;
}

export function grantRootForPath(canonicalTarget: string, home = homedir()): string {
  const startDir =
    existsSync(canonicalTarget) && statSync(canonicalTarget).isDirectory()
      ? canonicalTarget
      : dirname(canonicalTarget);
  if (isSensitivePath(canonicalTarget, home)) {
    return startDir;
  }
  let cursor = startDir;
  for (;;) {
    if (existsSync(join(cursor, ".git"))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return startDir;
    cursor = parent;
  }
}

export function readPermanentAccessRoots(file = defaultAccessFile()): string[] {
  if (!existsSync(file)) return [];
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return [];
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("roots" in parsed) ||
      !Array.isArray((parsed as { roots: unknown }).roots)
    ) {
      return [];
    }
    return [
      ...new Set(
        ((parsed as { roots: unknown[] }).roots).filter(
          (item): item is string => typeof item === "string" && isAbsolute(item)
        )
      ),
    ];
  } catch {
    return [];
  }
}

export function readSessionAccessRoots(entries: readonly SessionEntryLike[]): string[] {
  let latest: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== ACCESS_SESSION_ENTRY) continue;
    const data = entry.data;
    if (
      data &&
      typeof data === "object" &&
      "roots" in data &&
      Array.isArray((data as { roots: unknown }).roots)
    ) {
      latest = [
        ...new Set(
          ((data as { roots: unknown[] }).roots).filter(
            (item): item is string => typeof item === "string" && isAbsolute(item)
          )
        ),
      ];
    }
  }
  return latest;
}

export function collectAccessGrantRoots(
  entries: readonly SessionEntryLike[],
  accessFile = defaultAccessFile()
): string[] {
  return [...new Set([...readPermanentAccessRoots(accessFile), ...readSessionAccessRoots(entries)])];
}

export function persistPermanentAccessGrant(root: string, file = defaultAccessFile()): string[] {
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) {
    throw new Error(`Refusing to write symlinked access file: ${file}`);
  }
  mkdirSync(dirname(file), { recursive: true });
  const current = readPermanentAccessRoots(file);
  const next = [...new Set([...current, root])].sort();
  const pending = `${file}.pending`;
  const fd = openSync(pending, "wx", 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify({ version: 1, roots: next }, null, 2)}\n`, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(pending, file);
  } catch (err) {
    try {
      unlinkSync(pending);
    } catch {
      // ignore
    }
    throw err;
  }
  return next;
}

export function appendSandboxPromptTelemetry(
  record: {
    readonly ts: string;
    readonly session_id: string;
    readonly profile: string;
    readonly cwd: string;
    readonly source: string;
    readonly target: string;
    readonly options: readonly string[];
    readonly answer: string | null;
    readonly latency_ms: number;
    readonly channel: "tui" | "cancelled";
  },
  telemetryFile = defaultPromptTelemetryFile()
): void {
  try {
    const dir = dirname(telemetryFile);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // best effort
    }
    const fd = openSync(telemetryFile, "a", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(record)}\n`, "utf8");
    } finally {
      closeSync(fd);
    }
    try {
      chmodSync(telemetryFile, 0o600);
    } catch {
      // best effort
    }
  } catch {
    // Telemetry is best-effort and must never fail tool execution.
  }
}
