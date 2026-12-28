import assert from "node:assert/strict";
import { test } from "node:test";
import type { PcmLiveMedia, PcmLiveMediaCallbacks } from "../../extensions/live-voice/pcm-media.ts";
import {
  buildDelegationContextAppend,
  buildSessionContextAppend,
  type LiveServerEvent,
} from "../../extensions/live-voice/protocol.ts";
import { GeminiLiveWsTransport } from "../../extensions/live-voice/transport-gemini-ws.ts";
import { GptLiveWsTransport } from "../../extensions/live-voice/transport-gpt-live-ws.ts";
import {
  RealtimeWsTransport,
  type RealtimeWsSocket,
} from "../../extensions/live-voice/transport-realtime-ws.ts";

class FakeSocket implements RealtimeWsSocket {
  readyState = 0; // CONNECTING
  readonly sent: Array<Record<string, unknown>> = [];
  closed = false;
  #openListener: (() => void) | undefined;
  #messageListener: ((data: string, isBinary: boolean) => void) | undefined;
  #errorListener: ((error: Error) => void) | undefined;
  #closeListener: ((code: number, reason: Buffer) => void) | undefined;

  once(event: "open", listener: () => void): void {
    if (event === "open") this.#openListener = listener;
  }

  on(
    event: "message" | "error" | "close",
    listener: (...args: never[]) => void,
  ): void {
    if (event === "message") {
      this.#messageListener = listener as (data: string, isBinary: boolean) => void;
    } else if (event === "error") {
      this.#errorListener = listener as (error: Error) => void;
    } else if (event === "close") {
      this.#closeListener = listener as (code: number, reason: Buffer) => void;
    }
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.closed = true;
    this.#closeListener?.(code, Buffer.from(reason));
  }

  terminate(): void {
    this.close(1006, "terminated");
  }

  emitOpen(): void {
    this.readyState = 1; // OPEN
    this.#openListener?.();
  }

  emitJson(payload: Record<string, unknown>): void {
    this.#messageListener?.(JSON.stringify(payload), false);
  }

  emitError(message: string): void {
    this.#errorListener?.(new Error(message));
  }
}

class FakePcmMedia implements PcmLiveMedia {
  readonly callbacks: PcmLiveMediaCallbacks;
  readonly played: string[] = [];
  cleared = 0;
  captured = false;
  muted = false;
  closed = false;

  constructor(callbacks: PcmLiveMediaCallbacks) {
    this.callbacks = callbacks;
  }

  async startCapture(): Promise<void> {
    this.captured = true;
  }

  playAudio(pcm16Base64: string): void {
    this.played.push(pcm16Base64);
  }

  clearPlayback(): void {
    this.cleared += 1;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

test("RealtimeWsTransport handles setup, non-fatal errors, barge-in, and fast vs queued tool delegations", async () => {
  const socket = new FakeSocket();
  let media!: FakePcmMedia;
  const events: LiveServerEvent[] = [];

  const transport = new RealtimeWsTransport({
    profile: {
      url: "wss://openrouter.ai/api/alpha/realtime?model=openai%2Fgpt-realtime-2.1",
      delegationMode: "function-call",
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      transcriptionConfig: { model: "gpt-transcribe" },
    },
    getApiKey: async () => "or-key",
    sessionId: "sess-1",
    instructions: "Be brief.",
    voice: "marin",
    fastDelegationGraceMs: 25,
    callbacks: {
      onEvent: (event) => events.push(event),
      onInputLevel: () => {},
      onOutputLevel: () => {},
      onMicrophoneRestarted: () => {},
      onHandoffRequest: async () => ({ accepted: true }),
    },
    openPcmMedia: async (callbacks) => {
      media = new FakePcmMedia(callbacks);
      return media;
    },
    createSocket: () => socket,
  });

  const connectPromise = transport.connect();
  await new Promise((resolve) => setTimeout(resolve, 5));
  socket.emitOpen();
  assert.equal(socket.sent[0]?.type, "session.update");
  socket.emitJson({ type: "session.updated", session: { id: "rt-1" } });
  await connectPromise;
  assert.equal(media.captured, true);

  // Non-fatal OpenRouter error does not terminate the session.
  socket.emitJson({
    type: "error",
    error: { code: "session_option_ignored", message: "ignored tuning field" },
  });
  assert.equal(events.some((event) => event.type === "error"), false);

  // Output audio plays; user speech_started clears local playback immediately.
  socket.emitJson({ type: "response.output_audio.delta", delta: "AQID" });
  assert.deepEqual(media.played, ["AQID"]);
  socket.emitJson({ type: "input_audio_buffer.speech_started" });
  assert.equal(media.cleared, 1);
  socket.emitJson({ type: "input_audio_buffer.speech_stopped" });

  // Cancelled response drops buffered function calls.
  socket.emitJson({ type: "response.created" });
  socket.emitJson({
    type: "response.function_call_arguments.done",
    response_id: "resp-cancelled",
    call_id: "call-drop",
    name: "delegate",
    arguments: JSON.stringify({ request: "do not run" }),
  });
  socket.emitJson({
    type: "response.done",
    response: { id: "resp-cancelled", status: "cancelled" },
  });
  assert.equal(events.some((event) => event.type === "delegation.created"), false);

  // Completed response dispatches delegation; fast sync result resolves directly in function_call_output.
  socket.emitJson({ type: "response.created" });
  socket.emitJson({
    type: "response.function_call_arguments.done",
    response_id: "resp-fast",
    call_id: "call-fast",
    name: "delegate",
    arguments: JSON.stringify({ request: "[[live:status]]" }),
  });
  socket.emitJson({
    type: "response.done",
    response: { id: "resp-fast", status: "completed" },
  });
  assert.equal(events.at(-1)?.type, "delegation.created");

  await transport.send(
    buildDelegationContextAppend("call-fast", '"Agent Final Message":\n\nAll idle.'),
  );
  const fastOutput = socket.sent.find(
    (msg) =>
      msg.type === "conversation.item.create" &&
      (msg.item as Record<string, unknown>)?.call_id === "call-fast",
  );
  assert.ok(fastOutput);
  assert.match(String((fastOutput!.item as Record<string, unknown>).output), /All idle/);

  // Long-running delegation sends queued ack after grace period, then delivers final text item + response.create.
  socket.emitJson({ type: "response.created" });
  socket.emitJson({
    type: "response.function_call_arguments.done",
    response_id: "resp-slow",
    call_id: "call-slow",
    name: "delegate",
    arguments: JSON.stringify({ request: "refactor everything" }),
  });
  socket.emitJson({
    type: "response.done",
    response: { id: "resp-slow", status: "completed" },
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const queuedOutput = socket.sent.find(
    (msg) =>
      msg.type === "conversation.item.create" &&
      (msg.item as Record<string, unknown>)?.call_id === "call-slow",
  );
  assert.ok(queuedOutput);
  assert.match(String((queuedOutput!.item as Record<string, unknown>).output), /queued/);

  // Silent commentary does NOT send response.create.
  const responseCreatesBefore = socket.sent.filter((msg) => msg.type === "response.create").length;
  await transport.send(buildSessionContextAppend("User-shared text", "commentary"));
  assert.equal(
    socket.sent.filter((msg) => msg.type === "response.create").length,
    responseCreatesBefore,
  );

  await transport.close();
  assert.equal(media.closed, true);
});

test("RealtimeWsTransport retries session.update after stripping rejected optional fields during connect", async () => {
  const socket = new FakeSocket();
  const events: LiveServerEvent[] = [];

  const transport = new RealtimeWsTransport({
    profile: {
      url: "wss://openrouter.ai/api/alpha/realtime?model=openai%2Fgpt-realtime-2.1",
      delegationMode: "function-call",
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      transcriptionConfig: { model: "gpt-transcribe" },
    },
    getApiKey: async () => "or-key",
    sessionId: "sess-retry",
    instructions: "Be brief.",
    voice: "marin",
    callbacks: {
      onEvent: (event) => events.push(event),
      onInputLevel: () => {},
      onOutputLevel: () => {},
      onMicrophoneRestarted: () => {},
      onHandoffRequest: async () => ({ accepted: true }),
    },
    openPcmMedia: async (callbacks) => new FakePcmMedia(callbacks),
    createSocket: () => socket,
  });

  const connectPromise = transport.connect();
  await new Promise((resolve) => setTimeout(resolve, 5));
  socket.emitOpen();
  assert.equal(socket.sent.length, 1);

  // Simulate Azure Voice Live rejecting transcription with unpriced_option.
  socket.emitJson({
    type: "error",
    error: {
      code: "unpriced_option",
      param: "session.audio.input.transcription.model",
      message: "transcription model unsupported",
    },
  });
  assert.equal(socket.sent.length, 2);
  const retriedSession = socket.sent[1]?.session as Record<string, unknown>;
  const retriedAudio = retriedSession.audio as Record<string, Record<string, unknown>>;
  assert.equal("transcription" in retriedAudio.input!, false);

  socket.emitJson({ type: "session.updated", session: { id: "rt-retry" } });
  await connectPromise;
  assert.equal(events[0]?.type, "session.started");

  await transport.close();
});

test("RealtimeWsTransport fails fast instead of timing out on unrecoverable setup errors", async () => {
  const socket = new FakeSocket();

  const transport = new RealtimeWsTransport({
    profile: {
      url: "wss://openrouter.ai/api/alpha/realtime?model=openai%2Fgpt-realtime-2.1",
      delegationMode: "function-call",
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      transcriptionConfig: null,
    },
    getApiKey: async () => "or-key",
    sessionId: "sess-fail",
    instructions: "Be brief.",
    callbacks: {
      onEvent: () => {},
      onInputLevel: () => {},
      onOutputLevel: () => {},
      onMicrophoneRestarted: () => {},
      onHandoffRequest: async () => ({ accepted: true }),
    },
    openPcmMedia: async (callbacks) => new FakePcmMedia(callbacks),
    createSocket: () => socket,
  });

  const connectPromise = transport.connect();
  await new Promise((resolve) => setTimeout(resolve, 5));
  socket.emitOpen();
  socket.emitJson({
    type: "error",
    error: {
      code: "unsupported_option",
      param: "session.tools",
      message: "tools are not supported on this endpoint",
    },
  });

  await assert.rejects(connectPromise, /unsupported_option.*tools/);
});

test("RealtimeWsTransport supports Meta Muse native client delegation", async () => {
  const socket = new FakeSocket();
  const events: LiveServerEvent[] = [];

  const transport = new RealtimeWsTransport({
    profile: {
      url: "wss://openrouter.ai/api/alpha/realtime?model=meta%2Fmuse-realtime-voice-1.0",
      delegationMode: "muse-client",
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      transcriptionConfig: {},
      autoContinueAfterTool: true,
      textItemRole: "system",
    },
    getApiKey: async () => "or-key",
    sessionId: "sess-muse",
    instructions: "Be brief.",
    callbacks: {
      onEvent: (event) => events.push(event),
      onInputLevel: () => {},
      onOutputLevel: () => {},
      onMicrophoneRestarted: () => {},
      onHandoffRequest: async () => ({ accepted: true }),
    },
    openPcmMedia: async (callbacks) => new FakePcmMedia(callbacks),
    createSocket: () => socket,
  });

  const connectPromise = transport.connect();
  await new Promise((resolve) => setTimeout(resolve, 5));
  socket.emitOpen();
  assert.deepEqual(
    (socket.sent[0]?.session as Record<string, unknown>)?.delegation,
    { type: "client" },
  );
  socket.emitJson({ type: "session.updated", session: { id: "muse-1" } });
  await connectPromise;

  socket.emitJson({
    type: "conversation.item.input_audio_transcription.completed",
    transcript: "Check the tests",
  });
  socket.emitJson({
    type: "openrouter.delegation.created",
    delegation_id: "del-1",
  });
  assert.equal(events.at(-1)?.type, "delegation.created");

  await transport.send(
    buildDelegationContextAppend("del-1", '"Agent Final Message":\n\nTests passed.'),
  );
  const delegationOutput = socket.sent.find(
    (msg) =>
      msg.type === "conversation.item.create" &&
      (msg.item as Record<string, unknown>)?.type === "delegation_output",
  );
  assert.ok(delegationOutput);
  assert.equal((delegationOutput!.item as Record<string, unknown>).delegation_id, "del-1");
  await transport.close();
});

test("GptLiveWsTransport uses session.start, session.delegation.created, and session.commentary.append", async () => {
  const socket = new FakeSocket();
  let media!: FakePcmMedia;
  const events: LiveServerEvent[] = [];

  const transport = new GptLiveWsTransport({
    url: "wss://openrouter.ai/api/alpha/realtime?model=openai%2Fgpt-live-1.2",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    getApiKey: async () => "or-key",
    sessionId: "sess-gpt-live",
    instructions: "Be brief.",
    voice: "marin",
    callbacks: {
      onEvent: (event) => events.push(event),
      onInputLevel: () => {},
      onOutputLevel: () => {},
      onMicrophoneRestarted: () => {},
      onHandoffRequest: async () => ({ accepted: true }),
    },
    openPcmMedia: async (callbacks) => {
      media = new FakePcmMedia(callbacks);
      return media;
    },
    createSocket: () => socket,
  });

  const connectPromise = transport.connect();
  await new Promise((resolve) => setTimeout(resolve, 5));
  socket.emitOpen();
  assert.equal(socket.sent[0]?.type, "session.start");
  socket.emitJson({ type: "session.started", session: { id: "live-1" } });
  await connectPromise;

  media.callbacks.onAudioInput("AAAA");
  assert.equal(socket.sent.at(-1)?.type, "session.input_audio.append");

  socket.emitJson({
    type: "session.delegation.created",
    delegation: { id: "item-9", prompt: "Run bun test" },
  });
  assert.equal(events.at(-1)?.type, "delegation.created");

  await transport.send(
    buildDelegationContextAppend("item-9", '"Agent Final Message":\n\nGreen.'),
  );
  assert.deepEqual(socket.sent.at(-1), {
    type: "session.commentary.append",
    delegation_id: "item-9",
    content: '"Agent Final Message":\n\nGreen.',
  });

  await transport.close();
});

test("GeminiLiveWsTransport completes setup, flushes transcriptions, handles barge-in and tool calls", async () => {
  const socket = new FakeSocket();
  let media!: FakePcmMedia;
  const events: LiveServerEvent[] = [];

  const transport = new GeminiLiveWsTransport({
    model: "gemini-live-1",
    getApiKey: async () => "gem-key",
    sessionId: "sess-gem",
    instructions: "Be brief.",
    voice: "Puck",
    fastDelegationGraceMs: 25,
    callbacks: {
      onEvent: (event) => events.push(event),
      onInputLevel: () => {},
      onOutputLevel: () => {},
      onMicrophoneRestarted: () => {},
      onHandoffRequest: async () => ({ accepted: true }),
    },
    openPcmMedia: async (callbacks) => {
      media = new FakePcmMedia(callbacks);
      return media;
    },
    createSocket: () => socket,
  });

  const connectPromise = transport.connect();
  await new Promise((resolve) => setTimeout(resolve, 5));
  socket.emitOpen();
  assert.ok("setup" in (socket.sent[0] ?? {}));
  socket.emitJson({ setupComplete: {} });
  await connectPromise;

  socket.emitJson({
    serverContent: {
      inputTranscription: { text: "Check git status" },
    },
  });
  socket.emitJson({
    toolCall: {
      functionCalls: [
        { id: "fc-1", name: "delegate", args: { request: "Check git status" } },
      ],
    },
  });
  assert.equal(events.some((event) => event.type === "turn.done" && event.turn.role === "user"), true);
  assert.equal(events.at(-1)?.type, "delegation.created");

  await transport.send(
    buildDelegationContextAppend("fc-1", '"Agent Final Message":\n\nClean.'),
  );
  assert.ok("toolResponse" in (socket.sent.at(-1) ?? {}));

  socket.emitJson({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "BBBB" } }] },
    },
  });
  assert.deepEqual(media.played, ["BBBB"]);

  socket.emitJson({ serverContent: { interrupted: true } });
  assert.equal(media.cleared, 1);

  await transport.close();
});
