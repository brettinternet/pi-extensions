import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import {
  AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { LiveSession } from "../../extensions/live-voice/controller.ts";
import { LiveMemory } from "../../extensions/live-voice/live-memory.ts";
import { chooseMemory, transcriptCommand } from "../../extensions/live-voice/memory-ui.ts";
import { LIVE_MODEL, parseLiveServerEvent } from "../../extensions/live-voice/protocol.ts";
import { LiveTranscript } from "../../extensions/live-voice/transcript.ts";
import type { LiveTransportOptions } from "../../extensions/live-voice/transport.ts";

async function withPi(run: (fixture: {
  session: AgentSession;
  pi: ExtensionAPI;
  faux: ReturnType<typeof fauxProvider>;
  writer: LiveTranscript;
  memory: LiveMemory;
}) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), "voice-transcript-"));
  let session: AgentSession | undefined;
  try {
    const faux = fauxProvider({ provider: "local-chat", models: [{ id: "test" }], tokensPerSecond: 100_000 });
    const settingsManager = SettingsManager.inMemory({});
    let pi!: ExtensionAPI;
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [(api) => {
        pi = api;
        api.registerProvider(faux.provider);
      }],
    });
    await resourceLoader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(cwd, "auth.json"), modelsPath: join(cwd, "models.json"), allowModelNetwork: false,
    });
    ({ session } = await createAgentSession({
      cwd, agentDir: cwd, resourceLoader, modelRuntime, settingsManager,
      sessionManager: SessionManager.create(cwd, cwd), model: faux.getModel(), noTools: "builtin",
    }));
    await session.bindExtensions({});
    const ctx = session.extensionRunner.createContext();
    const original = AgentSession.prototype.getContextUsage;
    const writer = LiveTranscript.open(ctx, pi);
    assert.equal(AgentSession.prototype.getContextUsage, original);
    assert.ok(writer);
    const memory = new LiveMemory();
    memory.bind(session.sessionManager);
    memory.set(true);
    memory.saveTranscript = true;
    await run({ session, pi, faux, writer, memory });
  } finally {
    session?.dispose();
    rmSync(cwd, { recursive: true, force: true });
  }
}

function text(message: { content: Message["content"] }): string {
  return typeof message.content === "string" ? message.content :
    message.content.map((block) => block.type === "text" ? block.text : "").join("");
}

test("a voice-only session survives Esc, reopen and a real next model request, exactly once", async () => {
  await withPi(async ({ session, pi, faux, writer, memory }) => {
    const manager = session.sessionManager;
    const file = manager.getSessionFile()!;
    const events: string[] = [];
    session.subscribe((event) => {
      if (event.type === "message_start" || event.type === "message_end") {
        events.push(event.type + ":" + event.message.role);
      }
    });
    let inputEvents = 0;
    pi.on("input", () => { inputEvents++; });
    const connections: LiveTransportOptions[] = [];
    const call = new LiveSession({
      pi, context: session.extensionRunner.createContext(), memory, transcript: writer,
      callbacks: {
        onPhase() {}, onInputLevel() {}, onUserTranscript() {}, onAgentTranscript() {},
        onAttachmentsChanged() {}, onWorkStatus() {}, onPendingUpdatesChanged() {},
        onHandoffRequest: async () => ({ accepted: true }), onTerminal() {},
      },
      createTransport(options) {
        connections.push(options);
        return { async connect() {}, async close() {}, async send() {}, setMuted() {} };
      },
    });
    await call.start();
    const emit = connections[0]!.callbacks.onEvent;
    call.stageTypedNote("reference only");
    emit({ type: "input_transcript.added", item: { text: "not final" } });
    assert.equal(existsSync(file), false);
    const user = "  /quit  is an example.\nChoose indigo.  ";
    const reply = "Understood. 🙂 " + "a ".repeat(8_000) + "\nIndigo it is.  ";
    const turn = parseLiveServerEvent({ type: "turn.done", turn: { role: "user", transcript: user, id: "one" } })!;
    emit(turn);
    emit(turn);
    emit({ type: "output_transcript.added", item: { text: "first draft" } });
    emit({ type: "turn.done", turn: { role: "assistant", transcript: reply } });
    emit({ type: "turn.done", turn: { role: "user", transcript: "  " } });
    assert.equal(existsSync(file), true);
    await call.pause();
    await call.resume();
    emit(turn); // late event from the old transport
    const seed = connections[1]!.instructions;
    assert.equal(seed.split("Choose indigo.").length, 2);
    assert.equal(seed.split("Indigo it is.").length, 2);
    assert.ok(!seed.includes("reference only"));
    connections[1]!.callbacks.onEvent({ type: "input_transcript.added", item: { text: "unfinished" } });
    await call.stop();
    assert.deepEqual(events, ["message_start:user", "message_end:user", "message_start:assistant", "message_end:assistant"]);
    assert.equal(inputEvents, 0);
    assert.equal(faux.state.callCount, 0);
    assert.equal(session.isIdle, true);
    assert.deepEqual(session.messages, manager.buildSessionProjection().messages);

    const opened = SessionManager.open(file);
    const context = opened.buildSessionContext();
    assert.deepEqual(context.model, { provider: "local-chat", modelId: "test" });
    assert.deepEqual(context.messages, session.messages);
    const [first, second] = context.messages;
    assert.equal(context.messages.length, 2);
    assert.ok(first?.role === "user" && second?.role === "assistant");
    assert.equal(text(first), user);
    assert.equal(text(second), reply);
    assert.equal(second.model, LIVE_MODEL);
    assert.equal(second.usage.totalTokens, 0);
    assert.equal(second.stopReason, "stop");

    const sent: Array<[string, string]> = [];
    faux.setResponses([(ctx) => {
      for (const message of ctx.messages) {
        if (message.role === "user" || message.role === "assistant") sent.push([message.role, text(message)]);
      }
      return fauxAssistantMessage("Indigo.");
    }]);
    await session.prompt("What color?");
    assert.equal(faux.state.callCount, 1);
    assert.equal(inputEvents, 1);
    assert.deepEqual(sent, [["user", user], ["assistant", reply], ["user", "What color?"]]);
    assert.equal(session.getLastAssistantText(), "Indigo.");
  });
});

test("a busy run is not steered, pending speech survives and is not duplicated on reconnect", async () => {
  await withPi(async ({ session, faux, writer, memory }) => {
    const manager = session.sessionManager;
    const snapshots: string[] = [];
    const record = (role: "user" | "assistant", value: string) =>
      writer.record(role, value, memory.remember(role, value));
    faux.setResponses([() => {
      record("user", "remember violet");
      record("assistant", "violet saved");
      snapshots.push(memory.instructions(manager, []));
      snapshots.push(JSON.stringify(manager.buildSessionProjection().messages));
      return fauxAssistantMessage("Finished coding.");
    }]);
    await session.prompt("Work on this");
    assert.equal(faux.state.callCount, 1);
    assert.match(snapshots[0]!, /remember violet/);
    assert.doesNotMatch(snapshots[1]!, /remember violet/);
    const turns = session.messages.filter((m) => m.role === "user" || m.role === "assistant");
    assert.deepEqual(turns.map(text), ["Work on this", "Finished coding.", "remember violet", "violet saved"]);
    assert.equal(memory.instructions(manager, []).split("remember violet").length, 2);
    const voice = manager.getBranch().filter((e) => e.type === "message" && "liveVoice" in e.message);
    manager.appendContextEdit(voice[0]!.id, null);
    manager.appendContextEdit(voice[1]!.id, { content: "edited" });
    const seed = memory.instructions(manager, []);
    assert.doesNotMatch(seed, /violet/);
    assert.match(seed, /edited/);
    memory.set(false);
    record("user", "don't send this back");
    assert.equal(memory.instructions(manager, []), "");
    assert.equal(manager.buildSessionProjection().messages.at(-1)?.role, "user");
  });
});

test("speech during a tool call waits for the coding run, never splitting or steering it", async () => {
  await withPi(async ({ session, pi, faux, writer }) => {
    pi.registerTool({
      name: "local_check", label: "Local test", description: "Offline test", parameters: Type.Object({}),
      async execute() {
        writer.record("user", "spoken while running");
        writer.record("assistant", "recorded after completion");
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    });
    pi.setActiveTools(["local_check"]);
    const requests: string[][] = [];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("local_check", {}), { stopReason: "toolUse" }),
      (ctx) => {
        requests.push(ctx.messages.map((m) => m.role).filter((r) => r !== "system"));
        return fauxAssistantMessage("Tool finished.");
      },
    ]);
    await session.prompt("Run the local check");
    assert.equal(faux.state.callCount, 2);
    assert.deepEqual(requests, [["user", "assistant", "toolResult"]]);
    assert.deepEqual(session.messages.filter((m) => m.role !== "system").map((m) => m.role),
      ["user", "assistant", "toolResult", "assistant", "user", "assistant"]);
    assert.equal(session.getLastAssistantText(), "recorded after completion");
  });
});

test("a failed append retries without duplicating or normalizing identical utterances", async () => {
  await withPi(async ({ session, writer, memory }) => {
    const sm = session.sessionManager;
    const append = sm.appendMessage;
    sm.appendMessage = () => { throw new Error("not writable"); };
    writer.record("user", "same", memory.remember("user", "same"));
    assert.equal(writer.pending, 1);
    assert.equal(sm.buildSessionProjection().messages.length, 0);
    sm.appendMessage = append;
    writer.record("user", "same", memory.remember("user", "same"));
    writer.flush();
    assert.equal(writer.pending, 0);
    assert.deepEqual(memory.rows(sm).map((row) => row.text), ["same", "same"]);
    assert.deepEqual(session.messages.map((m) => m.role), ["user", "user"]);
  });
});

for (const action of ["steer", "followUp"] as const) {
  test(`voice turns precede the next typed ${action}, even before settlement`, async () => {
    await withPi(async ({ session, faux, writer }) => {
      const received: string[][] = [];
      faux.setResponses([
        async (context) => {
          received.push(context.messages.filter((m) => m.role !== "system").map(text));
          writer.record("user", "Which path?");
          writer.record("assistant", "Plan B.");
          await session[action]("Do that");
          return fauxAssistantMessage("Finished.");
        },
        (context) => {
          received.push(context.messages.filter((m) => m.role !== "system").map(text));
          return fauxAssistantMessage("Doing plan B.");
        },
      ]);
      await session.prompt("Initial task");
      assert.deepEqual(received, [
        ["Initial task"],
        ["Initial task", "Finished.", "Which path?", "Plan B.", "Do that"],
      ]);
      assert.equal(faux.state.callCount, 2);
      assert.deepEqual(session.messages, session.sessionManager.buildSessionProjection().messages);
    });
  });
}

test("newly saved turns remain available after a full memory-only call", async () => {
  await withPi(async ({ session, writer, memory }) => {
    for (let i = 0; i < 40; i++) memory.remember("user", "previous " + i);
    writer.record("user", "newest", memory.remember("user", "newest"));
    const rows = memory.rows(session.sessionManager);
    assert.equal(rows.length, 40);
    assert.equal(rows.at(-1)?.text, "newest");
    assert.equal(rows[0]?.text, "previous 1");
  });
});

test("leaving a branch while busy never drains buffered turns onto another branch", async () => {
  await withPi(async ({ session, faux, writer }) => {
    faux.setResponses([() => {
      writer.record("user", "old branch");
      writer.close();
      return fauxAssistantMessage("Done.");
    }]);
    await session.prompt("Start");
    writer.flush();
    writer.record("user", "stale");
    assert.doesNotMatch(JSON.stringify(session.messages), /old branch|stale/);
  });
});

test("consent is per direction and resets with the session; Esc never opts in", async () => {
  const memory = new LiveMemory();
  let selection: string | undefined;
  const sm = SessionManager.inMemory();
  const ctx = {
    mode: "tui", sessionManager: sm,
    ui: { select: async (_: string, choices: string[]) => choices.find((c) => selection && c.startsWith(selection)), notify() {} },
  } as unknown as ExtensionContext;
  assert.equal(await chooseMemory(memory, ctx), false);
  assert.equal(memory.saveTranscript, undefined);
  selection = "Save voice";
  assert.equal(await chooseMemory(memory, ctx), true);
  assert.equal(memory.enabled, false);
  assert.equal(memory.saveTranscript, true);
  transcriptCommand(memory, ctx, "off");
  assert.equal(memory.saveTranscript, false);
  sm.newSession();
  selection = "Share recent";
  assert.equal(await chooseMemory(memory, ctx), true);
  assert.equal(memory.enabled, true);
  assert.equal(memory.saveTranscript, false);
  sm.newSession();
  selection = "Both";
  assert.equal(await chooseMemory(memory, ctx), true);
  assert.equal(memory.enabled, true);
  assert.equal(memory.saveTranscript, true);
});

test("an incompatible host leaves the SDK intact and warns without writing", () => {
  const original = AgentSession.prototype.getContextUsage;
  let warning = "";
  const ctx = {
    sessionManager: SessionManager.inMemory(), getContextUsage() { throw new Error("unavailable"); },
    ui: { notify(message: string) { warning = message; } },
  } as unknown as ExtensionContext;
  assert.equal(LiveTranscript.open(ctx, {} as ExtensionAPI), undefined);
  assert.equal(AgentSession.prototype.getContextUsage, original);
  assert.match(warning, /unavailable/);
  assert.equal(ctx.sessionManager.getEntries().length, 0);
});
