import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export type HerdrJobStatus =
  | "running"
  | "exited"
  | "stopped"
  | "closed"
  | "untracked";

export interface HerdrJobWidgetEntry {
  readonly exitCode: number | null;
  readonly finishedAt?: number;
  readonly id: string;
  readonly label: string;
  readonly maxWakes: number;
  readonly monitorActive: boolean;
  readonly paneId: string;
  readonly startedAt: number;
  readonly status: HerdrJobStatus;
  readonly wakeCount: number;
}

const MIN_FRAME_WIDTH = 24;

function formatElapsed(milliseconds: number): string {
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

function formatJobBadge(
  job: HerdrJobWidgetEntry,
  now: number,
  theme: Theme
): string {
  const elapsed = formatElapsed((job.finishedAt ?? now) - job.startedAt);
  const meta = theme.fg("dim", ` (${job.id} · ${job.paneId} · ${elapsed})`);
  if (job.status === "running") {
    const watch = job.monitorActive
      ? theme.fg("dim", ` [${job.wakeCount}/${job.maxWakes}]`)
      : "";
    return `${theme.fg("accent", "●")} ${theme.fg("text", job.label)}${watch}${meta}`;
  }
  if (job.status === "exited") {
    if (job.exitCode === 0) {
      return `${theme.fg("success", "✓")} ${theme.fg("text", job.label)}${meta}`;
    }
    const code = job.exitCode === null ? "?" : String(job.exitCode);
    return `${theme.fg("error", "✗")} ${theme.fg("error", job.label)} ${theme.fg("error", `exit ${code}`)}${meta}`;
  }
  if (job.status === "stopped") {
    return `${theme.fg("warning", "■")} ${theme.fg("warning", job.label)}${meta}`;
  }
  return `${theme.fg("dim", "×")} ${theme.fg("dim", job.label)}${meta}`;
}

export function renderHerdrJobsWidget(
  jobs: readonly HerdrJobWidgetEntry[],
  now: number,
  width: number,
  theme: Theme
): string[] {
  if (jobs.length === 0 || width < MIN_FRAME_WIDTH) return [];

  const runningCount = jobs.filter((job) => job.status === "running").length;
  const doneCount = jobs.length - runningCount;

  const summaryParts: string[] = [];
  if (runningCount > 0) {
    summaryParts.push(theme.fg("accent", `${runningCount} running`));
  }
  if (doneCount > 0) {
    summaryParts.push(theme.fg("dim", `${doneCount} finished`));
  }

  const title =
    theme.fg("accent", theme.bold("HERDR JOBS")) +
    (summaryParts.length > 0
      ? theme.fg("dim", " · ") + summaryParts.join(theme.fg("dim", " · "))
      : "");

  const lines = [topBorder(title, width, theme)];
  for (const job of jobs) {
    lines.push(row(formatJobBadge(job, now, theme), width, theme));
  }

  const footer = theme.fg(
    "dim",
    doneCount > 0 && runningCount === 0
      ? "/herdr-jobs clear"
      : "/herdr-jobs stop <id> · /herdr-jobs close <id>"
  );
  lines.push(bottomBorder(footer, width, theme));
  return lines;
}
