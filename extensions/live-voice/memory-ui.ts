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
  const share = "Share recent Pi text, summaries and voice turns on each connection";
  const view = "Preview what would be shared now";
  const skip = "Keep prior context off";
  while (memory.enabled === undefined) {
    const choice = await ctx.ui.select(
      "Share this branch with Codex voice? Until reload or branch change · Esc cancels",
      [skip, view, share],
    );
    if (choice === view) await preview(memory, ctx);
    else if (choice === share || choice === skip) memory.set(choice === share);
    else return false;
  }
  return true;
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
      return ctx.ui.notify("Spoken cache and pin cleared. To also exclude Pi chat use /live-memory off.", "info");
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
