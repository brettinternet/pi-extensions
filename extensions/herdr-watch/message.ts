import type {
  MessageRenderer,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";

import type { MatchedAgentEvent, WatchResultPayload } from "./index.ts";
import { formatElapsed, statusBadge, summaryLine } from "./widget.ts";

export interface HerdrWatchMessageDetails extends WatchResultPayload {
  readonly elapsed_ms?: number;
  readonly label: string;
}

function eventColor(
  event: MatchedAgentEvent["event"]
): "error" | "success" | "warning" {
  if (event === "done" || event === "idle") return "success";
  return event === "blocked" ? "warning" : "error";
}

function headlineIcon(details: HerdrWatchMessageDetails, theme: Theme): string {
  const colors = details.matched.map((item) => eventColor(item.event));
  if (colors.includes("error")) return theme.fg("error", "✗");
  if (details.timed_out || colors.includes("warning")) {
    return theme.fg("warning", "▲");
  }
  return theme.fg("success", "✓");
}

function formatLines(
  details: HerdrWatchMessageDetails,
  expanded: boolean,
  theme: Theme
): string[] {
  const agents = Object.values(details.agents);
  const matchedNames = new Set(details.matched.map((item) => item.name));
  const outcome = details.timed_out
    ? theme.fg("warning", "timed out")
    : details.matched
        .map(
          (item) =>
            `${theme.fg("text", item.name)} ${theme.fg(eventColor(item.event), item.event)}`
        )
        .join(theme.fg("dim", ", "));
  const parts = [
    outcome,
    summaryLine(
      agents.filter((agent) => !matchedNames.has(agent.name)),
      theme
    ),
    details.elapsed_ms === undefined
      ? ""
      : theme.fg("dim", formatElapsed(details.elapsed_ms)),
  ].filter(Boolean);

  const lines = [
    `${headlineIcon(details, theme)} ${theme.fg("text", theme.bold(details.label))}  ${parts.join(theme.fg("dim", " · "))}`,
  ];
  if (expanded) {
    for (const agent of agents) {
      const meta = [agent.agent_status ?? "absent", agent.agent, agent.pane_id]
        .filter(Boolean)
        .join(" · ");
      lines.push(
        `  ${statusBadge(agent, theme)}${theme.fg("dim", ` · ${meta}`)}`
      );
    }
  }
  return lines;
}

export const renderHerdrWatchMessage: MessageRenderer<
  HerdrWatchMessageDetails
> = (message, options, theme) => {
  const { details } = message;
  // Pi falls back to rendering the raw content.
  if (!details?.agents || !Array.isArray(details.matched)) return undefined;
  const box = new Box(options.outputPad, 0, (text) =>
    theme.bg("customMessageBg", text)
  );
  box.addChild(
    new Text(formatLines(details, options.expanded, theme).join("\n"), 0, 0)
  );
  return box;
};
