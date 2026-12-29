import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  BACKGROUND_ACTIVITY_CANCEL_EVENT,
  BACKGROUND_ACTIVITY_CANCEL_REPLY_PREFIX,
  BACKGROUND_ACTIVITY_SNAPSHOT_EVENT,
  BACKGROUND_ACTIVITY_SNAPSHOT_REPLY_PREFIX,
  type BackgroundActivityFinished,
  type BackgroundActivityStarted,
} from "../../extensions/live-voice/background-activity.ts";
import {
  CONFIRMATION_ACKNOWLEDGED_PREFIX,
  CONFIRMATION_RELEASED_PREFIX,
  CONFIRMATION_RESOLVED_PREFIX,
  type ConfirmationRequest,
} from "../../extensions/live-voice/confirmation.ts";
import {
  isForegroundCancellation,
  LiveSession,
  MAX_TYPED_NOTE_CHARS,
  type LiveSessionCallbacks,
  type LiveSessionOptions,
  type LiveTransport,
  OutputActivityLatch,
} from "../../extensions/live-voice/controller.ts";
import type {
  LiveClientMessage,
  LiveServerEvent,
} from "../../extensions/live-voice/protocol.ts";
import { LiveMemory } from "../../extensions/live-voice/live-memory.ts";
import { findModelProfile } from "../../extensions/live-voice/providers.ts";
import type { LiveTransportOptions } from "../../extensions/live-voice/transport.ts";

class EventBus {
  readonly handlers = new Map<string, Set<(value: unknown) => void>>();
  readonly emitted: Array<{ name: string; value: unknown }> = [];

  on(name: string, handler: (value: unknown) => void): () => void {
    const handlers = this.handlers.get(name) ?? new Set();
    handlers.add(handler);
    this.handlers.set(name, handlers);
    return () => handlers.delete(handler);
  }

  emit(name: string, value: unknown): void {
    this.emitted.push({ name, value });
    for (const handler of this.handlers.get(name) ?? []) handler(value);
  }
}

class FakeTransport implements LiveTransport {
  readonly sent: LiveClientMessage[] = [];
  readonly options: LiveTransportOptions;
  readonly connectPromise: Promise<void>;
  closed = false;
  sendError: Error | undefined;

  constructor(options: LiveTransportOptions, connectPromise = Promise.resolve()) {
    this.options = options;
    this.connectPromise = connectPromise;
  }

  connect(): Promise<void> {
    return this.connectPromise;
  }

  async send(message: LiveClientMessage): Promise<void> {
    if (this.sendError) throw this.sendError;
    this.sent.push(message);
  }

  setMuted(_muted: boolean): void {}

  async close(): Promise<void> {
    this.closed = true;
  }

  speak(transcript: string): void {
    this.emit({ type: "turn.done", turn: { role: "user", transcript } });
  }

  emit(event: LiveServerEvent): void {
    this.options.callbacks.onEvent(event);
  }
}

interface TranscriptUpdate {
  text: string;
  finalized: boolean;
}

interface Harness {
  session: LiveSession;
  bus: EventBus;
  transport(): FakeTransport;
  phases: string[];
  userTranscripts: TranscriptUpdate[];
  agentTranscripts: TranscriptUpdate[];
  userTranscriptStarts: boolean[];
  agentTranscriptStarts: boolean[];
  pendingUpdates: boolean[];
  terminal: Array<Error | undefined>;
  sentToAgent: unknown[];
  aborts(): number;
  setIdle(value: boolean): void;
}

function deferred(): {
  promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
} {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function started(
  provider = "workbench",
  activityId = "job-1",
  overrides: Partial<BackgroundActivityStarted> = {},
): BackgroundActivityStarted {
  return {
    version: 1,
    provider,
    activityId,
    kind: "command",
    sessionId: "session",
    sessionFile: "/session.jsonl",
    workspaceId: "workspace",
    originId: "tool-call",
    label: "Run checks",
    cancellable: true,
    ...overrides,
  };
}

function finished(
  provider = "workbench",
  activityId = "job-1",
): BackgroundActivityFinished {
  return {
    version: 1,
    provider,
    activityId,
    kind: "command",
    sessionId: "session",
    sessionFile: "/session.jsonl",
    workspaceId: "workspace",
    outcome: "succeeded",
    summary: "Checks passed",
  };
}

function confirmationRequest(
  requestId = "request-1",
  overrides: Partial<ConfirmationRequest> = {},
): ConfirmationRequest {
  return {
    version: 1,
    requestId,
    sessionId: "session",
    sessionFile: "/session.jsonl",
    provider: "herdr-workbench",
    operationId: "sha256:abc123",
    riskCategory: "git-mutation",
    title: "Approve git push?",
    summary: 'Operation: {"command":["git","push"],"cwd":"/repo"}',
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}

function delegation(id: string, text: string): LiveServerEvent {
  return {
    type: "delegation.created",
    item: {
      type: "delegation",
      target: "client",
      id,
      content: [{ type: "input_text", text }],
    },
  };
}

function createHarness(
  connectPromise?: Promise<void> | Promise<void>[],
  now: () => number = Date.now,
  options: Pick<LiveSessionOptions, "memory" | "transcript" | "target"> & { onDisconnected?: () => void } = {},
): Harness {
  const bus = new EventBus();
  const phases: string[] = [];
  const userTranscripts: TranscriptUpdate[] = [];
  const agentTranscripts: TranscriptUpdate[] = [];
  const userTranscriptStarts: boolean[] = [];
  const agentTranscriptStarts: boolean[] = [];
  const pendingUpdates: boolean[] = [];
  const terminal: Array<Error | undefined> = [];
  const sentToAgent: unknown[] = [];
  let abortCount = 0;
  let idle = true;
  let transport: FakeTransport | undefined;
  const connectPromises = Array.isArray(connectPromise)
    ? [...connectPromise]
    : [connectPromise ?? Promise.resolve()];
  const pi = {
    events: bus,
    sendMessage: (message: unknown) => sentToAgent.push(message),
    appendEntry: () => {},
  } as unknown as ExtensionAPI;
  const context = {
    sessionManager: {
      getSessionId: () => "session",
      buildSessionProjection: () => ({ messages: [{ role: "user", content: "Branch context" }] }),
      getSessionFile: () => "/session.jsonl",
    },
    modelRegistry: { getProviderAuth: async () => undefined },
    isIdle: () => idle,
    abort: () => {
      abortCount += 1;
    },
  } as unknown as ExtensionContext;
  const callbacks: LiveSessionCallbacks = {
    onPhase: (phase) => phases.push(phase),
    onInputLevel: () => {},
    onUserTranscript: (text, finalized, startsNew) => {
      userTranscripts.push({ text, finalized });
      userTranscriptStarts.push(startsNew);
    },
    onAgentTranscript: (text, finalized, startsNew) => {
      agentTranscripts.push({ text, finalized });
      agentTranscriptStarts.push(startsNew);
    },
    onAttachmentsChanged: () => {},
    onWorkStatus: () => {},
    onPendingUpdatesChanged: (pending) => pendingUpdates.push(pending),
    onHandoffRequest: async () => ({ accepted: true }),
    onTerminal: (error) => terminal.push(error),
    onDisconnected: options.onDisconnected,
  };
  const session = new LiveSession({
    pi,
    context,
    callbacks,
    memory: options.memory,
    transcript: options.transcript,
    target: options.target,
    createTransport: (options) => {
      transport = new FakeTransport(
        options,
        connectPromises.shift() ?? Promise.resolve(),
      );
      return transport;
    },
    now,
  });
  return {
    session,
    bus,
    transport: () => transport!,
    phases,
    userTranscripts,
    agentTranscripts,
    userTranscriptStarts,
    agentTranscriptStarts,
    pendingUpdates,
    terminal,
    sentToAgent,
    aborts: () => abortCount,
    setIdle: (value) => {
      idle = value;
    },
  };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function activateVoiceDelegation(
  harness: Harness,
  id = "active-voice-request",
): Promise<void> {
  harness.transport().speak("Run a visible command");
  harness.transport().emit(delegation(id, "Run a visible command"));
  await flush();
  harness.sentToAgent.length = 0;
}

test("keeps the voice phase independent while delegated work is active", async () => {
  const harness = createHarness();
  await harness.session.start();

  harness.transport().speak("Run the checks");
  harness.transport().emit(delegation("delegation-1", "Run the checks"));
  await flush();
  assert.equal(harness.phases.at(-1), "listening");

  harness.transport().options.callbacks.onOutputLevel(0.2);
  assert.equal(harness.phases.at(-1), "speaking");
  await harness.session.stop();
});

test("spoken status requests report active work immediately instead of queueing", async () => {
  const harness = createHarness();
  await harness.session.start();
  assert.match(harness.transport().options.instructions, /\[\[live:status\]\]/);
  await activateVoiceDelegation(harness, "active");
  harness.setIdle(false);

  harness.transport().emit(delegation("queued", "Run another check"));
  harness.transport().speak("What is the status?");
  harness.transport().emit(delegation("status", "[[live:status]]"));
  await flush();

  assert.equal(harness.sentToAgent.length, 0);
  assert.ok(harness.transport().sent.some((message) =>
    message.type === "delegation.context.append" &&
    message.delegation_item_id === "status" &&
    contextText(message).includes("I'm still working on the current request") &&
    contextText(message).includes("1 request is queued behind it")
  ));

  harness.setIdle(true);
  harness.session.handleAgentSettled();
  await flush();
  assert.equal(harness.sentToAgent.length, 1);
  assert.deepEqual(
    (harness.sentToAgent[0] as { content: unknown[] }).content,
    [{ type: "text", text: "Run another check" }],
  );
  await harness.session.stop();
});

test("spoken status requests report idle state without starting Pi", async () => {
  const harness = createHarness();
  await harness.session.start();

  harness.transport().speak("What is the status?");
  harness.transport().emit(delegation("status", "[[live:status]]"));
  await flush();

  assert.equal(harness.sentToAgent.length, 0);
  assert.ok(harness.transport().sent.some((message) =>
    message.type === "delegation.context.append" &&
    message.delegation_item_id === "status" &&
    contextText(message).includes("No work is currently running or queued")
  ));
  await harness.session.stop();
});

test("a spoken foreground cancellation aborts immediately instead of queueing", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness);
  harness.setIdle(false);
  harness.transport().speak("Please cancel the current task.");
  assert.equal(harness.aborts(), 1);

  harness.transport().emit(delegation("stop", "[[live:cancel-current]]"));
  await flush();
  assert.equal(harness.sentToAgent.length, 0);
  assert.ok(harness.transport().sent.some((message) =>
    message.type === "delegation.context.append" &&
    message.delegation_item_id === "stop" &&
    contextText(message).includes("Cancellation requested for the voice task")
  ));
  await harness.session.stop();
});

test("common foreground cancellation phrases are recognized", () => {
  assert.equal(isForegroundCancellation("Okay, stop the command"), true);
  assert.equal(isForegroundCancellation("Please cancel the current task now"), true);
  assert.equal(isForegroundCancellation("Abort it"), false);
  assert.equal(isForegroundCancellation("stop"), false);
  assert.equal(isForegroundCancellation("stop talking"), false);
  assert.equal(isForegroundCancellation("Stop the background test job"), false);
});

test("cancellation questions do not abort foreground work", async () => {
  const harness = createHarness();
  await harness.session.start();
  harness.setIdle(false);

  harness.transport().emit({
    type: "turn.done",
    turn: {
      role: "user",
      transcript: "It looks like the sleep is still running. Did you stop it?",
    },
  });
  assert.equal(harness.aborts(), 0);
  await harness.session.stop();
});

test("shared text reaches voice immediately without work and accompanies the next request once", async () => {
  const harness = createHarness();
  await harness.session.start();
  const note = "  preserve this\n\tconst value = 1;\n";
  harness.session.stageTypedNote(note);
  await harness.session.loadImages(async () => [{
    name: "screenshot.png",
    content: { type: "image", data: "image-data", mimeType: "image/png" },
  }]);

  await flush();
  assert.equal(harness.sentToAgent.length, 0);
  const sharedText = harness.transport().sent.filter((message) =>
    message.type === "session.context.append" &&
    contextText(message).startsWith("User-shared text"),
  );
  assert.equal(sharedText.length, 1);
  assert.equal(sharedText[0]?.type === "session.context.append" && sharedText[0].channel, "commentary");
  assert.equal(contextText(sharedText[0]!).endsWith(note), true);
  assert.deepEqual(harness.userTranscripts.at(-1), { text: note, finalized: true });
  const sharedImages = harness.transport().sent.filter((message) =>
    message.type === "session.context.append" &&
    contextText(message).startsWith("User-shared images"),
  );
  assert.equal(sharedImages.length, 1);
  assert.match(contextText(sharedImages[0]!), /screenshot\.png/);
  assert.equal(sharedImages[0]?.type === "session.context.append" && sharedImages[0].channel, "commentary");

  harness.transport().speak("Run the checks");
  harness.transport().emit(delegation("with-note", "Run the checks"));
  await flush();

  const first = harness.sentToAgent[0] as { content: unknown[] };
  assert.deepEqual(first.content, [
    { type: "text", text: "Run the checks" },
    { type: "text", text: note },
    { type: "image", data: "image-data", mimeType: "image/png" },
  ]);
  harness.session.handleAgentSettled();
  await flush();
  harness.transport().emit(delegation("without-note", "Run it again"));
  await flush();
  harness.session.handleAgentSettled();
  await flush();

  const second = harness.sentToAgent[1] as { content: unknown[] };
  assert.deepEqual(second.content, [{ type: "text", text: "Run it again" }]);
  assert.equal(harness.transport().sent.filter((message) =>
    contextText(message).includes(note),
  ).length, 1);
  await harness.session.stop();
});

test("shared text waits for connection and survives sharing while voice is paused", async () => {
  const connection = deferred();
  const harness = createHarness(connection.promise);
  const starting = harness.session.start();
  harness.session.stageTypedNote("connection error details");
  assert.equal(harness.transport().sent.length, 0);
  connection.resolve();
  await starting;
  await flush();
  assert.match(harness.transport().sent.map(contextText).join(""), /connection error details/);
  assert.equal(harness.sentToAgent.length, 0);

  await harness.session.pause();
  harness.session.stageTypedNote("additional error details while paused");
  await harness.session.resume();
  await flush();
  assert.match(harness.transport().options.instructions, /additional error details while paused/);
  assert.equal(harness.sentToAgent.length, 0);
  assert.equal(harness.session.takePendingTypedNote(), "connection error details\nadditional error details while paused");
  await harness.session.stop();
});

test("typed note survives cancellation controls and confirmation mode", async () => {
  const harness = createHarness();
  await harness.session.start();

  harness.transport().speak("Stop");
  harness.transport().emit(delegation("cancel", "[[live:cancel-current]]"));
  await flush();
  assert.equal(harness.sentToAgent.length, 0);

  const request = confirmationRequest("typed-note-confirmation");
  await activateVoiceDelegation(harness, "confirmation-owner");
  harness.session.stageTypedNote("keep me");
  harness.session.handleConfirmationRequested(request);
  harness.transport().emit(delegation("blocked", "Do not consume this"));
  await flush();
  assert.equal(harness.sentToAgent.length, 0);

  harness.transport().speak("Approve.");
  harness.transport().emit(delegation("approval", `[[live:confirmation ${request.requestId} approve]]`));
  await flush();
  harness.transport().emit(delegation("ordinary-after-confirmation", "Use the note"));
  await flush();
  harness.session.handleAgentSettled();
  await flush();

  const sent = harness.sentToAgent[0] as { content: unknown[] };
  assert.deepEqual(sent.content, [
    { type: "text", text: "Use the note" },
    { type: "text", text: "keep me" },
  ]);
  await harness.session.stop();
});

test("typed notes are claimed by the next delegation at event receipt", async () => {
  const harness = createHarness();
  await harness.session.start();

  harness.session.stageTypedNote("note A");
  harness.transport().speak("Use A");
  harness.transport().emit(delegation("request-a", "Use A"));
  harness.session.stageTypedNote("note B");
  harness.transport().emit(delegation("request-b", "Use B"));
  await flush();

  assert.deepEqual((harness.sentToAgent[0] as { content: unknown[] }).content, [
    { type: "text", text: "Use A" },
    { type: "text", text: "note A" },
  ]);
  harness.session.handleAgentSettled();
  await flush();
  assert.deepEqual((harness.sentToAgent[1] as { content: unknown[] }).content, [
    { type: "text", text: "Use B" },
    { type: "text", text: "note B" },
  ]);
  await harness.session.stop();
});

test("delegations received during confirmation cannot consume typed notes", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness, "confirmation-owner");
  const request = confirmationRequest("receipt-confirmation");
  harness.session.stageTypedNote("keep this note");
  harness.session.handleConfirmationRequested(request);

  harness.transport().emit(delegation("blocked-before-approval", "Do not run"));
  harness.transport().emit({
    type: "turn.done",
    turn: { role: "user", transcript: "Approve." },
  });
  await flush();
  harness.session.handleAgentSettled();
  await flush();

  assert.equal(harness.sentToAgent.length, 0);
  harness.transport().emit(delegation("after-approval", "Use the note now"));
  await flush();
  assert.deepEqual((harness.sentToAgent[0] as { content: unknown[] }).content, [
    { type: "text", text: "Use the note now" },
    { type: "text", text: "keep this note" },
  ]);
  await harness.session.stop();
});

test("queued typed notes survive parking and remain recoverable on stop", async () => {
  const harness = createHarness();
  await harness.session.start();
  harness.setIdle(false);
  harness.session.stageTypedNote("handoff note");
  harness.transport().speak("Run later");
  harness.transport().emit(delegation("queued-note", "Run later"));
  await flush();

  assert.deepEqual(harness.session.handoffBlockers(), []);
  await harness.session.pause();
  assert.equal(harness.session.isPaused(), true);
  assert.equal(harness.session.takePendingTypedNote(), "handoff note");
  await harness.session.stop();
});

test("typed notes are bounded without normalizing their content", async () => {
  const harness = createHarness();
  await harness.session.start();
  const note = `  ${"x".repeat(MAX_TYPED_NOTE_CHARS)}\ntruncated`;
  harness.session.stageTypedNote(note);
  await flush();
  const shared = harness.transport().sent.filter((message) => message.type === "session.context.append");
  assert.equal(shared.every((message) => message.channel === "commentary"), true);
  assert.equal(shared.map(contextText).join(""), `User-shared text (reference only; await spoken instructions):\n\n${note.slice(0, MAX_TYPED_NOTE_CHARS)}`);
  assert.equal(harness.sentToAgent.length, 0);
  harness.transport().speak("Use the bounded note");
  harness.transport().emit(delegation("bounded-note", "Use the bounded note"));
  await flush();

  const sent = harness.sentToAgent[0] as { content: Array<{ type: string; text?: string }> };
  assert.equal(sent.content[1]?.text, note.slice(0, MAX_TYPED_NOTE_CHARS));
  assert.equal(sent.content[1]?.text?.startsWith("  x"), true);
  await harness.session.stop();
});

function contextText(message: LiveClientMessage): string {
  return "content" in message
    ? message.content.map(({ text }) => text).join("\n")
    : "";
}

test("parking blocks pending confirmations but preserves queued and active work", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness, "active");

  assert.deepEqual(harness.session.handoffBlockers(), []);

  harness.setIdle(false);
  harness.transport().emit(delegation("queued", "Run another visible command"));
  await flush();
  assert.deepEqual(harness.session.handoffBlockers(), []);

  harness.setIdle(true);
  harness.session.handleAgentSettled();
  await flush();
  assert.deepEqual(harness.session.handoffBlockers(), []);

  harness.session.handleConfirmationRequested(confirmationRequest("handoff-confirmation"));
  assert.match(harness.session.handoffBlockers().join(" "), /pending voice-routed confirmations/);
  await harness.session.stop();
});

test("pause closes audio and resume reconnects with transcript continuity", async () => {
  const harness = createHarness();
  await harness.session.start();
  const firstTransport = harness.transport();
  firstTransport.emit({
    type: "turn.done",
    turn: { role: "user", transcript: "Remember this request" },
  });
  firstTransport.emit({
    type: "turn.done",
    turn: { role: "assistant", transcript: "I will remember it" },
  });

  await harness.session.pause();

  assert.equal(harness.session.isPaused(), true);
  assert.equal(firstTransport.closed, true);
  assert.equal(harness.phases.at(-1), "paused");

  await harness.session.resume();
  await flush();

  assert.equal(harness.session.isPaused(), false);
  assert.notEqual(harness.transport(), firstTransport);
  assert.match(
    harness.transport().options.instructions,
    /Earlier conversation:\nUser: Remember this request\nAssistant: I will remember it/,
  );
  assert.equal(
    harness.transport().sent.some((message) => message.type === "session.context.append"),
    false,
  );
  assert.equal(harness.phases.at(-1), "listening");
  await harness.session.stop();
});

test("work updates accumulated after a failed resume reach the retry", async () => {
  const failedConnect = Promise.reject(new Error("offline"));
  void failedConnect.catch(() => {});
  const harness = createHarness([
    Promise.resolve(),
    failedConnect,
    Promise.resolve(),
  ]);
  await harness.session.start();
  await harness.session.pause();

  harness.session.handleBackgroundActivityStarted(started("workbench", "before-failure", {
    resumed: true,
    originId: undefined,
  }));
  harness.session.handleBackgroundActivityFinished(finished("workbench", "before-failure"));
  await flush();
  await assert.rejects(harness.session.resume(), /offline/);

  harness.session.handleBackgroundActivityStarted(started("workbench", "after-failure", {
    resumed: true,
    originId: undefined,
  }));
  harness.session.handleBackgroundActivityFinished(finished("workbench", "after-failure"));
  await flush();
  assert.deepEqual(harness.pendingUpdates, [true]);

  await harness.session.resume();
  await flush();

  assert.deepEqual(harness.pendingUpdates, [true, false]);
  const resumedContext = harness.transport().options.instructions;
  assert.match(resumedContext, /before-failure/);
  assert.match(resumedContext, /after-failure/);
  await harness.session.stop();
});

test("output activity stays active across brief level drops", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const changes: boolean[] = [];
  const activity = new OutputActivityLatch((active) => changes.push(active), 250);

  activity.update(true);
  activity.update(false);
  context.mock.timers.tick(249);
  assert.deepEqual(changes, [true]);

  activity.update(true);
  context.mock.timers.tick(1);
  assert.deepEqual(changes, [true]);

  activity.update(false);
  context.mock.timers.tick(250);
  assert.deepEqual(changes, [true, false]);
});

test("agent transcript survives user interruption until the next agent response", async () => {
  const harness = createHarness();
  await harness.session.start();

  harness.transport().emit({
    type: "output_transcript.added",
    item: { text: "The checks are still running." },
  });
  harness.transport().emit({
    type: "input_transcript.added",
    item: { text: "Wait" },
  });
  // The interrupted reply keeps streaming after the user starts speaking.
  harness.transport().emit({
    type: "output_transcript.added",
    item: { text: "The checks are still running. Almost" },
  });
  harness.transport().emit({
    type: "turn.done",
    turn: { role: "user", transcript: "Wait, stop" },
  });

  assert.deepEqual(harness.agentTranscripts, [
    { text: "The checks are still running.", finalized: false },
    { text: "The checks are still running. Almost", finalized: false },
  ]);
  assert.deepEqual(harness.agentTranscriptStarts, [true, false]);
  assert.deepEqual(harness.userTranscripts, [
    { text: "Wait", finalized: false },
    { text: "Wait, stop", finalized: true },
  ]);

  harness.transport().emit(delegation("request-after-transcript", "Run the checks"));
  await flush();
  assert.deepEqual(harness.userTranscripts, [
    { text: "Wait", finalized: false },
    { text: "Wait, stop", finalized: true },
  ]);

  harness.transport().emit({
    type: "output_transcript.added",
    item: { text: "Okay," },
  });
  harness.transport().emit({
    type: "turn.done",
    turn: { role: "assistant", transcript: "Okay, I paused." },
  });
  assert.deepEqual(harness.agentTranscripts, [
    { text: "The checks are still running.", finalized: false },
    { text: "The checks are still running. Almost", finalized: false },
    { text: "Okay,", finalized: false },
    { text: "Okay, I paused.", finalized: true },
  ]);
  assert.deepEqual(harness.agentTranscriptStarts, [true, false, true, false]);

  await harness.session.stop();
});

test("coalesces trailing user speech shortly after delegation", async () => {
  let now = 100;
  const harness = createHarness(undefined, () => now);
  await harness.session.start();

  harness.transport().emit({
    type: "input_transcript.added",
    item: { text: "Report to me the result" },
  });
  harness.transport().emit(delegation("overlap", "Report to me the result"));
  await flush();
  harness.transport().emit({
    type: "output_transcript.added",
    item: { text: "Let me check that for you." },
  });

  now = 500;
  harness.transport().emit({
    type: "input_transcript.added",
    item: { text: " results when they get back" },
  });
  harness.transport().emit({
    type: "output_transcript.added",
    item: { text: "Let me check that for you. I'll report back." },
  });
  harness.transport().emit({
    type: "turn.done",
    turn: {
      role: "user",
      transcript: "Report to me the results when they get back",
    },
  });

  assert.deepEqual(harness.userTranscripts, [
    { text: "Report to me the result", finalized: false },
    { text: "Report to me the result results when they get back", finalized: false },
    { text: "Report to me the results when they get back", finalized: true },
  ]);
  assert.deepEqual(harness.userTranscriptStarts, [true, false, false]);
  assert.deepEqual(harness.agentTranscripts, [
    { text: "Let me check that for you.", finalized: false },
    { text: "Let me check that for you. I'll report back.", finalized: false },
  ]);
  assert.deepEqual(harness.agentTranscriptStarts, [true, false]);

  await harness.session.stop();
});

test("starts a new user row when speech resumes after the delegation grace period", async () => {
  let now = 100;
  const harness = createHarness(undefined, () => now);
  await harness.session.start();

  harness.transport().emit({
    type: "input_transcript.added",
    item: { text: "first request" },
  });
  harness.transport().emit(delegation("first", "first request"));
  await flush();

  now = 2_000;
  harness.transport().emit({
    type: "input_transcript.added",
    item: { text: "second request" },
  });

  assert.deepEqual(harness.userTranscripts, [
    { text: "first request", finalized: false },
    { text: "second request", finalized: false },
  ]);
  assert.deepEqual(harness.userTranscriptStarts, [true, true]);

  await harness.session.stop();
});

test("background context is buffered until transport connection succeeds", async () => {
  const connection = deferred();
  const harness = createHarness(connection.promise);
  const startPromise = harness.session.start();

  harness.session.handleBackgroundActivityStarted(started("workbench", "early", {
    originId: undefined,
    resumed: true,
  }));
  await flush();
  assert.deepEqual(harness.transport().sent, []);
  assert.equal(harness.phases.includes("error"), false);
  assert.deepEqual(harness.terminal, []);

  connection.resolve();
  await startPromise;
  await flush();
  assert.match(contextText(harness.transport().sent[0]!), /workbench early/);
  assert.equal(harness.phases.includes("error"), false);
  await harness.session.stop();
});

test("failed connection discards buffered context and reports the connection error", async () => {
  const connection = deferred();
  const harness = createHarness(connection.promise);
  const connectionError = new Error("connection failed");
  const startPromise = harness.session.start();
  harness.session.handleBackgroundActivityStarted(started("workbench", "early", {
    originId: undefined,
    resumed: true,
  }));
  await flush();

  connection.reject(connectionError);
  await assert.rejects(startPromise, connectionError);
  await flush();
  assert.equal(harness.transport().sent.some((message) => contextText(message).includes("early")), false);
  assert.equal(harness.terminal[0], connectionError);
});

test("post-connect context send failures remain terminal", async () => {
  const harness = createHarness();
  await harness.session.start();
  const sendError = new Error("send failed");
  harness.transport().sendError = sendError;
  harness.session.handleBackgroundActivityStarted(started("workbench", "late", {
    originId: undefined,
    resumed: true,
  }));
  await flush();

  assert.equal(harness.phases.includes("error"), true);
  assert.equal(harness.terminal[0], sendError);
});

test("controller correlates a tool call with its background activity", async () => {
  const harness = createHarness();
  await harness.session.start();
  harness.transport().speak("Run the checks");
  harness.transport().emit(delegation("delegation-1", "Run the checks"));
  await flush();
  harness.session.handleToolCallStarted("tool-call");
  harness.session.handleBackgroundActivityStarted(started());
  await flush();

  assert.equal(harness.sentToAgent.length, 1);
  assert.match(contextText(harness.transport().sent.at(-1)!), /Run the checks/);
  await harness.session.stop();
});

test("controller replays a buffered finish after its start", async () => {
  const harness = createHarness();
  await harness.session.start();
  harness.transport().speak("Run the checks");
  harness.transport().emit(delegation("delegation-1", "Run the checks"));
  await flush();
  harness.session.handleToolCallStarted("tool-call");
  harness.session.handleBackgroundActivityFinished(finished());
  harness.session.handleBackgroundActivityStarted(started());
  await flush();

  const contexts = harness.transport().sent.map(contextText);
  const startIndex = contexts.findIndex((text) => text.startsWith("Background Activity Started:"));
  const finishIndex = contexts.findIndex((text) => text.startsWith("Background Activity Final:"));
  assert.ok(startIndex >= 0);
  assert.ok(finishIndex > startIndex);
  assert.match(contexts[finishIndex]!, /Checks passed/);
  await harness.session.stop();
});

test("controller replays workbench activity from snapshot discovery", async () => {
  const harness = createHarness();
  harness.bus.on(BACKGROUND_ACTIVITY_SNAPSHOT_EVENT, (value) => {
    const requestId = (value as { requestId: string }).requestId;
    harness.bus.emit(`${BACKGROUND_ACTIVITY_SNAPSHOT_REPLY_PREFIX}${requestId}`, {
      version: 1,
      requestId,
      provider: "workbench",
      activities: [started("workbench", "resumed", { originId: undefined, resumed: true })],
    });
  });

  await harness.session.start();
  await flush();
  assert.match(contextText(harness.transport().sent[0]!), /workbench resumed/);
  await harness.session.stop();
});

test("controller routes cancellation to the activity provider", async () => {
  const harness = createHarness();
  harness.bus.on(BACKGROUND_ACTIVITY_SNAPSHOT_EVENT, (value) => {
    const requestId = (value as { requestId: string }).requestId;
    harness.bus.emit(`${BACKGROUND_ACTIVITY_SNAPSHOT_REPLY_PREFIX}${requestId}`, {
      version: 1,
      requestId,
      provider: "workbench",
      activities: [started("workbench", "job-1", { originId: undefined, resumed: true })],
    });
  });
  harness.bus.on(BACKGROUND_ACTIVITY_CANCEL_EVENT, (value) => {
    const request = value as { requestId: string };
    harness.bus.emit(`${BACKGROUND_ACTIVITY_CANCEL_REPLY_PREFIX}${request.requestId}`, {
      version: 1,
      requestId: request.requestId,
      success: true,
    });
  });

  await harness.session.start();
  await flush();
  harness.transport().speak("Stop");
  harness.transport().emit(delegation("unconfirmed", "[[live:cancel-activity workbench job-1]]"));
  await flush();
  assert.equal(harness.bus.emitted.some(({ name }) => name === BACKGROUND_ACTIVITY_CANCEL_EVENT), false);
  harness.transport().speak("Cancel the background job");
  harness.transport().emit(delegation("cancel-1", "[[live:cancel-activity workbench job-1]]"));
  await flush();

  const request = harness.bus.emitted.find(({ name }) => name === BACKGROUND_ACTIVITY_CANCEL_EVENT)!.value;
  assert.equal((request as { provider: string }).provider, "workbench");
  assert.match(contextText(harness.transport().sent.at(-1)!), /asked that background activity to stop/);
  await harness.session.stop();
});

test("voice confirmation resolves once without starting a coding turn", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness, "voice-owner");
  const request = confirmationRequest();
  harness.session.handleConfirmationRequested(request);
  await flush();

  assert.ok(harness.bus.emitted.some(({ name, value }) =>
    name === `${CONFIRMATION_ACKNOWLEDGED_PREFIX}${request.requestId}` &&
    (value as { operationId?: string }).operationId === request.operationId
  ));
  const confirmationMessages = harness.transport().sent.filter(
    (message): message is Extract<LiveClientMessage, { type: "delegation.context.append" }> =>
      message.type === "delegation.context.append" &&
      message.delegation_item_id === "voice-owner",
  );
  assert.ok(confirmationMessages.length > 0);
  assert.ok(confirmationMessages.every(({ channel }) => channel === "speakable"));
  const confirmationContext = confirmationMessages.map(contextText).join("");
  assert.match(confirmationContext, /ACTIVE CONFIRMATION MODE/);
  assert.match(confirmationContext, new RegExp(request.requestId));
  assert.match(confirmationContext, /Approve git push/);
  assert.match(confirmationContext, /git.*push/);
  assert.ok(confirmationContext.indexOf(request.summary) <
    confirmationContext.indexOf("Say approve or deny"));
  assert.equal(harness.terminal.length, 0);

  harness.transport().emit({
    type: "output_transcript.added",
    item: { text: "Please approve the git push." },
  });
  assert.deepEqual(harness.agentTranscripts.at(-1), {
    text: "Please approve the git push.",
    finalized: false,
  });

  harness.transport().emit(delegation("confirmation-1", `[[live:confirmation ${request.requestId} approve]]`));
  harness.transport().emit(delegation("confirmation-2", `[[live:confirmation ${request.requestId} approve]]`));
  await flush();
  assert.equal(harness.bus.emitted.some(({ name }) =>
    name === `${CONFIRMATION_RESOLVED_PREFIX}${request.requestId}`
  ), false);
  harness.transport().speak("Approve.");
  const resolutions = harness.bus.emitted.filter(({ name }) =>
    name === `${CONFIRMATION_RESOLVED_PREFIX}${request.requestId}`
  );
  assert.equal(resolutions.length, 1);
  assert.equal((resolutions[0]!.value as { decision: string }).decision, "approved");
  harness.session.handleConfirmationRequested(request);
  assert.equal(harness.bus.emitted.filter(({ name }) =>
    name === `${CONFIRMATION_ACKNOWLEDGED_PREFIX}${request.requestId}`
  ).length, 1);
  assert.equal(harness.sentToAgent.length, 0);
  await flush();
  const restored = harness.transport().sent.at(-1);
  assert.equal(restored?.type, "session.context.append");
  assert.match(contextText(restored!), /Confirmation mode ended/);
  await harness.session.stop();
});

test("an exact finalized voice transcript resolves one confirmation", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness);
  const request = confirmationRequest("transcript-confirmation");
  harness.session.handleConfirmationRequested(request);
  await flush();

  harness.transport().emit({ type: "turn.done", turn: { role: "user", transcript: "Yes, go ahead." } });
  await flush();
  assert.equal(harness.bus.emitted.some(({ name }) =>
    name === `${CONFIRMATION_RESOLVED_PREFIX}${request.requestId}`
  ), false);

  harness.transport().emit({ type: "turn.done", turn: { role: "user", transcript: "Approve." } });
  harness.transport().emit(delegation("duplicate-approval", "Approve"));
  await flush();
  const resolution = harness.bus.emitted.find(({ name }) =>
    name === `${CONFIRMATION_RESOLVED_PREFIX}${request.requestId}`
  );
  assert.equal((resolution!.value as { decision: string }).decision, "approved");
  assert.equal(harness.sentToAgent.length, 0);
  await harness.session.stop();
});

test("an exact one-word delegation cannot approve when the server omits turn.done", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness);
  const request = confirmationRequest("delegated-confirmation");
  harness.session.handleConfirmationRequested(request);
  await flush();

  harness.transport().emit(delegation("delegated-approval", "Approve."));
  await flush();

  const resolution = harness.bus.emitted.find(({ name }) =>
    name === `${CONFIRMATION_RESOLVED_PREFIX}${request.requestId}`
  );
  assert.equal(resolution, undefined);
  assert.equal(harness.session.handoffBlockers().length, 1);
  assert.equal(harness.sentToAgent.length, 0);
  await harness.session.stop();
});

test("reverse-order transcript duplication cannot approve the next confirmation", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness);
  const first = confirmationRequest("delegated-first");
  const second = confirmationRequest("delegated-second", { operationId: "sha256:second" });
  harness.session.handleConfirmationRequested(first);
  harness.session.handleConfirmationRequested(second);
  await flush();

  harness.transport().emit(delegation("first-approval", "Approve."));
  harness.transport().emit({ type: "turn.done", turn: { role: "user", transcript: "Approve." } });
  await flush();
  assert.equal(harness.bus.emitted.filter(({ name }) =>
    name.startsWith(CONFIRMATION_RESOLVED_PREFIX)
  ).length, 1);

  harness.transport().emit({ type: "input_transcript.added", item: { text: "Approve." } });
  harness.transport().emit(delegation("second-approval", "Approve."));
  await flush();
  assert.equal(harness.bus.emitted.filter(({ name }) =>
    name.startsWith(CONFIRMATION_RESOLVED_PREFIX)
  ).length, 1);
  harness.transport().speak("Approve.");
  await flush();
  assert.equal(harness.bus.emitted.filter(({ name }) =>
    name.startsWith(CONFIRMATION_RESOLVED_PREFIX)
  ).length, 2);
  await harness.session.stop();
});

test("an exact deny transcript rejects one confirmation", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness);
  const request = confirmationRequest("transcript-denial");
  harness.session.handleConfirmationRequested(request);
  harness.transport().emit({ type: "turn.done", turn: { role: "user", transcript: "Deny!" } });
  await flush();

  const resolution = harness.bus.emitted.find(({ name }) =>
    name === `${CONFIRMATION_RESOLVED_PREFIX}${request.requestId}`
  );
  assert.equal((resolution!.value as { decision: string }).decision, "denied");
  await harness.session.stop();
});

test("ordinary and malformed delegations are suppressed while confirmation is pending", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness);
  const request = confirmationRequest("suppressed-confirmation");
  harness.session.handleConfirmationRequested(request);
  await flush();

  harness.transport().emit(delegation("ordinary", "Yep, go ahead"));
  harness.transport().emit(delegation("malformed", `[[live:confirmation ${request.requestId} maybe]]`));
  await flush();

  assert.equal(harness.sentToAgent.length, 0);
  const corrective = harness.transport().sent
    .filter((message): message is Extract<LiveClientMessage, { type: "delegation.context.append" }> =>
      message.type === "delegation.context.append" &&
      contextText(message).includes("last answer was not accepted"));
  assert.equal(corrective.length, 2);
  assert.ok(corrective.every((message) => message.channel === "speakable"));
  await harness.session.stop();
});

test("manual stop releases pending confirmations only after terminal cleanup", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness);
  const request = confirmationRequest("released-confirmation");
  harness.session.handleConfirmationRequested(request);
  await flush();
  await harness.session.stop();

  assert.equal(harness.terminal.length, 1);
  assert.equal(harness.bus.emitted.filter(({ name }) =>
    name === `${CONFIRMATION_RESOLVED_PREFIX}${request.requestId}`
  ).length, 0);
  const release = harness.bus.emitted.find(({ name }) =>
    name === `${CONFIRMATION_RELEASED_PREFIX}${request.requestId}`
  );
  assert.ok(release);
  assert.equal("decision" in (release!.value as object), false);
});

test("session shutdown does not release confirmations for interactive handoff", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness);
  const request = confirmationRequest("shutdown-confirmation");
  harness.session.handleConfirmationRequested(request);
  await flush();
  await harness.session.stop("shutdown");

  assert.equal(harness.bus.emitted.some(({ name }) =>
    name === `${CONFIRMATION_RELEASED_PREFIX}${request.requestId}`
  ), false);
  assert.equal(harness.bus.emitted.some(({ name }) =>
    name === `${CONFIRMATION_RESOLVED_PREFIX}${request.requestId}`
  ), false);
});

test("confirmation falls through when no active voice delegation can speak it", async () => {
  const harness = createHarness();
  await harness.session.start();
  const request = confirmationRequest("no-voice-owner");
  harness.session.handleConfirmationRequested(request);
  await flush();

  assert.equal(harness.bus.emitted.some(({ name }) =>
    name === `${CONFIRMATION_ACKNOWLEDGED_PREFIX}${request.requestId}`
  ), false);
  assert.deepEqual(harness.transport().sent, []);
  await harness.session.stop();
});

test("two confirmations use speakable context on the active voice delegation", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness, "voice-owner");
  const first = confirmationRequest("confirmation-1");
  const second = confirmationRequest("confirmation-2", {
    operationId: "sha256:def456",
    title: "Approve second command?",
  });
  harness.session.handleConfirmationRequested(first);
  harness.session.handleConfirmationRequested(second);
  await flush();

  const confirmationPrompts = () => harness.transport().sent.filter(
    (message): message is Extract<LiveClientMessage, { type: "delegation.context.append" }> =>
      message.type === "delegation.context.append" &&
      contextText(message).includes("Confirmation Request"),
  );
  assert.equal(confirmationPrompts().length, 1);

  harness.transport().emit({ type: "turn.done", turn: { role: "user", transcript: "Approve." } });
  await flush();
  const prompts = confirmationPrompts();
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every((message) =>
    message.delegation_item_id === "voice-owner" && message.channel === "speakable"
  ));
  assert.match(contextText(prompts[0]!), new RegExp(first.requestId));
  assert.match(contextText(prompts[1]!), new RegExp(second.requestId));
  await harness.session.stop();
});

test("voice denial and ambiguous confirmation controls never approve", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness);
  const denied = confirmationRequest("request-denied");
  const ambiguous = confirmationRequest("request-ambiguous");
  harness.session.handleConfirmationRequested(denied);
  harness.session.handleConfirmationRequested(ambiguous);
  harness.transport().speak("Deny.");
  harness.transport().emit(delegation("denial", `[[live:confirmation ${denied.requestId} deny]]`));
  harness.transport().emit(delegation("ambiguous", `[[live:confirmation ${ambiguous.requestId} maybe]]`));
  await flush();

  const deniedResolution = harness.bus.emitted.find(({ name }) =>
    name === `${CONFIRMATION_RESOLVED_PREFIX}${denied.requestId}`
  );
  assert.equal((deniedResolution!.value as { decision: string }).decision, "denied");
  assert.equal(harness.bus.emitted.some(({ name }) =>
    name === `${CONFIRMATION_RESOLVED_PREFIX}${ambiguous.requestId}`
  ), false);
  assert.equal(harness.sentToAgent.length, 0);
  await harness.session.stop();
});

test("confirmation requests reject wrong session, expiry, and duplicates", async () => {
  const harness = createHarness();
  await harness.session.start();
  await activateVoiceDelegation(harness);
  const valid = confirmationRequest("request-valid");
  harness.session.handleConfirmationRequested(confirmationRequest("wrong-session", { sessionId: "other" }));
  harness.session.handleConfirmationRequested(confirmationRequest("expired", { expiresAt: Date.now() - 1 }));
  harness.session.handleConfirmationRequested(valid);
  harness.session.handleConfirmationRequested(valid);
  await flush();

  assert.equal(harness.bus.emitted.filter(({ name }) => name.startsWith(CONFIRMATION_ACKNOWLEDGED_PREFIX)).length, 1);
  await harness.session.stop();
  const resolutions = harness.bus.emitted.filter(({ name }) =>
    name === `${CONFIRMATION_RESOLVED_PREFIX}${valid.requestId}`
  );
  assert.equal(resolutions.length, 0);
  const releases = harness.bus.emitted.filter(({ name }) =>
    name === `${CONFIRMATION_RELEASED_PREFIX}${valid.requestId}`
  );
  assert.equal(releases.length, 1);
  assert.equal("decision" in (releases[0]!.value as object), false);
});

test("teardown discards pending discovery and cancellation results", async () => {
  const harness = createHarness();
  await harness.session.start();
  harness.session.handleBackgroundActivityStarted(started("workbench", "job-1", {
    originId: undefined,
    resumed: true,
  }));
  await flush();
  harness.transport().speak("Cancel the background job");
  harness.transport().emit(delegation("cancel-1", "[[live:cancel-activity workbench job-1]]"));
  await flush();

  const snapshotRequest = harness.bus.emitted.find(({ name }) => name === BACKGROUND_ACTIVITY_SNAPSHOT_EVENT)!.value as { requestId: string };
  const cancelRequest = harness.bus.emitted.find(({ name }) => name === BACKGROUND_ACTIVITY_CANCEL_EVENT)!.value as { requestId: string };
  const beforeStop = harness.transport().sent.length;
  await harness.session.stop();
  assert.equal(harness.bus.handlers.get(`${BACKGROUND_ACTIVITY_SNAPSHOT_REPLY_PREFIX}${snapshotRequest.requestId}`)?.size, 0);

  harness.bus.emit(`${BACKGROUND_ACTIVITY_SNAPSHOT_REPLY_PREFIX}${snapshotRequest.requestId}`, {
    version: 1,
    requestId: snapshotRequest.requestId,
    provider: "workbench",
    activities: [started("workbench", "late", { originId: undefined, resumed: true })],
  });
  harness.bus.emit(`${BACKGROUND_ACTIVITY_CANCEL_REPLY_PREFIX}${cancelRequest.requestId}`, {
    version: 1,
    requestId: cancelRequest.requestId,
    success: true,
  });
  await flush();
  assert.equal(harness.transport().sent.length, beforeStop + 1);
  assert.equal(harness.transport().sent.at(-1)?.type, "session.close");
  assert.equal(harness.terminal.length, 1);
});

test("Codex restores branch memory silently, without executing a replay before fresh speech", async () => {
  const memory = new LiveMemory();
  const first = createHarness(undefined, Date.now, { memory });
  memory.set(true);
  await first.session.start();
  assert.match(first.transport().options.instructions, /Branch context/);
  for (let i = 0; i < 16; i++) first.transport().speak(`Decision ${i}`);
  first.transport().emit({ type: "input_transcript.added", item: { text: "unfinished" } });
  await first.session.stop();

  const second = createHarness(undefined, Date.now, { memory });
  await second.session.start();
  const transport = second.transport();
  assert.match(transport.options.instructions, /Decision 0.*Decision 15/);
  assert.doesNotMatch(transport.options.instructions, /unfinished/);
  transport.emit(delegation("early", "old request"));
  transport.speak("Hello again");
  transport.emit(delegation("early", "old request"));
  await flush();
  assert.deepEqual(second.sentToAgent, []);
  assert.deepEqual(transport.sent, []);
  await second.session.stop();
});

test("a Codex transcript opt-in follows neither other providers nor a later opt-out", async () => {
  const memory = new LiveMemory();
  memory.bind({ getSessionId: () => "session" });
  memory.set(false); // save speech without sharing Pi history
  memory.saveTranscript = true;
  const saved: string[] = [];
  const transcript = { pending: 0, record(_role: string, text: string) { saved.push(text); } };
  for (const [provider, model] of [
    ["openrouter", "openai/gpt-realtime-2.1"],
    ["google", "gemini-live-1"],
    ["openai", "gpt-realtime-2.1"],
    ["xai", "grok-voice-latest"],
  ] as const) {
    const other = createHarness(undefined, Date.now, {
      memory, transcript,
      target: { provider, model, voice: "test", profile: findModelProfile(provider, model) },
    });
    await other.session.start();
    assert.equal(other.session.transcript, undefined);
    other.transport().speak("Other provider");
    other.transport().emit({ type: "turn.done", turn: { role: "assistant", transcript: "Other answer" } });
    await other.session.stop();
  }
  for (const save of [true, false]) {
    memory.saveTranscript = save;
    const codex = createHarness(undefined, Date.now, { memory, transcript });
    await codex.session.start();
    assert.doesNotMatch(codex.transport().options.instructions, /Branch context/);
    codex.transport().speak(save ? "Saved" : "Not saved");
    await codex.session.stop();
  }
  assert.deepEqual(saved, ["Saved"]);
});

test("WebSocket targets never inherit Codex chat or spoken context, even with the same memory object", async () => {
  const memory = new LiveMemory();
  const first = createHarness(undefined, Date.now, { memory });
  memory.set(true);
  await first.session.start();
  first.transport().speak("Remember the juniper tree");
  await first.session.stop();

  const model = "openai/gpt-realtime-2.1";
  const other = createHarness(undefined, Date.now, {
    memory,
    target: { provider: "openrouter", model, voice: "marin", profile: findModelProfile("openrouter", model) },
  });
  await other.session.start();
  assert.doesNotMatch(other.transport().options.instructions, /Branch context|juniper tree/);
  other.transport().emit(delegation("request", "Check the fixture"));
  await flush();
  assert.equal(other.sentToAgent.length, 1);
  other.session.handleConfirmationRequested(confirmationRequest());
  other.transport().emit(delegation("answer", "Deny."));
  await flush();
  assert.deepEqual(other.session.handoffBlockers(), []);
  await other.session.stop();
});

test("an interruption or generated cancel control cannot abort work or consume the next request", async () => {
  const h = createHarness();
  await h.session.start();
  h.setIdle(false);
  h.transport().speak("Cancel the task."); // Busy before this voice session owned a task.
  assert.equal(h.aborts(), 0);
  h.setIdle(true);
  await activateVoiceDelegation(h);
  h.setIdle(false);
  h.transport().speak("Stop!");
  h.transport().emit(delegation("control", "[[live:cancel-current]]"));
  await flush();
  assert.equal(h.aborts(), 0);
  h.transport().speak("Cancel the current task");
  h.transport().speak("Check another fixture");
  h.transport().emit(delegation("next", "Check another fixture"));
  await flush();
  assert.equal(h.aborts(), 1);
  assert.equal(h.sentToAgent.length, 0);
  h.setIdle(true);
  h.session.handleAgentSettled();
  await flush();
  assert.equal(h.sentToAgent.length, 1);
  await h.session.stop();
});

test("a lost Codex link parks the queue, waits for manual resume and ignores the old link", async () => {
  let disconnects = 0;
  const h = createHarness(undefined, Date.now, { onDisconnected: () => disconnects++ });
  await h.session.start();
  await activateVoiceDelegation(h);
  h.setIdle(false);
  const old = h.transport();
  old.emit(delegation("second", "Next request"));
  await flush();
  old.emit({ type: "error", message: "disconnected" });
  await flush();
  assert.equal(h.session.isPaused(), true);
  assert.equal(old.closed, true);
  assert.equal(disconnects, 1);
  assert.equal(h.aborts(), 0);
  h.setIdle(true);
  h.session.handleAgentSettled();
  await flush();
  assert.equal(h.sentToAgent.length, 1);
  assert.equal(h.transport(), old);
  await h.session.resume();
  h.setIdle(false);
  old.speak("Cancel the task");
  old.emit({ type: "error", message: "late" });
  await flush();
  assert.equal(h.aborts(), 0);
  assert.equal(disconnects, 1);
  assert.equal(h.session.isPaused(), false);
  assert.match(h.transport().options.instructions, /Agent Final Message/);
  await h.session.stop();
});
