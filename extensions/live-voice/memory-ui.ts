import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { LiveMemory } from "./live-memory.ts";

async function preview(memory: LiveMemory, ctx: ExtensionContext) {
  const rows = memory.rows(ctx.sessionManager, [], true);
  await ctx.ui.custom<void>((tui, theme, _keys, done) => {
    let offset = 0, last = 0, height = 1;
    return {
      invalidate() {},
      render(width) {
        const w = Math.max(2, width - 2);
        const lines = rows.length ? rows.flatMap((row) =>
          wrapTextWithAnsi(`${row.from}: ${row.text}`, w)) : ["No eligible messages."];
        height = Math.max(1, Math.min(16, tui.terminal.rows - 6));
        last = Math.max(0, lines.length - height);
        offset = Math.min(offset, last);
        const state = memory.enabled ? "on" : "not enabled";
        return [theme.fg("accent", truncateToWidth(`Voice memory · ${state} · ${rows.length} excerpts if enabled`, w)),
          ...lines.slice(offset, offset + height),
          theme.fg("dim", truncateToWidth("Snapshot only · ↑ ↓ PgUp PgDn · Esc to close", w))];
      },
      handleInput(data) {
        if (matchesKey(data, "escape") || matchesKey(data, "enter") || matchesKey(data, "ctrl+c") || data === "q") return done();
        const change = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 :
          matchesKey(data, "pageUp") ? -height : matchesKey(data, "pageDown") ? height : 0;
        offset = Math.min(last, Math.max(0, offset + change));
        tui.requestRender();
      },
    };
  });
}

export async function chooseMemory(memory: LiveMemory, ctx: ExtensionContext): Promise<boolean> {
  memory.bind(ctx.sessionManager);
  const view = "Preview what Pi would share with voice";
  const options = [
    { label: "Neither: no voice transcript in Pi or prior context in voice", save: false, share: false },
    { label: "Share recent Pi context with voice only", save: false, share: true },
    { label: "Save voice in Pi chat only", save: true, share: false },
    { label: "Both: save voice in Pi chat and share recent Pi context with voice", save: true, share: true },
  ].filter(({ save, share }) =>
    (memory.enabled === undefined || memory.enabled === share) &&
    (memory.saveTranscript === undefined || memory.saveTranscript === save));
  while (memory.enabled === undefined || memory.saveTranscript === undefined) {
    const labels = options.map(({ label }) => label);
    if (memory.enabled !== false) labels.push(view);
    const choice = await ctx.ui.select(
      "Codex voice · Saving adds both sides to Pi chat, model context and exports · Esc cancels",
      labels,
    );
    if (choice === view) {
      await preview(memory, ctx);
      continue;
    }
    const selected = options.find(({ label }) => label === choice);
    if (!selected) return false;
    memory.set(selected.share);
    memory.saveTranscript = selected.save;
  }
  return true;
}

export function transcriptCommand(memory: LiveMemory, ctx: ExtensionContext, arg: string): void {
  if (ctx.mode !== "tui") return ctx.ui.notify("Voice transcripts need the interactive terminal.", "warning");
  memory.bind(ctx.sessionManager);
  switch (arg.trim()) {
    case "on":
      memory.saveTranscript = true;
      return ctx.ui.notify("Both sides of future Codex calls will be saved as Pi chat, including model context and exports.", "info");
    case "off":
      memory.saveTranscript = false;
      return ctx.ui.notify("Future Codex calls won't save voice turns. Existing Pi history is unchanged.", "info");
    case "": case "status": {
      const status = memory.saveTranscript === undefined ? "ask on first call" : memory.saveTranscript ? "on" : "off";
      return ctx.ui.notify(`Codex voice → Pi transcript: ${status} for this branch until reload.`, "info");
    }
    default: ctx.ui.notify("/live-transcript [status | on | off]", "warning");
  }
}

export async function memoryCommand(memory: LiveMemory, ctx: ExtensionContext, arg: string) {
  if (ctx.mode !== "tui") return ctx.ui.notify("Voice memory needs the interactive terminal.", "warning");
  memory.bind(ctx.sessionManager);
  switch (arg.trim()) {
    case "": case "preview": return preview(memory, ctx);
    case "on": case "off": {
      const on = arg.trim() === "on";
      memory.set(on);
      const message = on
        ? "Recent Pi text, summaries and voice turns will go to Codex voice on connect for this branch."
        : "Voice memory off. Spoken cache and pinned note cleared. Pi chat unchanged.";
      return ctx.ui.notify(message, "info");
    }
    case "forget":
      memory.clear();
      return ctx.ui.notify("Spoken cache and pin cleared. Saved voice turns are Pi chat; use /live-memory off to exclude chat.", "info");
    case "note": {
      if (!memory.enabled) return ctx.ui.notify("Enable /live-memory on first.", "warning");
      const note = await ctx.ui.editor("Pin context for Codex voice here (700 characters; blank clears)", memory.note);
      if (note === undefined) return;
      if (note.length > 700) return ctx.ui.notify("Too long; previous note unchanged.", "warning");
      memory.pin(note);
      if (note.trim() && !memory.note) return ctx.ui.notify("Note omitted by credential filter.", "warning");
      return ctx.ui.notify(memory.note ? "Pinned for this branch only." : "Pin cleared.", "info");
    }
    default: ctx.ui.notify("/live-memory [preview | on | off | note | forget]", "warning");
  }
}
