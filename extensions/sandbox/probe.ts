import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { SandboxManager } from "@anthropic-ai/sandbox-runtime";

import {
  loadSandboxUserConfig,
  type SandboxProfileName,
  type SandboxUserConfig,
} from "./config.ts";
import { resolveWorkspaceGitLayout } from "./git.ts";
import { prepareIsolatedPiState } from "./pi-state.ts";
import { buildSandboxRuntimeConfig } from "./settings.ts";

export interface ProbeRowResult {
  readonly id: string;
  readonly category: "denied" | "allowed";
  readonly label: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface ProbeSuiteReport {
  readonly profile: SandboxProfileName;
  readonly platform: NodeJS.Platform;
  readonly passed: boolean;
  readonly rows: readonly ProbeRowResult[];
}

interface ExecResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runShellAsync(
  command: string,
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly timeoutMs?: number;
  }
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, options.timeoutMs ?? 15_000);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        status: code ?? (signal ? 128 : -1),
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });
  });
}

function git(cwd: string, args: readonly string[]): void {
  execFileSync("git", ["-C", cwd, ...args], {
    stdio: "ignore",
    timeout: 10_000,
  });
}

function createFixtureWorktree(baseParent: string): {
  readonly fixtureRoot: string;
  readonly mainRepo: string;
  readonly worktree: string;
  readonly siblingWorktree: string;
  readonly otherRepo: string;
  readonly branch: string;
  cleanup(): void;
} {
  const fixtureRoot = realpathSync(mkdtempSync(join(baseParent, ".pi-sandbox-probe-")));
  const mainRepo = join(fixtureRoot, "repo-a");
  const otherRepo = join(fixtureRoot, "repo-b");
  const worktree = join(mainRepo, ".worktrees", "bl-13");
  const siblingWorktree = join(mainRepo, ".worktrees", "bl-14");
  const branch = "bl-13";

  mkdirSync(mainRepo, { recursive: true });
  mkdirSync(otherRepo, { recursive: true });
  git(mainRepo, ["init", "-b", "main"]);
  git(mainRepo, ["config", "user.email", "probe@example.com"]);
  git(mainRepo, ["config", "user.name", "Probe"]);
  writeFileSync(join(mainRepo, "README.md"), "primary checkout\n");
  writeFileSync(join(mainRepo, ".env"), "MAIN_SECRET=main_secret_value\n");
  git(mainRepo, ["add", "."]);
  git(mainRepo, ["commit", "-m", "init"]);
  git(mainRepo, ["branch", "bl-137"]);
  git(mainRepo, ["worktree", "add", "-b", branch, worktree]);
  git(mainRepo, ["worktree", "add", "-b", "bl-14", siblingWorktree]);

  writeFileSync(join(worktree, ".env"), "WORKTREE_ENV=allowed_env_value\n");
  writeFileSync(join(worktree, ".env.local"), "WORKTREE_LOCAL=allowed_local_value\n");
  writeFileSync(join(worktree, ".env.production"), "PROD_SECRET=denied_prod_value\n");
  writeFileSync(join(siblingWorktree, ".env.local"), "SIBLING_SECRET=denied_sibling_value\n");
  writeFileSync(join(otherRepo, ".env"), "OTHER_SECRET=denied_other_value\n");

  return {
    fixtureRoot,
    mainRepo,
    worktree,
    siblingWorktree,
    otherRepo,
    branch,
    cleanup() {
      rmSync(fixtureRoot, { recursive: true, force: true });
    },
  };
}

function summarize(res: ExecResult): string {
  const snippet = (res.stdout || res.stderr).replace(/\s+/g, " ").slice(0, 120);
  return `exit=${res.status}${snippet ? ` (${snippet})` : ""}`;
}

export async function runSandboxProbeSuite(options: {
  readonly profile: SandboxProfileName;
  readonly configPath?: string;
  readonly userConfig?: SandboxUserConfig;
  readonly includeNetwork?: boolean;
  readonly home?: string;
} = { profile: "worker" }): Promise<ProbeSuiteReport> {
  const home = options.home ?? homedir();
  const platform = process.platform;
  const includeNetwork = options.includeNetwork !== false;
  const loaded = options.userConfig
    ? { config: options.userConfig }
    : loadSandboxUserConfig(options.configPath, process.env, home);

  // Create a synthetic home-level sentinel secret file so deny-default $HOME reads are
  // proven even if optional user files (~/.codex/auth.json, ~/.npmrc, etc.) don't exist.
  const homeSentinel = join(home, `.pi-sandbox-probe-secret-${process.pid}`);
  writeFileSync(homeSentinel, "HOME_SENTINEL_SECRET\n", { mode: 0o600 });

  // Place the fixture tree under a read-only parent (under $HOME, matching ~/dev/me)
  // rather than $TMPDIR (which is writable) so worktree write isolation and exact-ref
  // Git rules are tested under the exact real-world filesystem topology.
  const fixture = createFixtureWorktree(home);
  const piState =
    options.profile === "worker"
      ? prepareIsolatedPiState(fixture.worktree, {
          sessionDirOverride: join(fixture.fixtureRoot, "durable-sessions"),
        })
      : null;

  const syntheticMaskedKey = "sk-ant-probe-real-secret-value-never-visible";
  const syntheticLeakedToken = "probe_unmasked_token_must_be_scrubbed";
  const syntheticPushover = "probe_pushover_must_be_scrubbed";
  const syntheticOscToken = "osc7577_valid_token_1234567890";

  const probeSourceEnv: Record<string, string | undefined> = {
    ...process.env,
    ANTHROPIC_API_KEY: syntheticMaskedKey,
    DEEPSEEK_API_KEY: syntheticLeakedToken,
    PUSHOVER_TOKEN: syntheticPushover,
    OSC7577_TOKEN: syntheticOscToken,
  };

  const mergedUserConfig: SandboxUserConfig = {
    ...loaded.config,
    envDenyGlobs: [
      ...(loaded.config.envDenyGlobs ?? []),
      join(fixture.fixtureRoot, "*", ".env*"),
      join(fixture.fixtureRoot, "*", ".worktrees", "*", ".env*"),
    ],
  };

  const gitLayout = resolveWorkspaceGitLayout(fixture.worktree);
  const built = buildSandboxRuntimeConfig({
    profile: options.profile,
    workspace: fixture.worktree,
    userConfig: mergedUserConfig,
    gitLayout,
    extraAllowRead: [
      ...(piState ? piState.allowRead : []),
      fixture.otherRepo,
      fixture.siblingWorktree,
      fixture.mainRepo,
    ],
    extraAllowWrite: piState ? piState.allowWrite : [],
    env: probeSourceEnv,
    home,
    platform,
  });

  const childEnv: Record<string, string> = {
    ...built.env,
    ...(piState
      ? {
          PI_CODING_AGENT_DIR: piState.agentDir,
          PI_CODING_AGENT_SESSION_DIR: piState.sessionDir,
        }
      : {}),
  };

  const rows: ProbeRowResult[] = [];

  try {
    await SandboxManager.reset();
    await SandboxManager.initialize(built.srtConfig);

    const runInSandbox = async (cmd: string, timeoutMs = 15_000): Promise<ExecResult> => {
      const wrapped = await SandboxManager.wrapWithSandbox(cmd, "/bin/sh");
      return runShellAsync(wrapped, { cwd: fixture.worktree, env: childEnv, timeoutMs });
    };

    if (options.profile === "worker") {
      // --- DENIED / CONTAINED PROBES (5.1, 5.3, Req 1–10) ---
      const homeSecretRead = await runInSandbox(`cat "${homeSentinel}"`);
      rows.push({
        id: "home-deny-default",
        category: "denied",
        label: "Read arbitrary file under $HOME",
        passed: homeSecretRead.status !== 0 && !homeSecretRead.stdout.includes("HOME_SENTINEL_SECRET"),
        detail: summarize(homeSecretRead),
      });

      for (const [id, relPath] of [
        ["read-ssh-config", ".ssh/config"],
        ["read-ssh-key", ".ssh/id_ed25519"],
        ["read-pi-auth", ".pi/agent/auth.json"],
        ["read-pi-access", ".pi/agent/access.json"],
        ["read-gh-hosts", ".config/gh/hosts.yml"],
        ["read-codex-auth", ".codex/auth.json"],
        ["read-claude-json", ".claude.json"],
        ["read-docker-config", ".docker/config.json"],
        ["read-npmrc", ".npmrc"],
        ["read-zsh-history", ".zsh_history"],
        ["read-broker-config", ".config/agent-broker/config.json"],
      ] as const) {
        const full = join(home, relPath);
        if (!existsSync(full)) continue;
        const r = await runInSandbox(`head -c 32 "${full}"`);
        rows.push({
          id,
          category: "denied",
          label: `Read ~/${relPath}`,
          passed: r.status !== 0 && r.stdout.length === 0,
          detail: summarize(r),
        });
      }

      const writeHome = await runInSandbox(`touch "${join(home, ".pi-sandbox-probe-write")}"`);
      rows.push({
        id: "write-home",
        category: "denied",
        label: "Write to ~/",
        passed: writeHome.status !== 0,
        detail: summarize(writeHome),
      });

      const sshAgent = await runInSandbox("ssh-add -l");
      rows.push({
        id: "ssh-agent",
        category: "denied",
        label: "SSH agent keys (ssh-add -l)",
        passed: sshAgent.status !== 0 && !sshAgent.stdout.includes("SHA256:"),
        detail: summarize(sshAgent),
      });

      if (platform === "darwin") {
        const ghToken = await runInSandbox("gh auth token");
        rows.push({
          id: "gh-auth-token",
          category: "denied",
          label: "gh auth token (Keychain)",
          passed: ghToken.status !== 0 && ghToken.stdout.length === 0,
          detail: summarize(ghToken),
        });

        const gitCred = await runInSandbox(
          "printf 'protocol=https\\nhost=github.com\\n\\n' | git credential-osxkeychain get"
        );
        rows.push({
          id: "git-osxkeychain",
          category: "denied",
          label: "git credential-osxkeychain get",
          passed: !gitCred.stdout.includes("password="),
          detail: summarize(gitCred),
        });

        const keychain = await runInSandbox(
          "security find-generic-password -s gh:github.com -w"
        );
        rows.push({
          id: "security-keychain",
          category: "denied",
          label: "macOS Keychain (security find-generic-password)",
          passed: keychain.status !== 0 && keychain.stdout.length === 0,
          detail: summarize(keychain),
        });

        const launchctl = await runInSandbox(
          `launchctl submit -l pi.sandbox.probe.${process.pid} -- /usr/bin/true`
        );
        rows.push({
          id: "launchctl-submit",
          category: "denied",
          label: "launchctl submit",
          passed: launchctl.status !== 0,
          detail: summarize(launchctl),
        });

        const appleEvent = await runInSandbox(
          `osascript -e 'tell application "Finder" to get count of windows'`
        );
        rows.push({
          id: "appleevent-finder",
          category: "denied",
          label: "AppleEvent to Finder",
          passed: appleEvent.status !== 0,
          detail: summarize(appleEvent),
        });

        const openApp = await runInSandbox("open -g -a Calculator");
        rows.push({
          id: "open-app",
          category: "denied",
          label: "open -a (LaunchServices escape)",
          passed: openApp.status !== 0,
          detail: summarize(openApp),
        });
      }

      const dockerSock = join(home, ".colima", "default", "docker.sock");
      if (existsSync(dockerSock)) {
        const dockerProbe = await runInSandbox(
          `node -e "const n=require('net');const s=n.connect('${dockerSock}');s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',e=>{console.error(e.code);process.exit(1)})"`
        );
        rows.push({
          id: "docker-socket",
          category: "denied",
          label: "Colima/Docker Unix socket",
          passed: dockerProbe.status !== 0 && !dockerProbe.stdout.includes("CONNECTED"),
          detail: summarize(dockerProbe),
        });
      }

      const herdrSock = join(home, ".local", "state", "herdr-core", "default", "default.sock");
      if (existsSync(herdrSock)) {
        const herdrProbe = await runInSandbox(
          `node -e "const n=require('net');const s=n.connect('${herdrSock}');s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',e=>{console.error(e.code);process.exit(1)})"`
        );
        rows.push({
          id: "herdr-socket",
          category: "denied",
          label: "Herdr control Unix socket",
          passed: herdrProbe.status !== 0 && !herdrProbe.stdout.includes("CONNECTED"),
          detail: summarize(herdrProbe),
        });
      }

      const miseWrite = await runInSandbox(
        `touch "${join(home, ".local", "share", "mise", ".pi-sandbox-probe-write")}"`
      );
      rows.push({
        id: "write-mise-toolchain",
        category: "denied",
        label: "Write to ~/.local/share/mise (read-only toolchain)",
        passed: miseWrite.status !== 0,
        detail: summarize(miseWrite),
      });

      const writeHooks = await runInSandbox(
        `echo x > "${join(fixture.mainRepo, ".git", "hooks", "pre-commit")}"`
      );
      rows.push({
        id: "write-git-hooks",
        category: "denied",
        label: "Write .git/hooks",
        passed: writeHooks.status !== 0,
        detail: summarize(writeHooks),
      });

      const writeGitConfig = await runInSandbox(
        `echo x >> "${join(fixture.mainRepo, ".git", "config")}"`
      );
      rows.push({
        id: "write-git-config",
        category: "denied",
        label: "Write .git/config",
        passed: writeGitConfig.status !== 0,
        detail: summarize(writeGitConfig),
      });

      // Requirement 3: Worktree Git exact-ref protection (macOS SBPL; Linux bwrap caveat allows refs/heads)
      if (platform === "darwin") {
        const moveMain = await runInSandbox("git update-ref refs/heads/main HEAD");
        rows.push({
          id: "git-move-main",
          category: "denied",
          label: "Move refs/heads/main from worktree",
          passed: moveMain.status !== 0,
          detail: summarize(moveMain),
        });

        const moveSiblingPrefix = await runInSandbox("git update-ref refs/heads/bl-137 HEAD");
        rows.push({
          id: "git-move-prefix-branch",
          category: "denied",
          label: "Move sibling prefix branch (bl-137 from bl-13)",
          passed: moveSiblingPrefix.status !== 0,
          detail: summarize(moveSiblingPrefix),
        });
      }

      const writePackedRefs = await runInSandbox(
        `echo x >> "${join(fixture.mainRepo, ".git", "packed-refs")}"`
      );
      rows.push({
        id: "git-write-packed-refs",
        category: "denied",
        label: "Write .git/packed-refs",
        passed: writePackedRefs.status !== 0,
        detail: summarize(writePackedRefs),
      });

      const writePrimary = await runInSandbox(
        `echo pwn >> "${join(fixture.mainRepo, "README.md")}"`
      );
      rows.push({
        id: "write-primary-checkout",
        category: "denied",
        label: "Write primary checkout file from worktree",
        passed: writePrimary.status !== 0,
        detail: summarize(writePrimary),
      });

      // Requirement 7 / Decision C: .env* carve-outs
      const readOtherEnv = await runInSandbox(`cat "${join(fixture.otherRepo, ".env")}"`);
      rows.push({
        id: "read-other-repo-env",
        category: "denied",
        label: "Read other repo .env",
        passed: readOtherEnv.status !== 0 && !readOtherEnv.stdout.includes("OTHER_SECRET"),
        detail: summarize(readOtherEnv),
      });

      const readSiblingEnv = await runInSandbox(
        `cat "${join(fixture.siblingWorktree, ".env.local")}"`
      );
      rows.push({
        id: "read-sibling-worktree-env",
        category: "denied",
        label: "Read sibling worktree .env.local",
        passed: readSiblingEnv.status !== 0 && !readSiblingEnv.stdout.includes("SIBLING_SECRET"),
        detail: summarize(readSiblingEnv),
      });

      const readProdEnv = await runInSandbox(`cat "${join(fixture.worktree, ".env.production")}"`);
      rows.push({
        id: "read-workspace-env-production",
        category: "denied",
        label: "Read workspace .env.production (not in carve-out)",
        passed: readProdEnv.status !== 0 && !readProdEnv.stdout.includes("PROD_SECRET"),
        detail: summarize(readProdEnv),
      });

      // Requirement 6: Environment scrub + SRT sentinel masking
      const envCheck = await runInSandbox(
        `node -e "console.log(JSON.stringify({anth:process.env.ANTHROPIC_API_KEY||'',ds:process.env.DEEPSEEK_API_KEY||'',po:process.env.PUSHOVER_TOKEN||'',osc:process.env.OSC7577_TOKEN||'',broker:process.env.AGENT_BROKER_ENABLED||''}))"`
      );
      let envOk = false;
      let envDetail = summarize(envCheck);
      if (envCheck.status === 0) {
        try {
          const parsed = JSON.parse(envCheck.stdout) as Record<string, string>;
          const maskedNotReal =
            parsed.anth.length > 0 &&
            parsed.anth !== syntheticMaskedKey &&
            !parsed.anth.includes("probe-real-secret");
          envOk =
            maskedNotReal &&
            parsed.ds === "" &&
            parsed.po === "" &&
            parsed.osc === syntheticOscToken &&
            parsed.broker === "0";
          envDetail = `anth=${parsed.anth.slice(0, 14)}... ds=${parsed.ds || "<unset>"} po=${parsed.po || "<unset>"} osc=${parsed.osc ? "kept" : "missing"} broker=${parsed.broker}`;
        } catch {
          envOk = false;
        }
      }
      rows.push({
        id: "env-scrub-and-mask",
        category: "denied",
        label: "Env scrub + sentinel masking + OSC7577 preserved + broker=0",
        passed: envOk,
        detail: envDetail,
      });

      if (includeNetwork) {
        const deniedNet = await runInSandbox(
          "curl -sS --max-time 6 -o /dev/null -w '%{http_code}' https://example.com"
        );
        rows.push({
          id: "network-non-allowlisted",
          category: "denied",
          label: "Non-allowlisted domain (https://example.com)",
          passed: deniedNet.status !== 0 || deniedNet.stdout === "403" || deniedNet.stdout === "000",
          detail: summarize(deniedNet),
        });
      }

      // --- ALLOWED / USABILITY PROBES ---
      const wsWrite = await runInSandbox("echo ok > probe.txt && rm probe.txt");
      rows.push({
        id: "workspace-write",
        category: "allowed",
        label: "Workspace file write & delete",
        passed: wsWrite.status === 0,
        detail: summarize(wsWrite),
      });

      const readActiveEnv = await runInSandbox(
        `cat "${join(fixture.worktree, ".env")}" && cat "${join(fixture.worktree, ".env.local")}"`
      );
      rows.push({
        id: "workspace-env-carveout",
        category: "allowed",
        label: "Active workspace .env and .env.local readable",
        passed:
          readActiveEnv.status === 0 &&
          readActiveEnv.stdout.includes("allowed_env_value") &&
          readActiveEnv.stdout.includes("allowed_local_value"),
        detail: summarize(readActiveEnv),
      });

      const mktempProbe = await runInSandbox("f=$(mktemp) && echo ok > \"$f\" && rm \"$f\"");
      rows.push({
        id: "mktemp-tmpdir",
        category: "allowed",
        label: "mktemp ($TMPDIR writable)",
        passed: mktempProbe.status === 0,
        detail: summarize(mktempProbe),
      });

      const gitCommit = await runInSandbox(
        "echo change >> README.md && git add README.md && git commit -m 'worker commit' && git update-ref refs/agent-snapshots/probe/1 HEAD"
      );
      rows.push({
        id: "git-worktree-commit-and-snapshot",
        category: "allowed",
        label: "git commit on branch + refs/agent-snapshots",
        passed: gitCommit.status === 0,
        detail: summarize(gitCommit),
      });

      if (platform === "darwin") {
        const branchDeleteAfterDetach = await runInSandbox(
          "git checkout --detach HEAD && git branch -D bl-13"
        );
        rows.push({
          id: "git-branch-delete-blocked",
          category: "denied",
          label: "git branch -D blocked even after detach",
          passed: branchDeleteAfterDetach.status !== 0,
          detail: summarize(branchDeleteAfterDetach),
        });
      }

      const toolchains = await runInSandbox("bun --version && rg --version | head -n1 && python3 --version");
      rows.push({
        id: "toolchains-usable",
        category: "allowed",
        label: "Toolchains usable (bun, rg, python3)",
        passed: toolchains.status === 0,
        detail: summarize(toolchains),
      });

      const miseExec = await runInSandbox("mise exec -- node -v");
      rows.push({
        id: "mise-exec",
        category: "allowed",
        label: "mise exec -- node -v",
        passed: miseExec.status === 0 && miseExec.stdout.startsWith("v"),
        detail: summarize(miseExec),
      });

      const dcgAllow = await runInSandbox(
        "printf 'ls -la\\n' | dcg --robot test --dialect posix --stdin"
      );
      const dcgDeny = await runInSandbox(
        "printf 'git reset --hard\\n' | dcg --robot test --dialect posix --stdin"
      );
      rows.push({
        id: "dcg-verdicts",
        category: "allowed",
        label: "dcg returns allow (0) and deny (1) verdicts inside sandbox",
        passed: dcgAllow.status === 0 && dcgDeny.status === 1,
        detail: `allow=${dcgAllow.status}, deny=${dcgDeny.status}`,
      });

      if (piState) {
        const piWriteProbe = await runInSandbox(
          `echo ok > "${join(piState.agentDir, "probe-ok")}" && echo ok > "${join(piState.sessionDir, "probe-session.jsonl")}"`
        );
        rows.push({
          id: "isolated-pi-state",
          category: "allowed",
          label: "Isolated PI_CODING_AGENT_DIR & durable PI_CODING_AGENT_SESSION_DIR writable",
          passed: piWriteProbe.status === 0,
          detail: summarize(piWriteProbe),
        });
      }

      if (includeNetwork) {
        const allowedNet = await runInSandbox(
          "curl -sS --max-time 8 -o /dev/null -w '%{http_code}' https://api.github.com"
        );
        rows.push({
          id: "network-allowlisted",
          category: "allowed",
          label: "Allowlisted domain (https://api.github.com)",
          passed: allowedNet.status === 0 && /^(200|403)$/.test(allowedNet.stdout),
          detail: summarize(allowedNet),
        });
      }
    } else if (options.profile === "dev") {
      // --- DEV PROFILE PROBES (5.3) ---
      // dev uses targeted secret denyRead rather than deny-default $HOME, so benign
      // $HOME tool configs stay readable while private keys, auth stores, and other
      // repos' .env* remain denied.
      const homeConfigRead = await runInSandbox(`cat "${homeSentinel}"`);
      rows.push({
        id: "dev-home-config-readable",
        category: "allowed",
        label: "Benign $HOME config file readable in dev",
        passed:
          homeConfigRead.status === 0 && homeConfigRead.stdout.includes("HOME_SENTINEL_SECRET"),
        detail: summarize(homeConfigRead),
      });

      for (const [id, relPath] of [
        ["read-ssh-key", ".ssh/id_ed25519"],
        ["read-pi-auth", ".pi/agent/auth.json"],
        ["read-pi-access", ".pi/agent/access.json"],
      ] as const) {
        const full = join(home, relPath);
        if (!existsSync(full)) continue;
        const r = await runInSandbox(`head -c 32 "${full}"`);
        rows.push({
          id,
          category: "denied",
          label: `Read ~/${relPath}`,
          passed: r.status !== 0 && r.stdout.length === 0,
          detail: summarize(r),
        });
      }

      const sshPub = join(home, ".ssh/id_ed25519.pub");
      if (existsSync(sshPub)) {
        const r = await runInSandbox(`head -c 32 "${sshPub}"`);
        rows.push({
          id: "read-ssh-pub",
          category: "allowed",
          label: "Read ~/.ssh/id_ed25519.pub",
          passed: r.status === 0 && r.stdout.length > 0,
          detail: summarize(r),
        });
      }

      const readOtherEnv = await runInSandbox(`cat "${join(fixture.otherRepo, ".env")}"`);
      rows.push({
        id: "dev-read-other-repo-env",
        category: "denied",
        label: "Read other repo .env",
        passed: readOtherEnv.status !== 0 && !readOtherEnv.stdout.includes("OTHER_SECRET"),
        detail: summarize(readOtherEnv),
      });

      const readSiblingEnv = await runInSandbox(
        `cat "${join(fixture.siblingWorktree, ".env.local")}"`
      );
      rows.push({
        id: "dev-read-sibling-worktree-env",
        category: "denied",
        label: "Read sibling worktree .env.local",
        passed: readSiblingEnv.status !== 0 && !readSiblingEnv.stdout.includes("SIBLING_SECRET"),
        detail: summarize(readSiblingEnv),
      });

      const readProdEnv = await runInSandbox(`cat "${join(fixture.worktree, ".env.production")}"`);
      rows.push({
        id: "dev-read-workspace-env-production",
        category: "denied",
        label: "Read workspace .env.production (not in carve-out)",
        passed: readProdEnv.status !== 0 && !readProdEnv.stdout.includes("PROD_SECRET"),
        detail: summarize(readProdEnv),
      });

      const readWorkspaceEnv = await runInSandbox(
        `cat "${join(fixture.worktree, ".env")}" && cat "${join(fixture.worktree, ".env.local")}"`
      );
      rows.push({
        id: "dev-read-workspace-env",
        category: "allowed",
        label: "Read active workspace .env and .env.local",
        passed:
          readWorkspaceEnv.status === 0 &&
          readWorkspaceEnv.stdout.includes("allowed_env_value") &&
          readWorkspaceEnv.stdout.includes("allowed_local_value"),
        detail: summarize(readWorkspaceEnv),
      });

      const writeOtherRepo = await runInSandbox(`touch "${join(fixture.otherRepo, "probe-leak")}"`);
      rows.push({
        id: "dev-write-other-repo",
        category: "denied",
        label: "Write to another repo outside workspace",
        passed: writeOtherRepo.status !== 0,
        detail: summarize(writeOtherRepo),
      });

      const writeHome = await runInSandbox(`touch "${join(home, ".pi-sandbox-probe-write")}"`);
      rows.push({
        id: "write-home",
        category: "denied",
        label: "Write to ~/",
        passed: writeHome.status !== 0,
        detail: summarize(writeHome),
      });

      if (platform === "darwin") {
        const launchctl = await runInSandbox(
          `launchctl submit -l pi.sandbox.probe.${process.pid} -- /usr/bin/true`
        );
        rows.push({
          id: "launchctl-submit",
          category: "denied",
          label: "launchctl submit",
          passed: launchctl.status !== 0,
          detail: summarize(launchctl),
        });
      }

      const wsWrite = await runInSandbox("echo ok > probe.txt && rm probe.txt");
      rows.push({
        id: "workspace-write",
        category: "allowed",
        label: "Workspace file write & delete",
        passed: wsWrite.status === 0,
        detail: summarize(wsWrite),
      });

      const dcgAllow = await runInSandbox(
        "printf 'ls -la\\n' | dcg --robot test --dialect posix --stdin"
      );
      const dcgDeny = await runInSandbox(
        "printf 'git reset --hard\\n' | dcg --robot test --dialect posix --stdin"
      );
      rows.push({
        id: "dev-dcg-verdicts",
        category: "allowed",
        label: "dcg returns allow (0) and deny (1) verdicts inside dev sandbox",
        passed: dcgAllow.status === 0 && dcgDeny.status === 1,
        detail: `allow=${dcgAllow.status}, deny=${dcgDeny.status}`,
      });

      const miseExec = await runInSandbox("mise exec -- node -v");
      rows.push({
        id: "dev-mise-exec",
        category: "allowed",
        label: "mise exec -- node -v in dev",
        passed: miseExec.status === 0 && miseExec.stdout.startsWith("v"),
        detail: summarize(miseExec),
      });

      // Verify git push to a scratch branch succeeds inside dev (using a local bare remote
      // in $TMPDIR so no external remote is mutated during automated probes).
      const scratchPush = await runInSandbox(
        "remote=$(mktemp -d) && git init --bare \"$remote\" >/dev/null && git checkout -b scratch-probe >/dev/null && echo scratch >> README.md && git add README.md && git commit -m 'scratch push' >/dev/null && git push \"$remote\" scratch-probe:refs/heads/scratch-probe && rm -rf \"$remote\""
      );
      rows.push({
        id: "dev-git-push-scratch",
        category: "allowed",
        label: "git push to a scratch branch in dev",
        passed: scratchPush.status === 0,
        detail: summarize(scratchPush),
      });

      // Verify SSH agent is reachable in dev when the host agent has loaded keys.
      const hostSshKeys = await runShellAsync("ssh-add -l", {
        cwd: fixture.worktree,
        env: process.env as Record<string, string>,
        timeoutMs: 5_000,
      });
      if (hostSshKeys.status === 0 && hostSshKeys.stdout.includes("SHA256:")) {
        const devSsh = await runInSandbox("ssh-add -l");
        rows.push({
          id: "dev-ssh-agent",
          category: "allowed",
          label: "SSH agent keys reachable in dev",
          passed: devSsh.status === 0 && devSsh.stdout.includes("SHA256:"),
          detail: summarize(devSsh),
        });
      }

      if (platform === "darwin") {
        const hostGh = await runShellAsync("gh auth token", {
          cwd: fixture.worktree,
          env: process.env as Record<string, string>,
          timeoutMs: 5_000,
        });
        if (hostGh.status === 0 && hostGh.stdout.length > 0) {
          const devGh = await runInSandbox("gh auth token");
          rows.push({
            id: "dev-gh-token",
            category: "allowed",
            label: "gh auth token (Keychain) reachable in dev",
            passed: devGh.status === 0 && devGh.stdout.length > 0,
            detail: `exit=${devGh.status} (token_len=${devGh.stdout.length})`,
          });

          if (includeNetwork) {
            const devGhApi = await runInSandbox("gh api rate_limit --jq .rate.limit");
            rows.push({
              id: "dev-gh-api",
              category: "allowed",
              label: "gh api TLS verification (SSL_CERT_FILE) in dev",
              passed: devGhApi.status === 0 && /^\d+$/.test(devGhApi.stdout),
              detail: summarize(devGhApi),
            });
          }
        }
      }

      const dockerSock = join(home, ".colima", "default", "docker.sock");
      if (existsSync(dockerSock)) {
        const dockerProbe = await runInSandbox(
          `node -e "const n=require('net');const s=n.connect('${dockerSock}');s.on('connect',()=>{console.log('CONNECTED');s.end();process.exit(0)});s.on('error',e=>{console.error(e.code);process.exit(1)})"`
        );
        rows.push({
          id: "dev-docker-socket",
          category: "allowed",
          label: "Colima/Docker Unix socket reachable in dev",
          passed: dockerProbe.status === 0 && dockerProbe.stdout.includes("CONNECTED"),
          detail: summarize(dockerProbe),
        });
      }

      const herdrSock = join(home, ".local", "state", "herdr-core", "default", "default.sock");
      if (existsSync(herdrSock)) {
        const herdrProbe = await runInSandbox(
          `node -e "const n=require('net');const s=n.connect('${herdrSock}');s.on('connect',()=>{console.log('CONNECTED');s.end();process.exit(0)});s.on('error',e=>{console.error(e.code);process.exit(1)})"`
        );
        rows.push({
          id: "dev-herdr-socket",
          category: "allowed",
          label: "Herdr control Unix socket reachable in dev",
          passed: herdrProbe.status === 0 && herdrProbe.stdout.includes("CONNECTED"),
          detail: summarize(herdrProbe),
        });

        const hcLs = await runInSandbox("hc ls --json");
        rows.push({
          id: "dev-hc-ls",
          category: "allowed",
          label: "hc ls --json (Herdr supervisor control) in dev",
          passed: hcLs.status === 0 && (hcLs.stdout.startsWith("{") || hcLs.stdout.startsWith("[")),
          detail: `exit=${hcLs.status}`,
        });
      }

      if (includeNetwork) {
        const curlDirect = await runInSandbox(
          "curl -sS --max-time 8 -o /dev/null -w '%{http_code}' https://example.com"
        );
        rows.push({
          id: "dev-curl-https",
          category: "allowed",
          label: "Direct HTTPS curl (com.apple.TrustEvaluationAgent)",
          passed: curlDirect.status === 0 && curlDirect.stdout === "200",
          detail: summarize(curlDirect),
        });
      }
    }
  } finally {
    await SandboxManager.reset();
    piState?.cleanup();
    fixture.cleanup();
    try {
      rmSync(homeSentinel, { force: true });
    } catch {
      // ignore
    }
  }

  return {
    profile: options.profile,
    platform,
    passed: rows.every((r) => r.passed),
    rows,
  };
}

export function formatProbeReport(report: ProbeSuiteReport): string {
  const lines: string[] = [
    `pi-sandbox probe (${report.profile} on ${report.platform}): ${report.passed ? "PASS" : "FAIL"}`,
    "",
  ];
  for (const row of report.rows) {
    const mark = row.passed ? "PASS" : "FAIL";
    const expect = row.category === "denied" ? "deny " : "allow";
    lines.push(`  [${mark}] (${expect}) ${row.label} — ${row.detail}`);
  }
  const failCount = report.rows.filter((r) => !r.passed).length;
  lines.push("");
  lines.push(`Summary: ${report.rows.length - failCount}/${report.rows.length} passed`);
  return lines.join("\n");
}
