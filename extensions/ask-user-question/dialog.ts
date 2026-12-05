import { getMarkdownTheme, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Editor, Key, Markdown, isKeyRepeat, matchesKey, truncateToWidth, wrapTextWithAnsi, type Focusable, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { answered, chat, newDrafts, result, rowCount, select, type Question, type Result, type Snapshot } from "./model.js";

const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

/** One interaction owns its drafts, editor, and cancellation listener. */
export class Questionnaire implements Focusable {
  focused = false;
  private tab = 0;
  private cursor = 0;
  private editing: "custom" | "note" | undefined;
  private collapsed = false;
  private offset = 0;
  private maxOffset = 0;
  private followCursor = true;
  private finished = false;
  private readonly drafts;
  private readonly editor: Editor;
  private readonly previews = new Map<string, Markdown>();
  private readonly abort = () => this.finish("cancel");

  constructor(private readonly questions: Question[], private readonly tui: TUI, private readonly theme: Theme,
    private readonly done: (value: Result) => void, private readonly signal?: AbortSignal,
    private readonly keys?: Pick<KeybindingsManager, "matches">,
    initial?: Snapshot, private readonly onChange?: (snapshot: Snapshot) => void) {
    this.drafts = initial ? initial.drafts.map((draft) => ({ ...draft, selected: new Set(draft.selected) })) : newDrafts(questions);
    if (initial) {
      this.tab = initial.tab;
      this.cursor = initial.cursor;
      this.editing = initial.editing;
    }
    this.editor = new Editor(tui, {
      borderColor: (s) => theme.fg("accent", s),
      selectList: { selectedPrefix: (s) => theme.fg("accent", s), selectedText: (s) => theme.fg("accent", s),
        description: (s) => theme.fg("muted", s), scrollInfo: (s) => theme.fg("dim", s), noMatch: (s) => theme.fg("warning", s) },
    });
    this.editor.onSubmit = (text) => {
      const draft = this.drafts[this.tab]!;
      const mode = this.editing;
      if (mode === "note") draft.note = text.trim();
      else this.saveCustom(text);
      this.editing = undefined;
      this.followCursor = true;
      // Multi-select custom text is one more checked answer; Submit confirms the set.
      if (mode === "custom" && draft.custom && !questions[this.tab]!.multiSelect) this.next();
      else this.tui.requestRender();
    };
    if (initial) this.editor.setText(initial.text);
    signal?.addEventListener("abort", this.abort, { once: true });
    if (signal?.aborted) queueMicrotask(this.abort);
  }

  dispose(): void { this.signal?.removeEventListener("abort", this.abort); }
  invalidate(): void { this.editor.invalidate(); for (const preview of this.previews.values()) preview.invalidate(); }
  private saveCustom(text: string): void {
    const draft = this.drafts[this.tab]!;
    draft.custom = text.trim();
    if (draft.custom && !this.questions[this.tab]!.multiSelect) draft.selected.clear();
  }
  private finish(kind: "submit" | "cancel" | "chat"): void {
    if (this.finished) return;
    this.finished = true;
    this.dispose();
    this.done(kind === "chat" ? chat() : result(this.questions, this.drafts, kind === "cancel"));
  }
  private next(): void {
    if (this.questions.length === 1) this.finish("submit");
    else this.moveTab(1);
  }
  /** Enter (confirm) or Space on the focused row. */
  private activate(confirm: boolean): void {
    if (this.tab === this.questions.length) {
      if (!confirm) return;
      if (this.cursor === 1) this.finish("cancel");
      else if (this.drafts.every(answered)) this.finish("submit");
      return;
    }
    const q = this.questions[this.tab]!;
    const draft = this.drafts[this.tab]!;
    if (this.cursor < q.options.length) {
      select(q, draft, this.cursor);
      if (confirm && !q.multiSelect) this.next();
    } else if (!confirm) return;
    else if (this.cursor === q.options.length) {
      this.editing = "custom";
      this.followCursor = true;
      this.editor.setText(draft.custom);
    } else if (this.cursor === rowCount(q) - 1) this.finish("chat");
    else if (answered(draft)) this.next();
  }
  private moveTab(delta: number): void {
    if (this.questions.length === 1) return;
    const tabs = this.questions.length + 1; // Final tab reviews the complete submission.
    this.tab = (this.tab + delta + tabs) % tabs;
    this.cursor = 0;
    this.offset = 0;
    this.followCursor = true;
    this.tui.requestRender();
  }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.finished || this.collapsed || event.type !== "wheel" || event.shift || event.alt || event.ctrl ||
      event.x < 0 || event.y < 0 || event.x >= event.width || event.y >= event.height ||
      !Number.isFinite(event.wheelDelta) || !event.wheelDelta) return;
    this.offset = Math.max(0, Math.min(this.maxOffset, this.offset + Math.trunc(event.wheelDelta)));
    this.followCursor = false;
    this.tui.requestRender();
    return { handled: true };
  }

  snapshot(): Snapshot {
    return {
      drafts: this.drafts.map((draft) => ({ ...draft, selected: [...draft.selected] })),
      tab: this.tab, cursor: this.cursor, editing: this.editing,
      text: this.editing ? this.editor.getExpandedText() : "",
    };
  }

  handleInput(data: string): void {
    if (this.finished) return;
    try { this.input(data); }
    finally { if (!this.finished) this.onChange?.(this.snapshot()); }
  }

  private input(data: string): void {
    if (matchesKey(data, Key.escape)) {
      if (this.editing && !this.collapsed) {
        if (this.editing === "custom") this.saveCustom(this.editor.getExpandedText());
        this.editing = undefined;
        this.followCursor = true;
        this.tui.requestRender();
      } else this.finish("cancel");
      return;
    }
    if (matchesKey(data, Key.ctrl("]"))) {
      if (!isKeyRepeat(data)) {
        this.collapsed = !this.collapsed;
        this.editor.focused = this.focused && !!this.editing && !this.collapsed;
        this.tui.requestRender();
      }
      return;
    }
    if (this.collapsed) return;
    if (this.editing) {
      if (matchesKey(data, Key.enter) && isKeyRepeat(data)) return;
      this.followCursor = true;
      if (this.keys ? this.keys.matches(data, "app.clear") : matchesKey(data, Key.ctrl("c"))) this.editor.setText("");
      else this.editor.handleInput(data);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "c") && this.tab < this.questions.length) { this.finish("chat"); return; }
    if (matchesKey(data, "n") && this.tab < this.questions.length) {
      this.editing = "note";
      this.editor.setText(this.drafts[this.tab]!.note);
      this.followCursor = true;
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.right) || matchesKey(data, Key.ctrl("l")) || matchesKey(data, Key.ctrl("f"))) { this.moveTab(1); return; }
    if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left) || matchesKey(data, Key.ctrl("h")) || matchesKey(data, Key.ctrl("b"))) { this.moveTab(-1); return; }
    // Fullscreen reserves unmodified PageUp/PageDown for the transcript.
    const pageDown = matchesKey(data, Key.alt("pageDown")) || matchesKey(data, Key.pageDown);
    const pageUp = matchesKey(data, Key.alt("pageUp")) || matchesKey(data, Key.pageUp);
    if (pageDown || pageUp) {
      this.offset += pageDown ? 5 : -5;
      this.followCursor = false;
    } else {
      const up = (this.keys?.matches(data, "tui.select.up") ?? matchesKey(data, Key.up)) || matchesKey(data, Key.ctrl("p")) || matchesKey(data, "k");
      const down = (this.keys?.matches(data, "tui.select.down") ?? matchesKey(data, Key.down)) || matchesKey(data, Key.ctrl("n")) || matchesKey(data, "j");
      const q = this.questions[this.tab];
      const rows = rowCount(q);
      // Digits pick numbered rows: options and Type something., or Submit/Cancel on Review.
      const digit = DIGITS.findIndex((key) => matchesKey(data, key));
      if (up || down) {
        this.cursor = (this.cursor + (up ? -1 : 1) + rows) % rows;
        this.offset = 0;
        this.followCursor = true;
      } else if (digit >= 0 && digit < (q ? q.options.length + 1 : rows)) {
        this.cursor = digit;
        this.followCursor = true;
        this.activate(true);
      } else if (matchesKey(data, Key.enter) || matchesKey(data, Key.space)) {
        if (isKeyRepeat(data)) return;
        this.followCursor = true;
        this.activate(matchesKey(data, Key.enter));
      }
    }
    if (!this.finished) this.tui.requestRender();
  }

  private renderPreview(text: string, width: number): readonly string[] {
    let markdown = this.previews.get(text);
    if (!markdown) { markdown = new Markdown(text, 0, 0, getMarkdownTheme()); this.previews.set(text, markdown); }
    if (width < 5) return markdown.render(width);
    const border = (line: string) => this.theme.fg("accent", line);
    return [border(`┌${truncateToWidth("─ Preview " + "─".repeat(width), width - 2, "")}┐`),
      ...markdown.render(width - 4).map((line) => border("│ ") + truncateToWidth(line, width - 4, "", true) + border(" │")),
      border(`└${"─".repeat(width - 2)}┘`)];
  }

  render(width: number): string[] {
    width = Math.max(1, width);
    const { theme } = this;
    if (this.collapsed) return [theme.fg("dim", truncateToWidth("Questions hidden · Ctrl+] show · Esc cancel", width))];
    const q = this.questions[this.tab]!;
    const draft = this.drafts[this.tab]!;
    const reviewing = this.tab === this.questions.length;
    let heading = this.questions.map((question, i) => {
      const label = ` ${answered(this.drafts[i]!) ? "■" : "□"} ${question.header} `;
      return i === this.tab ? theme.bg("selectedBg", theme.fg("text", label)) : theme.fg(answered(this.drafts[i]!) ? "success" : "muted", label);
    }).join(" ");
    if (this.questions.length > 1) heading += " " + (reviewing
      ? theme.bg("selectedBg", theme.fg("text", " Review ")) : theme.fg("muted", " Review "));
    // Chrome: tab heading, a blank spacer, and the help line.
    const height = Math.max(1, Math.min(16, Math.floor(this.tui.terminal.rows * 0.6)) - 3);
    const hasPreviews = !reviewing && !this.editing && q.options.some((option) => !!option.preview);
    const sideBySide = hasPreviews && width >= 100;
    const listWidth = sideBySide ? Math.floor(width * 0.4) : width;
    const previewWidth = sideBySide ? width - listWidth - 2 : width;
    const panels = hasPreviews ? q.options.map((option) => option.preview ? this.renderPreview(option.preview, previewWidth) : []) : [];
    const previewLines = panels[this.cursor] ?? [];
    const reservedPreviewHeight = Math.min(height, Math.max(0, ...panels.map((panel) => panel.length)));
    let lines: string[] = [];
    const add = (text: string) => lines.push(...wrapTextWithAnsi(text, listWidth));
    add(theme.fg("text", theme.bold(reviewing ? "Review your answers" : q.question)));
    lines.push("");
    let anchor = 0;
    const row = (i: number, text: string) => {
      if (i === this.cursor) anchor = lines.length;
      add(`${i === this.cursor ? theme.fg("accent", "❯ ") : "  "}${text}`);
    };
    const label = (text: string, active: boolean, color: "success" | "text" | "dim" = "text") =>
      theme.fg(active && color === "text" ? "accent" : color, active ? theme.bold(text) : text);
    const renderEditor = () => {
      this.editor.focused = this.focused;
      lines.push(...this.editor.render(width));
      const cursorLine = lines.findIndex((line) => line.includes(CURSOR_MARKER));
      anchor = cursorLine < 0 ? Math.max(0, lines.length - 1) : cursorLine;
    };
    if (reviewing) {
      result(this.questions, this.drafts, false).answers.forEach((answer, i) => {
        add(`${theme.fg("muted", "●")} ${theme.fg("text", answer.question)}`);
        add(answered(this.drafts[i]!) ? theme.fg("success", `  → ${[...answer.selected, ...(answer.custom ? [answer.custom] : [])].join(", ")}`)
          : theme.fg("warning", "  → Unanswered"));
        if (answer.note) add(theme.fg("muted", `    Note: ${answer.note}`));
      });
      lines.push("");
      const ready = this.drafts.every(answered);
      row(0, `${theme.fg("muted", "1.")} ${label("Submit answers", this.cursor === 0, ready ? "text" : "dim")}`);
      row(1, `${theme.fg("muted", "2.")} ${label("Cancel", this.cursor === 1)}`);
    } else if (this.editing === "note") {
      add(theme.fg("muted", "Note (Enter saves; Esc discards changes):"));
      renderEditor();
    } else {
      // Descriptions align under labels: pointer, "1. ", and a multi-select box.
      const indent = " ".repeat(q.multiSelect ? 9 : 5);
      const detail = (text: string) => lines.push(...wrapTextWithAnsi(text, Math.max(1, listWidth - indent.length))
        .map((line) => theme.fg("muted", indent + line)));
      [...q.options.map((o) => o.label), "Type something."].forEach((text, i) => {
        const checked = i < q.options.length ? draft.selected.has(i) : !!draft.custom;
        const box = q.multiSelect ? theme.fg(checked ? "success" : "muted", checked ? "[✓] " : "[ ] ") : "";
        const tick = checked && !q.multiSelect ? theme.fg("success", " ✓") : "";
        row(i, `${theme.fg("muted", `${i + 1}.`)} ${box}${label(text, i === this.cursor, checked ? "success" : "text")}${tick}`);
        if (i === q.options.length && this.editing === "custom") renderEditor();
        else if (this.editing !== "custom") {
          if (q.options[i]) detail(q.options[i]!.description);
          else if (draft.custom) detail(draft.custom);
        }
      });
      if (q.multiSelect) row(q.options.length + 1, `   ${label("Submit", this.cursor === q.options.length + 1, answered(draft) ? "text" : "dim")}`);
      if (draft.note) detail(`Note: ${draft.note}`);
      if (this.editing !== "custom") {
        add(theme.fg("borderMuted", "─".repeat(listWidth)));
        row(rowCount(q) - 1, `${theme.fg("muted", "c.")} ${label("Chat about this", this.cursor === rowCount(q) - 1)}`);
      }
      // Reserve the largest visible preview footprint even on options without one.
      // Keep the column width too, so descriptions do not rewrap on focus changes.
      if (sideBySide) {
        const choices = lines;
        lines = Array.from({ length: Math.max(choices.length, previewLines.length, reservedPreviewHeight) }, (_, i) =>
          truncateToWidth(choices[i] ?? "", listWidth, "", true) + "  " + (previewLines[i] ?? ""));
      } else if (hasPreviews) {
        const reservedHeight = Math.min(height, lines.length + reservedPreviewHeight);
        lines.push(...previewLines);
        while (lines.length < reservedHeight) lines.push("");
      }
    }
    if (this.followCursor) {
      if (anchor < this.offset) this.offset = anchor;
      if (anchor >= this.offset + height) this.offset = anchor - height + 1;
    }
    this.maxOffset = Math.max(0, lines.length - height);
    this.offset = Math.max(0, Math.min(this.offset, this.maxOffset));
    const tabs = this.questions.length > 1;
    const advance = tabs ? "next" : "submit";
    const help = reviewing ? "Enter select · Tab edit · Esc cancel"
      : this.editing ? `Enter ${this.editing === "custom" && !q.multiSelect ? advance : "save"} · Shift+Enter newline · Esc back`
      : `Enter ${q.multiSelect ? "toggle" : advance} · ${tabs ? "Tab switch · " : ""}n note · Ctrl+] hide · Esc cancel`;
    const scroll = lines.length > height ? `${this.offset + 1}–${Math.min(this.offset + height, lines.length)}/${lines.length} · Alt+PgUp/PgDn scroll · ` : "";
    return [truncateToWidth(heading, width), "", ...lines.slice(this.offset, this.offset + height),
      theme.fg("dim", truncateToWidth(`${scroll}${help}`, width)),
    ].map((line) => truncateToWidth(line, width));
  }
}
