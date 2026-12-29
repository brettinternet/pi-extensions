import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { AgentSession, VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { LIVE_MODEL } from "./protocol.ts";

type SpokenMessage = (UserMessage | AssistantMessage) & { liveVoice: true };
type PendingTurn = { message: SpokenMessage; onSaved?: () => void };

function spokenMessage(role: SpokenMessage["role"], text: string): SpokenMessage {
  const content = [{ type: "text" as const, text }];
  const timestamp = Date.now();
  if (role === "user") return { role, content, timestamp, liveVoice: true };
  return {
    role, content, timestamp, liveVoice: true,
    api: "openai-codex-live",
    provider: "openai-codex",
    model: LIVE_MODEL,
    stopReason: "stop",
    // Realtime doesn't report per-turn token counts. Pi estimates this text
    // instead of using it as a checkpoint for the coding model's context.
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

// Pi 1.10–1.12 has no silent native append on ExtensionAPI. Its synchronous
// ctx.getContextUsage() calls the owning AgentSession. Observe that receiver
// for this one call only; never leave a hook installed or span an await.
// Fail closed if the host changes. No session files or Pi install are patched.
function owningSession(ctx: ExtensionContext): AgentSession | undefined {
  if (!/^1\.(10|11|12)\./.test(VERSION)) return;
  const manager = ctx.sessionManager;
  const proto = AgentSession.prototype;
  const original = proto.getContextUsage;
  if (typeof original !== "function" || typeof proto.refreshContext !== "function" ||
      typeof proto["_emit"] !== "function") return;

  let owner: AgentSession | undefined;
  try {
    proto.getContextUsage = function () {
      if (this.sessionManager === manager) owner = this;
      return original.call(this);
    };
    ctx.getContextUsage();
  } finally {
    proto.getContextUsage = original;
  }
  return owner;
}

// Lives across calls on one branch, not in the disposable voice editor. A
// pending turn must survive Esc, but must never move to another session/tree.
export class LiveTranscript {
  readonly #pending: PendingTurn[] = [];
  readonly #session: AgentSession;
  readonly #ctx: ExtensionContext;
  readonly #id: string;
  readonly #unsubscribe: () => void;
  #waiting = false;
  #closed = false;

  private constructor(session: AgentSession, ctx: ExtensionContext, pi: ExtensionAPI) {
    this.#session = session;
    this.#ctx = ctx;
    this.#id = ctx.sessionManager.getSessionId();
    // Steering and queued follow-ups may arrive before agent_settled. User
    // message_start is after the last tool result but before Pi records the
    // new prompt. Put speech ahead of that prompt, never into a tool loop.
    this.#unsubscribe = pi.on("message_start", (event) => {
      if (event.message.role === "user") this.flush("before-user");
    });
  }

  static open(ctx: ExtensionContext, pi: ExtensionAPI): LiveTranscript | undefined {
    try {
      const session = owningSession(ctx);
      if (session) {
        if (!session.sessionManager.isPersisted()) {
          ctx.ui.notify("This Pi session is temporary. Voice turns will not survive exit.", "warning");
        }
        return new LiveTranscript(session, ctx, pi);
      }
    } catch {
      // Unsupported host or unavailable session. Don't silently lose a call.
    }
    ctx.ui.notify("Native voice transcripts unavailable in this Pi. Use /live-transcript off to start without saving.", "error");
    return undefined;
  }

  get pending(): number {
    return this.#pending.length;
  }

  record(role: SpokenMessage["role"], text: string, onSaved?: () => void): void {
    if (this.#closed || !text.trim()) return;
    this.#pending.push({ message: spokenMessage(role, text), onSaved });
    this.flush();
  }

  flush(boundary: "idle" | "before-user" = "idle"): void {
    if (this.#closed || !this.#pending.length) return;
    const session = this.#session;
    const manager = session.sessionManager;
    if (manager.getSessionId() !== this.#id) return this.close();
    // Don't split a tool call/result pair or steer work already in flight.
    // agent_settled drains before the next delegation. waitForIdle also
    // covers manual compaction and failures before a run starts.
    if (boundary === "idle" && !session.isIdle) {
      if (!this.#waiting) {
        this.#waiting = true;
        void session.waitForIdle().then(() => {
          this.#waiting = false;
          this.flush();
        });
      }
      return;
    }

    const saved: SpokenMessage[] = [];
    try {
      while (this.#pending.length) {
        const { message, onSaved } = this.#pending[0]!;
        manager.appendMessage(message);
        this.#pending.shift();
        saved.push(message);
        onSaved?.();
      }
    } catch {
      this.#ctx.ui.notify("Could not save a voice turn. Will retry when idle or leaving voice.", "error");
    }
    if (!saved.length) return;
    try {
      // Pi otherwise tries to resume the coding session on the voice model.
      const model = session.model;
      if (model && saved.some((m) => m.role === "assistant")) {
        manager.appendModelChange(model.provider, model.id);
      }
      session.refreshContext();
      // Like Pi's idle custom-message path, notify UI subscribers only.
      // Don't feed spoken text back through input, agent or delegation hooks.
      for (const message of saved) {
        session["_emit"]({ type: "message_start", message });
        session["_emit"]({ type: "message_end", message });
      }
    } catch {
      this.#ctx.ui.notify("Voice history saved, but Pi couldn't refresh it. Resume this session to refresh.", "warning");
    }
  }

  close(): void {
    this.#closed = true;
    this.#unsubscribe();
    if (this.#pending.length) {
      this.#pending.length = 0;
      this.#ctx.ui.notify("Left the branch with unsaved voice turns. They were not copied to the new branch.", "warning");
    }
  }
}
