import WebSocket from "ws";
import type { LiveTransport } from "./controller.ts";
import type { PcmLiveMedia, PcmLiveMediaCallbacks } from "./pcm-media.ts";
import type { LiveClientMessage } from "./protocol.ts";
import { openPcmLiveMedia } from "./relay.ts";
import type { LiveTransportCallbacks } from "./transport.ts";
import type { RealtimeWsSocket } from "./transport-realtime-ws.ts";
import { isObject } from "./type-guards.ts";

const GEMINI_LIVE_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const CONNECT_TIMEOUT_MS = 15_000;
const FAST_DELEGATION_GRACE_MS = 250;
const DELEGATE_TOOL_NAME = "delegate";

const GEMINI_TOOL_INSTRUCTIONS =
  `\n\nTo create a client delegation, call the \`${DELEGATE_TOOL_NAME}\` function with the complete request (or exact control token such as [[live:status]], [[live:cancel-current]], or [[live:cancel-activity PROVIDER ACTIVITY_ID]]). When the tool returns status "queued", briefly acknowledge if appropriate and wait for the subsequent result message; never invent results.`;

type Lifecycle = "idle" | "connecting" | "connected" | "closing" | "closed";

export interface GeminiLiveWsTransportOptions {
  model: string;
  inputSampleRate?: number;
  outputSampleRate?: number;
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

interface PendingToolCall {
  id: string;
  resolved: boolean;
  timer?: NodeJS.Timeout;
}

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("Live connection aborted", "AbortError");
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

export function buildGeminiLiveSetup(
  model: string,
  instructions: string,
  voice?: string,
): Record<string, unknown> {
  const modelName = model.startsWith("models/") ? model : `models/${model}`;
  const generationConfig: Record<string, unknown> = {
    responseModalities: ["AUDIO"],
  };
  if (voice) {
    generationConfig.speechConfig = {
      voiceConfig: {
        prebuiltVoiceConfig: { voiceName: voice },
      },
    };
  }
  return {
    setup: {
      model: modelName,
      generationConfig,
      systemInstruction: {
        parts: [{ text: `${instructions}${GEMINI_TOOL_INSTRUCTIONS}` }],
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      tools: [
        {
          functionDeclarations: [
            {
              name: DELEGATE_TOOL_NAME,
              description:
                "Delegate coding, repository investigation, edits, commands, verification, status checks, or cancellation to the Pi coding agent.",
              parameters: {
                type: "OBJECT",
                properties: {
                  request: {
                    type: "STRING",
                    description:
                      "The complete user request with relevant conversational context, or an exact control token ([[live:status]], [[live:cancel-current]], [[live:cancel-activity PROVIDER ACTIVITY_ID]]).",
                  },
                },
                required: ["request"],
              },
            },
          ],
        },
      ],
    },
  };
}

export class GeminiLiveWsTransport implements LiveTransport {
  readonly #options: GeminiLiveWsTransportOptions;
  readonly #inputSampleRate: number;
  readonly #outputSampleRate: number;
  readonly #fastGraceMs: number;
  #media: PcmLiveMedia | undefined;
  #socket: RealtimeWsSocket | undefined;
  #state: Lifecycle = "idle";
  #connectPromise: Promise<void> | undefined;
  #closePromise: Promise<void> | undefined;
  #sendTail: Promise<void> = Promise.resolve();
  #muted = false;
  #reportedFailure = false;
  #userTranscript = "";
  #assistantTranscript = "";
  readonly #pendingCalls = new Map<string, PendingToolCall>();
  readonly #abortListener: () => void;

  constructor(options: GeminiLiveWsTransportOptions) {
    this.#options = options;
    this.#inputSampleRate = options.inputSampleRate ?? 16_000;
    this.#outputSampleRate = options.outputSampleRate ?? 24_000;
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
        inputSampleRate: this.#inputSampleRate,
        outputSampleRate: this.#outputSampleRate,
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
    const url = `${GEMINI_LIVE_WS_URL}?key=${encodeURIComponent(apiKey)}`;
    const socket = this.#options.createSocket
      ? this.#options.createSocket(url, {})
      : new WebSocket(url);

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
          buildGeminiLiveSetup(
            this.#options.model,
            this.#options.instructions,
            this.#options.voice,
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
                ? `Gemini Live connection rejected${status}: ${detail}`
                : `Gemini Live connection rejected${status}`,
            ),
          );
          socket.terminate();
        });
      });
    }

    socket.on("message", (data) => {
      const raw = typeof data === "string"
        ? data
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Array.isArray(data)
            ? Buffer.concat(data).toString("utf8")
            : Buffer.from(data).toString("utf8");
      this.#handleRawMessage(raw, finishSuccess);
    });

    socket.on("error", (error) => {
      const detail = error.message ? `: ${error.message}` : "";
      if (!settled) {
        finishError(new Error(`Gemini Live connection failed${detail}`));
        socket.terminate();
      } else {
        this.#reportFailure(`Gemini Live connection failed${detail}`);
      }
    });

    socket.on("close", (code, reason) => {
      const detail = reason.length > 0 ? `: ${reason.toString("utf8")}` : "";
      if (!settled) {
        finishError(
          new Error(
            opened
              ? `Gemini Live closed during setup (${code})${detail}`
              : `Gemini Live closed before connecting (${code})${detail}`,
          ),
        );
        return;
      }
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      if (this.#state === "connecting" || this.#state === "connected") {
        this.#reportFailure(`Gemini Live connection closed (${code})${detail}`);
      }
    });

    if (this.#options.signal?.aborted) {
      onAbort();
    } else {
      this.#options.signal?.addEventListener("abort", onAbort, { once: true });
      timeout = setTimeout(() => {
        socket.terminate();
        finishError(new Error("Gemini Live connection timed out"));
      }, CONNECT_TIMEOUT_MS);
      timeout.unref?.();
    }

    await ready;
  }

  #flushUserTranscript(): void {
    const transcript = this.#userTranscript.trim();
    if (!transcript) return;
    this.#userTranscript = "";
    this.#options.callbacks.onEvent({
      type: "turn.done",
      turn: { role: "user", transcript },
    });
  }

  #flushAssistantTranscript(): void {
    const transcript = this.#assistantTranscript.trim();
    if (!transcript) return;
    this.#assistantTranscript = "";
    this.#options.callbacks.onEvent({
      type: "turn.done",
      turn: { role: "assistant", transcript },
    });
  }

  #handleRawMessage(raw: string, onReady: () => void): void {
    if (this.#state === "closing" || this.#state === "closed") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isObject(parsed)) return;

    if ("setupComplete" in parsed) {
      onReady();
      this.#options.callbacks.onEvent({
        type: "session.started",
        session: { id: this.#options.sessionId },
      });
      return;
    }

    if ("goAway" in parsed) {
      this.#reportFailure("Gemini Live session is closing (goAway). Reconnect to continue.");
      return;
    }

    if (isObject(parsed.serverContent)) {
      const content = parsed.serverContent;
      if (content.interrupted === true) {
        this.#media?.clearPlayback();
        this.#flushAssistantTranscript();
      }
      if (isObject(content.inputTranscription) && typeof content.inputTranscription.text === "string") {
        const text = content.inputTranscription.text;
        if (text) {
          this.#userTranscript += text;
          this.#options.callbacks.onEvent({
            type: "input_transcript.added",
            item: { text },
          });
        }
      }
      if (isObject(content.modelTurn) && Array.isArray(content.modelTurn.parts)) {
        this.#flushUserTranscript();
        for (const part of content.modelTurn.parts) {
          if (
            isObject(part) &&
            isObject(part.inlineData) &&
            typeof part.inlineData.data === "string"
          ) {
            const mimeType = typeof part.inlineData.mimeType === "string"
              ? part.inlineData.mimeType
              : "audio/pcm";
            if (mimeType.startsWith("audio/pcm")) {
              this.#media?.playAudio(part.inlineData.data);
            }
          }
        }
      }
      if (isObject(content.outputTranscription) && typeof content.outputTranscription.text === "string") {
        const text = content.outputTranscription.text;
        if (text) {
          this.#flushUserTranscript();
          this.#assistantTranscript += text;
          this.#options.callbacks.onEvent({
            type: "output_transcript.added",
            item: { text },
          });
        }
      }
      if (content.turnComplete === true) {
        this.#flushUserTranscript();
        this.#flushAssistantTranscript();
      }
    }

    if (isObject(parsed.toolCall) && Array.isArray(parsed.toolCall.functionCalls)) {
      this.#flushUserTranscript();
      for (const call of parsed.toolCall.functionCalls) {
        if (!isObject(call)) continue;
        const name = typeof call.name === "string" ? call.name : "";
        const id = typeof call.id === "string" ? call.id : "";
        if (name !== DELEGATE_TOOL_NAME || !id) continue;
        const args = isObject(call.args) ? call.args : {};
        const request = typeof args.request === "string" ? args.request.trim() : "";
        this.#dispatchDelegation(id, request);
      }
    }
  }

  #dispatchDelegation(id: string, request: string): void {
    const entry: PendingToolCall = { id, resolved: false };
    this.#pendingCalls.set(id, entry);
    entry.timer = setTimeout(() => {
      if (entry.resolved || this.#state !== "connected") return;
      entry.resolved = true;
      entry.timer = undefined;
      this.#sendToolResponse(id, {
        status: "queued",
        delegation_id: id,
        note: "Work started in background. Wait for the completed result message.",
      });
    }, this.#fastGraceMs);
    entry.timer.unref?.();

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
      realtimeInput: {
        audio: {
          data: pcm16Base64,
          mimeType: `audio/pcm;rate=${this.#inputSampleRate}`,
        },
      },
    }));
  }

  #sendToolResponse(id: string, response: Record<string, unknown>): void {
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({
      toolResponse: {
        functionResponses: [
          {
            id,
            name: DELEGATE_TOOL_NAME,
            response,
          },
        ],
      },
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
        throw new Error("Gemini Live socket is not connected");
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
          this.#sendToolResponse(message.delegation_item_id, { result: text });
          return;
        }
      }

      socket.send(JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text }] }],
          turnComplete: speakable,
        },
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
    for (const pending of this.#pendingCalls.values()) {
      clearTimeout(pending.timer);
    }
    this.#pendingCalls.clear();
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
