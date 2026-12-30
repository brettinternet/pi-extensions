import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { HerdrAgentStatus } from "./socket.ts";

export interface WatchedAgentSnapshot {
  readonly agent?: string | null;
  readonly agent_status: HerdrAgentStatus | null;
  readonly focused: boolean;
  readonly name: string;
  readonly pane_id?: string;
  readonly present: boolean;
  readonly state_change_seq?: number;
  readonly tab_id?: string;
  readonly workspace_id?: string;
}

export interface WatchWidgetState {
  readonly agents: readonly WatchedAgentSnapshot[];
  readonly label: string;
  readonly reconnecting: boolean;
  readonly startedAt: number;
}

const MIN_FRAME_WIDTH = 24;

export function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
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

function topBorder(title: string, width: number, theme: Theme): string {
  const titleWidth = Math.max(1, width - 6);
  const renderedTitle = truncateToWidth(title, titleWidth, "");
  const fill = "─".repeat(Math.max(0, width - visibleWidth(renderedTitle) - 5));
  return (
    theme.fg("borderMuted", "╭─ ") +
    renderedTitle +
    theme.fg("borderMuted", ` ${fill}╮`)
  );
}

function row(content: string, width: number, theme: Theme): string {
  const innerWidth = Math.max(1, width - 4);
  const rendered = truncateToWidth(content, innerWidth, "");
  const padding = " ".repeat(Math.max(0, innerWidth - visibleWidth(rendered)));
  return (
    theme.fg("borderMuted", "│ ") +
    rendered +
    padding +
    theme.fg("borderMuted", " │")
  );
}

function bottomBorder(content: string, width: number, theme: Theme): string {
  const contentWidth = Math.max(1, width - 6);
  const rendered = truncateToWidth(content, contentWidth, "");
  const fill = "─".repeat(Math.max(0, width - visibleWidth(rendered) - 5));
  return (
    theme.fg("borderMuted", "╰─ ") +
    rendered +
    theme.fg("borderMuted", ` ${fill}╯`)
  );
}

export function statusBadge(agent: WatchedAgentSnapshot, theme: Theme): string {
  if (!agent.present) {
    return `${theme.fg("error", "✗")} ${theme.fg("error", agent.name)}`;
  }
  const suffix = agent.focused ? theme.fg("dim", " (focused)") : "";
  if (agent.agent_status === "blocked") {
    return `${theme.fg("warning", "▲")} ${theme.fg("warning", agent.name)}${suffix}`;
  }
  if (agent.agent_status === "done" || agent.agent_status === "idle") {
    return `${theme.fg("success", "✓")} ${theme.fg("text", agent.name)}${suffix}`;
  }
  if (agent.agent_status === "working") {
    return `${theme.fg("accent", "●")} ${theme.fg("text", agent.name)}${suffix}`;
  }
  if (agent.agent_status === "error") {
    return `${theme.fg("error", "✗")} ${theme.fg("error", agent.name)}${suffix}`;
  }
  return `${theme.fg("error", "?")} ${theme.fg("text", agent.name)}${suffix}`;
}

export function summaryLine(
  agents: readonly WatchedAgentSnapshot[],
  theme: Theme
): string {
  const counts = {
    absent: 0,
    blocked: 0,
    done: 0,
    error: 0,
    focused: 0,
    idle: 0,
    unknown: 0,
    working: 0,
  };
  for (const agent of agents) {
    if (!agent.present) {
      counts.absent += 1;
      continue;
    }
    if (agent.focused) counts.focused += 1;
    switch (agent.agent_status) {
      case "working":
        counts.working += 1;
        break;
      case "blocked":
        counts.blocked += 1;
        break;
      case "done":
        counts.done += 1;
        break;
      case "idle":
        counts.idle += 1;
        break;
      case "error":
        counts.error += 1;
        break;
      default:
        counts.unknown += 1;
        break;
    }
  }

  const parts: string[] = [];
  if (counts.working > 0) {
    parts.push(theme.fg("accent", `${counts.working} working`));
  }
  if (counts.blocked > 0) {
    parts.push(theme.fg("warning", `${counts.blocked} blocked`));
  }
  if (counts.done > 0) {
    parts.push(theme.fg("success", `${counts.done} done`));
  }
  if (counts.idle > 0) {
    parts.push(theme.fg("muted", `${counts.idle} idle`));
  }
  if (counts.error > 0) {
    parts.push(theme.fg("error", `${counts.error} error`));
  }
  if (counts.unknown > 0) {
    parts.push(theme.fg("error", `${counts.unknown} unknown`));
  }
  if (counts.absent > 0) {
    parts.push(theme.fg("error", `${counts.absent} absent`));
  }
  if (counts.focused > 0) {
    parts.push(theme.fg("dim", `${counts.focused} focused`));
  }
  return parts.join(theme.fg("dim", " · "));
}

export function renderHerdrWatchWidget(
  state: WatchWidgetState,
  now: number,
  width: number,
  theme: Theme
): string[] {
  if (state.agents.length === 0 || width < MIN_FRAME_WIDTH) return [];

  const elapsed = formatElapsed(now - state.startedAt);
  const reconnectTag = state.reconnecting
    ? theme.fg("warning", " · reconnecting")
    : "";
  const title =
    theme.fg("accent", theme.bold("HERDR WATCH")) +
    theme.fg("dim", " · ") +
    theme.fg("text", state.label) +
    theme.fg("dim", ` · ${elapsed}`) +
    reconnectTag;

  const chips = state.agents
    .map((agent) => statusBadge(agent, theme))
    .join(theme.fg("dim", "  "));

  const footer = theme.fg(
    "dim",
    `${state.agents.length} ${state.agents.length === 1 ? "agent" : "agents"} · /herdr-watch cancel`
  );

  return [
    topBorder(title, width, theme),
    row(summaryLine(state.agents, theme), width, theme),
    row(chips, width, theme),
    bottomBorder(footer, width, theme),
  ];
}
