import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { LiveTransport } from "./controller.ts";
import {
  CodexLiveTransport,
  type LiveTransportCallbacks,
} from "./transport.ts";
import { GeminiLiveWsTransport } from "./transport-gemini-ws.ts";
import { GptLiveWsTransport } from "./transport-gpt-live-ws.ts";
import {
  type RealtimeDelegationMode,
  RealtimeWsTransport,
} from "./transport-realtime-ws.ts";
import { isObject } from "./type-guards.ts";

export type LiveProviderId =
  | "openrouter"
  | "openai-codex"
  | "openai"
  | "google"
  | "xai";

export type LiveWireProtocol =
  | "codex-webrtc"
  | "openai-realtime"
  | "openrouter-gpt-live"
  | "gemini-live";

export interface LiveModelProfile {
  readonly id: string;
  readonly provider: LiveProviderId;
  readonly protocol: LiveWireProtocol;
  readonly delegationMode: RealtimeDelegationMode | "gpt-live-client" | "codex-native";
  readonly inputSampleRate: number;
  readonly outputSampleRate: number;
  readonly defaultVoice: string;
  readonly voices: readonly string[];
  readonly transcriptionConfig: Record<string, unknown> | null;
  readonly autoContinueAfterTool?: boolean;
  readonly supportsTextItems?: boolean;
  readonly textItemRole?: "user" | "system";
  readonly description: string;
}

export interface LiveTarget {
  readonly provider: LiveProviderId;
  readonly model: string;
  readonly voice: string;
  readonly profile: LiveModelProfile;
}

export interface LivePreference {
  provider?: LiveProviderId;
  model?: string;
  voice?: string;
}

export interface ResolveLiveTargetOptions {
  context: Pick<ExtensionContext, "model" | "modelRegistry">;
  provider?: string;
  model?: string;
  voice?: string;
  savedPreference?: LivePreference;
  env?: NodeJS.ProcessEnv;
}

export type ParsedLiveCommand =
  | { kind: "models" }
  | { kind: "use"; provider?: LiveProviderId; model?: string; voice?: string }
  | { kind: "toggle"; provider?: LiveProviderId; model?: string; voice?: string };

export const LIVE_PROVIDER_ORDER: readonly LiveProviderId[] = [
  "openrouter",
  "openai-codex",
  "openai",
  "google",
  "xai",
];

const PROVIDER_ALIASES: Record<string, LiveProviderId> = {
  openrouter: "openrouter",
  or: "openrouter",
  "openai-codex": "openai-codex",
  codex: "openai-codex",
  openai: "openai",
  google: "google",
  gemini: "google",
  xai: "xai",
  grok: "xai",
};

export const OPENAI_VOICES = [
  "sol",
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
] as const;

export const GEMINI_VOICES = [
  "Puck",
  "Charon",
  "Kore",
  "Fenrir",
  "Aoede",
  "Leda",
  "Orus",
  "Zephyr",
] as const;

export const XAI_VOICES = [
  "eve",
  "ara",
  "rex",
  "sal",
  "leo",
] as const;

export const DEFAULT_OPENROUTER_MODEL = "openai/gpt-realtime-2.1";
export const DEFAULT_CODEX_MODEL = "gpt-live-1-codex";
export const DEFAULT_OPENAI_MODEL = "gpt-realtime-2.1";
export const DEFAULT_GOOGLE_MODEL = "gemini-live-1";
export const DEFAULT_XAI_MODEL = "grok-voice-latest";

const DEFAULT_MODEL_BY_PROVIDER: Record<LiveProviderId, string> = {
  openrouter: DEFAULT_OPENROUTER_MODEL,
  "openai-codex": DEFAULT_CODEX_MODEL,
  openai: DEFAULT_OPENAI_MODEL,
  google: DEFAULT_GOOGLE_MODEL,
  xai: DEFAULT_XAI_MODEL,
};

const OPENROUTER_MODELS: readonly LiveModelProfile[] = [
  {
    id: "openai/gpt-realtime-2.1",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "marin",
    voices: OPENAI_VOICES,
    transcriptionConfig: { model: "gpt-transcribe" },
    description: "OpenRouter default — OpenAI GPT-Realtime 2.1",
  },
  {
    id: "openai/gpt-realtime-2.1-mini",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "marin",
    voices: OPENAI_VOICES,
    transcriptionConfig: { model: "gpt-transcribe" },
    description: "OpenRouter — OpenAI GPT-Realtime 2.1 Mini",
  },
  {
    id: "openai/gpt-live-1.2",
    provider: "openrouter",
    protocol: "openrouter-gpt-live",
    delegationMode: "gpt-live-client",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "marin",
    voices: OPENAI_VOICES,
    transcriptionConfig: null,
    description: "OpenRouter — OpenAI GPT-Live 1.2 (full duplex)",
  },
  {
    id: "openai/gpt-live-1",
    provider: "openrouter",
    protocol: "openrouter-gpt-live",
    delegationMode: "gpt-live-client",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "marin",
    voices: OPENAI_VOICES,
    transcriptionConfig: null,
    description: "OpenRouter — OpenAI GPT-Live 1 (full duplex)",
  },
  {
    id: "google/gemini-live-1",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 16_000,
    outputSampleRate: 24_000,
    defaultVoice: "Puck",
    voices: GEMINI_VOICES,
    transcriptionConfig: {},
    autoContinueAfterTool: true,
    description: "OpenRouter — Google Gemini Live 1",
  },
  {
    id: "google/gemini-4-live",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 16_000,
    outputSampleRate: 24_000,
    defaultVoice: "Puck",
    voices: GEMINI_VOICES,
    transcriptionConfig: {},
    autoContinueAfterTool: true,
    description: "OpenRouter — Google Gemini 4 Live",
  },
  {
    id: "google/gemini-3.8-live",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 16_000,
    outputSampleRate: 24_000,
    defaultVoice: "Puck",
    voices: GEMINI_VOICES,
    transcriptionConfig: {},
    autoContinueAfterTool: true,
    description: "OpenRouter — Google Gemini 3.8 Live",
  },
  {
    id: "google/gemini-live-duplex-1",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call-blocking",
    inputSampleRate: 16_000,
    outputSampleRate: 24_000,
    defaultVoice: "Puck",
    voices: GEMINI_VOICES,
    transcriptionConfig: {},
    autoContinueAfterTool: true,
    supportsTextItems: false,
    description: "OpenRouter — Google Gemini Live Duplex 1 (full duplex)",
  },
  {
    id: "x-ai/grok-voice",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "eve",
    voices: XAI_VOICES,
    transcriptionConfig: {},
    description: "OpenRouter — xAI Grok Voice",
  },
  {
    id: "elevenlabs/realtime-v1-mini",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "",
    voices: [],
    transcriptionConfig: {},
    description: "OpenRouter — ElevenLabs Realtime v1 Mini",
  },
  {
    id: "elevenlabs/realtime-v1-max",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "",
    voices: [],
    transcriptionConfig: {},
    description: "OpenRouter — ElevenLabs Realtime v1 Max",
  },
  {
    id: "meta/muse-realtime-voice-1.0",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "muse-client",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "",
    voices: [],
    transcriptionConfig: {},
    autoContinueAfterTool: true,
    textItemRole: "system",
    description: "OpenRouter — Meta Muse Realtime Voice 1.0",
  },
  {
    id: "qwen/qwen-audio-3.1-realtime-plus",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "",
    voices: [],
    transcriptionConfig: null,
    description: "OpenRouter — Qwen Audio 3.1 Realtime Plus",
  },
  {
    id: "qwen/qwen-audio-3.1-realtime-flash",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "",
    voices: [],
    transcriptionConfig: null,
    description: "OpenRouter — Qwen Audio 3.1 Realtime Flash",
  },
  {
    id: "qwen/qwen3.8-omni-flash-realtime",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "",
    voices: [],
    transcriptionConfig: null,
    description: "OpenRouter — Qwen 3.8 Omni Flash Realtime",
  },
  {
    id: "microsoft/azure-realtime",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "ava",
    voices: ["ava"],
    transcriptionConfig: null,
    description: "OpenRouter — Microsoft Azure Realtime",
  },
  {
    id: "microsoft/realtime-flash-1",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "en-US-AvaNeural",
    voices: ["en-US-AvaNeural"],
    transcriptionConfig: null,
    description: "OpenRouter — Microsoft Realtime Flash 1",
  },
  {
    id: "fish-audio/realtime-1-mini",
    provider: "openrouter",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "",
    voices: [],
    transcriptionConfig: null,
    description: "OpenRouter — Fish Audio Realtime-1 Mini",
  },
];

const DIRECT_MODELS: readonly LiveModelProfile[] = [
  {
    id: DEFAULT_CODEX_MODEL,
    provider: "openai-codex",
    protocol: "codex-webrtc",
    delegationMode: "codex-native",
    inputSampleRate: 16_000,
    outputSampleRate: 24_000,
    defaultVoice: "sol",
    voices: OPENAI_VOICES,
    transcriptionConfig: null,
    description: "OpenAI Codex WebRTC live voice",
  },
  {
    id: DEFAULT_OPENAI_MODEL,
    provider: "openai",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "marin",
    voices: OPENAI_VOICES,
    transcriptionConfig: { model: "gpt-transcribe" },
    description: "Direct OpenAI GPT-Realtime 2.1",
  },
  {
    id: "gpt-realtime-2.1-mini",
    provider: "openai",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "marin",
    voices: OPENAI_VOICES,
    transcriptionConfig: { model: "gpt-transcribe" },
    description: "Direct OpenAI GPT-Realtime 2.1 Mini",
  },
  {
    id: DEFAULT_GOOGLE_MODEL,
    provider: "google",
    protocol: "gemini-live",
    delegationMode: "function-call",
    inputSampleRate: 16_000,
    outputSampleRate: 24_000,
    defaultVoice: "Puck",
    voices: GEMINI_VOICES,
    transcriptionConfig: {},
    autoContinueAfterTool: true,
    description: "Direct Google Gemini Live 1",
  },
  {
    id: "gemini-4-live",
    provider: "google",
    protocol: "gemini-live",
    delegationMode: "function-call",
    inputSampleRate: 16_000,
    outputSampleRate: 24_000,
    defaultVoice: "Puck",
    voices: GEMINI_VOICES,
    transcriptionConfig: {},
    autoContinueAfterTool: true,
    description: "Direct Google Gemini 4 Live",
  },
  {
    id: "gemini-3.8-live",
    provider: "google",
    protocol: "gemini-live",
    delegationMode: "function-call",
    inputSampleRate: 16_000,
    outputSampleRate: 24_000,
    defaultVoice: "Puck",
    voices: GEMINI_VOICES,
    transcriptionConfig: {},
    autoContinueAfterTool: true,
    description: "Direct Google Gemini 3.8 Live",
  },
  {
    id: DEFAULT_XAI_MODEL,
    provider: "xai",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "eve",
    voices: XAI_VOICES,
    transcriptionConfig: {},
    description: "Direct xAI Grok Voice",
  },
  {
    id: "grok-voice-3.0",
    provider: "xai",
    protocol: "openai-realtime",
    delegationMode: "function-call",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    defaultVoice: "eve",
    voices: XAI_VOICES,
    transcriptionConfig: {},
    description: "Direct xAI Grok Voice 3.0",
  },
];

export const BUILTIN_LIVE_MODELS: readonly LiveModelProfile[] = [
  ...OPENROUTER_MODELS,
  ...DIRECT_MODELS,
];

const DIRECT_TO_OPENROUTER_EQUIVALENT: Record<string, string> = {
  "gpt-realtime-2.1": "openai/gpt-realtime-2.1",
  "gpt-realtime-2.1-mini": "openai/gpt-realtime-2.1-mini",
  "gemini-live-1": "google/gemini-live-1",
  "gemini-4-live": "google/gemini-4-live",
  "gemini-3.8-live": "google/gemini-3.8-live",
  "grok-voice-latest": "x-ai/grok-voice",
  "grok-voice-3.0": "x-ai/grok-voice",
};

const ALL_KNOWN_VOICES = new Set<string>([
  ...OPENAI_VOICES,
  ...GEMINI_VOICES.map((voice) => voice.toLowerCase()),
  ...XAI_VOICES,
]);

export const PREFERENCE_PATH = join(homedir(), ".pi", "agent", "live-voice.json");
const LEGACY_PREFERENCE_PATH = join(homedir(), ".pi", "agent", "live-codex.json");

export function normalizeProviderId(raw: string | undefined): LiveProviderId | undefined {
  if (!raw) return undefined;
  return PROVIDER_ALIASES[raw.trim().toLowerCase()];
}

export function defaultModelForProvider(provider: LiveProviderId): string {
  return DEFAULT_MODEL_BY_PROVIDER[provider];
}

export function findModelProfile(
  provider: LiveProviderId,
  modelId: string,
): LiveModelProfile {
  const exact = BUILTIN_LIVE_MODELS.find(
    (entry) => entry.provider === provider && entry.id === modelId,
  );
  if (exact) return exact;

  if (provider === "openrouter") {
    if (modelId.startsWith("openai/gpt-live")) {
      return {
        id: modelId,
        provider: "openrouter",
        protocol: "openrouter-gpt-live",
        delegationMode: "gpt-live-client",
        inputSampleRate: 24_000,
        outputSampleRate: 24_000,
        defaultVoice: "marin",
        voices: OPENAI_VOICES,
        transcriptionConfig: null,
        description: `OpenRouter — ${modelId}`,
      };
    }
    if (modelId.startsWith("google/gemini-live-duplex")) {
      return {
        id: modelId,
        provider: "openrouter",
        protocol: "openai-realtime",
        delegationMode: "function-call-blocking",
        inputSampleRate: 16_000,
        outputSampleRate: 24_000,
        defaultVoice: "Puck",
        voices: GEMINI_VOICES,
        transcriptionConfig: {},
        autoContinueAfterTool: true,
        supportsTextItems: false,
        description: `OpenRouter — ${modelId}`,
      };
    }
    if (modelId.startsWith("google/gemini")) {
      return {
        id: modelId,
        provider: "openrouter",
        protocol: "openai-realtime",
        delegationMode: "function-call",
        inputSampleRate: 16_000,
        outputSampleRate: 24_000,
        defaultVoice: "Puck",
        voices: GEMINI_VOICES,
        transcriptionConfig: {},
        autoContinueAfterTool: true,
        description: `OpenRouter — ${modelId}`,
      };
    }
    if (modelId.startsWith("meta/muse")) {
      return {
        id: modelId,
        provider: "openrouter",
        protocol: "openai-realtime",
        delegationMode: "muse-client",
        inputSampleRate: 24_000,
        outputSampleRate: 24_000,
        defaultVoice: "",
        voices: [],
        transcriptionConfig: {},
        autoContinueAfterTool: true,
        textItemRole: "system",
        description: `OpenRouter — ${modelId}`,
      };
    }
    return {
      id: modelId,
      provider: "openrouter",
      protocol: "openai-realtime",
      delegationMode: "function-call",
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      defaultVoice: "",
      voices: [],
      transcriptionConfig: null,
      description: `OpenRouter — ${modelId}`,
    };
  }

  if (provider === "google") {
    return {
      id: modelId,
      provider: "google",
      protocol: "gemini-live",
      delegationMode: "function-call",
      inputSampleRate: 16_000,
      outputSampleRate: 24_000,
      defaultVoice: "Puck",
      voices: GEMINI_VOICES,
      transcriptionConfig: {},
      autoContinueAfterTool: true,
      description: `Direct Google — ${modelId}`,
    };
  }

  if (provider === "xai") {
    return {
      id: modelId,
      provider: "xai",
      protocol: "openai-realtime",
      delegationMode: "function-call",
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      defaultVoice: "eve",
      voices: XAI_VOICES,
      transcriptionConfig: {},
      description: `Direct xAI — ${modelId}`,
    };
  }

  if (provider === "openai") {
    return {
      id: modelId,
      provider: "openai",
      protocol: "openai-realtime",
      delegationMode: "function-call",
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      defaultVoice: "marin",
      voices: OPENAI_VOICES,
      transcriptionConfig: { model: "gpt-transcribe" },
      description: `Direct OpenAI — ${modelId}`,
    };
  }

  return DIRECT_MODELS[0]!;
}

function envApiKey(
  provider: LiveProviderId,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  switch (provider) {
    case "openrouter":
      return env.OPENROUTER_API_KEY?.trim() || undefined;
    case "openai":
      return env.OPENAI_API_KEY?.trim() || undefined;
    case "google":
      return env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || undefined;
    case "xai":
      return env.XAI_API_KEY?.trim() || undefined;
    case "openai-codex":
      return undefined;
  }
}

export function hasProviderAuth(
  modelRegistry: Pick<ModelRegistry, "getProviderAuthStatus"> | undefined,
  provider: LiveProviderId,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const status = modelRegistry?.getProviderAuthStatus?.(provider);
    if (status?.configured) return true;
  } catch {
    // Fall back to environment variables below.
  }
  return Boolean(envApiKey(provider, env));
}

export async function resolveProviderApiKey(
  modelRegistry: Pick<ModelRegistry, "getProviderAuth" | "getApiKeyForProvider"> | undefined,
  provider: LiveProviderId,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (modelRegistry) {
    try {
      const fromRegistry =
        (await modelRegistry.getApiKeyForProvider?.(provider)) ??
        (await modelRegistry.getProviderAuth?.(provider))?.auth.apiKey;
      if (fromRegistry?.trim()) return fromRegistry.trim();
    } catch {
      // Fall through to env fallback or error.
    }
  }
  const fromEnv = envApiKey(provider, env);
  if (fromEnv) return fromEnv;

  switch (provider) {
    case "openai-codex":
      throw new Error(
        "No OpenAI Codex OAuth credential. Run /login openai-codex first.",
      );
    case "openrouter":
      throw new Error(
        "No OpenRouter API key found. Set OPENROUTER_API_KEY or configure openrouter in Pi.",
      );
    case "openai":
      throw new Error(
        "No OpenAI API key found. Set OPENAI_API_KEY or configure openai in Pi.",
      );
    case "google":
      throw new Error(
        "No Google Gemini API key found. Set GEMINI_API_KEY or configure google in Pi.",
      );
    case "xai":
      throw new Error(
        "No xAI API key found. Set XAI_API_KEY or configure xai in Pi.",
      );
  }
}

export function loadLivePreference(path = PREFERENCE_PATH): LivePreference {
  const candidate = existsSync(path)
    ? path
    : path === PREFERENCE_PATH && existsSync(LEGACY_PREFERENCE_PATH)
      ? LEGACY_PREFERENCE_PATH
      : undefined;
  if (!candidate) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
    if (!isObject(parsed)) return {};
    const provider = typeof parsed.provider === "string"
      ? normalizeProviderId(parsed.provider)
      : undefined;
    const model = typeof parsed.model === "string" && parsed.model.trim()
      ? parsed.model.trim()
      : undefined;
    const voice = typeof parsed.voice === "string" && parsed.voice.trim()
      ? parsed.voice.trim()
      : undefined;
    return {
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(voice ? { voice } : {}),
    };
  } catch {
    return {};
  }
}

export function saveLivePreference(
  preference: LivePreference,
  path = PREFERENCE_PATH,
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(preference, null, 2)}\n`, "utf8");
}

function parseProviderModelSpec(
  token: string,
): { provider?: LiveProviderId; model?: string } | undefined {
  const trimmed = token.trim();
  if (!trimmed) return undefined;

  const colonIndex = trimmed.indexOf(":");
  if (colonIndex > 0) {
    const provider = normalizeProviderId(trimmed.slice(0, colonIndex));
    const model = trimmed.slice(colonIndex + 1).trim();
    if (provider) {
      return { provider, ...(model ? { model } : {}) };
    }
  }

  const providerOnly = normalizeProviderId(trimmed);
  if (providerOnly) return { provider: providerOnly };

  if (trimmed.includes("/")) {
    return { provider: "openrouter", model: trimmed };
  }

  const directMatch = DIRECT_MODELS.find((entry) => entry.id === trimmed);
  if (directMatch) {
    return { provider: directMatch.provider, model: directMatch.id };
  }

  return undefined;
}

export function parseLiveCommandArgs(rawArgs: string): ParsedLiveCommand {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { kind: "toggle" };

  const first = tokens[0]!;
  const firstLower = first.toLowerCase();
  if (firstLower === "models" || firstLower === "providers") {
    return { kind: "models" };
  }

  if (firstLower === "use") {
    const rest = tokens.slice(1);
    if (rest.length === 0) return { kind: "models" };
    const spec = parseProviderModelSpec(rest[0]!);
    if (spec) {
      return {
        kind: "use",
        ...spec,
        ...(rest[1] ? { voice: rest[1] } : {}),
      };
    }
    return { kind: "use", voice: rest[0] };
  }

  const spec = parseProviderModelSpec(first);
  if (spec) {
    return {
      kind: "toggle",
      ...spec,
      ...(tokens[1] ? { voice: tokens[1] } : {}),
    };
  }

  if (tokens.length === 1) {
    return { kind: "toggle", voice: first };
  }

  // Unknown first token with a second token: treat as custom model + voice on OpenRouter if slashless?
  // Better: surface a clear error during resolution if provider is unknown.
  return { kind: "toggle", model: first, voice: tokens[1] };
}

export function resolveLiveTarget(options: ResolveLiveTargetOptions): LiveTarget {
  const env = options.env ?? process.env;
  const registry = options.context.modelRegistry;
  const saved = options.savedPreference ?? {};

  const explicitProvider = normalizeProviderId(options.provider);
  if (options.provider && !explicitProvider) {
    throw new Error(
      `Unknown live voice provider "${options.provider}". Expected one of: ${LIVE_PROVIDER_ORDER.join(", ")}.`,
    );
  }

  let provider: LiveProviderId | undefined = explicitProvider;
  let model = options.model?.trim() || undefined;

  if (!provider && model) {
    const parsed = parseProviderModelSpec(model);
    if (parsed?.provider) {
      provider = parsed.provider;
      model = parsed.model;
    }
  }

  // If a direct model name (e.g. "gemini-live-1") was selected without an explicit
  // provider override and the direct provider has no key, fall back to OpenRouter's slug.
  if (
    provider &&
    model &&
    !explicitProvider &&
    provider !== "openrouter" &&
    !hasProviderAuth(registry, provider, env) &&
    DIRECT_TO_OPENROUTER_EQUIVALENT[model] &&
    hasProviderAuth(registry, "openrouter", env)
  ) {
    provider = "openrouter";
    model = DIRECT_TO_OPENROUTER_EQUIVALENT[model];
  }

  if (!provider && saved.provider) {
    provider = saved.provider;
    model ??= saved.model;
  }

  if (!provider) {
    // Decision A: prefer provider matching Pi's active chat model if live-capable + configured.
    const activeProvider = normalizeProviderId(options.context.model?.provider);
    if (activeProvider && hasProviderAuth(registry, activeProvider, env)) {
      provider = activeProvider;
    }
  }

  if (!provider) {
    provider = LIVE_PROVIDER_ORDER.find((candidate) =>
      hasProviderAuth(registry, candidate, env),
    );
  }

  if (!provider) {
    throw new Error(
      "No live voice provider is configured. Set OPENROUTER_API_KEY, run /login openai-codex, or set OPENAI_API_KEY / GEMINI_API_KEY / XAI_API_KEY.",
    );
  }

  const resolvedModel = model ?? defaultModelForProvider(provider);
  const profile = findModelProfile(provider, resolvedModel);
  const rawVoice = options.voice?.trim() ||
    (saved.provider === provider ? saved.voice : undefined) ||
    profile.defaultVoice;
  const matchedVoice = profile.voices.find(
    (candidate) => candidate.toLowerCase() === rawVoice.toLowerCase(),
  ) ?? rawVoice;

  return {
    provider,
    model: profile.id,
    voice: matchedVoice,
    profile,
  };
}

export function formatLiveTargetBadge(target: LiveTarget): string {
  if (target.provider === "openai-codex") return "codex";
  if (target.provider === "openrouter") {
    const slash = target.model.indexOf("/");
    const shortModel = slash >= 0 ? target.model.slice(slash + 1) : target.model;
    return `openrouter/${shortModel}`;
  }
  return `${target.provider}/${target.model}`;
}

export interface DiscoveredOpenRouterModel {
  id: string;
  eventSchema?: string;
}

const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/alpha/realtime/models";
const CATALOG_CACHE_TTL_MS = 5 * 60_000;
let cachedOpenRouterCatalog:
  | { fetchedAt: number; models: DiscoveredOpenRouterModel[] }
  | undefined;

export async function fetchOpenRouterRealtimeModels(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DiscoveredOpenRouterModel[]> {
  if (
    cachedOpenRouterCatalog &&
    Date.now() - cachedOpenRouterCatalog.fetchedAt < CATALOG_CACHE_TTL_MS
  ) {
    return cachedOpenRouterCatalog.models;
  }

  const response = await fetchImpl(OPENROUTER_MODELS_URL, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    throw new Error(`OpenRouter realtime catalog request failed (${response.status})`);
  }
  const body: unknown = await response.json();
  const data = isObject(body) && Array.isArray(body.data) ? body.data : [];
  const models: DiscoveredOpenRouterModel[] = [];
  for (const item of data) {
    if (!isObject(item) || typeof item.id !== "string") continue;
    const inputModalities = Array.isArray(item.input_modalities)
      ? item.input_modalities
      : [];
    const outputModalities = Array.isArray(item.output_modalities)
      ? item.output_modalities
      : [];
    const hasAudioIn = inputModalities.some(
      (entry) => (isObject(entry) && entry.type === "audio") || entry === "audio",
    );
    const hasAudioOut = outputModalities.some(
      (entry) => (isObject(entry) && entry.type === "audio") || entry === "audio",
    );
    if (!hasAudioIn || !hasAudioOut) continue;
    const endpoints = Array.isArray(item.endpoints) ? item.endpoints : [];
    const firstEndpoint = endpoints.find(isObject);
    const eventSchema = typeof firstEndpoint?.event_schema === "string"
      ? firstEndpoint.event_schema
      : undefined;
    models.push({ id: item.id, ...(eventSchema ? { eventSchema } : {}) });
  }
  cachedOpenRouterCatalog = { fetchedAt: Date.now(), models };
  return models;
}

export function clearOpenRouterCatalogCache(): void {
  cachedOpenRouterCatalog = undefined;
}

export function completeLiveArguments(prefix: string): AutocompleteItem[] | null {
  const trimmedStart = prefix.trimStart();
  const trailingSpace = /\s$/.test(trimmedStart);
  const parts = trimmedStart.length > 0 ? trimmedStart.split(/\s+/) : [];

  // Complete second token (voices for a chosen provider/model) or `use <target> <voice>`
  if (
    (parts[0]?.toLowerCase() === "use" && (parts.length >= 2 || trailingSpace))
  ) {
    const subParts = parts.slice(1);
    if (subParts.length === 0 || (subParts.length === 1 && !trailingSpace)) {
      return completeTargetItems(subParts[0] ?? "", "use ");
    }
    const spec = parseProviderModelSpec(subParts[0]!);
    const voiceQuery = trailingSpace ? "" : (subParts[1] ?? "");
    return completeVoiceItems(
      spec?.provider,
      spec?.model,
      voiceQuery,
      `use ${subParts[0]} `,
    );
  }

  if (parts.length >= 2 || (parts.length === 1 && trailingSpace)) {
    const first = parts[0]!;
    const spec = parseProviderModelSpec(first);
    if (!spec) return null;
    const voiceQuery = trailingSpace ? "" : (parts[1] ?? "");
    return completeVoiceItems(spec.provider, spec.model, voiceQuery, `${first} `);
  }

  const query = (parts[0] ?? "").toLowerCase();
  const items: AutocompleteItem[] = [];

  // Voices first when query matches a known voice (preserves `/live sol`, `/live marin` ergonomics)
  for (const voice of OPENAI_VOICES) {
    if (voice.includes(query)) {
      items.push({
        value: voice,
        label: voice,
        description: voice === "sol" ? "Default voice" : "Realtime voice",
      });
    }
  }

  const targets = completeTargetItems(query, "") ?? [];
  items.push(...targets);

  const subcommands: AutocompleteItem[] = [
    { value: "use", label: "use", description: "Set default provider/model/voice" },
    { value: "models", label: "models", description: "List providers and realtime models" },
  ];
  for (const sub of subcommands) {
    if (sub.value.startsWith(query)) items.push(sub);
  }

  return items.length > 0 ? items : null;
}

function completeTargetItems(
  queryRaw: string,
  valuePrefix: string,
): AutocompleteItem[] | null {
  const query = queryRaw.toLowerCase();
  const items: AutocompleteItem[] = [];
  const seen = new Set<string>();

  const providerItems: Array<{ id: LiveProviderId; description: string }> = [
    { id: "openrouter", description: `OpenRouter (${DEFAULT_OPENROUTER_MODEL})` },
    { id: "openai-codex", description: "OpenAI Codex (gpt-live-1-codex)" },
    { id: "openai", description: `Direct OpenAI (${DEFAULT_OPENAI_MODEL})` },
    { id: "google", description: `Direct Google (${DEFAULT_GOOGLE_MODEL})` },
    { id: "xai", description: `Direct xAI (${DEFAULT_XAI_MODEL})` },
  ];

  for (const entry of providerItems) {
    if (entry.id.includes(query)) {
      seen.add(entry.id);
      items.push({
        value: `${valuePrefix}${entry.id}`,
        label: entry.id,
        description: entry.description,
      });
    }
  }

  for (const model of BUILTIN_LIVE_MODELS) {
    if (seen.has(model.id)) continue;
    if (model.id.toLowerCase().includes(query)) {
      seen.add(model.id);
      items.push({
        value: `${valuePrefix}${model.id}`,
        label: model.id,
        description: model.description,
      });
    }
  }

  if (cachedOpenRouterCatalog) {
    for (const model of cachedOpenRouterCatalog.models) {
      if (seen.has(model.id)) continue;
      if (model.id.toLowerCase().includes(query)) {
        seen.add(model.id);
        items.push({
          value: `${valuePrefix}${model.id}`,
          label: model.id,
          description: "OpenRouter realtime model",
        });
      }
    }
  }

  return items.length > 0 ? items : null;
}

function completeVoiceItems(
  provider: LiveProviderId | undefined,
  modelId: string | undefined,
  queryRaw: string,
  valuePrefix: string,
): AutocompleteItem[] | null {
  const query = queryRaw.toLowerCase();
  const profile = provider
    ? findModelProfile(provider, modelId ?? defaultModelForProvider(provider))
    : undefined;
  const voices = profile && profile.voices.length > 0
    ? profile.voices
    : OPENAI_VOICES;
  const matches = voices
    .filter((voice) => voice.toLowerCase().includes(query))
    .map((voice) => ({
      value: `${valuePrefix}${voice}`,
      label: voice,
      description: voice === profile?.defaultVoice ? "Default voice" : "Voice",
    }));
  return matches.length > 0 ? matches : null;
}

export function isKnownVoiceName(token: string): boolean {
  return ALL_KNOWN_VOICES.has(token.trim().toLowerCase());
}

export interface CreateTransportForTargetOptions {
  target: LiveTarget;
  context: Pick<ExtensionContext, "modelRegistry">;
  sessionId: string;
  instructions: string;
  callbacks: LiveTransportCallbacks;
  signal?: AbortSignal;
}

export function createTransportForTarget(
  options: CreateTransportForTargetOptions,
): LiveTransport {
  const { target, context, sessionId, instructions, callbacks, signal } = options;
  const { profile } = target;

  switch (profile.protocol) {
    case "codex-webrtc":
      return new CodexLiveTransport({
        sessionId,
        instructions,
        voice: target.voice || profile.defaultVoice,
        callbacks,
        signal,
        getAccess: async () => ({
          accessToken: await resolveProviderApiKey(
            context.modelRegistry,
            "openai-codex",
          ),
        }),
      });

    case "openrouter-gpt-live": {
      const url = `wss://openrouter.ai/api/alpha/realtime?model=${encodeURIComponent(target.model)}`;
      return new GptLiveWsTransport({
        url,
        headers: {
          "HTTP-Referer": "https://pi.dev",
          "X-Title": "Pi Live Voice",
        },
        inputSampleRate: profile.inputSampleRate,
        outputSampleRate: profile.outputSampleRate,
        sessionId,
        instructions,
        voice: target.voice || undefined,
        callbacks,
        signal,
        getApiKey: () => resolveProviderApiKey(context.modelRegistry, "openrouter"),
      });
    }

    case "gemini-live":
      return new GeminiLiveWsTransport({
        model: target.model,
        inputSampleRate: profile.inputSampleRate,
        outputSampleRate: profile.outputSampleRate,
        sessionId,
        instructions,
        voice: target.voice || undefined,
        callbacks,
        signal,
        getApiKey: () => resolveProviderApiKey(context.modelRegistry, "google"),
      });

    case "openai-realtime": {
      let url: string;
      let headers: Record<string, string> | undefined;
      if (target.provider === "openrouter") {
        url = `wss://openrouter.ai/api/alpha/realtime?model=${encodeURIComponent(target.model)}`;
        headers = {
          "HTTP-Referer": "https://pi.dev",
          "X-Title": "Pi Live Voice",
        };
      } else if (target.provider === "xai") {
        url = `wss://api.x.ai/v1/realtime?model=${encodeURIComponent(target.model)}`;
      } else {
        url = `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(target.model)}`;
      }
      return new RealtimeWsTransport({
        profile: {
          url,
          headers,
          delegationMode: profile.delegationMode === "muse-client" ||
              profile.delegationMode === "function-call-blocking"
            ? profile.delegationMode
            : "function-call",
          inputSampleRate: profile.inputSampleRate,
          outputSampleRate: profile.outputSampleRate,
          transcriptionConfig: profile.transcriptionConfig,
          autoContinueAfterTool: profile.autoContinueAfterTool,
          supportsTextItems: profile.supportsTextItems,
          textItemRole: profile.textItemRole,
        },
        sessionId,
        instructions,
        voice: target.voice || undefined,
        callbacks,
        signal,
        getApiKey: () => resolveProviderApiKey(context.modelRegistry, target.provider),
      });
    }
  }
}
