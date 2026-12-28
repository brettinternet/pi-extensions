import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { formatProbeReport, runSandboxProbeSuite } from "../../extensions/sandbox/probe.ts";

function resolveTestConfigPath(): string | undefined {
  const candidates = [
    process.env.PI_SANDBOX_CONFIG,
    join(homedir(), ".config", "pi-sandbox", "config.json"),
    join(homedir(), ".dotfiles", "ai", "pi", "sandbox.json"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return undefined;
}

describe("sandbox containment probe (5.1 + 5.3 + Req 1–10)", () => {
  test(
    "worker profile denies every credential/escape row and preserves workspace, git, mise, dcg, and isolated Pi usability",
    async () => {
      const report = await runSandboxProbeSuite({
        profile: "worker",
        configPath: resolveTestConfigPath(),
        includeNetwork: process.env.PI_SANDBOX_PROBE_NO_NETWORK !== "1",
      });
      if (!report.passed) {
        console.error(formatProbeReport(report));
      }
      expect(report.passed).toBe(true);
    },
    60_000
  );

  test(
    "dev profile denies $HOME/keys/auth.json/launchctl while preserving direct HTTPS, dcg, and local dev sockets",
    async () => {
      const report = await runSandboxProbeSuite({
        profile: "dev",
        configPath: resolveTestConfigPath(),
        includeNetwork: process.env.PI_SANDBOX_PROBE_NO_NETWORK !== "1",
      });
      if (!report.passed) {
        console.error(formatProbeReport(report));
      }
      expect(report.passed).toBe(true);
    },
    60_000
  );
});
