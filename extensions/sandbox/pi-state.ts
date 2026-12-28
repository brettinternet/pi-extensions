import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Small, non-secret config files copied into the ephemeral PI_CODING_AGENT_DIR so Pi
 * can read/update caches inside the temp dir without touching ~/.pi/agent.
 * Explicitly excludes auth.json, access.json, mcp-auth.json, mcp.json, crashes.json,
 * prompt-history, run-history.jsonl, and sessions.
 */
const COPIED_CONFIG_FILES: readonly string[] = [
  "settings.json",
  "pi-progress.jsonc",
  "pi-title.jsonc",
  "pi-vcc-config.json",
  "web-search.json",
  "trust.json",
  "models-store.json",
];

/**
 * Read-only files and package trees symlinked via their realpath target so macOS Seatbelt
 * never needs read permission on ~/.pi/agent itself.
 */
const LINKED_READONLY_ENTRIES: readonly string[] = [
  "AGENTS.md",
  "keybindings.json",
  "models.json",
  "agents",
  "extensions",
  "git",
  "npm",
  "themes",
];

export interface IsolatedPiState {
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly allowRead: readonly string[];
  readonly allowWrite: readonly string[];
  cleanup(): void;
}

/**
 * Matches Pi's getDefaultSessionDirPath encoding so worker sessions land in the
 * exact project session directory where `pi --resume` and audit tools find them.
 */
export function encodePiSessionDirName(workspace: string): string {
  const resolved = resolve(workspace);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function prepareIsolatedPiState(
  workspace: string,
  options: {
    readonly realAgentDir?: string;
    readonly tempBase?: string;
    readonly sessionDirOverride?: string;
  } = {}
): IsolatedPiState {
  const realAgentDir = resolve(options.realAgentDir ?? join(homedir(), ".pi", "agent"));
  const resolvedWorkspace = existsSync(workspace) ? realpathSync(workspace) : resolve(workspace);
  const sessionDir = options.sessionDirOverride
    ? resolve(options.sessionDirOverride)
    : join(realAgentDir, "sessions", encodePiSessionDirName(resolvedWorkspace));

  mkdirSync(sessionDir, { recursive: true });

  const baseTmp = options.tempBase ?? tmpdir();
  const agentDir = realpathSync(mkdtempSync(join(baseTmp, "pi-sandbox-agent-")));
  const allowRead = new Set<string>([agentDir, sessionDir]);

  for (const name of COPIED_CONFIG_FILES) {
    const src = join(realAgentDir, name);
    if (!existsSync(src)) continue;
    copyFileSync(src, join(agentDir, name));
  }

  for (const name of LINKED_READONLY_ENTRIES) {
    const src = join(realAgentDir, name);
    if (!existsSync(src)) continue;
    const target = realpathSync(src);
    symlinkSync(target, join(agentDir, name));
    allowRead.add(target);
  }

  return {
    agentDir,
    sessionDir,
    allowRead: [...allowRead],
    allowWrite: [agentDir, sessionDir],
    cleanup() {
      try {
        rmSync(agentDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of ephemeral per-run agent dir.
      }
    },
  };
}
