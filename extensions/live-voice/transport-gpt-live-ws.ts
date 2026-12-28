import WebSocket from "ws";
import type { LiveTransport } from "./controller.ts";
import type { PcmLiveMedia, PcmLiveMediaCallbacks } from "./pcm-media.ts";
import type { LiveClientMessage } from "./protocol.ts";
import { openPcmLiveMedia } from "./relay.ts";
import type { LiveTransportCallbacks } from "./transport.ts";
import type { RealtimeWsSocket } from "./transport-realtime-ws.ts";
import { isObject } from "./type-guards.ts";

const CONNECT_TIMEOUT_MS = 15_000;

type Lifecycle = "idle" | "connecting" | "connected" | "closing" | "closed";

export interface GptLiveWsTransportOptions {
  url: string;
  headers?: Record<string, string>;
  inputSampleRate: number;
  outputSampleRate: number;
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
}

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("Live connection aborted", "AbortError");
}

function extractDelegationText(payload: Record<string, unknown>): string {
  const delegation = isObject(payload.delegation)
    ? payload.delegation
    : isObject(payload.item)
      ? payload.item
      : payload;

  for (const key of ["prompt", "text", "request", "instruction"]) {
    const value = delegation[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }

  const content = delegation.content;
  if (typeof content === "string" && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (isObject(part) && typeof part.text === "string" && part.text.trim()) {
        parts.push(part.text.trim());
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return "";
}

function extractDelegationId(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.delegation_id === "string" && payload.delegation_id) {
    return payload.delegation_id;
  }
  if (typeof payload.id === "string" && payload.id) return payload.id;
  for (const key of ["delegation", "item"]) {
    const nested = payload[key];
    if (isObject(nested) && typeof nested.id === "string" && nested.id) {
      return nested.id;
    }
  }
  return undefined;
}

export function buildGptLiveSessionStart(
  instructions: string,
  voice: string | undefined,
  inputSampleRate: number,
  outputSampleRate: number,
): Record<string, unknown> {
  const outputAudio: Record<string, unknown> = {
    format: { type: "audio/pcm", rate: outputSampleRate },
  };
  if (voice) outputAudio.voice = voice;

  return {
    type: "session.start",
    session: {
      instructions,
      audio: {
        input: { format: { type: "audio/pcm", rate: inputSampleRate } },
        output: outputAudio,
      },
      delegation: { type: "client" },
    },
  };
}

export class GptLiveWsTransport implements LiveTransport {
  readonly #options: GptLiveWsTransportOptions;
  #media: PcmLiveMedia | undefined;
  #socket: RealtimeWsSocket | undefined;
  #state: Lifecycle = "idle";
  #connectPromise: Promise<void> | undefined;
  #closePromise: Promise<void> | undefined;
  #sendTail: Promise<void> = Promise.resolve();
  #muted = false;
  #reportedFailure = false;
  #lastUserTranscript = "";
  #lastAssistantTranscript = "";
  readonly #abortListener: () => void;

  constructor(options: GptLiveWsTransportOptions) {
    this.#options = options;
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
        inputSampleRate: this.#options.inputSampleRate,
        outputSampleRate: this.#options.outputSampleRate,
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
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      ...(this.#options.headers ?? {}),
    };
    const socket = this.#options.createSocket
      ? this.#options.createSocket(this.#options.url, headers)
      : new WebSocket(this.#options.url, { headers });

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
      try {
        socket.send(JSON.stringify(
          buildGptLiveSessionStart(
            this.#options.instructions,
            this.#options.voice,
            this.#options.inputSampleRate,
            this.#options.outputSampleRate,
          ),
        ));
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
          const status = res.statusCode ? ` (${res.statusCode})` : "";
          const detail = body.trim().replaceAll(/\s+/g, " ").slice(0, 300);
          finishError(
            new Error(
              detail
                ? `GPT-Live connection rejected${status}: ${detail}`
                : `GPT-Live connection rejected${status}`,
            ),
          );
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
        finishError(new Error(`GPT-Live connection failed${detail}`));
        socket.terminate();
      } else {
        this.#reportFailure(`GPT-Live connection failed${detail}`);
      }
    });

    socket.on("close", (code, reason) => {
      const detail = reason.length > 0 ? `: ${reason.toString("utf8")}` : "";
      if (!settled) {
        finishError(
          new Error(
            opened
              ? `GPT-Live closed during setup (${code})${detail}`
              : `GPT-Live closed before connecting (${code})${detail}`,
          ),
        );
        return;
      }
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      if (this.#state === "connecting" || this.#state === "connected") {
        this.#reportFailure(`GPT-Live connection closed (${code})${detail}`);
      }
    });

    if (this.#options.signal?.aborted) {
      onAbort();
    } else {
      this.#options.signal?.addEventListener("abort", onAbort, { once: true });
      timeout = setTimeout(() => {
        socket.terminate();
        finishError(new Error("GPT-Live connection timed out"));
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
      case "session.started": {
        const sessionObj = isObject(parsed.session) ? parsed.session : undefined;
        const sessionId = typeof sessionObj?.id === "string"
          ? sessionObj.id
          : this.#options.sessionId;
        onReady();
        this.#options.callbacks.onEvent({
          type: "session.started",
          session: { id: sessionId },
        });
        return;
      }
      case "session.output_audio.delta":
      case "output_audio.delta": {
        const audio = typeof parsed.audio === "string"
          ? parsed.audio
          : typeof parsed.delta === "string"
            ? parsed.delta
            : "";
        if (audio) this.#media?.playAudio(audio);
        return;
      }
      case "session.input_transcript.delta":
      case "input_transcript.added": {
        const item = isObject(parsed.item) ? parsed.item : undefined;
        const text = typeof parsed.delta === "string"
          ? parsed.delta
          : typeof parsed.text === "string"
            ? parsed.text
            : typeof item?.text === "string"
              ? item.text
              : "";
        if (!text) return;
        this.#lastUserTranscript = text.startsWith(this.#lastUserTranscript)
          ? text
          : this.#lastUserTranscript + text;
        this.#options.callbacks.onEvent({
          type: "input_transcript.added",
          item: { text },
        });
        return;
      }
      case "session.input_transcript.done": {
        const transcript = typeof parsed.transcript === "string"
          ? parsed.transcript.trim()
          : typeof parsed.text === "string"
            ? parsed.text.trim()
            : this.#lastUserTranscript.trim();
        this.#lastUserTranscript = "";
        this.#options.callbacks.onEvent({
          type: "turn.done",
          turn: { role: "user", transcript },
        });
        return;
      }
      case "session.output_transcript.delta":
      case "output_transcript.added": {
        const item = isObject(parsed.item) ? parsed.item : undefined;
        const text = typeof parsed.delta === "string"
          ? parsed.delta
          : typeof parsed.text === "string"
            ? parsed.text
            : typeof item?.text === "string"
              ? item.text
              : "";
        if (!text) return;
        this.#lastAssistantTranscript = text.startsWith(this.#lastAssistantTranscript)
          ? text
          : this.#lastAssistantTranscript + text;
        this.#options.callbacks.onEvent({
          type: "output_transcript.added",
          item: { text },
        });
        return;
      }
      case "session.output_transcript.done": {
        const transcript = typeof parsed.transcript === "string"
          ? parsed.transcript.trim()
          : typeof parsed.text === "string"
            ? parsed.text.trim()
            : this.#lastAssistantTranscript.trim();
        this.#lastAssistantTranscript = "";
        this.#options.callbacks.onEvent({
          type: "turn.done",
          turn: { role: "assistant", transcript },
        });
        return;
      }
      case "turn.done": {
        const turn = isObject(parsed.turn) ? parsed.turn : undefined;
        if (
          turn &&
          (turn.role === "user" || turn.role === "assistant") &&
          typeof turn.transcript === "string"
        ) {
          this.#options.callbacks.onEvent({
            type: "turn.done",
            turn: { role: turn.role, transcript: turn.transcript },
          });
        }
        return;
      }
      case "session.delegation.created":
      case "delegation.created": {
        const id = extractDelegationId(parsed);
        if (!id) return;
        const text = extractDelegationText(parsed) || this.#lastUserTranscript.trim();
        this.#options.callbacks.onEvent({
          type: "delegation.created",
          item: {
            type: "delegation",
            target: "client",
            id,
            content: [{ type: "input_text", text }],
          },
        });
        return;
      }
      case "session.closed": {
        if (this.#state === "connected") {
          this.#reportFailure("GPT-Live session closed by server");
        }
        return;
      }
      case "error": {
        const errorObj = isObject(parsed.error) ? parsed.error : undefined;
        const message = typeof errorObj?.message === "string"
          ? errorObj.message
          : typeof parsed.message === "string"
            ? parsed.message
            : "GPT-Live error";
        if (this.#state === "connecting") {
          onConnectError(new Error(message));
          return;
        }
        this.#reportFailure(message);
        return;
      }
      default:
        return;
    }
  }

  #sendAudioInput(pcm16Base64: string): void {
    if (this.#state !== "connected" || this.#muted) return;
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({
      type: "session.input_audio.append",
      audio: pcm16Base64,
    }));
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
        throw new Error("GPT-Live socket is not connected");
      }
      if (message.type === "session.close") {
        socket.send(JSON.stringify({ type: "session.close" }));
        return;
      }
      const content = message.content.map(({ text }) => text).join("\n");
      if (message.type === "delegation.context.append") {
        socket.send(JSON.stringify({
          type: "session.commentary.append",
          delegation_id: message.delegation_item_id,
          content,
        }));
        return;
      }
      socket.send(JSON.stringify({
        type: "session.commentary.append",
        content,
      }));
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
