import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { LiveMemory, MAX_HISTORY } from "../../extensions/live-voice/live-memory.ts";
import { chooseMemory, memoryCommand } from "../../extensions/live-voice/memory-ui.ts";

function user(text: string) {
  return { role: "user" as const, content: text, timestamp: Date.now() };
}

test("use Pi's active projection after branching, compaction, replacement and removal", () => {
  const sm = SessionManager.inMemory();
  const root = sm.appendMessage(user("before compaction"));
  sm.appendMessage(user("abandoned branch"));
  sm.branch(root);
  const kept = sm.appendMessage(user("superseded"));
  sm.appendCompaction("The sample is blue", kept, 900);
  sm.appendContextEdit(kept, { content: "Use navy" });
  const deleted = sm.appendMessage(fauxAssistantMessage("removed"));
  sm.appendContextEdit(deleted, null);
  sm.appendMessage(fauxAssistantMessage("intermediate", { stopReason: "toolUse" }));
  sm.appendMessage(fauxAssistantMessage("incomplete", { stopReason: "aborted" }));
  sm.appendMessage({
    role: "toolResult", toolCallId: "test", toolName: "fixture", content: [fauxText("tool output")],
    isError: false, timestamp: Date.now(),
  });
  sm.appendMessage({ ...user(""), content: [fauxText("Sketch"), { type: "image", data: "image", mimeType: "image/png" }] });
  sm.appendCustomMessageEntry("other", "unrelated extension", true);
  sm.appendCustomMessageEntry("pi-live-voice-delegation", [fauxText("Check it"), fauxText("attached note")], true);
  sm.appendMessage(fauxAssistantMessage([fauxThinking("reasoning"), fauxText("Done")]));

  const memory = new LiveMemory();
  memory.bind(sm);
  memory.set(true);
  assert.deepEqual(memory.rows(sm).map(({ text }) => text), [
    "The sample is blue", "Use navy", "Sketch", "Check it", "Done",
  ]);
});

test("reserve room for the latest result and keep complete JSON records within the budget", () => {
  const sm = SessionManager.inMemory();
  const memory = new LiveMemory();
  memory.bind(sm);
  memory.set(true);
  memory.pin("Decision: maple");
  for (let i = 0; i < 80; i++) {
    sm.appendMessage(user(`message ${i} ${'"'.repeat(600)}`));
    memory.remember("user", `voice ${i} ${"😀".repeat(600)}`);
  }
  const updates = Array.from({ length: 20 }, (_, i) => `${"x".repeat(20_000)} result ${i}`);
  const rows = memory.rows(sm, updates);
  const json = JSON.stringify(rows);
  assert.ok(json.length <= MAX_HISTORY);
  assert.match(json, /Decision: maple/);
  assert.match(json, /message 79/);
  assert.match(json, /voice 79/);
  assert.match(json, /result 19/);
  assert.doesNotMatch(json, /message 0 |voice 0 |\\ud[89ab][0-9a-f]{2}/i);
});

test("preview does not opt in, forgetting leaves Pi history intact and another session starts unshared", async () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage(user("Branch decision"));
  sm.appendMessage(user("password: example"));
  const memory = new LiveMemory();
  const ctx = {
    mode: "tui", sessionManager: sm,
    ui: { notify() {}, select: async () => undefined, editor: async () => "Pinned" },
  } as unknown as ExtensionContext;
  assert.equal(await chooseMemory(memory, ctx), false);
  assert.deepEqual(memory.rows(sm, [], true).map(({ text }) => text), ["Branch decision"]);
  assert.equal(memory.instructions(sm, []), "");
  await memoryCommand(memory, ctx, "on");
  await memoryCommand(memory, ctx, "note");
  memory.remember("user", "Approve.");
  memory.remember("user", "Spoken detail");
  assert.deepEqual(memory.rows(sm).map(({ text }) => text), ["Pinned", "Branch decision", "Spoken detail"]);
  await memoryCommand(memory, ctx, "forget");
  assert.deepEqual(memory.rows(sm).map(({ text }) => text), ["Branch decision"]);
  await memoryCommand(memory, ctx, "off");
  assert.equal(memory.instructions(sm, []), "");
  await memoryCommand(memory, ctx, "on");
  memory.remember("user", "Old call");
  assert.equal(memory.instructions(SessionManager.inMemory(), []), "");
  assert.equal(memory.enabled, undefined);
  assert.equal(memory.instructions(sm, []), "");
});
