import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import { Value } from "typebox/value";

export const SUSPENDED_JOBS_ENTRY_TYPE = "pi-herdr-jobs-suspended";

const persistedJobSchema = Type.Object({
  closeOnExit: Type.Boolean(),
  command: Type.String(),
  cooldownMs: Type.Number(),
  cwd: Type.String(),
  exitCode: Type.Union([Type.Number(), Type.Null()]),
  finishedAt: Type.Optional(Type.Number()),
  /** Exit status travels over a private socket that does not outlive the extension. */
  hasChannel: Type.Boolean(),
  id: Type.String(),
  label: Type.String(),
  lastSnapshotLines: Type.Array(Type.String()),
  lastWakeAt: Type.Number(),
  match: Type.Optional(Type.String()),
  matchMode: Type.Union([Type.Literal("once"), Type.Literal("every")]),
  maxWakes: Type.Number(),
  monitorActive: Type.Boolean(),
  paneClosed: Type.Boolean(),
  paneId: Type.String(),
  pendingMatchedLines: Type.Array(Type.String()),
  regex: Type.Optional(Type.String()),
  startedAt: Type.Number(),
  status: Type.Union([
    Type.Literal("running"),
    Type.Literal("exited"),
    Type.Literal("stopped"),
    Type.Literal("closed"),
    Type.Literal("untracked"),
  ]),
  tabId: Type.String(),
  timeoutAt: Type.Optional(Type.Number()),
  timeoutSeconds: Type.Optional(Type.Number()),
  wakeCount: Type.Number(),
  wakeOnExit: Type.Boolean(),
  workspaceId: Type.String(),
});

const suspensionSchema = Type.Object({
  jobs: Type.Array(persistedJobSchema),
  version: Type.Literal(1),
});

export type PersistedJob = Static<typeof persistedJobSchema>;

/** Copied so resumed jobs never mutate the entry kept in session memory. */
export const jobSuspension = (
  jobs: readonly PersistedJob[]
): Static<typeof suspensionSchema> =>
  JSON.parse(JSON.stringify({ jobs, version: 1 }));

/** Jobs saved by the previous extension instance; undefined when they are unreadable. */
export function suspendedJobsFrom(
  entries: readonly SessionEntry[]
): readonly PersistedJob[] | undefined {
  const entry = entries
    .filter((item) => item.type === "custom" && item.customType === SUSPENDED_JOBS_ENTRY_TYPE)
    .at(-1);
  if (entry?.type !== "custom") return [];
  return Value.Check(suspensionSchema, entry.data)
    ? entry.data.jobs
    : undefined;
}
