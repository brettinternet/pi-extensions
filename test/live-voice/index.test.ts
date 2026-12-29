import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import piLiveVoice, {
  combineRestoredDrafts,
  LIVE_MODEL_FLAG,
  LIVE_PROVIDER_FLAG,
  LIVE_TRANSCRIPT_LIMIT_FLAG,
  LIVE_VOICE_FLAG,
  parseTranscriptLimit,
} from "../../extensions/live-voice/index.ts";

test("restores pre-live drafts and pending notes in a deterministic order", () => {
  assert.equal(combineRestoredDrafts("draft", "typed note"), "draft\n\ntyped note");
  assert.equal(
    combineRestoredDrafts("draft", "typed note", "unfinished"),
    "draft\n\ntyped note\n\nunfinished",
  );
  assert.equal(combineRestoredDrafts("", "typed note"), "typed note");
});

test("parses the live transcript limit as a positive safe integer", () => {
  assert.equal(parseTranscriptLimit(undefined), 4);
  assert.equal(parseTranscriptLimit(" 12 "), 12);

  for (const value of ["", "0", "-1", "1.5", "1e2", "9007199254740992", false]) {
    assert.throws(
      () => parseTranscriptLimit(value),
      /--live-transcript-limit must be a positive integer/,
    );
  }
});

test("registers live flags and rejects invalid transcript limits before voice starts", async () => {
  const registeredFlags = new Map<
    string,
    Parameters<ExtensionAPI["registerFlag"]>[1]
  >();
  let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  let memory: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  let transcript: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
  const flagValues: Record<string, string | undefined> = {
    [LIVE_TRANSCRIPT_LIMIT_FLAG]: "not-a-number",
  };
  const notifications: string[] = [];
  let editorChanged = false;
  const pi = {
    registerFlag: (name: string, options: Parameters<ExtensionAPI["registerFlag"]>[1]) => {
      registeredFlags.set(name, options);
    },
    getFlag: (name: string) => flagValues[name],
    registerCommand: (name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
      if (name === "live") command = options;
      if (name === "live-memory") memory = options;
      if (name === "live-transcript") transcript = options;
    },
    registerShortcut: () => {},
    on: () => {},
    events: { on: () => () => {} },
  } as unknown as ExtensionAPI;

  piLiveVoice(pi);

  assert.deepEqual(registeredFlags.get(LIVE_TRANSCRIPT_LIMIT_FLAG), {
    type: "string",
    description: "Number of live transcript utterances to retain",
    default: "4",
  });
  assert.ok(memory);
  assert.ok(transcript);
  assert.deepEqual(await transcript.getArgumentCompletions?.("o"), [
    { value: "on", label: "on" }, { value: "off", label: "off" },
  ]);
  assert.ok(registeredFlags.has(LIVE_PROVIDER_FLAG));
  assert.ok(registeredFlags.has(LIVE_MODEL_FLAG));
  assert.ok(registeredFlags.has(LIVE_VOICE_FLAG));
  assert.deepEqual(command!.getArgumentCompletions?.("mar"), [
    { value: "marin", label: "marin", description: "Realtime voice" },
  ]);
  assert.deepEqual(command!.getArgumentCompletions?.("sol"), [
    { value: "sol", label: "sol", description: "Default voice" },
  ]);
  const orVoices = await command!.getArgumentCompletions?.("openrouter ");
  assert.ok(orVoices?.some((item) => item.label === "marin"));

  const context = {
    mode: "tui",
    ui: {
      notify: (message: string) => notifications.push(message),
      getEditorComponent: () => undefined,
      getEditorText: () => "",
      setEditorComponent: () => {
        editorChanged = true;
      },
      setEditorText: () => {
        editorChanged = true;
      },
      setStatus: () => {
        editorChanged = true;
      },
    },
  } as unknown as ExtensionCommandContext;
  await command!.handler("", context);

  assert.deepEqual(notifications, [
    "--live-transcript-limit must be a positive integer",
  ]);
  assert.equal(editorChanged, false);
});
