import WebSocket from "ws";
import type { LiveTransport } from "./controller.ts";
import type { PcmLiveMedia, PcmLiveMediaCallbacks } from "./pcm-media.ts";
import type { LiveClientMessage } from "./protocol.ts";
import { openPcmLiveMedia } from "./relay.ts";
import type { LiveTransportCallbacks } from "./transport.ts";
import { isObject } from "./type-guards.ts";

const CONNECT_TIMEOUT_MS = 15_000;
const FAST_DELEGATION_GRACE_MS = 250;
const DELEGATE_TOOL_NAME = "delegate";

const NON_FATAL_ERROR_CODES = new Set([
  "session_option_ignored",
  "unsupported_option",
  "unpriced_option",
  "unsupported_event",
  "session_already_configured",
  "response_cancel_not_active",
]);

const FUNCTION_TOOL_INSTRUCTIONS =
  `\n\nTo create a client delegation, call the \`${DELEGATE_TOOL_NAME}\` tool with the complete request (or exact control token such as [[live:status]], [[live:cancel-current]], or [[live:cancel-activity PROVIDER ACTIVITY_ID]]). When the tool returns status "queued", briefly acknowledge if appropriate and wait for the subsequent result message; never invent results. Messages labeled commentary or reference material are silent context—do not speak solely because you received them.`;

const DELEGATE_TOOL = {
  type: "function",
  name: DELEGATE_TOOL_NAME,
  description:
    "Delegate coding, repository investigation, edits, commands, verification, status checks, or cancellation to the Pi coding agent.",
  parameters: {
    type: "object",
    properties: {
      request: {
        type: "string",
        description:
          "The complete user request with relevant conversational context, or an exact control token ([[live:status]], [[live:cancel-current]], [[live:cancel-activity PROVIDER ACTIVITY_ID]]).",
      },
    },
    required: ["request"],
  },
} as const;

type Lifecycle = "idle" | "connecting" | "connected" | "closing" | "closed";

export type RealtimeDelegationMode =
  | "function-call"
  | "function-call-blocking"
  | "muse-client";

export interface RealtimeWsProfile {
  url: string;
  headers?: Record<string, string>;
  delegationMode: RealtimeDelegationMode;
  inputSampleRate: number;
  outputSampleRate: number;
  transcriptionConfig: Record<string, unknown> | null;
  autoContinueAfterTool?: boolean;
  supportsTextItems?: boolean;
  textItemRole?: "user" | "system";
}

export interface RealtimeWsSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  once(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: WebSocket.RawData, isBinary: boolean) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  on(event: "close", listener: (code: number, reason: Buffer) => void): void;
}

export interface RealtimeWsTransportOptions {
  profile: RealtimeWsProfile;
  getApiKey(): Promise<string>;
  sessionId: string;
  instructions: string;
  voice?: string;
  callbacks: LiveTransportCallbacks;
  openPcmMedia?: (
    callbacks: PcmLiveMediaCallbacks,
    sessionId: string,
    rates: { inputSampleRate: number; outputSampleRate: number },
  ) => Promise<PcmLiveMedia>;
  createSocket?: (url: string, headers: Record<string, string>) => RealtimeWsSocket;
  signal?: AbortSignal;
  fastDelegationGraceMs?: number;
}

interface PendingDelegationCall {
  id: string;
  resolved: boolean;
  timer?: NodeJS.Timeout;
}

interface BufferedToolCall {
  callId: string;
  request: string;
}

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("Live connection aborted", "AbortError");
}

function extractRequest(rawArguments: unknown): string {
  if (typeof rawArguments !== "string") return "";
  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (isObject(parsed) && typeof parsed.request === "string") {
      return parsed.request.trim();
    }
  } catch {
    // Fall back to raw text if the model emitted non-JSON arguments.
  }
  return rawArguments.trim();
}

function messageText(message: LiveClientMessage): string {
  if (!("content" in message)) return "";
  return message.content.map(({ text }) => text).join("\n");
}

function isSpeakableContext(message: LiveClientMessage): boolean {
  if (message.type === "session.close") return false;
  if (message.channel === "commentary") return false;
  if (message.channel === "speakable") return true;
  const text = messageText(message);
  return text.startsWith('"Agent Final Message":') ||
    text.startsWith("Background Activity Final:") ||
    text.startsWith("Confirmation Request:");
}

export function buildRealtimeSessionUpdate(
  profile: RealtimeWsProfile,
  instructions: string,
  voice?: string,
): Record<string, unknown> {
  const fullInstructions = profile.delegationMode === "muse-client"
    ? instructions
    : `${instructions}${FUNCTION_TOOL_INSTRUCTIONS}`;

  const inputAudio: Record<string, unknown> = {
    format: { type: "audio/pcm", rate: profile.inputSampleRate },
    turn_detection: { type: "server_vad" },
  };
  if (profile.transcriptionConfig !== null) {
    inputAudio.transcription = profile.transcriptionConfig;
  }

  const outputAudio: Record<string, unknown> = {
    format: { type: "audio/pcm", rate: profile.outputSampleRate },
  };
  if (voice) outputAudio.voice = voice;

  const session: Record<string, unknown> = {
    type: "realtime",
    instructions: fullInstructions,
    output_modalities: ["audio"],
    audio: {
      input: inputAudio,
      output: outputAudio,
    },
  };

  if (profile.delegationMode === "muse-client") {
    session.delegation = { type: "client" };
  } else {
    session.tools = [DELEGATE_TOOL];
    session.tool_choice = "auto";
  }

  return { type: "session.update", session };
}

const MAX_SESSION_UPDATE_RETRIES = 4;

function stripRejectedSessionOption(
  payload: Record<string, unknown>,
  param: string,
): boolean {
  const session = isObject(payload.session) ? payload.session : undefined;
  if (!session) return false;
  const audio = isObject(session.audio) ? session.audio : undefined;
  const input = isObject(audio?.input) ? audio.input : undefined;
  const output = isObject(audio?.output) ? audio.output : undefined;

  if (param.includes("transcription") && input && "transcription" in input) {
    delete input.transcription;
    return true;
  }
  if (param.includes("turn_detection") && input && "turn_detection" in input) {
    delete input.turn_detection;
    return true;
  }
  if (param.includes("voice") && output && "voice" in output) {
    delete output.voice;
    return true;
  }
  if (param.includes("audio.output.format") && output && "format" in output) {
    delete output.format;
    return true;
  }
  if (param.includes("output_modalities") && "output_modalities" in session) {
    delete session.output_modalities;
    return true;
  }
  return false;
}

function parseUnexpectedResponseError(statusCode: number | undefined, body: string): string {
  const status = statusCode ? ` (${statusCode})` : "";
  try {
    const parsed: unknown = JSON.parse(body);
    if (isObject(parsed)) {
      const err = isObject(parsed.error) ? parsed.error : parsed;
      if (typeof err.message === "string" && err.message.trim()) {
        return `Realtime voice connection rejected${status}: ${err.message.trim()}`;
      }
    }
  } catch {
    // Plain text response body.
  }
  const normalized = body.trim().replaceAll(/\s+/g, " ").slice(0, 300);
  return normalized
    ? `Realtime voice connection rejected${status}: ${normalized}`
    : `Realtime voice connection rejected${status}`;
}

export class RealtimeWsTransport implements LiveTransport {
  readonly #options: RealtimeWsTransportOptions;
  readonly #fastGraceMs: number;
  #media: PcmLiveMedia | undefined;
  #socket: RealtimeWsSocket | undefined;
  #state: Lifecycle = "idle";
  #connectPromise: Promise<void> | undefined;
  #closePromise: Promise<void> | undefined;
  #sendTail: Promise<void> = Promise.resolve();
  #muted = false;
  #reportedFailure = false;
  #sessionStarted = false;
  #pendingSessionUpdate: Record<string, unknown> | undefined;
  #sessionUpdateRetries = 0;
  #userSpeaking = false;
  #responseInFlight = false;
  #pendingResponseCreate = false;
  #lastUserTranscript = "";
  #currentAssistantTranscript = "";
  readonly #pendingCalls = new Map<string, PendingDelegationCall>();
  readonly #bufferedCallsByResponse = new Map<string, BufferedToolCall[]>();
  readonly #abortListener: () => void;

  constructor(options: RealtimeWsTransportOptions) {
    this.#options = options;
    this.#fastGraceMs = options.fastDelegationGraceMs ?? FAST_DELEGATION_GRACE_MS;
    this.#abortListener = () => void this.close();
    if (!options.signal?.aborted) {
      options.signal?.addEventListener("abort", this.#abortListener, {
        once: true,
      });
    }
  }

  connect(): Promise<void> {
    if (this.#state === "connected") return Promise.resolve();
    if (this.#connectPromise) return this.#connectPromise;
    if (this.#state === "closing" || this.#state === "closed") {
      return Promise.reject(new Error("Live transport is closed"));
    }
    if (this.#options.signal?.aborted) {
      return Promise.reject(abortError(this.#options.signal));
    }
    this.#state = "connecting";
    this.#connectPromise = this.#connect().catch(async (error) => {
      await this.close();
      throw error;
    });
    return this.#connectPromise;
  }

  async #connect(): Promise<void> {
    const { profile } = this.#options;
    const apiKey = await this.#options.getApiKey();
    if (this.#state !== "connecting") throw abortError(this.#options.signal);

    const media = await (this.#options.openPcmMedia ?? openPcmLiveMedia)(
      {
        onAudioInput: (pcm16Base64) => this.#sendAudioInput(pcm16Base64),
        onInputLevel: (level) => {
          if (this.#state === "connected" && !this.#muted) {
            this.#options.callbacks.onInputLevel(level);
          }
        },
        onOutputLevel: (level) => {
          if (this.#state === "connected") {
            this.#options.callbacks.onOutputLevel(level);
          }
        },
        onMicrophoneRestarted: () => {
          if (this.#state === "connected") {
            this.#options.callbacks.onMicrophoneRestarted();
          }
        },
        onFailure: (error) => this.#reportFailure(error.message),
        onHandoffRequest: () => this.#options.callbacks.onHandoffRequest(),
      },
      this.#options.sessionId,
      {
        inputSampleRate: profile.inputSampleRate,
        outputSampleRate: profile.outputSampleRate,
      },
    );
    if (this.#state !== "connecting") {
      await media.close().catch(() => {});
      throw abortError(this.#options.signal);
    }
    this.#media = media;
    media.setMuted(this.#muted);

    await this.#openSocket(apiKey);
    if (this.#state !== "connecting") throw abortError(this.#options.signal);

    this.#state = "connected";
    await media.startCapture();
  }

  async #openSocket(apiKey: string): Promise<void> {
    const { profile } = this.#options;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      ...(profile.headers ?? {}),
    };
    const socket = this.#options.createSocket
      ? this.#options.createSocket(profile.url, headers)
      : new WebSocket(profile.url, { headers });

    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    let opened = false;
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearTimeout(timeout);
      timeout = undefined;
      this.#options.signal?.removeEventListener("abort", onAbort);
    };
    const finishSuccess = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveReady();
    };
    const finishError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectReady(error);
    };
    const onAbort = () => {
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close(1000, "aborted");
      finishError(abortError(this.#options.signal));
    };

    socket.once("open", () => {
      if (settled) {
        socket.close(1000, "stale");
        return;
      }
      opened = true;
      this.#socket = socket;
      this.#sessionUpdateRetries = 0;
      this.#pendingSessionUpdate = buildRealtimeSessionUpdate(
        profile,
        this.#options.instructions,
        this.#options.voice,
      );
      try {
        socket.send(JSON.stringify(this.#pendingSessionUpdate));
      } catch (cause) {
        finishError(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });

    if (socket instanceof WebSocket) {
      socket.on("unexpected-response", (_req, res) => {
        let body = "";
        res.on("data", (chunk: Buffer | string) => {
          body += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        });
        res.on("end", () => {
          finishError(new Error(parseUnexpectedResponseError(res.statusCode, body)));
          socket.terminate();
        });
      });
    }

    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const raw = typeof data === "string"
        ? data
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Array.isArray(data)
            ? Buffer.concat(data).toString("utf8")
            : Buffer.from(data).toString("utf8");
      this.#handleRawMessage(raw, finishSuccess, finishError);
    });

    socket.on("error", (error) => {
      const detail = error.message ? `: ${error.message}` : "";
      if (!settled) {
        finishError(new Error(`Realtime voice connection failed${detail}`));
        socket.terminate();
      } else {
        this.#reportFailure(`Realtime voice connection failed${detail}`);
      }
    });

    socket.on("close", (code, reason) => {
      const detail = reason.length > 0 ? `: ${reason.toString("utf8")}` : "";
      if (!settled) {
        finishError(
          new Error(
            opened
              ? `Realtime voice closed during setup (${code})${detail}`
              : `Realtime voice closed before connecting (${code})${detail}`,
          ),
        );
        return;
      }
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      if (this.#state === "connecting" || this.#state === "connected") {
        this.#reportFailure(`Realtime voice connection closed (${code})${detail}`);
      }
    });

    if (this.#options.signal?.aborted) {
      onAbort();
    } else {
      this.#options.signal?.addEventListener("abort", onAbort, { once: true });
      timeout = setTimeout(() => {
        socket.terminate();
        finishError(new Error("Realtime voice connection timed out"));
      }, CONNECT_TIMEOUT_MS);
      timeout.unref?.();
    }

    await ready;
  }

  #handleRawMessage(
    raw: string,
    onReady: () => void,
    onConnectError: (error: Error) => void,
  ): void {
    if (this.#state === "closing" || this.#state === "closed") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isObject(parsed) || typeof parsed.type !== "string") return;

    switch (parsed.type) {
      case "session.updated": {
        const sessionObj = isObject(parsed.session) ? parsed.session : undefined;
        const sessionId = typeof sessionObj?.id === "string"
          ? sessionObj.id
          : this.#options.sessionId;
        this.#pendingSessionUpdate = undefined;
        onReady();
        if (!this.#sessionStarted) {
          this.#sessionStarted = true;
          this.#options.callbacks.onEvent({
            type: "session.started",
            session: { id: sessionId },
          });
        }
        return;
      }
      case "session.created": {
        // Wait for session.updated when possible, except if already started.
        return;
      }
      case "input_audio_buffer.speech_started": {
        this.#userSpeaking = true;
        this.#media?.clearPlayback();
        return;
      }
      case "input_audio_buffer.speech_stopped": {
        this.#userSpeaking = false;
        this.#flushPendingResponse();
        return;
      }
      case "conversation.item.input_audio_transcription.delta": {
        const delta = typeof parsed.delta === "string" ? parsed.delta : "";
        if (!delta) return;
        this.#lastUserTranscript += delta;
        this.#options.callbacks.onEvent({
          type: "input_transcript.added",
          item: { text: delta },
        });
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const transcript = typeof parsed.transcript === "string"
          ? parsed.transcript.trim()
          : this.#lastUserTranscript.trim();
        this.#lastUserTranscript = transcript;
        this.#options.callbacks.onEvent({
          type: "turn.done",
          turn: { role: "user", transcript },
        });
        return;
      }
      case "response.created": {
        this.#responseInFlight = true;
        this.#currentAssistantTranscript = "";
        return;
      }
      case "response.output_audio.delta":
      case "response.audio.delta": {
        const delta = typeof parsed.delta === "string" ? parsed.delta : "";
        if (delta) this.#media?.playAudio(delta);
        return;
      }
      case "response.output_audio_transcript.delta":
      case "response.audio_transcript.delta": {
        const delta = typeof parsed.delta === "string" ? parsed.delta : "";
        if (!delta) return;
        this.#currentAssistantTranscript += delta;
        this.#options.callbacks.onEvent({
          type: "output_transcript.added",
          item: { text: delta },
        });
        return;
      }
      case "response.output_audio_transcript.done":
      case "response.audio_transcript.done": {
        if (typeof parsed.transcript === "string" && parsed.transcript.trim()) {
          this.#currentAssistantTranscript = parsed.transcript.trim();
        }
        return;
      }
      case "response.function_call_arguments.done": {
        const name = typeof parsed.name === "string" ? parsed.name : "";
        const callId = typeof parsed.call_id === "string" ? parsed.call_id : "";
        if (name !== DELEGATE_TOOL_NAME || !callId) return;
        const request = extractRequest(parsed.arguments);
        if (this.#options.profile.autoContinueAfterTool) {
          this.#dispatchDelegation(callId, request);
        } else {
          const responseId = typeof parsed.response_id === "string"
            ? parsed.response_id
            : "__default__";
          const list = this.#bufferedCallsByResponse.get(responseId) ?? [];
          list.push({ callId, request });
          this.#bufferedCallsByResponse.set(responseId, list);
        }
        return;
      }
      case "openrouter.delegation.created": {
        const delegationId = typeof parsed.delegation_id === "string"
          ? parsed.delegation_id
          : "";
        if (!delegationId) return;
        const request = typeof parsed.prompt === "string" && parsed.prompt.trim()
          ? parsed.prompt.trim()
          : typeof parsed.text === "string" && parsed.text.trim()
            ? parsed.text.trim()
            : this.#lastUserTranscript.trim();
        this.#dispatchDelegation(delegationId, request);
        return;
      }
      case "response.done": {
        this.#responseInFlight = false;
        const responseObj = isObject(parsed.response) ? parsed.response : undefined;
        const responseId = typeof responseObj?.id === "string"
          ? responseObj.id
          : "__default__";
        const status = typeof responseObj?.status === "string"
          ? responseObj.status
          : "completed";
        const buffered = this.#bufferedCallsByResponse.get(responseId) ??
          this.#bufferedCallsByResponse.get("__default__");
        this.#bufferedCallsByResponse.delete(responseId);
        this.#bufferedCallsByResponse.delete("__default__");
        if (buffered && status === "completed") {
          for (const call of buffered) {
            this.#dispatchDelegation(call.callId, call.request);
          }
        }
        if (this.#currentAssistantTranscript.trim()) {
          const transcript = this.#currentAssistantTranscript.trim();
          this.#currentAssistantTranscript = "";
          this.#options.callbacks.onEvent({
            type: "turn.done",
            turn: { role: "assistant", transcript },
          });
        }
        this.#flushPendingResponse();
        return;
      }
      case "error": {
        const errorObj = isObject(parsed.error) ? parsed.error : undefined;
        const code = typeof errorObj?.code === "string" ? errorObj.code : "";
        const param = typeof errorObj?.param === "string" ? errorObj.param : "";
        const message = typeof errorObj?.message === "string"
          ? errorObj.message
          : typeof parsed.message === "string"
            ? parsed.message
            : "Realtime voice error";
        if (this.#state === "connecting") {
          if (
            (code === "unpriced_option" || code === "unsupported_option") &&
            this.#pendingSessionUpdate &&
            this.#sessionUpdateRetries < MAX_SESSION_UPDATE_RETRIES &&
            stripRejectedSessionOption(this.#pendingSessionUpdate, param || message)
          ) {
            this.#sessionUpdateRetries += 1;
            try {
              this.#socket?.send(JSON.stringify(this.#pendingSessionUpdate));
              return;
            } catch (cause) {
              onConnectError(
                cause instanceof Error ? cause : new Error(String(cause)),
              );
              return;
            }
          }
          if (code === "session_option_ignored") {
            // The rest of session.update was still applied.
            return;
          }
          onConnectError(new Error(code ? `${code}: ${message}` : message));
          return;
        }
        if (NON_FATAL_ERROR_CODES.has(code)) {
          // Non-fatal OpenRouter/provider option notice; leave session open.
          return;
        }
        this.#reportFailure(code ? `${code}: ${message}` : message);
        return;
      }
      default:
        return;
    }
  }

  #dispatchDelegation(id: string, request: string): void {
    const mode = this.#options.profile.delegationMode;
    const entry: PendingDelegationCall = { id, resolved: false };
    this.#pendingCalls.set(id, entry);

    if (mode === "function-call") {
      entry.timer = setTimeout(() => {
        if (entry.resolved || this.#state !== "connected") return;
        entry.resolved = true;
        entry.timer = undefined;
        this.#sendFunctionCallOutput(
          id,
          JSON.stringify({
            status: "queued",
            delegation_id: id,
            note:
              "Work started in background. Wait for the completed result message before claiming results.",
          }),
          false,
        );
      }, this.#fastGraceMs);
      entry.timer.unref?.();
    }

    this.#options.callbacks.onEvent({
      type: "delegation.created",
      item: {
        type: "delegation",
        target: "client",
        id,
        content: [{ type: "input_text", text: request }],
      },
    });
  }

  #sendAudioInput(pcm16Base64: string): void {
    if (this.#state !== "connected" || this.#muted) return;
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({
      type: "input_audio_buffer.append",
      audio: pcm16Base64,
    }));
  }

  #sendFunctionCallOutput(
    callId: string,
    output: string,
    requestResponse: boolean,
  ): void {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: callId,
        output,
      },
    }));
    if (requestResponse && !this.#options.profile.autoContinueAfterTool) {
      this.#requestResponse();
    }
  }

  #sendDelegationOutput(delegationId: string, output: string): void {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "delegation_output",
        delegation_id: delegationId,
        output,
      },
    }));
  }

  #sendTextItem(text: string, speakable: boolean): void {
    if (this.#options.profile.supportsTextItems === false) return;
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const role = this.#options.profile.textItemRole ?? "user";
    socket.send(JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "message",
        role,
        content: [{ type: "input_text", text }],
      },
    }));
    if (speakable && !this.#options.profile.autoContinueAfterTool) {
      this.#requestResponse();
    }
  }

  #requestResponse(): void {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (this.#userSpeaking || this.#responseInFlight) {
      this.#pendingResponseCreate = true;
      return;
    }
    this.#pendingResponseCreate = false;
    this.#responseInFlight = true;
    socket.send(JSON.stringify({ type: "response.create" }));
  }

  #flushPendingResponse(): void {
    if (!this.#pendingResponseCreate || this.#userSpeaking || this.#responseInFlight) {
      return;
    }
    this.#requestResponse();
  }

  #reportFailure(message: string): void {
    if (
      (this.#state !== "connecting" && this.#state !== "connected") ||
      this.#reportedFailure
    ) {
      return;
    }
    this.#reportedFailure = true;
    this.#options.callbacks.onEvent({ type: "error", message });
  }

  send(message: LiveClientMessage): Promise<void> {
    const operation = this.#sendTail.then(() => {
      if (this.#state !== "connected") {
        throw new Error("Live transport is not connected");
      }
      const socket = this.#socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        throw new Error("Realtime voice socket is not connected");
      }
      if (message.type === "session.close") {
        socket.close(1000, "done");
        return;
      }

      const text = messageText(message);
      const speakable = isSpeakableContext(message);

      if (message.type === "delegation.context.append") {
        const pending = this.#pendingCalls.get(message.delegation_item_id);
        if (pending && !pending.resolved && speakable) {
          pending.resolved = true;
          clearTimeout(pending.timer);
          pending.timer = undefined;
          this.#pendingCalls.delete(message.delegation_item_id);
          if (this.#options.profile.delegationMode === "muse-client") {
            this.#sendDelegationOutput(message.delegation_item_id, text);
          } else {
            this.#sendFunctionCallOutput(message.delegation_item_id, text, true);
          }
          return;
        }
      }

      this.#sendTextItem(text, speakable);
    });
    this.#sendTail = operation.catch(() => {});
    return operation;
  }

  setMuted(muted: boolean): void {
    this.#muted = muted;
    if (this.#state === "connected") this.#media?.setMuted(muted);
  }

  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#state = "closing";
    this.#closePromise = this.#close();
    return this.#closePromise;
  }

  async #close(): Promise<void> {
    this.#options.signal?.removeEventListener("abort", this.#abortListener);
    for (const pending of this.#pendingCalls.values()) {
      clearTimeout(pending.timer);
    }
    this.#pendingCalls.clear();
    this.#bufferedCallsByResponse.clear();
    const socket = this.#socket;
    const media = this.#media;
    this.#socket = undefined;
    this.#media = undefined;
    if (
      socket &&
      (socket.readyState === WebSocket.OPEN ||
        socket.readyState === WebSocket.CONNECTING)
    ) {
      socket.close(1000, "done");
    }
    if (media) {
      try {
        await media.close();
      } catch {}
    }
    this.#state = "closed";
  }
}
