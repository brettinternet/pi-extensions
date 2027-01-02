import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { SandboxProfileName } from "./config.ts";

export interface WorkspaceGitLayout {
  readonly root: string;
  readonly commonDir: string;
  readonly gitDir: string;
  readonly isWorktree: boolean;
  readonly branch: string | null;
}

export interface GitSandboxWriteRules {
  readonly allowRead: readonly string[];
  readonly allowWrite: readonly string[];
  readonly denyWrite: readonly string[];
}

function canonical(pathValue: string): string {
  const abs = resolve(pathValue);
  try {
    return existsSync(abs) ? realpathSync(abs) : abs;
  } catch {
    return abs;
  }
}

function gitRevParse(cwd: string, args: readonly string[]): string | null {
  try {
    const out = execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export function resolveWorkspaceGitLayout(workspace: string): WorkspaceGitLayout | null {
  const cwd = canonical(workspace);
  const top = gitRevParse(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  const common = gitRevParse(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const gitDir = gitRevParse(top, ["rev-parse", "--path-format=absolute", "--absolute-git-dir"]);
  if (!common || !gitDir) return null;
  const branch = gitRevParse(top, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const root = canonical(top);
  const commonDir = canonical(common);
  const resolvedGitDir = canonical(gitDir);
  return {
    root,
    commonDir,
    gitDir: resolvedGitDir,
    isWorktree: resolvedGitDir !== commonDir,
    branch,
  };
}

/**
 * Requirement 3:
 * In a worker worktree, allow writes to `objects`, the worktree's own `worktrees/<name>`
 * directory, exact `refs/heads/<branch>` and `refs/heads/<branch>.lock`,
 * `refs/agent-snapshots`, and `logs`. Deny `hooks`, `config`, and `packed-refs`
 * (and keep every other ref read-only).
 */
export function gitWriteRulesForLayout(
  layout: WorkspaceGitLayout | null,
  profile: SandboxProfileName,
  platform: NodeJS.Platform = process.platform
): GitSandboxWriteRules {
  if (!layout) {
    return { allowRead: [], allowWrite: [], denyWrite: [] };
  }

  const allowRead = [layout.root, layout.commonDir, layout.gitDir];
  const denyWrite = [
    join(layout.commonDir, "hooks"),
    join(layout.commonDir, "config"),
    join(layout.root, ".git", "hooks"),
    join(layout.root, ".git", "config"),
  ];

  if (profile === "worker") {
    denyWrite.push(join(layout.commonDir, "packed-refs"));
  }

  if (layout.isWorktree) {
    const allowWrite: string[] = [
      layout.root,
      join(layout.commonDir, "objects"),
      layout.gitDir,
      join(layout.commonDir, "refs", "agent-snapshots"),
      join(layout.commonDir, "logs"),
    ];
    if (profile === "worker") {
      if (platform === "linux") {
        // Linux bwrap cannot bind-mount a non-existent .lock file; allow refs/heads
        // while still denying hooks, config, and packed-refs (Req 3 platform caveat).
        allowWrite.push(join(layout.commonDir, "refs", "heads"));
      } else if (layout.branch) {
        allowWrite.push(
          join(layout.commonDir, "refs", "heads", layout.branch),
          join(layout.commonDir, "refs", "heads", `${layout.branch}.lock`)
        );
      }
    } else {
      // dev / ops: same .git access as a primary checkout (hooks and config stay denied), plus
      // the primary's backlog/, where `bl` writes and may auto-commit items from any worktree.
      allowWrite.push(layout.commonDir, join(dirname(layout.commonDir), "backlog"));
    }
    return { allowRead, allowWrite, denyWrite };
  }

  // Primary checkout: root contains .git, so hooks/config/packed-refs are carved out via denyWrite.
  if (profile === "worker") {
    for (const protectedBranch of ["main", "master", "trunk"]) {
      if (layout.branch !== protectedBranch) {
        denyWrite.push(
          join(layout.commonDir, "refs", "heads", protectedBranch),
          join(layout.commonDir, "refs", "heads", `${protectedBranch}.lock`)
        );
      }
    }
  }

  return {
    allowRead,
    allowWrite: [layout.root],
    denyWrite,
  };
}

/**
 * Append a `-c key=value` entry via Git's GIT_CONFIG_COUNT / KEY / VALUE env vars
 * without clobbering existing entries.
 */
export function appendGitConfigEnv(
  env: Record<string, string | undefined>,
  key: string,
  value: string
): Record<string, string | undefined> {
  const next = { ...env };
  const existingCount = Number.parseInt(next.GIT_CONFIG_COUNT ?? "0", 10);
  const count = Number.isFinite(existingCount) && existingCount >= 0 ? existingCount : 0;
  for (let i = 0; i < count; i += 1) {
    if (next[`GIT_CONFIG_KEY_${i}`] === key) {
      next[`GIT_CONFIG_VALUE_${i}`] = value;
      return next;
    }
  }
  next[`GIT_CONFIG_KEY_${count}`] = key;
  next[`GIT_CONFIG_VALUE_${count}`] = value;
  next.GIT_CONFIG_COUNT = String(count + 1);
  return next;
}
