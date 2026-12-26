import type { TextContent } from "@earendil-works/pi-ai";
import type {
  MessageRenderer,
  MessageRenderOptions,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text } from "@earendil-works/pi-tui";

type RenderedCustomMessage = Parameters<MessageRenderer>[0];

const PREVIEW_MAX_CHARS = 160;
const TAIL_BLOCK_PATTERN =
  /\nTrailing pane output:\n```text\n([\s\S]*?)\n```(?:\s*)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatDuration(milliseconds: number): string {
  const clamped = Math.max(0, milliseconds);
  if (clamped < 1_000) return `${Math.round(clamped)}ms`;
  const seconds = Math.floor(clamped / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  if (minutes < 60) {
    return `${minutes}m${remaining.toString().padStart(2, "0")}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h${remainingMinutes.toString().padStart(2, "0")}m`;
}

function extractContentText(content: RenderedCustomMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function extractTail(
  details: Record<string, unknown>,
  contentText: string
): string | undefined {
  if (typeof details.tail === "string" && details.tail.trim().length > 0) {
    return details.tail;
  }
  const match = TAIL_BLOCK_PATTERN.exec(contentText);
  const captured = match?.[1];
  return captured && captured.trim().length > 0 ? captured : undefined;
}

function previewSingleLine(text: string): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const last = lines.at(-1);
  if (!last) return undefined;
  const compact = last.replace(/\s+/g, " ");
  if (compact.length <= PREVIEW_MAX_CHARS) return compact;
  return `${compact.slice(0, PREVIEW_MAX_CHARS - 1)}…`;
}

function extractMatchedLines(details: Record<string, unknown>): string[] {
  if (!Array.isArray(details.matched_lines)) return [];
  return details.matched_lines
    .filter((item): item is string => typeof item === "string")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function appendExpandedDetails(
  lines: string[],
  details: Record<string, unknown>,
  tail: string | undefined,
  matchedLines: readonly string[],
  event: string,
  theme: Theme
): void {
  const infoParts: string[] = [];
  if (typeof details.cwd === "string" && details.cwd.length > 0) {
    infoParts.push(details.cwd);
  }
  if (details.pane_closed === true && event !== "closed") {
    infoParts.push("pane closed");
  }
  if (infoParts.length > 0) {
    lines.push(`  ${theme.fg("dim", infoParts.join(" · "))}`);
  }

  if (tail) {
    for (const line of tail.trimEnd().split(/\r?\n/)) {
      lines.push(`  ${theme.fg("toolOutput", line)}`);
    }
    return;
  }

  if (event === "output_matched" && matchedLines.length > 0) {
    for (const line of matchedLines) {
      lines.push(`  ${theme.fg("toolOutput", line)}`);
    }
  }
}

export function formatHerdrJobMessageLines(
  message: RenderedCustomMessage,
  expanded: boolean,
  theme: Theme
): string[] {
  const contentText = extractContentText(message.content);
  const details = isRecord(message.details) ? message.details : undefined;
  const event = typeof details?.event === "string" ? details.event : undefined;

  if (!details || !event) {
    const firstLine = previewSingleLine(contentText) ?? "Herdr job update";
    const lines = [
      `${theme.fg("accent", "●")} ${theme.fg("text", firstLine)}`,
    ];
    if (expanded && contentText.trim().length > 0) {
      for (const line of contentText.trimEnd().split(/\r?\n/)) {
        lines.push(`  ${theme.fg("toolOutput", line)}`);
      }
    }
    return lines;
  }

  const id = typeof details.id === "string" ? details.id : undefined;
  const paneId =
    typeof details.pane_id === "string" ? details.pane_id : undefined;
  const label =
    typeof details.label === "string" && details.label.length > 0
      ? details.label
      : (id ?? "herdr-job");
  const elapsedMs =
    typeof details.elapsed_ms === "number" ? details.elapsed_ms : undefined;

  const metaParts: string[] = [];
  if (id) metaParts.push(id);
  if (paneId) metaParts.push(paneId);
  if (elapsedMs !== undefined) metaParts.push(formatDuration(elapsedMs));
  const meta =
    metaParts.length > 0 ? theme.fg("dim", ` · ${metaParts.join(" · ")}`) : "";

  const tail = extractTail(details, contentText);
  const matchedLines = extractMatchedLines(details);
  const lines: string[] = [];

  if (event === "exited") {
    const exitCode =
      typeof details.exit_code === "number" ? details.exit_code : null;
    if (exitCode === 0) {
      lines.push(
        `${theme.fg("success", "✓")} ${theme.fg("text", theme.bold(label))}  ${theme.fg("success", "exited 0")}${meta}`
      );
    } else {
      const codeLabel = exitCode === null ? "?" : String(exitCode);
      lines.push(
        `${theme.fg("error", "✗")} ${theme.fg("error", theme.bold(label))}  ${theme.fg("error", `exit ${codeLabel}`)}${meta}`
      );
      if (!expanded && tail) {
        const preview = previewSingleLine(tail);
        if (preview) lines.push(`  ${theme.fg("toolOutput", preview)}`);
      }
    }
  } else if (event === "output_matched") {
    const matchCount =
      typeof details.match_count === "number" ? details.match_count : undefined;
    const maxWakes =
      typeof details.max_wakes === "number" ? details.max_wakes : undefined;
    const matcher =
      typeof details.matcher === "string" && details.matcher.length > 0
        ? details.matcher
        : undefined;
    const countSuffix =
      matchCount !== undefined && maxWakes !== undefined && maxWakes > 0
        ? ` (${matchCount}/${maxWakes})`
        : "";
    const statusText = matcher
      ? `matched ${matcher}${countSuffix}`
      : `matched${countSuffix}`;
    const pausedSuffix =
      details.monitor_paused === true &&
      maxWakes !== undefined &&
      maxWakes > 1
        ? ` ${theme.fg("warning", "paused")}`
        : "";

    lines.push(
      `${theme.fg("accent", "●")} ${theme.fg("text", theme.bold(label))}  ${theme.fg("accent", statusText)}${pausedSuffix}${meta}`
    );

    if (!expanded) {
      const lastMatched = matchedLines.at(-1);
      const preview = lastMatched
        ? previewSingleLine(lastMatched)
        : tail
          ? previewSingleLine(tail)
          : undefined;
      if (preview) {
        const more =
          matchedLines.length > 1
            ? theme.fg("dim", ` (+${matchedLines.length - 1} more)`)
            : "";
        lines.push(`  ${theme.fg("toolOutput", preview)}${more}`);
      }
    }
  } else if (event === "closed") {
    lines.push(
      `${theme.fg("dim", "×")} ${theme.fg("dim", theme.bold(label))}  ${theme.fg("dim", "pane closed")}${meta}`
    );
  } else if (event === "timeout") {
    const timeoutLabel =
      typeof details.timeout_seconds === "number"
        ? `timed out (${details.timeout_seconds}s)`
        : "timed out";
    lines.push(
      `${theme.fg("warning", "▲")} ${theme.fg("warning", theme.bold(label))}  ${theme.fg("warning", timeoutLabel)}${meta}`
    );
    if (!expanded && tail) {
      const preview = previewSingleLine(tail);
      if (preview) lines.push(`  ${theme.fg("toolOutput", preview)}`);
    }
  } else {
    lines.push(
      `${theme.fg("accent", "●")} ${theme.fg("text", theme.bold(label))}  ${theme.fg("muted", event)}${meta}`
    );
  }

  if (expanded) {
    appendExpandedDetails(lines, details, tail, matchedLines, event, theme);
  }

  return lines;
}

export function renderHerdrJobMessage(
  message: RenderedCustomMessage,
  options: MessageRenderOptions,
  theme: Theme
): Component {
  const lines = formatHerdrJobMessageLines(message, options.expanded, theme);
  const box = new Box(options.outputPad, 0, (text) =>
    theme.bg("customMessageBg", text)
  );
  box.addChild(new Text(lines.join("\n"), 0, 0));
  return box;
}
