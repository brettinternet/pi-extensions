import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  clearOpenRouterCatalogCache,
  completeLiveArguments,
  DEFAULT_OPENROUTER_MODEL,
  fetchOpenRouterRealtimeModels,
  formatLiveTargetBadge,
  loadLivePreference,
  parseLiveCommandArgs,
  resolveLiveTarget,
  saveLivePreference,
} from "../../extensions/live-voice/providers.ts";

function fakeContext(
  configuredProviders: string[],
  activeProvider?: string,
): Pick<ExtensionContext, "model" | "modelRegistry"> {
  const configured = new Set(configuredProviders);
  return {
    model: activeProvider
      ? ({ provider: activeProvider, id: "test-model" } as ExtensionContext["model"])
      : undefined,
    modelRegistry: {
      getProviderAuthStatus: (provider: string) => ({
        configured: configured.has(provider),
      }),
    } as ExtensionContext["modelRegistry"],
  };
}

test("parses /live command arguments for providers, models, voices, use, and models", () => {
  assert.deepEqual(parseLiveCommandArgs(""), { kind: "toggle" });
  assert.deepEqual(parseLiveCommandArgs("marin"), { kind: "toggle", voice: "marin" });
  assert.deepEqual(parseLiveCommandArgs("openrouter"), {
    kind: "toggle",
    provider: "openrouter",
  });
  assert.deepEqual(parseLiveCommandArgs("openrouter ash"), {
    kind: "toggle",
    provider: "openrouter",
    voice: "ash",
  });
  assert.deepEqual(parseLiveCommandArgs("openai/gpt-live-1.2"), {
    kind: "toggle",
    provider: "openrouter",
    model: "openai/gpt-live-1.2",
  });
  assert.deepEqual(parseLiveCommandArgs("google:gemini-live-1 Puck"), {
    kind: "toggle",
    provider: "google",
    model: "gemini-live-1",
    voice: "Puck",
  });
  assert.deepEqual(parseLiveCommandArgs("use openrouter marin"), {
    kind: "use",
    provider: "openrouter",
    voice: "marin",
  });
  assert.deepEqual(parseLiveCommandArgs("models"), { kind: "models" });
});

test("auto-selects active Pi model provider first, then falls back starting with openrouter", () => {
  const emptyEnv: NodeJS.ProcessEnv = {};

  // Active model is google and google is configured -> prefers google.
  const googleTarget = resolveLiveTarget({
    context: fakeContext(["openrouter", "google", "openai-codex"], "google"),
    env: emptyEnv,
  });
  assert.equal(googleTarget.provider, "google");
  assert.equal(googleTarget.model, "gemini-live-1");
  assert.equal(googleTarget.voice, "Puck");

  // Active model is anthropic (not a live voice provider) -> falls back to openrouter first.
  const openrouterTarget = resolveLiveTarget({
    context: fakeContext(["openrouter", "openai-codex"], "anthropic"),
    env: emptyEnv,
  });
  assert.equal(openrouterTarget.provider, "openrouter");
  assert.equal(openrouterTarget.model, DEFAULT_OPENROUTER_MODEL);
  assert.equal(openrouterTarget.voice, "marin");

  // Only openai-codex configured -> uses codex.
  const codexTarget = resolveLiveTarget({
    context: fakeContext(["openai-codex"], "anthropic"),
    env: emptyEnv,
  });
  assert.equal(codexTarget.provider, "openai-codex");
  assert.equal(codexTarget.model, "gpt-live-1-codex");
  assert.equal(codexTarget.voice, "sol");
});

test("routes direct model names to OpenRouter when only OpenRouter auth is configured", () => {
  const target = resolveLiveTarget({
    context: fakeContext(["openrouter"]),
    model: "gemini-live-1",
    env: {},
  });
  assert.equal(target.provider, "openrouter");
  assert.equal(target.model, "google/gemini-live-1");
  assert.equal(target.voice, "Puck");
});

test("fails with actionable guidance when no live voice provider has credentials", () => {
  assert.throws(
    () => resolveLiveTarget({ context: fakeContext([]), env: {} }),
    /OPENROUTER_API_KEY.*openai-codex/,
  );
});

test("saves and loads persisted live preferences and formats compact badges", () => {
  const path = join(mkdtempSync(join(tmpdir(), "pi-live-pref-")), "live-voice.json");
  saveLivePreference(
    { provider: "openrouter", model: "openai/gpt-live-1.2", voice: "ash" },
    path,
  );
  assert.deepEqual(loadLivePreference(path), {
    provider: "openrouter",
    model: "openai/gpt-live-1.2",
    voice: "ash",
  });

  const target = resolveLiveTarget({
    context: fakeContext(["openrouter"]),
    savedPreference: loadLivePreference(path),
    env: {},
  });
  assert.equal(target.profile.protocol, "openrouter-gpt-live");
  assert.equal(formatLiveTargetBadge(target), "openrouter/gpt-live-1.2");
});

test("completes providers, models, subcommands, and provider-specific voices", () => {
  const googleVoices = completeLiveArguments("google ");
  assert.ok(googleVoices?.some((item) => item.label === "Puck"));
  const xaiVoices = completeLiveArguments("xai ");
  assert.ok(xaiVoices?.some((item) => item.label === "eve"));
  const useTargets = completeLiveArguments("use openr");
  assert.ok(useTargets?.some((item) => item.value === "use openrouter"));
});

test("discovers voice-capable models from OpenRouter realtime catalog and filters STT/TTS-only", async () => {
  clearOpenRouterCatalogCache();
  const fakeFetch = (async () =>
    new Response(
      JSON.stringify({
        data: [
          {
            id: "openai/gpt-realtime-2.1",
            input_modalities: [{ type: "audio" }],
            output_modalities: [{ type: "audio" }],
            endpoints: [{ event_schema: "openai_realtime" }],
          },
          {
            id: "elevenlabs/scribe-v3-live",
            input_modalities: [{ type: "audio" }],
            output_modalities: [{ type: "text" }],
            endpoints: [{ event_schema: "elevenlabs_scribe" }],
          },
          {
            id: "inworld/inworld-tts-2-realtime",
            input_modalities: [{ type: "text" }],
            output_modalities: [{ type: "audio" }],
            endpoints: [{ event_schema: "inworld_tts" }],
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as unknown as typeof fetch;

  const discovered = await fetchOpenRouterRealtimeModels("test-key", fakeFetch);
  assert.deepEqual(discovered, [
    { id: "openai/gpt-realtime-2.1", eventSchema: "openai_realtime" },
  ]);
  clearOpenRouterCatalogCache();
});
