import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionContext,
  KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AutocompleteItem,
  EditorComponent,
  EditorTheme,
  TUI,
} from "@earendil-works/pi-tui";
import {
  BACKGROUND_ACTIVITY_FINISHED_EVENT,
  BACKGROUND_ACTIVITY_STARTED_EVENT,
} from "./background-activity.ts";
import {
  CONFIRMATION_CANCELLED_EVENT,
  CONFIRMATION_REQUESTED_EVENT,
} from "./confirmation.ts";
import { LiveSession, type LiveStopMode } from "./controller.ts";
import {
  isDroppedFilePaste,
  loadDroppedImages,
} from "./image-attachments.ts";
import { LiveMemory } from "./live-memory.ts";
import { chooseMemory, memoryCommand, transcriptCommand } from "./memory-ui.ts";
import { LiveTranscript } from "./transcript.ts";
import {
  completeLiveArguments,
  fetchOpenRouterRealtimeModels,
  formatLiveTargetBadge,
  hasProviderAuth,
  LIVE_PROVIDER_ORDER,
  type LiveTarget,
  loadLivePreference,
  parseLiveCommandArgs,
  resolveLiveTarget,
  resolveProviderApiKey,
  saveLivePreference,
} from "./providers.ts";
import {
  RELAY_SOCKET_DISPLAY_PATH,
  requestVoiceRelayHandoff,
  startVoiceRelay,
  type VoiceRelay,
  voiceRelayOwner,
} from "./relay.ts";
import {
  acquireVoiceLock,
  requestVoiceLockHandoff,
  VoiceLockHeldError,
  type VoiceLock,
  type VoiceLockHandoffRequest,
  type VoiceLockHandoffResponse,
} from "./voice-lock.ts";
import {
  DEFAULT_TRANSCRIPT_LIMIT,
  LiveVisualizer,
} from "./visualizer.ts";

export const LIVE_TRANSCRIPT_LIMIT_FLAG = "live-transcript-limit";
export const LIVE_PROVIDER_FLAG = "live-provider";
export const LIVE_MODEL_FLAG = "live-model";
export const LIVE_VOICE_FLAG = "live-voice";

function stringFlag(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const RELAY_ACTIONS = [
  { value: "start", label: "start", description: "Share this machine's audio" },
  { value: "stop", label: "stop", description: "Stop sharing audio" },
  { value: "status", label: "status", description: "Show relay state" },
] as const;

function completeRelayActions(prefix: string): AutocompleteItem[] | null {
  const query = prefix.trimStart().toLowerCase();
  const matches = RELAY_ACTIONS.filter(({ value }) => value.startsWith(query));
  return matches.length > 0 ? [...matches] : null;
}

class VoiceRelayCommand {
  #relay: VoiceRelay | undefined;
  #context: ExtensionContext | undefined;

  async run(action: string, context: ExtensionContext): Promise<void> {
    this.#context = context;
    if (action === "stop") {
      if (!this.#relay) {
        context.ui.notify("Voice relay is not running", "info");
        return;
      }
      await this.stop();
      context.ui.notify("Voice relay stopped", "info");
      return;
    }
    if (action === "status" || (action === "start" && this.#relay)) {
      context.ui.notify(this.#describe(), "info");
      return;
    }
    if (action !== "start") {
      context.ui.notify("Usage: /live-relay [start|stop|status]", "error");
      return;
    }
    try {
      this.#relay = await startVoiceRelay({
        onConnectionChange: () => this.#showStatus(),
      });
    } catch (cause) {
      context.ui.notify(
        cause instanceof Error ? cause.message : String(cause),
        "error",
      );
      return;
    }
    this.#showStatus();
    context.ui.notify(this.#describe(), "info");
  }

  async stop(): Promise<void> {
    const relay = this.#relay;
    this.#relay = undefined;
    await relay?.close();
    this.#showStatus();
  }

  #describe(): string {
    const relay = this.#relay;
    if (!relay) return "Voice relay is not running";
    const ownerHost = relay.ownerHost();
    return `Voice relay ${ownerHost ? `in use by ${ownerHost}` : "idle"} at ${RELAY_SOCKET_DISPLAY_PATH}. Forward it with:\nssh -N -R /home/<user>/.pi/live-voice-relay.sock:${relay.path} <host>`;
  }

  #showStatus(): void {
    const relay = this.#relay;
    const ui = this.#context?.ui;
    if (!ui) return;
    const ownerHost = relay?.ownerHost();
    ui.setStatus(
      "pi-live-voice-relay",
      relay
        ? ownerHost
          ? ui.theme.fg("success", `⇄ ${ownerHost}`)
          : ui.theme.fg("dim", "⇄ relay")
        : undefined,
    );
  }
}

export function combineRestoredDrafts(
  previousText: string,
  pendingTypedNote: string | undefined,
  liveDraft = "",
): string {
  return [previousText, pendingTypedNote ?? "", liveDraft]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

export function parseTranscriptLimit(
  value: string | boolean | undefined,
): number {
  if (value === undefined) return DEFAULT_TRANSCRIPT_LIMIT;
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    throw new Error("--live-transcript-limit must be a positive integer");
  }
  const limit = Number(value.trim());
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("--live-transcript-limit must be a positive integer");
  }
  return limit;
}

type EditorFactory = (
  tui: TUI,
  theme: EditorTheme,
  keybindings: KeybindingsManager,
) => EditorComponent;

class LiveExtensionRuntime {
  readonly #pi: ExtensionAPI;
  #session: LiveSession | undefined;
  #memory = new LiveMemory();
  #transcript?: LiveTranscript;
  #starting?: LiveTarget["provider"];
  #generation = 0;
  #voiceLock: VoiceLock | undefined;
  #context: ExtensionContext | undefined;
  #visualizer: LiveVisualizer | undefined;
  #animation: NodeJS.Timeout | undefined;
  #resumePromise: Promise<void> | undefined;
  #previousEditor: EditorFactory | undefined;
  #previousText = "";

  constructor(pi: ExtensionAPI) {
    this.#pi = pi;
  }

  beforeTree(context: ExtensionContext) {
    // Pi switches the active leaf before session_tree listeners run.
    if (this.#session?.transcript || (this.#starting === "openai-codex" && this.#memory.saveTranscript)) {
      context.ui.notify("End voice with Esc before changing branches.", "warning");
      return { cancel: true };
    }
  }

  async leaveBranch() {
    this.#generation++;
    this.#transcript?.close();
    this.#transcript = undefined;
    // A pending chooser/editor must not change the next branch's consent.
    this.#memory = new LiveMemory();
    await this.stop("shutdown");
  }

  async configure(context: ExtensionContext, args: string, command: "memory" | "transcript") {
    if (this.#session || this.#starting) {
      context.ui.notify(`End voice before changing its ${command} setting.`, "warning");
      return;
    }
    if (command === "transcript") transcriptCommand(this.#memory, context, args);
    else await memoryCommand(this.#memory, context, args);
  }

  async toggle(
    context: ExtensionContext,
    overrides: { provider?: string; model?: string; voice?: string },
    transcriptLimit: string | boolean | undefined,
  ): Promise<void> {
    if (this.#session) {
      await this.stop();
      return;
    }
    if (context.mode !== "tui") {
      context.ui.notify("/live requires Pi's interactive TUI", "error");
      return;
    }

    let parsedTranscriptLimit: number;
    try {
      parsedTranscriptLimit = parseTranscriptLimit(transcriptLimit);
    } catch (cause) {
      context.ui.notify(
        cause instanceof Error ? cause.message : String(cause),
        "error",
      );
      return;
    }

    let target: LiveTarget;
    try {
      target = resolveLiveTarget({
        context,
        provider: overrides.provider ?? stringFlag(this.#pi.getFlag(LIVE_PROVIDER_FLAG)),
        model: overrides.model ?? stringFlag(this.#pi.getFlag(LIVE_MODEL_FLAG)),
        voice: overrides.voice ?? stringFlag(this.#pi.getFlag(LIVE_VOICE_FLAG)),
        savedPreference: loadLivePreference(),
      });
    } catch (cause) {
      context.ui.notify(
        cause instanceof Error ? cause.message : String(cause),
        "error",
      );
      return;
    }

    if (this.#starting) return;
    this.#starting = target.provider;
    const generation = this.#generation;
    try {
      if (target.provider === "openai-codex" && !await chooseMemory(this.#memory, context)) return;
      if (generation !== this.#generation) return;
      if (target.provider === "openai-codex" && this.#memory.saveTranscript && !this.#transcript) {
        this.#transcript = LiveTranscript.open(context, this.#pi);
        if (!this.#transcript) return;
      }
      await this.#start(context, target, parsedTranscriptLimit, generation);
    } finally {
      this.#starting = undefined;
    }
  }

  async #start(
    context: ExtensionContext,
    target: LiveTarget,
    parsedTranscriptLimit: number,
    generation: number,
  ): Promise<void> {
    if (this.#voiceLock) {
      try {
        this.#voiceLock.release();
        this.#voiceLock = undefined;
      } catch (error) {
        context.ui.notify(
          error instanceof Error ? error.message : String(error),
          "error",
        );
        return;
      }
    }

    const previousEditor = context.ui.getEditorComponent();
    const previousText = context.ui.getEditorText();
    const sessionId = context.sessionManager.getSessionId();
    try {
      // The relay owner may be on another machine; pausing it also releases
      // this machine's lock when it is local.
      const relayOwner = await voiceRelayOwner();
      if (relayOwner) {
        if (!(await this.#confirmVoiceMove(
          context,
          `a Pi session on ${relayOwner.host} (session ${relayOwner.sessionId})`,
        ))) {
          return;
        }
        const handoff = await requestVoiceRelayHandoff(sessionId);
        if (!handoff.accepted) {
          context.ui.notify(
            handoff.reason ?? "The other Pi session declined the voice handoff.",
            "warning",
          );
          return;
        }
      }
      let voiceLock: VoiceLock;
      try {
        voiceLock = await acquireVoiceLock(sessionId);
      } catch (error) {
        if (!(error instanceof VoiceLockHeldError) || !error.owner) throw error;
        const owner = error.owner;
        if (!(await this.#confirmVoiceMove(
          context,
          `another Pi session (PID ${owner.pid}, session ${owner.sessionId})`,
        ))) {
          return;
        }
        const handoff = await requestVoiceLockHandoff(owner, sessionId);
        if (!handoff.accepted) {
          context.ui.notify(
            handoff.reason ?? "The other Pi session declined the voice handoff.",
            "warning",
          );
          return;
        }
        voiceLock = await acquireVoiceLock(sessionId);
      }
      if (generation !== this.#generation) {
        voiceLock.release();
        return;
      }
      this.#voiceLock = voiceLock;
    } catch (error) {
      context.ui.notify(
        error instanceof Error ? error.message : String(error),
        "error",
      );
      return;
    }

    this.#context = context;
    this.#previousEditor = previousEditor;
    this.#previousText = previousText;

    let session: LiveSession | undefined;
    let pendingError: Error | undefined;
    try {
      session = new LiveSession({
        pi: this.#pi,
        context,
        target,
        memory: target.provider === "openai-codex" ? this.#memory : undefined,
        transcript: target.provider === "openai-codex" ? this.#transcript : undefined,
        callbacks: {
          onDisconnected: () => {
            if (this.#session !== session) return;
            this.#voiceLock?.release();
            this.#voiceLock = undefined;
            context.ui.notify("Voice disconnected. Work continues. Space reconnects; Esc ends voice.", "warning");
          },
          onPhase: (phase) => this.#visualizer?.setPhase(phase),
          onInputLevel: (level) => this.#visualizer?.setInputLevel(level),
          onUserTranscript: (text, finalized, startsNew) =>
            this.#visualizer?.setUserTranscript(text, finalized, startsNew),
          onAgentTranscript: (text, finalized, startsNew) =>
            this.#visualizer?.setAgentTranscript(text, finalized, startsNew),
          onAttachmentsChanged: (count) =>
            this.#visualizer?.setAttachmentCount(count),
          onWorkStatus: (status) => this.#visualizer?.setWorkStatus(status),
          onPendingUpdatesChanged: (pending) =>
            this.#visualizer?.setPendingUpdates(pending),
          onHandoffRequest: () =>
            this.#handleHandoff({ requesterSessionId: "voice relay" }),
          onTerminal: (error) =>
            session && this.#finish(session, error ?? pendingError),
        },
      });
      this.#session = session;
      this.#voiceLock?.setHandoffHandler((request) =>
        this.#handleHandoff(request),
      );
      const activeSession = session;
      const { transcript } = session;

      context.ui.setEditorComponent((tui, editorTheme, keybindings) => {
        const visualizer = new LiveVisualizer(
          tui,
          editorTheme,
          keybindings,
          context.ui.theme,
          {
            transcriptLimit: parsedTranscriptLimit,
            pendingTurns: transcript ? () => transcript.pending : undefined,
            targetLabel: formatLiveTargetBadge(target),
            onStop: () => void this.stop(),
            onToggleMute: () => activeSession.toggleMute(),
            onResume: () => void this.#resume(activeSession),
            isDrop: (data) => isDroppedFilePaste(data, context.cwd),
            onDrop: (data) =>
              void this.#attachDroppedImages(activeSession, data),
            onTypedNote: (text) => activeSession.stageTypedNote(text),
          },
        );
        this.#visualizer = visualizer;
        return visualizer;
      });
      context.ui.setEditorText("");
      this.#animation = setInterval(() => {
        this.#visualizer?.advanceFrame();
      }, 80);

      await session.start();
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      pendingError = error;
      if (session) {
        try {
          await session.stop();
        } catch {}
        this.#finish(session, error);
      } else {
        this.#reset(error);
      }
    }
  }

  async #resume(session: LiveSession): Promise<void> {
    if (this.#session !== session || !session.isPaused()) return;
    if (this.#resumePromise) return this.#resumePromise;
    const context = this.#context;
    if (!context) return;

    const resume = async (): Promise<void> => {
      const sessionId = context.sessionManager.getSessionId();
      let voiceLock: VoiceLock;
      let assignedLock: VoiceLock | undefined;
      try {
        if (await voiceRelayOwner()) {
          const handoff = await requestVoiceRelayHandoff(sessionId);
          if (!handoff.accepted) {
            throw new Error(
              handoff.reason ?? "The active voice session declined the pause request.",
            );
          }
        }
        try {
          voiceLock = await acquireVoiceLock(sessionId);
        } catch (error) {
          if (!(error instanceof VoiceLockHeldError) || !error.owner) throw error;
          const handoff = await requestVoiceLockHandoff(error.owner, sessionId);
          if (!handoff.accepted) {
            throw new Error(
              handoff.reason ?? "The active voice session declined the pause request.",
            );
          }
          voiceLock = await acquireVoiceLock(sessionId);
        }
        if (this.#session !== session || !session.isPaused()) {
          voiceLock.release();
          return;
        }
        this.#voiceLock = voiceLock;
        assignedLock = voiceLock;
        voiceLock.setHandoffHandler((request) => this.#handleHandoff(request));
        await session.resume();
      } catch (cause) {
        if (assignedLock && this.#voiceLock === assignedLock) {
          try {
            assignedLock.release();
          } catch {}
          this.#voiceLock = undefined;
        }
        if (this.#session === session) {
          context.ui.notify(
            cause instanceof Error ? cause.message : String(cause),
            "warning",
          );
        }
      }
    };

    this.#resumePromise = resume().finally(() => {
      this.#resumePromise = undefined;
    });
    return this.#resumePromise;
  }

  async #confirmVoiceMove(
    context: ExtensionContext,
    owner: string,
  ): Promise<boolean> {
    this.#pi.events.emit("herdr:blocked", {
      active: true,
      label: "Voice handoff approval required",
      scope: "root",
    });
    let moveVoice: boolean;
    try {
      moveVoice = await context.ui.confirm(
        "Activate voice here?",
        `Live voice is active in ${owner}. Pause voice there and activate it here? Its transcript, drafts, and running work will remain in that session.`,
      );
    } finally {
      this.#pi.events.emit("herdr:blocked", { active: false, scope: "root" });
    }
    if (!moveVoice) {
      context.ui.notify("Voice remains active in the other Pi session.", "info");
    }
    return moveVoice;
  }

  async #attachDroppedImages(
    session: LiveSession,
    data: string,
  ): Promise<void> {
    const context = this.#context;
    if (!context || this.#session !== session) return;
    try {
      const attachments = await session.loadImages(() =>
        loadDroppedImages(data, context.cwd),
      );
      if (this.#session !== session) return;
      if (attachments.length === 0) {
        context.ui.notify("Drop one or more image files while live", "warning");
        return;
      }
      context.ui.notify(
        `Attached ${attachments.map(({ name }) => name).join(", ")}`,
        "info",
      );
    } catch (cause) {
      if (this.#session !== session) return;
      context.ui.notify(
        cause instanceof Error ? cause.message : String(cause),
        "error",
      );
    }
  }

  handleAgentMessage(message: AgentMessage): void {
    this.#session?.handleAgentMessage(message);
  }

  handleAgentSettled(): void {
    this.#transcript?.flush();
    this.#session?.handleAgentSettled();
  }

  handleToolCallStarted(toolCallId: string): void {
    this.#session?.handleToolCallStarted(toolCallId);
  }

  handleBackgroundActivityStarted(event: unknown): void {
    this.#session?.handleBackgroundActivityStarted(event);
  }

  handleBackgroundActivityFinished(event: unknown): void {
    this.#session?.handleBackgroundActivityFinished(event);
  }

  handleConfirmationRequested(event: unknown): void {
    this.#session?.handleConfirmationRequested(event);
  }

  handleConfirmationCancelled(event: unknown): void {
    this.#session?.handleConfirmationCancelled(event);
  }

  handleAsyncJobStarted(event: unknown): void {
    this.#session?.handleAsyncJobStarted(event);
  }

  handleAsyncJobCompleted(event: unknown): void {
    this.#session?.handleAsyncJobCompleted(event);
  }

  async stop(mode: LiveStopMode = "handoff"): Promise<void> {
    const session = this.#session;
    if (!session) return;
    try {
      await session.stop(mode);
    } finally {
      this.#finish(session);
    }
  }

  async #handleHandoff(
    _request: VoiceLockHandoffRequest,
  ): Promise<VoiceLockHandoffResponse> {
    const session = this.#session;
    if (!session) return { accepted: true };
    const blockers = session.handoffBlockers();
    if (blockers.length > 0) {
      return { accepted: false, reason: blockers.join(" ") };
    }
    try {
      await session.pause();
      this.#voiceLock?.release();
      this.#voiceLock = undefined;
      return { accepted: true };
    } catch (cause) {
      return {
        accepted: false,
        reason: cause instanceof Error
          ? `Voice could not be paused in the old session: ${cause.message}`
          : "Voice could not be paused in the old session.",
      };
    }
  }

  #finish(session: LiveSession, error?: Error): void {
    if (this.#session !== session) return;
    this.#transcript?.flush();
    const pendingTypedNote = session.takePendingTypedNote();
    this.#session = undefined;
    this.#reset(error, pendingTypedNote);
  }

  #reset(error?: Error, pendingTypedNote?: string): void {
    clearInterval(this.#animation);
    this.#animation = undefined;
    this.#resumePromise = undefined;
    const context = this.#context;
    const liveDraft = context && this.#visualizer
      ? context.ui.getEditorText()
      : "";
    this.#visualizer = undefined;
    this.#context = undefined;
    const previousEditor = this.#previousEditor;
    const previousText = this.#previousText;
    this.#previousEditor = undefined;
    this.#previousText = "";
    try {
      this.#voiceLock?.release();
      this.#voiceLock = undefined;
    } catch (cause) {
      error ??= cause instanceof Error ? cause : new Error(String(cause));
    }
    if (!context) return;
    try {
      context.ui.setEditorComponent(previousEditor);
      context.ui.setEditorText(
        combineRestoredDrafts(previousText, pendingTypedNote, liveDraft),
      );
    } catch (cause) {
      error ??= cause instanceof Error ? cause : new Error(String(cause));
    }
    if (error) context.ui.notify(error.message, "error");
  }
}

async function showLiveModels(
  context: ExtensionContext,
  pi: ExtensionAPI,
): Promise<void> {
  const saved = loadLivePreference();
  let activeLine: string;
  try {
    const resolved = resolveLiveTarget({
      context,
      provider: stringFlag(pi.getFlag(LIVE_PROVIDER_FLAG)),
      model: stringFlag(pi.getFlag(LIVE_MODEL_FLAG)),
      voice: stringFlag(pi.getFlag(LIVE_VOICE_FLAG)),
      savedPreference: saved,
    });
    const voice = resolved.voice ? ` (${resolved.voice})` : "";
    activeLine = `Active default: ${resolved.provider}:${resolved.model}${voice}`;
  } catch {
    activeLine = "Active default: none configured";
  }

  const providerLines = LIVE_PROVIDER_ORDER.map((provider) => {
    const ready = hasProviderAuth(context.modelRegistry, provider);
    return `  ${ready ? "●" : "○"} ${provider}`;
  });

  const sections = [activeLine, `Providers:\n${providerLines.join("\n")}`];

  if (hasProviderAuth(context.modelRegistry, "openrouter")) {
    try {
      const apiKey = await resolveProviderApiKey(
        context.modelRegistry,
        "openrouter",
      );
      const discovered = await fetchOpenRouterRealtimeModels(apiKey);
      if (discovered.length > 0) {
        sections.push(
          `OpenRouter realtime voice models (${discovered.length}):\n  ${discovered.map(({ id }) => id).join(", ")}`,
        );
      }
    } catch {
      // Keep output clean when offline or rate-limited.
    }
  }

  context.ui.notify(sections.join("\n\n"), "info");
}

export default function piLiveVoice(pi: ExtensionAPI): void {
  const runtime = new LiveExtensionRuntime(pi);

  pi.registerFlag(LIVE_TRANSCRIPT_LIMIT_FLAG, {
    type: "string",
    description: "Number of live transcript utterances to retain",
    default: String(DEFAULT_TRANSCRIPT_LIMIT),
  });

  pi.registerFlag(LIVE_PROVIDER_FLAG, {
    type: "string",
    description: "Live voice provider (openrouter, openai-codex, openai, google, xai)",
  });

  pi.registerFlag(LIVE_MODEL_FLAG, {
    type: "string",
    description: "Live voice model ID (e.g. openai/gpt-realtime-2.1, gemini-live-1)",
  });

  pi.registerFlag(LIVE_VOICE_FLAG, {
    type: "string",
    description: "Live voice name (e.g. marin, sol, Puck, eve)",
  });

  pi.registerCommand("live-memory", {
    description: "[preview|on|off|note|forget] — recent branch and spoken context for /live codex",
    getArgumentCompletions: (prefix) => {
      const matches = ["preview", "on", "off", "note", "forget"]
        .filter((value) => value.startsWith(prefix.trimStart().toLowerCase()))
        .map((value) => ({ value, label: value }));
      return matches.length ? matches : null;
    },
    handler: (args, context) => runtime.configure(context, args, "memory"),
  });
  pi.registerCommand("live-transcript", {
    description: "[status|on|off] — save both sides of Codex voice calls as Pi chat",
    getArgumentCompletions: (prefix) => {
      const matches = ["status", "on", "off"]
        .filter((value) => value.startsWith(prefix.trimStart().toLowerCase()))
        .map((value) => ({ value, label: value }));
      return matches.length ? matches : null;
    },
    handler: (args, context) => runtime.configure(context, args, "transcript"),
  });
  pi.on("session_before_tree", (_event, ctx) => runtime.beforeTree(ctx));
  pi.on("session_tree", () => runtime.leaveBranch());

  pi.registerCommand("live", {
    description: "[provider|model|voice|use|models] — Start or stop live voice mode",
    getArgumentCompletions: completeLiveArguments,
    handler: async (args, context) => {
      const parsed = parseLiveCommandArgs(args);
      if (parsed.kind === "models") {
        await showLiveModels(context, pi);
        return;
      }
      if (parsed.kind === "use") {
        try {
          const target = resolveLiveTarget({
            context,
            provider: parsed.provider,
            model: parsed.model,
            voice: parsed.voice,
            savedPreference: loadLivePreference(),
          });
          saveLivePreference({
            provider: target.provider,
            model: target.model,
            ...(target.voice ? { voice: target.voice } : {}),
          });
          const voiceSuffix = target.voice ? ` (${target.voice})` : "";
          context.ui.notify(
            `Default live voice set to ${target.provider}:${target.model}${voiceSuffix}`,
            "info",
          );
        } catch (cause) {
          context.ui.notify(
            cause instanceof Error ? cause.message : String(cause),
            "error",
          );
        }
        return;
      }
      await runtime.toggle(
        context,
        {
          provider: parsed.provider,
          model: parsed.model,
          voice: parsed.voice,
        },
        pi.getFlag(LIVE_TRANSCRIPT_LIMIT_FLAG),
      );
    },
  });

  const relay = new VoiceRelayCommand();
  pi.registerCommand("live-relay", {
    description: "[start|stop|status] — Share this machine's microphone and speaker with Pi over SSH",
    getArgumentCompletions: completeRelayActions,
    handler: async (args, context) => {
      await relay.run(args.trim() || "start", context);
    },
  });

  pi.registerShortcut("ctrl+l", {
    description: "Toggle live voice mode",
    handler: async (context) => {
      await runtime.toggle(
        context,
        {},
        pi.getFlag(LIVE_TRANSCRIPT_LIMIT_FLAG),
      );
    },
  });

  pi.on("message_end", (event) => {
    runtime.handleAgentMessage(event.message);
  });

  pi.on("agent_settled", () => {
    runtime.handleAgentSettled();
  });

  pi.on("tool_execution_start", (event) => {
    runtime.handleToolCallStarted(event.toolCallId);
  });

  const unsubscribeBackgroundStarted = pi.events.on(
    BACKGROUND_ACTIVITY_STARTED_EVENT,
    (event) => runtime.handleBackgroundActivityStarted(event),
  );
  const unsubscribeBackgroundFinished = pi.events.on(
    BACKGROUND_ACTIVITY_FINISHED_EVENT,
    (event) => runtime.handleBackgroundActivityFinished(event),
  );
  const unsubscribeConfirmationRequested = pi.events.on(
    CONFIRMATION_REQUESTED_EVENT,
    (event) => runtime.handleConfirmationRequested(event),
  );
  const unsubscribeConfirmationCancelled = pi.events.on(
    CONFIRMATION_CANCELLED_EVENT,
    (event) => runtime.handleConfirmationCancelled(event),
  );
  const unsubscribeAsyncStarted = pi.events.on(
    "subagent:async-started",
    (event) => runtime.handleAsyncJobStarted(event),
  );
  const unsubscribeAsyncCompleted = pi.events.on(
    "subagent:async-complete",
    (event) => runtime.handleAsyncJobCompleted(event),
  );

  pi.on("session_shutdown", async () => {
    unsubscribeBackgroundStarted();
    unsubscribeBackgroundFinished();
    unsubscribeConfirmationRequested();
    unsubscribeConfirmationCancelled();
    unsubscribeAsyncStarted();
    unsubscribeAsyncCompleted();
    await runtime.leaveBranch();
    await relay.stop();
  });
}
