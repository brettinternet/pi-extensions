import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface JobLaunchPayload {
  readonly command: string;
  readonly cwd: string;
  readonly env?: Record<string, string>;
  readonly label?: string;
  readonly printExitStatus: boolean;
}

export interface JobControlChannel {
  /** Short shell command line to run in the Herdr pane. Never contains the job command itself. */
  readonly launchLine: string;
  /** Clean up control socket and temp dir without stopping the running command. */
  detach(): void;
  /** Register callback fired when the child command exits (or disconnects unexpectedly). */
  onExit(handler: (result: { readonly code: number | null }) => void): void;
  /** Send the job payload once the bootstrap has connected. */
  start(payload: JobLaunchPayload): Promise<void>;
  /** Ask the bootstrap to terminate the running command cleanly (SIGTERM -> SIGKILL). */
  stop(timeoutMs?: number): Promise<{ readonly code: number | null; readonly confirmed: boolean }>;
  /** Wait for the pane's bootstrap script to connect to our control socket. */
  waitForConnect(timeoutMs?: number): Promise<void>;
}

export interface JobChannelFactory {
  create(): Promise<JobControlChannel>;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_TIMEOUT_MS = 8_000;

function quoteArg(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value;
  return `"${value.replace(/["\\$`]/g, "\\$&")}"`;
}

function buildBootstrapSource(socketPath: string): string {
  return `import { spawn } from "node:child_process";
import net from "node:net";
import { constants as osConstants } from "node:os";

const socketPath = ${JSON.stringify(socketPath)};
const sock = net.createConnection(socketPath);
let buffer = "";
let child = null;
let stopTimer = null;
let finished = false;

function signalNumber(sig) {
  return (osConstants.signals && osConstants.signals[sig]) || 15;
}

function stopChild() {
  if (!child || finished) return;
  process.stderr.write("\\n[herdr-job] stop requested; terminating command\\n");
  let sentGroup = false;
  try {
    process.kill(-process.pid, 0);
    process.kill(-process.pid, "SIGTERM");
    sentGroup = true;
  } catch {}
  if (!sentGroup) {
    try { child.kill("SIGTERM"); } catch {}
  }
  stopTimer = setTimeout(() => {
    if (!child || finished) return;
    try { child.kill("SIGKILL"); } catch {}
  }, 5000);
  stopTimer.unref?.();
}

function send(msg) {
  try {
    if (!sock.destroyed && sock.writable) sock.write(JSON.stringify(msg) + "\\n");
  } catch {}
}

function exitProcess(status) {
  if (sock.destroyed || !sock.writable) {
    process.exit(status);
    return;
  }
  const force = setTimeout(() => process.exit(status), 250);
  force.unref?.();
  sock.end(() => {
    clearTimeout(force);
    process.exit(status);
  });
}

function handleLine(line) {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "stop") {
    stopChild();
    return;
  }
  if (msg.type === "run" && !child) {
    // Shield bootstrap from group SIGTERM; exec resets signal handlers in the child.
    process.on("SIGTERM", () => {});
    const shell = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "/bin/sh";
    const args = process.platform === "win32" ? ["/d", "/s", "/c", msg.command] : ["-c", msg.command];
    try {
      child = spawn(shell, args, {
        cwd: msg.cwd,
        env: msg.env && typeof msg.env === "object" ? msg.env : process.env,
        stdio: "inherit",
      });
    } catch (error) {
      process.stderr.write("[herdr-job] failed to spawn: " + String(error) + "\\n");
      finished = true;
      send({ type: "exit", code: 127 });
      exitProcess(127);
      return;
    }
    send({ type: "started", pid: child.pid ?? null });
    child.on("error", (error) => {
      if (finished) return;
      finished = true;
      if (stopTimer) clearTimeout(stopTimer);
      process.stderr.write("[herdr-job] spawn error: " + String(error) + "\\n");
      send({ type: "exit", code: 127 });
      exitProcess(127);
    });
    child.on("exit", (code, signal) => {
      if (finished) return;
      finished = true;
      if (stopTimer) clearTimeout(stopTimer);
      const status = code !== null ? code : 128 + signalNumber(signal);
      send({ type: "exit", code: status });
      if (msg.printExitStatus) {
        process.stdout.write("\\n[herdr-job] exited with status " + status + "\\n");
      }
      exitProcess(status);
    });
  }
}

sock.on("data", (chunk) => {
  buffer += chunk.toString("utf-8");
  let idx;
  while ((idx = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
  }
});

sock.on("error", () => {
  // Detaching the supervisor must not kill the running command.
});
`;
}

export function createLocalJobChannelFactory(
  execPath: string = process.execPath
): JobChannelFactory {
  return {
    async create(): Promise<JobControlChannel> {
      const dir = mkdtempSync(join(tmpdir(), "pi-hj-"));
      chmodSync(dir, 0o700);
      const socketPath = join(dir, "ctl.sock");
      const bootPath = join(dir, "boot.mjs");
      writeFileSync(bootPath, buildBootstrapSource(socketPath), { mode: 0o600 });

      let client: net.Socket | undefined;
      let buffer = "";
      let exited = false;
      let exitCode: number | null = null;
      let detached = false;

      let connectResolve: (() => void) | undefined;
      let connectReject: ((error: Error) => void) | undefined;
      let startedResolve: (() => void) | undefined;
      let startedReject: ((error: Error) => void) | undefined;
      const exitWaiters: Array<(code: number | null) => void> = [];
      let exitHandler:
        | ((result: { readonly code: number | null }) => void)
        | undefined;

      const cleanupFiles = () => {
        try {
          rmSync(dir, { force: true, recursive: true });
        } catch {
          // Best-effort cleanup.
        }
      };

      const finishExit = (code: number | null) => {
        if (exited) return;
        exited = true;
        exitCode = code;
        if (startedReject) {
          startedReject(
            new Error(`Job exited before starting (code ${code ?? "unknown"})`)
          );
          startedResolve = undefined;
          startedReject = undefined;
        }
        for (const waiter of exitWaiters.splice(0)) waiter(code);
        server.close();
        client?.destroy();
        client = undefined;
        cleanupFiles();
        if (!detached) {
          exitHandler?.({ code });
        }
      };

      const server = net.createServer((socket) => {
        if (client || detached) {
          socket.destroy();
          return;
        }
        client = socket;
        socket.unref?.();

        if (connectResolve) {
          connectResolve();
          connectResolve = undefined;
          connectReject = undefined;
        }

        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf-8");
          let idx = buffer.indexOf("\n");
          while (idx !== -1) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            idx = buffer.indexOf("\n");
            if (!line.trim()) continue;
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(line) as Record<string, unknown>;
            } catch {
              continue;
            }
            if (msg.type === "started") {
              startedResolve?.();
              startedResolve = undefined;
              startedReject = undefined;
            } else if (msg.type === "exit") {
              const code =
                typeof msg.code === "number" && Number.isFinite(msg.code)
                  ? msg.code
                  : null;
              finishExit(code);
            }
          }
        });

        socket.on("close", () => {
          if (!exited && !detached) {
            finishExit(null);
          }
        });

        socket.on("error", () => {
          if (!exited && !detached) {
            finishExit(null);
          }
        });
      });

      server.unref?.();

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
          server.removeListener("error", reject);
          try {
            chmodSync(socketPath, 0o600);
          } catch {
            // Ignore on platforms that disallow chmod on sockets.
          }
          resolve();
        });
      });

      // Leading space keeps the internal launch line out of shell history (HIST_IGNORE_SPACE).
      const launchLine = ` ${quoteArg(execPath)} ${quoteArg(bootPath)}`;

      return {
        launchLine,

        waitForConnect(timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS): Promise<void> {
          if (client) return Promise.resolve();
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              connectResolve = undefined;
              connectReject = undefined;
              reject(
                new Error(
                  "Job bootstrap did not connect in time; inspect the Herdr pane"
                )
              );
            }, timeoutMs);
            timer.unref?.();
            connectResolve = () => {
              clearTimeout(timer);
              resolve();
            };
            connectReject = (error) => {
              clearTimeout(timer);
              reject(error);
            };
          });
        },

        start(payload: JobLaunchPayload): Promise<void> {
          if (!client || client.destroyed) {
            return Promise.reject(new Error("Job control socket is not connected"));
          }
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              startedResolve = undefined;
              startedReject = undefined;
              reject(new Error("Job bootstrap did not acknowledge command start"));
            }, 5_000);
            timer.unref?.();
            startedResolve = () => {
              clearTimeout(timer);
              resolve();
            };
            startedReject = (error) => {
              clearTimeout(timer);
              reject(error);
            };
            client!.write(
              `${JSON.stringify({
                command: payload.command,
                cwd: payload.cwd,
                printExitStatus: payload.printExitStatus,
                type: "run",
              })}\n`
            );
          });
        },

        onExit(handler) {
          exitHandler = handler;
          if (exited && !detached) {
            handler({ code: exitCode });
          }
        },

        stop(timeoutMs = DEFAULT_STOP_TIMEOUT_MS) {
          if (exited) {
            return Promise.resolve({ code: exitCode, confirmed: true });
          }
          if (!client || client.destroyed) {
            return Promise.resolve({ code: null, confirmed: false });
          }
          return new Promise((resolve) => {
            let settled = false;
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              resolve({ code: null, confirmed: false });
            }, timeoutMs);
            timer.unref?.();
            exitWaiters.push((code) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve({ code, confirmed: true });
            });
            try {
              client!.write(`${JSON.stringify({ type: "stop" })}\n`);
            } catch {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve({ code: null, confirmed: false });
              }
            }
          });
        },

        detach() {
          if (detached) return;
          detached = true;
          connectReject?.(new Error("Job control channel detached"));
          connectResolve = undefined;
          connectReject = undefined;
          startedReject?.(new Error("Job control channel detached"));
          startedResolve = undefined;
          startedReject = undefined;
          client?.destroy();
          client = undefined;
          server.close();
          cleanupFiles();
        },
      };
    },
  };
}
