// Port of Oh My Pi's MIT-licensed live visualizer to Pi's public editor API.
import {
  CustomEditor,
  type KeybindingsManager,
  type Theme,
  type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type { WorkStatus } from "./activity-tracker.ts";
import {
  type EditorTheme,
  matchesKey,
  truncateToWidth,
  wrapTextWithAnsi,
  type TUI,
  visibleWidth,
} from "@earendil-works/pi-tui";

export type LivePhase =
  | "connecting"
  | "listening"
  | "speaking"
  | "muted"
  | "paused"
  | "error";

export const DEFAULT_TRANSCRIPT_LIMIT = 4;

type TranscriptRole = "user" | "agent";

interface TranscriptUtterance {
  role: TranscriptRole;
  text: string;
  finalized: boolean;
  typed: boolean;
}

export interface LiveVisualizerOptions {
  onStop(): void;
  onToggleMute(): void;
  onResume(): void;
  isDrop?(data: string): boolean;
  onDrop(data: string): void;
  onTypedNote?(text: string): void;
  transcriptLimit?: number;
  targetLabel?: string;
  /** When mirroring to chat, only show turns still waiting to be saved. */
  pendingTurns?(): number;
}

export class LiveVisualizer extends CustomEditor {
  readonly #tui: TUI;
  readonly #keybindings: KeybindingsManager;
  readonly #colors: Theme;
  readonly #options: LiveVisualizerOptions;
  #phase: LivePhase = "connecting";
  #inputLevel = 0;
  #displayLevel = 0;
  #frame = 0;
  readonly #transcriptLimit: number;
  readonly #transcript: TranscriptUtterance[] = [];
  readonly #inProgressTranscripts: Partial<Record<TranscriptRole, TranscriptUtterance>> = {};
  #attachmentCount = 0;
  #workStatus: WorkStatus = { queued: 0, active: 0, failed: 0 };
  #pendingUpdates = false;

  constructor(
    tui: TUI,
    editorTheme: EditorTheme,
    keybindings: KeybindingsManager,
    colors: Theme,
    options: LiveVisualizerOptions,
  ) {
    super(tui, editorTheme, keybindings);
    this.#tui = tui;
    this.#transcriptLimit = options.transcriptLimit ?? DEFAULT_TRANSCRIPT_LIMIT;
    this.#keybindings = keybindings;
    this.#colors = colors;
    this.#options = options;
  }

  setPhase(phase: LivePhase): void {
    if (this.#phase === phase) return;
    this.#phase = phase;
    this.#tui.requestRender();
  }

  setInputLevel(level: number): void {
    const next = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
    if (this.#inputLevel === next) return;
    this.#inputLevel = next;
    this.#displayLevel = Math.max(this.#displayLevel, next);
  }

  setUserTranscript(
    text: string,
    finalized = false,
    startsNew = false,
  ): void {
    this.#setTranscript("user", text, finalized, startsNew);
  }

  setAgentTranscript(
    text: string,
    finalized = false,
    startsNew = false,
  ): void {
    this.#setTranscript("agent", text, finalized, startsNew);
  }

  #setTranscript(
    role: TranscriptRole,
    text: string,
    finalized: boolean,
    startsNew: boolean,
  ): void {
    const normalized = text.replaceAll("\t", " ").replace(/\s+/g, " ").trim();
    const inProgress = startsNew ? undefined : this.#inProgressTranscripts[role];
    if (inProgress) {
      let changed = false;
      if (normalized && inProgress.text !== normalized) {
        inProgress.text = normalized;
        changed = true;
      }
      if (finalized && !inProgress.finalized) {
        inProgress.finalized = true;
        delete this.#inProgressTranscripts[role];
        changed = true;
      }
      if (changed) this.#tui.requestRender();
      return;
    }

    if (!normalized) return;

    const utterance: TranscriptUtterance = {
      role,
      text: normalized,
      finalized,
      // Staged notes start and finish in one UI update, not via turn.done.
      typed: role === "user" && finalized && startsNew,
    };
    this.#transcript.push(utterance);
    if (finalized) {
      delete this.#inProgressTranscripts[role];
    } else {
      this.#inProgressTranscripts[role] = utterance;
    }
    while (this.#transcript.length > this.#transcriptLimit) {
      const removed = this.#transcript.shift();
      if (removed && this.#inProgressTranscripts[removed.role] === removed) {
        delete this.#inProgressTranscripts[removed.role];
      }
    }
    this.#tui.requestRender();
  }

  setAttachmentCount(count: number): void {
    if (this.#attachmentCount === count) return;
    this.#attachmentCount = count;
    this.#tui.requestRender();
  }

  setWorkStatus(status: WorkStatus): void {
    if (
      this.#workStatus.queued === status.queued &&
      this.#workStatus.active === status.active &&
      this.#workStatus.failed === status.failed
    ) return;
    this.#workStatus = status;
    this.#tui.requestRender();
  }

  setPendingUpdates(pending: boolean): void {
    if (this.#pendingUpdates === pending) return;
    this.#pendingUpdates = pending;
    this.#tui.requestRender();
  }

  advanceFrame(): void {
    this.#frame += 1;
    this.#displayLevel = Math.max(this.#inputLevel, this.#displayLevel * 0.84);
    this.#tui.requestRender();
  }

  override handleInput(data: string): void {
    if (
      data.startsWith("\x1b[200~") &&
      data.endsWith("\x1b[201~") &&
      this.#options.isDrop?.(data)
    ) {
      this.#options.onDrop(data);
      return;
    }
    if (
      matchesKey(data, "escape") ||
      matchesKey(data, "ctrl+c") ||
      matchesKey(data, "ctrl+l")
    ) {
      this.#options.onStop();
      return;
    }
    if (matchesKey(data, "space") && this.getText().length === 0) {
      if (this.#phase === "paused") this.#options.onResume();
      else this.#options.onToggleMute();
      return;
    }
    if (
      matchesKey(data, "enter") ||
      this.#keybindings.matches(data, "tui.input.submit")
    ) {
      const text = this.getExpandedText();
      if (text.trim()) {
        this.#options.onTypedNote?.(text);
        this.setText("");
        this.#tui.requestRender();
      }
      return;
    }
    super.handleInput(data);
  }

  override render(maxWidth: number): string[] {
    const width = Math.max(2, maxWidth);
    const innerWidth = width - 2;
    const border = (content: string) =>
      this.#colors.fg("border", "│") +
      content +
      (width > 1 ? this.#colors.fg("border", "│") : "");
    const top = this.#colors.fg(
      "border",
      `┌${"─".repeat(innerWidth)}${width > 1 ? "┐" : ""}`,
    );
    const spectrumColor: ThemeColor =
      this.#phase === "muted" || this.#phase === "paused"
        ? "dim"
        : this.#phase === "error"
          ? "error"
          : "success";
    const spectrum = this.#generateSpectrum(innerWidth, 2).map((row) =>
      border(this.#colors.fg(spectrumColor, row)),
    );
    const attachmentRows = this.#attachmentCount > 0
      ? [this.#paddedBorder(
          `📎 ${this.#attachmentCount} image${this.#attachmentCount === 1 ? "" : "s"} attached`,
          innerWidth,
          "muted",
          border,
        )]
      : [];
    const pending = this.#options.pendingTurns?.();
    let inChat = pending === undefined ? 0 :
      this.#transcript.filter((row) => row.finalized && !row.typed).length - pending;
    const transcriptRows = this.#transcript.flatMap(({ role, text, finalized, typed }) => {
      if (finalized && !typed && inChat-- > 0) return [];
      return this.#renderTranscript(
        role === "user" ? "You" : "Agent",
        text,
        innerWidth,
        role === "user" ? "accent" : "success",
        border,
      );
    });
    const editorRows = this.getText().length > 0 || this.#attachmentCount > 0
      ? super.render(width)
      : [];
    return [
      top,
      ...spectrum,
      ...attachmentRows,
      ...transcriptRows,
      ...editorRows,
      this.#renderFooter(width, innerWidth, pending),
    ];
  }

  #renderTranscript(
    label: string,
    transcript: string,
    width: number,
    color: ThemeColor,
    border: (content: string) => string,
  ): string[] {
    if (!transcript) return [];
    const badge = this.#colors.fg(
      color,
      this.#colors.inverse(` ${label} `),
    );
    const content = `${badge} ${this.#colors.fg(color, transcript)}`;
    return wrapTextWithAnsi(content, width).map((line) =>
      border(
        line + " ".repeat(Math.max(0, width - visibleWidth(line))),
      )
    );
  }

  #paddedBorder(
    text: string,
    width: number,
    color: ThemeColor,
    border: (content: string) => string,
  ): string {
    const line = truncateToWidth(text, width);
    return border(
      this.#colors.fg(color, line) +
        " ".repeat(Math.max(0, width - visibleWidth(line))),
    );
  }

  #renderFooter(width: number, innerWidth: number, pending?: number): string {
    const spinners = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    const staticIcons: Record<LivePhase, string> = {
      connecting: "○",
      listening: "●",
      speaking: "»",
      muted: "×",
      paused: "⏸",
      error: "!",
    };
    const phaseColors: Record<LivePhase, ThemeColor> = {
      connecting: "dim",
      listening: "success",
      speaking: "accent",
      muted: "dim",
      paused: "dim",
      error: "error",
    };
    const icon = staticIcons[this.#phase];
    const workPending = this.#workStatus.active > 0 || this.#workStatus.queued > 0;
    const work = [
      workPending ? `${spinners[this.#frame % spinners.length]} working` : "",
      this.#workStatus.active > 0 ? `${this.#workStatus.active} active` : "",
      this.#workStatus.queued > 0 ? `${this.#workStatus.queued} queued` : "",
      this.#workStatus.failed > 0 ? `${this.#workStatus.failed} failed` : "",
    ].filter(Boolean).join(" · ");
    const workLabel = work ? ` · ${work}` : "";
    const pendingUpdatesLabel = this.#pendingUpdates ? " · updates waiting" : "";
    const targetLabel = this.#options.targetLabel ? ` · ${this.#options.targetLabel}` : "";
    const spaceAction = this.#phase === "paused" ? "resume" : this.#phase === "muted" ? "unmute" : "mute";
    const chat = pending === undefined ? "" : pending ? ` · ${pending} awaiting chat` : " · saving to chat";
    const fullLabel = ` ${icon} ${this.#phase}${targetLabel}${chat}${pendingUpdatesLabel}${workLabel} · space ${spaceAction} · esc end `;
    const mediumLabel = ` ${icon} ${this.#phase}${chat}${pendingUpdatesLabel}${workLabel} · space ${spaceAction} · esc end `;
    const shortWithTarget = ` ${icon} ${this.#phase}${targetLabel}${pendingUpdatesLabel}${workLabel} `;
    const shortLabel = ` ${icon} ${this.#phase}${pendingUpdatesLabel}${workLabel} `;
    const label =
      innerWidth >= visibleWidth(fullLabel) + 1
        ? fullLabel
        : innerWidth >= visibleWidth(mediumLabel) + 1
          ? mediumLabel
          : innerWidth >= visibleWidth(shortWithTarget) + 1
            ? shortWithTarget
            : innerWidth >= visibleWidth(shortLabel) + 1
              ? shortLabel
              : "";
    if (!label) {
      return this.#colors.fg(
        "border",
        `└${"─".repeat(innerWidth)}${width > 1 ? "┘" : ""}`,
      );
    }
    const remaining = Math.max(0, innerWidth - visibleWidth(label) - 1);
    return (
      this.#colors.fg("border", "└─") +
      this.#colors.fg(
        phaseColors[this.#phase],
        truncateToWidth(label, innerWidth - 1),
      ) +
      this.#colors.fg(
        "border",
        `${"─".repeat(remaining)}${width > 1 ? "┘" : ""}`,
      )
    );
  }

  #generateSpectrum(width: number, rows: number): string[] {
    const blocks = [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
    const output = Array.from({ length: rows }, () => "");
    const energy =
      this.#phase === "muted" || this.#phase === "paused"
        ? 0
        : Math.min(1, Math.sqrt(this.#displayLevel * 5));
    const maxHeight = rows * (blocks.length - 1);
    for (let column = 0; column < width; column += 1) {
      const carrier = 0.5 + 0.5 * Math.sin(this.#frame * 0.43 + column * 0.71);
      const shimmer = 0.5 + 0.5 * Math.sin(this.#frame * 0.19 - column * 1.17);
      const height = Math.round(
        energy * (0.3 + carrier * 0.5 + shimmer * 0.2) * maxHeight,
      );
      for (let row = 0; row < rows; row += 1) {
        const units = Math.max(
          0,
          Math.min(blocks.length - 1, height - (rows - row - 1) * 8),
        );
        output[row] += blocks[units];
      }
    }
    return output;
  }
}
