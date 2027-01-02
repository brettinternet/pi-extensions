import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scrubSandboxEnv } from "../../extensions/sandbox/env.ts";
import { appendGitConfigEnv, gitWriteRulesForLayout } from "../../extensions/sandbox/git.ts";
import { encodePiSessionDirName, prepareIsolatedPiState } from "../../extensions/sandbox/pi-state.ts";
import { buildSandboxRuntimeConfig, shellQuote } from "../../extensions/sandbox/settings.ts";

describe("sandbox env scrubbing", () => {
  test("scrubs provider keys, tokens, and worker sockets while keeping OSC7577_TOKEN", () => {
    const res = scrubSandboxEnv(
      {
        PATH: "/usr/bin",
        HOME: "/Users/test",
        ANTHROPIC_API_KEY: "sk-ant-real",
        OPENROUTER_API_KEY: "sk-or-real",
        DEEPSEEK_API_KEY: "sk-ds-real",
        PUSHOVER_TOKEN: "po-secret",
        AWS_SECRET_ACCESS_KEY: "aws-secret",
        CUSTOM_API_KEY: "custom-secret",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
        HERDR_SOCKET_PATH: "/tmp/herdr.sock",
        OSC7577_TOKEN: "osc_token_12345678901234567890",
        MY_ALLOWED_TOKEN: "explicitly-allowed",
      },
      {
        profile: "worker",
        maskedEnvVarNames: ["ANTHROPIC_API_KEY", "OPENROUTER_API_KEY"],
        allowEnvVars: ["MY_ALLOWED_TOKEN"],
      }
    );

    expect(res.env.PATH).toBe("/usr/bin");
    expect(res.env.OSC7577_TOKEN).toBe("osc_token_12345678901234567890");
    expect(res.env.MY_ALLOWED_TOKEN).toBe("explicitly-allowed");
    // Masked vars must be removed from child env so SRT injects sentinels instead.
    expect(res.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(res.env.OPENROUTER_API_KEY).toBeUndefined();
    expect(res.env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(res.env.PUSHOVER_TOKEN).toBeUndefined();
    expect(res.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(res.env.CUSTOM_API_KEY).toBeUndefined();
    expect(res.env.SSH_AUTH_SOCK).toBeUndefined();
    expect(res.env.HERDR_SOCKET_PATH).toBeUndefined();
  });

  test("preserves socket vars in dev and inherits env in ops", () => {
    const devRes = scrubSandboxEnv(
      { SSH_AUTH_SOCK: "/tmp/ssh.sock", DEEPSEEK_API_KEY: "sk-ds" },
      { profile: "dev" }
    );
    expect(devRes.env.SSH_AUTH_SOCK).toBe("/tmp/ssh.sock");
    expect(devRes.env.DEEPSEEK_API_KEY).toBeUndefined();

    const opsRes = scrubSandboxEnv(
      { SSH_AUTH_SOCK: "/tmp/ssh.sock", DEEPSEEK_API_KEY: "sk-ds" },
      { profile: "ops", inheritEnv: true }
    );
    expect(opsRes.env.SSH_AUTH_SOCK).toBe("/tmp/ssh.sock");
    expect(opsRes.env.DEEPSEEK_API_KEY).toBe("sk-ds");
  });
});

describe("git worktree sandbox rules", () => {
  const linkedLayout = {
    root: "/Users/test/dev/me/repo/.worktrees/bl-13",
    commonDir: "/Users/test/dev/me/repo/.git",
    gitDir: "/Users/test/dev/me/repo/.git/worktrees/bl-13",
    isWorktree: true,
    branch: "feat/bl-13",
  };

  test("allows only exact branch ref + .lock on darwin and denies hooks/config/packed-refs", () => {
    const rules = gitWriteRulesForLayout(linkedLayout, "worker", "darwin");
    expect(rules.allowWrite).toContain("/Users/test/dev/me/repo/.git/objects");
    expect(rules.allowWrite).toContain("/Users/test/dev/me/repo/.git/worktrees/bl-13");
    expect(rules.allowWrite).toContain("/Users/test/dev/me/repo/.git/refs/heads/feat/bl-13");
    expect(rules.allowWrite).toContain("/Users/test/dev/me/repo/.git/refs/heads/feat/bl-13.lock");
    expect(rules.allowWrite).toContain("/Users/test/dev/me/repo/.git/refs/agent-snapshots");
    expect(rules.allowWrite).not.toContain("/Users/test/dev/me/repo/.git/refs/heads");
    expect(rules.denyWrite).toContain("/Users/test/dev/me/repo/.git/hooks");
    expect(rules.denyWrite).toContain("/Users/test/dev/me/repo/.git/config");
    expect(rules.denyWrite).toContain("/Users/test/dev/me/repo/.git/packed-refs");
  });

  test("applies linux bwrap refs/heads caveat while keeping hooks/config/packed-refs denied", () => {
    const rules = gitWriteRulesForLayout(linkedLayout, "worker", "linux");
    expect(rules.allowWrite).toContain("/Users/test/dev/me/repo/.git/refs/heads");
    expect(rules.denyWrite).toContain("/Users/test/dev/me/repo/.git/packed-refs");
  });

  test("lets a dev worktree write shared git state and backlog items but not the primary's sources", () => {
    const rules = gitWriteRulesForLayout(linkedLayout, "dev", "darwin");
    expect(rules.allowWrite).toContain("/Users/test/dev/me/repo/.git");
    expect(rules.allowWrite).toContain("/Users/test/dev/me/repo/backlog");
    expect(rules.allowWrite).not.toContain("/Users/test/dev/me/repo");
    expect(rules.denyWrite).toContain("/Users/test/dev/me/repo/.git/hooks");
    expect(rules.denyWrite).toContain("/Users/test/dev/me/repo/.git/config");
  });

  test("appends GIT_CONFIG_* entries without overwriting prior entries", () => {
    const env1 = appendGitConfigEnv(
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Bot" },
      "gc.auto",
      "0"
    );
    expect(env1.GIT_CONFIG_COUNT).toBe("2");
    expect(env1.GIT_CONFIG_KEY_0).toBe("user.name");
    expect(env1.GIT_CONFIG_KEY_1).toBe("gc.auto");
    expect(env1.GIT_CONFIG_VALUE_1).toBe("0");
  });
});

describe("isolated Pi state", () => {
  test("never copies or links secret files and keeps sessionDir durable after cleanup", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-state-test-")));
    try {
      const fakeAgent = join(root, "real-agent");
      const fakeDotfiles = join(root, "dotfiles");
      const fakeWorkspace = join(root, "workspace");
      mkdirSync(fakeAgent, { recursive: true });
      mkdirSync(fakeDotfiles, { recursive: true });
      mkdirSync(fakeWorkspace, { recursive: true });

      writeFileSync(join(fakeAgent, "settings.json"), '{"theme":"terminal"}');
      writeFileSync(join(fakeAgent, "auth.json"), '{"secret":"must-not-copy"}');
      writeFileSync(join(fakeAgent, "access.json"), '{"grants":[]}');
      writeFileSync(join(fakeAgent, "mcp-auth.json"), '{"token":"secret"}');
      writeFileSync(join(fakeAgent, "mcp.json"), '{"mcpServers":{}}');
      writeFileSync(join(fakeDotfiles, "models.json"), '{"providers":{}}');
      // Symlink models.json through realAgent -> dotfiles, matching real layout
      const modelsLink = join(fakeAgent, "models.json");
      const { symlinkSync } = require("node:fs");
      symlinkSync(join(fakeDotfiles, "models.json"), modelsLink);

      const isolated = prepareIsolatedPiState(fakeWorkspace, {
        realAgentDir: fakeAgent,
        tempBase: root,
      });

      expect(existsSync(join(isolated.agentDir, "settings.json"))).toBe(true);
      expect(existsSync(join(isolated.agentDir, "models.json"))).toBe(true);
      expect(readlinkSync(join(isolated.agentDir, "models.json"))).toBe(
        join(fakeDotfiles, "models.json")
      );
      expect(existsSync(join(isolated.agentDir, "auth.json"))).toBe(false);
      expect(existsSync(join(isolated.agentDir, "access.json"))).toBe(false);
      expect(existsSync(join(isolated.agentDir, "mcp-auth.json"))).toBe(false);
      expect(existsSync(join(isolated.agentDir, "mcp.json"))).toBe(false);
      expect(isolated.sessionDir).toBe(
        join(fakeAgent, "sessions", encodePiSessionDirName(fakeWorkspace))
      );

      writeFileSync(join(isolated.sessionDir, "test.jsonl"), '{"type":"session"}\n');
      isolated.cleanup();

      expect(existsSync(isolated.agentDir)).toBe(false);
      expect(existsSync(join(isolated.sessionDir, "test.jsonl"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("buildSandboxRuntimeConfig", () => {
  test("builds worker config with .env carve-outs, tlsTerminate masking, broker=0, and gc.auto=0", () => {
    const built = buildSandboxRuntimeConfig({
      profile: "worker",
      workspace: "/Users/test/dev/me/app",
      home: "/Users/test",
      platform: "darwin",
      gitLayout: null,
      userConfig: {
        version: 1,
        envDenyGlobs: ["~/dev/me/*/.env*"],
        workspaceEnvAllow: [".env", ".env.local"],
      },
      env: {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ant-real",
        DEEPSEEK_API_KEY: "sk-ds-real",
      },
    });

    expect(built.srtConfig.filesystem.denyRead).toContain("/Users/test");
    expect(built.srtConfig.filesystem.denyRead).toContain("/Users/test/dev/me/*/.env*");
    expect(built.srtConfig.filesystem.allowRead).toContain("/Users/test/dev/me/app/.env");
    expect(built.srtConfig.filesystem.allowRead).toContain("/Users/test/dev/me/app/.env.local");
    expect(built.srtConfig.filesystem.allowRead).toContain("/Users/test/.config/dcg");
    expect(built.srtConfig.credentials?.envVars).toEqual([
      { name: "ANTHROPIC_API_KEY", mode: "mask", injectHosts: ["api.anthropic.com"] },
    ]);
    expect(built.srtConfig.network.tlsTerminate?.excludeDomains).toContain("registry.npmjs.org");
    expect(built.env.AGENT_BROKER_ENABLED).toBe("0");
    expect(built.env.GIT_CONFIG_KEY_0).toBe("gc.auto");
    expect(built.env.GIT_CONFIG_VALUE_0).toBe("0");
    expect(built.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(built.env.DEEPSEEK_API_KEY).toBeUndefined();
  });

  test("builds dev config with targeted secret denyRead (no $HOME deny-default), TrustEvaluationAgent, and macOS SSL_CERT_FILE", () => {
    const built = buildSandboxRuntimeConfig({
      profile: "dev",
      workspace: "/Users/test/dev/me/app",
      home: "/Users/test",
      platform: "darwin",
      gitLayout: null,
      userConfig: {
        version: 1,
        denyRead: ["~/.ssh", "~/.pi/agent/auth.json"],
        envDenyGlobs: ["~/dev/*/*/.env*"],
      },
      env: { PATH: "/usr/bin" },
    });

    expect(built.srtConfig.filesystem.denyRead).not.toContain("/Users/test");
    expect(built.srtConfig.filesystem.denyRead).toContain("/Users/test/.ssh");
    expect(built.srtConfig.filesystem.denyRead).toContain("/Users/test/dev/me/app/.env*");
    expect(built.srtConfig.filesystem.allowRead).toContain("/Users/test/dev/me/app/.env");
    expect((built.srtConfig.network as unknown as Record<string, unknown>).allowedDomains).toBeUndefined();
    expect(built.srtConfig.network.allowMachLookup).toContain("com.apple.TrustEvaluationAgent");
    expect(built.srtConfig.network.allowMachLookup).not.toContain("com.apple.trustd.agent");
    expect(built.env.SSL_CERT_FILE).toBe("/etc/ssl/cert.pem");
    expect(built.env.AGENT_BROKER_ENABLED).toBeUndefined();
  });

  test("shellQuote escapes spaces and single quotes safely", () => {
    expect(shellQuote(["pi", "--print", "it's a test"])).toBe("pi --print 'it'\\''s a test'");
  });
});
