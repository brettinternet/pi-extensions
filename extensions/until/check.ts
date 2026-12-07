import { spawn } from "node:child_process";

import type {
  RunUntilCheck,
  UntilCheckInput,
  UntilCheckResult,
} from "./machine.ts";

const FORCE_KILL_DELAY_MS = 1_000;
const STDOUT_FLUSH_DELAY_MS = 50;
export const MAX_STDOUT_BYTES = 2_048;
const TRUNCATED_PREFIX = "...[truncated]\n";

// Strip ANSI escape sequences and non-whitespace ASCII/C1 controls.
const ANSI_ESCAPE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal escapes from captured stdout
  /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

function sanitizeStdout(text: string): string {
  let clean = "";
  for (const character of text.replace(ANSI_ESCAPE, "")) {
    const point = character.codePointAt(0)!;
    if (
      character === "\n" ||
      character === "\t" ||
      (point >= 0x20 && point !== 0x7f && (point < 0x80 || point > 0x9f))
    ) {
      clean += character;
    }
  }
  return clean.trim();
}

function formatCapturedStdout(
  tail: Buffer,
  truncated: boolean
): string | undefined {
  if (tail.length === 0) return undefined;
  let start = 0;
  if (truncated) {
    // Advance past any partial leading UTF-8 multi-byte character.
    while (start < tail.length && (tail[start]! & 0xc0) === 0x80) {
      start += 1;
    }
  }
  const text = sanitizeStdout(tail.subarray(start).toString("utf-8"));
  if (!text) return undefined;
  return truncated ? `${TRUNCATED_PREFIX}${text}` : text;
}

function processTreeTarget(pid: number): number {
  return process.platform === "win32" ? pid : -pid;
}

function processTreeExists(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(processTreeTarget(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function signalProcessTree(
  pid: number | undefined,
  signal: NodeJS.Signals
): void {
  if (pid === undefined) return;
  try {
    process.kill(processTreeTarget(pid), signal);
  } catch {
    // The process tree already exited.
  }
}

const executeShellCondition: RunUntilCheck = async (
  input: UntilCheckInput,
  signal: AbortSignal
): Promise<UntilCheckResult> =>
  new Promise((resolve, reject) => {
    // Abort can race with actor teardown. Do not spawn a process once the
    // caller has already cancelled this check.
    if (signal.aborted) {
      resolve({ code: 1, killed: true });
      return;
    }

    const child = spawn(input.command, [], {
      cwd: input.cwd,
      detached: process.platform !== "win32",
      shell:
        process.platform === "win32" ? true : process.env.SHELL || "/bin/sh",
      stdio: ["ignore", "pipe", "ignore"],
    });

    let killed = false;
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    let stdoutFlushTimer: ReturnType<typeof setTimeout> | undefined;
    let stdoutEnded = child.stdout === null;
    let stdoutTail = Buffer.alloc(0);
    let stdoutTruncated = false;

    const appendStdout = (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      if (buffer.length === 0) return;
      if (buffer.length >= MAX_STDOUT_BYTES) {
        if (stdoutTail.length > 0 || buffer.length > MAX_STDOUT_BYTES) {
          stdoutTruncated = true;
        }
        stdoutTail = Buffer.from(
          buffer.subarray(buffer.length - MAX_STDOUT_BYTES)
        );
        return;
      }
      const combined = Buffer.concat([stdoutTail, buffer]);
      if (combined.length > MAX_STDOUT_BYTES) {
        stdoutTruncated = true;
        stdoutTail = combined.subarray(combined.length - MAX_STDOUT_BYTES);
      } else {
        stdoutTail = combined;
      }
    };

    const markStdoutEnded = () => {
      stdoutEnded = true;
    };

    child.stdout?.on("data", appendStdout);
    child.stdout?.once("end", markStdoutEnded);
    child.stdout?.once("close", markStdoutEnded);

    function cleanup() {
      clearTimeout(checkTimer);
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer);
      }
      if (stdoutFlushTimer !== undefined) {
        clearTimeout(stdoutFlushTimer);
      }
      child.stdout?.destroy();
      signal.removeEventListener("abort", terminate);
    }

    function settle(result: UntilCheckResult) {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    }

    function settleAfterTreeCleanup(result: UntilCheckResult) {
      child.stdout?.destroy();
      if (!processTreeExists(child.pid)) {
        settle(result);
        return;
      }
      signalProcessTree(child.pid, "SIGTERM");
      forceKillTimer = setTimeout(() => {
        signalProcessTree(child.pid, "SIGKILL");
        forceKillTimer = undefined;
        settle(result);
      }, FORCE_KILL_DELAY_MS);
    }

    function terminate() {
      if (settled || killed) return;
      killed = true;
      settleAfterTreeCleanup({ code: 1, killed: true });
    }

    const checkTimer = setTimeout(terminate, input.checkTimeoutMs);
    signal.addEventListener("abort", terminate, { once: true });

    child.once("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    });

    child.once("exit", (code) => {
      if (killed) return;
      const exitCode = code ?? 1;
      // Shells can exit while detached background children remain alive. Reap
      // that process group before resolving so polling never leaks commands.
      if (exitCode !== 0) {
        settleAfterTreeCleanup({ code: exitCode, killed: false });
        return;
      }
      const finishSuccess = () => {
        if (killed || settled) return;
        if (stdoutFlushTimer !== undefined) {
          clearTimeout(stdoutFlushTimer);
          stdoutFlushTimer = undefined;
        }
        const stdout = formatCapturedStdout(stdoutTail, stdoutTruncated);
        settleAfterTreeCleanup(
          stdout === undefined
            ? { code: 0, killed: false }
            : { code: 0, killed: false, stdout }
        );
      };
      if (stdoutEnded || !child.stdout) {
        finishSuccess();
        return;
      }
      // Give Node/Bun a brief tick for buffered pipe chunks to flush after exit.
      child.stdout.once("end", finishSuccess);
      child.stdout.once("close", finishSuccess);
      stdoutFlushTimer = setTimeout(finishSuccess, STDOUT_FLUSH_DELAY_MS);
    });
  });

export interface ShellConditionRunner {
  readonly drain: () => Promise<void>;
  readonly run: RunUntilCheck;
}

export const createShellConditionRunner = (): ShellConditionRunner => {
  const active = new Set<Promise<UntilCheckResult>>();

  const run: RunUntilCheck = (input, signal) => {
    const task = executeShellCondition(input, signal);
    active.add(task);
    void (async () => {
      try {
        await task;
      } catch {
        // The caller receives the original rejection.
      } finally {
        active.delete(task);
      }
    })();
    return task;
  };

  const drain = async (): Promise<void> => {
    await Promise.allSettled(active);
  };

  return { drain, run };
};

const defaultRunner = createShellConditionRunner();
export const runShellCondition = defaultRunner.run;
