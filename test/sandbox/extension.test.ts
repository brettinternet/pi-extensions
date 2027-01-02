import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";

import { registerHerdrJobs } from "../../extensions/herdr-jobs/index.ts";
import { ACCESS_SESSION_ENTRY } from "../../extensions/sandbox/access-roots.ts";
import { registerSandboxExtension } from "../../extensions/sandbox/index.ts";
import { getActiveSandboxWrapper } from "../../extensions/sandbox/runtime.ts";

interface FakeHarness {
  readonly pi: ExtensionAPI;
  readonly tools: Map<string, ToolDefinition>;
  readonly commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
  readonly handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<unknown>>>;
  readonly entries: Array<{ type: string; customType?: string; data?: unknown }>;
  readonly notifications: Array<{ msg: string; level?: string }>;
  makeCtx(options: {
    cwd: string;
    hasUI?: boolean;
    selectAnswer?: string | undefined;
  }): { ctx: ExtensionContext; prompts: Array<{ title: string; choices: string[] }> };
}

function createFakeHarness(): FakeHarness {
  const tools = new Map<string, ToolDefinition>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
  const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<unknown>>>();
  const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
  const notifications: Array<{ msg: string; level?: string }> = [];

  const pi = {
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, cmd: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      commands.set(name, cmd);
    },
    on(event: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<unknown>) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    registerMessageRenderer() {},
    events: { emit: () => {}, on: () => () => {} },
  } as unknown as ExtensionAPI;

  return {
    pi,
    tools,
    commands,
    handlers,
    entries,
    notifications,
    makeCtx({ cwd, hasUI = true, selectAnswer }) {
      const prompts: Array<{ title: string; choices: string[] }> = [];
      const ctx = {
        cwd,
        hasUI,
        sessionManager: {
          getSessionId: () => "sess-ext-test",
          getSessionFile: () => undefined,
          getEntries: () => entries,
        },
        ui: {
          select: async (title: string, choices: string[]) => {
            prompts.push({ title, choices });
            return selectAnswer;
          },
          notify: (msg: string, level?: string) => {
            notifications.push({ msg, level });
          },
        },
      } as unknown as ExtensionContext;
      return { ctx, prompts };
    },
  };
}

describe("extensions/sandbox Pi extension (Phase 3)", () => {
  test("stays passive by default when PI_SANDBOX_PROFILE is unset", async () => {
    const harness = createFakeHarness();
    const ext = registerSandboxExtension(harness.pi, { env: {} });
    try {
      expect(ext.runtime.getMode()).toBe("off");
      expect(getActiveSandboxWrapper()).toBeNull();
      const { ctx } = harness.makeCtx({ cwd: tmpdir() });
      for (const fn of harness.handlers.get("tool_call") ?? []) {
        const res = await fn(
          { toolName: "read", input: { path: join(homedir(), ".ssh/id_ed25519") } },
          ctx
        );
        expect(res).toBeUndefined();
      }
    } finally {
      await ext.dispose();
    }
  });

  test("enforces read/edit/write guard and shares session /access grants as live bash write roots in dev mode", async () => {
    // Place test dirs under $HOME (read-only parent in dev) to mirror ~/dev/me.
    const root = realpathSync(mkdtempSync(join(homedir(), ".pi-sandbox-ext-test-")));
    const workspace = join(root, "ws");
    const otherRepo = join(root, "other-repo");
    const otherSub = join(otherRepo, "src");
    const agentDir = join(root, "agent");
    const configured = join(root, "configured");
    const telemetryFile = join(root, "prompts.jsonl");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(otherRepo, ".git"), { recursive: true });
    mkdirSync(otherSub, { recursive: true });
    mkdirSync(configured, { recursive: true });
    // A permanent /access grant silences dcg-guard's path prompts; it must not open writes here.
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "access.json"), JSON.stringify({ version: 1, roots: [root] }));
    writeFileSync(join(workspace, ".env"), "WS_ENV=1\n");
    writeFileSync(join(workspace, ".env.local"), "WS_LOCAL=1\n");
    writeFileSync(join(workspace, ".env.production"), "PROD=secret\n");
    writeFileSync(join(otherRepo, ".env"), "OTHER=secret\n");
    writeFileSync(join(otherSub, "file.ts"), "export const x = 1;\n");

    const harness = createFakeHarness();
    const sessionEnv: Record<string, string | undefined> = {
      ...process.env,
      PI_SANDBOX_PROFILE: "dev",
      PI_CODING_AGENT_DIR: agentDir,
      DEEPSEEK_API_KEY: "must-be-scrubbed",
    };
    const ext = registerSandboxExtension(harness.pi, {
      env: sessionEnv,
      telemetryFile,
      userConfig: {
        version: 1,
        allowRead: [root, "~/.dotfiles", "~/.local/share/mise", "~/.bun"],
        envDenyGlobs: [join(root, "*", ".env*")],
        workspaceEnvAllow: [".env", ".env.local"],
        profiles: { dev: { allowWrite: [configured] } },
      },
    });

    try {
      expect(ext.runtime.getMode()).toBe("dev");
      expect(getActiveSandboxWrapper()).not.toBeNull();

      const toolCall = harness.handlers.get("tool_call")![0]!;
      const toolResult = harness.handlers.get("tool_result")![0]!;
      const sessionStart = harness.handlers.get("session_start")![0]!;
      const bashTool = harness.tools.get("bash")!;

      const { ctx: sessionCtx, prompts } = harness.makeCtx({
        cwd: workspace,
        selectAnswer: "Allow for this session",
      });
      await sessionStart({}, sessionCtx);

      // 1. read guard: blocks sensitive files and non-carved-out .env*, allows active .env and non-sensitive outside read.
      const readSsh = (await toolCall(
        { toolName: "read", input: { path: join(homedir(), ".ssh/id_ed25519") } },
        sessionCtx
      )) as { block?: boolean } | undefined;
      expect(readSsh?.block).toBe(true);

      const readOtherEnv = (await toolCall(
        { toolName: "read", input: { path: join(otherRepo, ".env") } },
        sessionCtx
      )) as { block?: boolean } | undefined;
      expect(readOtherEnv?.block).toBe(true);

      const readProdEnv = (await toolCall(
        { toolName: "read", input: { path: join(workspace, ".env.production") } },
        sessionCtx
      )) as { block?: boolean } | undefined;
      expect(readProdEnv?.block).toBe(true);

      expect(
        await toolCall({ toolName: "read", input: { path: join(workspace, ".env.local") } }, sessionCtx)
      ).toBeUndefined();
      expect(
        await toolCall({ toolName: "read", input: { path: join(otherSub, "file.ts") } }, sessionCtx)
      ).toBeUndefined();

      // 2. bash in dev mode: scrubs DEEPSEEK_API_KEY and blocks writes to otherRepo BEFORE grant.
      const beforeGrant = await bashTool.execute(
        "tc-bash-1",
        {
          command: `node -e "console.log('DS=' + (process.env.DEEPSEEK_API_KEY || 'UNSET'))" && (touch "${join(otherSub, "blocked.txt")}" 2>&1 || echo WRITE_DENIED)`,
        },
        undefined,
        undefined,
        sessionCtx as never
      );
      const beforeText = beforeGrant.content
        .map((c) => ("text" in c ? c.text : ""))
        .join("\n");
      expect(beforeText).toContain("DS=UNSET");
      expect(beforeText).toContain("WRITE_DENIED");
      expect(existsSync(join(otherSub, "blocked.txt"))).toBe(false);

      // 3. tool_result appends /access hint when sandboxed bash fails with EPERM.
      const hinted = (await toolResult(
        {
          toolName: "bash",
          isError: true,
          content: [{ type: "text", text: "touch: /outside/x: Operation not permitted" }],
        },
        sessionCtx
      )) as { content?: Array<{ type: string; text?: string }> } | undefined;
      expect(hinted?.content?.[1]?.text).toContain("/access allow");

      // Configured profile write roots need no prompt.
      expect(
        await toolCall({ toolName: "write", input: { path: join(configured, "new.ts") } }, sessionCtx)
      ).toBeUndefined();
      expect(prompts.length).toBe(0);

      // 4. write outside workspace prompts snapped to Git repo root; "Allow for this session" persists entry.
      const writeOutside = await toolCall(
        { toolName: "write", input: { path: join(otherSub, "new.ts") } },
        sessionCtx
      );
      expect(writeOutside).toBeUndefined();
      expect(prompts.length).toBe(1);
      expect(prompts[0]!.title).toContain(otherRepo);
      expect(prompts[0]!.choices).not.toContain("Allow permanently");
      expect(
        harness.entries.some(
          (e) =>
            e.customType === ACCESS_SESSION_ENTRY &&
            Array.isArray((e.data as { roots?: string[] })?.roots) &&
            (e.data as { roots: string[] }).roots.includes(otherRepo)
        )
      ).toBe(true);
      expect(readFileSync(telemetryFile, "utf8")).toContain('"source":"sandbox:write-access"');

      // 5. Sensitive writes prompt and can be denied.
      const { ctx: denyCtx } = harness.makeCtx({
        cwd: workspace,
        selectAnswer: "Deny",
      });
      const writeSens = (await toolCall(
        { toolName: "write", input: { path: join(homedir(), ".ssh/config") } },
        denyCtx
      )) as { block?: boolean } | undefined;
      expect(writeSens?.block).toBe(true);

      // 6. After session grant, the VERY NEXT bash command can write inside otherRepo!
      const afterGrant = await bashTool.execute(
        "tc-bash-2",
        { command: `echo granted > "${join(otherSub, "allowed.txt")}" && echo WRITE_OK` },
        undefined,
        undefined,
        sessionCtx as never
      );
      const afterText = afterGrant.content
        .map((c) => ("text" in c ? c.text : ""))
        .join("\n");
      expect(afterText).toContain("WRITE_OK");
      expect(readFileSync(join(otherSub, "allowed.txt"), "utf8").trim()).toBe("granted");

      // 7. /sandbox command reports status and keeps env.PI_SANDBOX_PROFILE in sync on toggle.
      const sandboxCmd = harness.commands.get("sandbox")!;
      await sandboxCmd.handler("status", sessionCtx);
      expect(harness.notifications.at(-1)?.msg).toContain("Sandbox mode: dev");
      expect(harness.notifications.at(-1)?.msg).toContain(otherRepo);

      await sandboxCmd.handler("ops", sessionCtx);
      expect(ext.runtime.getMode()).toBe("ops");
      expect(sessionEnv.PI_SANDBOX_PROFILE).toBe("ops");

      await sandboxCmd.handler("off", sessionCtx);
      expect(ext.runtime.getMode()).toBe("off");
      expect(sessionEnv.PI_SANDBOX_PROFILE).toBeUndefined();
      expect(getActiveSandboxWrapper()).toBeNull();
    } finally {
      await ext.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("refuses to disable worker whole-process mode via /sandbox off", async () => {
    const harness = createFakeHarness();
    const ext = registerSandboxExtension(harness.pi, {
      env: { PI_SANDBOX_PROFILE: "worker" },
    });
    try {
      expect(ext.runtime.getMode()).toBe("worker-external");
      expect(getActiveSandboxWrapper()).toBeNull();
      const { ctx } = harness.makeCtx({ cwd: tmpdir() });
      await harness.commands.get("sandbox")!.handler("off", ctx);
      expect(ext.runtime.getMode()).toBe("worker-external");
      expect(harness.notifications.at(-1)?.level).toBe("error");
    } finally {
      await ext.dispose();
    }
  });

  test("herdr_job action=start wraps commands through the active dev sandbox", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-herdr-sandbox-")));
    const harness = createFakeHarness();
    const ext = registerSandboxExtension(harness.pi, {
      env: { ...process.env, PI_SANDBOX_PROFILE: "dev", DEEPSEEK_API_KEY: "scrub-me" },
      userConfig: { version: 1, allowRead: [root] },
    });

    const launchedCommands: string[] = [];
    const fakeTransport = {
      runtime: "herdr-core" as const,
      isAvailable: () => true,
      startTerminal: async (opts: { command: string; cwd: string }) => {
        launchedCommands.push(opts.command);
        return { pane_id: "t42", tab_id: "tb1", workspace_id: "ws1" };
      },
      createTab: async () => ({ pane_id: "t42" }),
      splitPane: async () => ({ pane_id: "t42" }),
      renamePane: async () => {},
      sendInput: async () => {},
      readPane: async () => ({ text: "" }),
      closePane: async () => {},
      subscribe: async () => ({ close: () => {} }),
    };

    const jobs = registerHerdrJobs(harness.pi, {
      env: { HC_TERMINAL_ID: "t1", DEEPSEEK_API_KEY: "scrub-me" },
      transport: fakeTransport as never,
    });

    try {
      const { ctx } = harness.makeCtx({ cwd: root });
      for (const fn of harness.handlers.get("session_start") ?? []) {
        await fn({}, ctx);
      }
      const herdrJobTool = harness.tools.get("herdr_job")!;
      await herdrJobTool.execute(
        "tc-hj-1",
        { action: "start", command: "echo hello-job", label: "hello" },
        undefined,
        undefined,
        ctx as never
      );

      expect(launchedCommands.length).toBe(1);
      // Command was wrapped by SRT and unsets scrubbed env keys inside the Herdr pane.
      expect(launchedCommands[0]!).not.toBe("echo hello-job");
      expect(launchedCommands[0]!).toContain("unset");
      expect(launchedCommands[0]!).toContain("DEEPSEEK_API_KEY");
      expect(launchedCommands[0]!).toContain("echo hello-job");
    } finally {
      jobs.cleanup();
      await ext.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
