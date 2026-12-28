import type { SandboxProfileName } from "./config.ts";

/**
 * Variables that look like tokens by name but are non-credential local/UI routing
 * markers (e.g. OSC7577_TOKEN signs Herdr stdout resume sequences without touching sockets).
 */
const ALWAYS_PRESERVE_ENV = new Set<string>([
  "OSC7577_TOKEN",
]);

const DEFAULT_SCRUB_PATTERNS: readonly RegExp[] = [
  /_API_KEY$/i,
  /_ACCESS_KEY$/i,
  /_SECRET_KEY$/i,
  /_PRIVATE_KEY$/i,
  /_TOKEN$/i,
  /_SECRET$/i,
  /_PASSWORD$/i,
  /_PASSWD$/i,
  /^ANTHROPIC_/i,
  /^OPENAI_/i,
  /^OPENROUTER_/i,
  /^DEEPSEEK_/i,
  /^GEMINI_/i,
  /^GOOGLE_API_KEY$/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^NPM_TOKEN$/i,
  /^NODE_AUTH_TOKEN$/i,
  /^CARGO_REGISTRY_TOKEN$/i,
  /^PYPI_TOKEN$/i,
  /^TWINE_PASSWORD$/i,
  /^AWS_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|SECURITY_TOKEN)$/i,
  /^AZURE_(?:CLIENT_SECRET|STORAGE_KEY)$/i,
  /^GCP_/i,
  /^AGENT_(?:INBOX|BROKER)_TOKEN$/i,
  /^PUSHOVER_/i,
  /^APPRISE_URLS$/i,
  /^STRIPE_/i,
  /^DATABASE_URL$/i,
  /^SOPS_AGE_KEY/i,
  /^AGE_SECRET_KEY/i,
];

const WORKER_SOCKET_ENV_VARS: readonly string[] = [
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "DOCKER_HOST",
  "HC_TERMINAL_SOCKET",
  "HC_SOCKET",
  "HERDR_SOCKET_PATH",
];

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

export interface ScrubEnvOptions {
  readonly profile: SandboxProfileName;
  readonly extraScrubPatterns?: readonly string[];
  readonly allowEnvVars?: readonly string[];
  readonly maskedEnvVarNames?: readonly string[];
  readonly inheritEnv?: boolean;
}

export interface ScrubEnvResult {
  readonly env: Record<string, string>;
  readonly removedKeys: readonly string[];
}

/**
 * Requirement 6: scrub provider keys and tokens before spawning sandboxed processes.
 *
 * Masked env vars are ALWAYS removed from the child env here so the real secret
 * never enters the child directly; SRT's `wrapWithSandbox` injects the fake sentinel
 * value when `credentials.envVars` masking is active.
 */
export function scrubSandboxEnv(
  sourceEnv: Record<string, string | undefined>,
  options: ScrubEnvOptions
): ScrubEnvResult {
  const allowSet = new Set(options.allowEnvVars ?? []);
  const maskedSet = new Set(options.maskedEnvVarNames ?? []);
  const customPatterns = (options.extraScrubPatterns ?? []).map(wildcardToRegex);
  const workerSocketSet =
    options.profile === "worker" ? new Set(WORKER_SOCKET_ENV_VARS) : new Set<string>();

  const env: Record<string, string> = {};
  const removedKeys: string[] = [];

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;

    if (maskedSet.has(key)) {
      removedKeys.push(key);
      continue;
    }

    if (workerSocketSet.has(key)) {
      removedKeys.push(key);
      continue;
    }

    if (options.profile === "ops" && options.inheritEnv !== false) {
      env[key] = value;
      continue;
    }

    if (ALWAYS_PRESERVE_ENV.has(key) || allowSet.has(key)) {
      env[key] = value;
      continue;
    }

    const matched =
      DEFAULT_SCRUB_PATTERNS.some((re) => re.test(key)) ||
      customPatterns.some((re) => re.test(key));
    if (matched) {
      removedKeys.push(key);
      continue;
    }

    env[key] = value;
  }

  return { env, removedKeys: removedKeys.sort() };
}
