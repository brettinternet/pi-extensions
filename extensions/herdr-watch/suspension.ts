import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import { Value } from "typebox/value";

export const SUSPENDED_WATCH_ENTRY_TYPE = "pi-herdr-watch-suspended";

const agentStatusSchema = Type.Union([
  Type.Literal("idle"),
  Type.Literal("working"),
  Type.Literal("blocked"),
  Type.Literal("done"),
  Type.Literal("error"),
  Type.Literal("unknown"),
]);

const persistedWatchSchema = Type.Object({
  agents: Type.Array(
    Type.Object({
      agent_status: Type.Union([agentStatusSchema, Type.Null()]),
      focused: Type.Boolean(),
      name: Type.String(),
      pane_id: Type.Optional(Type.String()),
      present: Type.Boolean(),
    })
  ),
  expiresAt: Type.Number(),
  ignoreFocused: Type.Boolean(),
  label: Type.String(),
  names: Type.Array(Type.String()),
  startedAt: Type.Number(),
  until: Type.Array(Type.Union([agentStatusSchema, Type.Literal("absent")])),
});

const suspensionSchema = Type.Object({
  version: Type.Literal(1),
  watch: Type.Union([persistedWatchSchema, Type.Null()]),
});

export type PersistedHerdrWatch = Static<typeof persistedWatchSchema>;

export const watchSuspension = (
  watch: PersistedHerdrWatch | null
): Static<typeof suspensionSchema> => ({ version: 1, watch });

/** Watch saved by the previous extension instance; undefined when it is unreadable. */
export function suspendedWatchFrom(
  entries: readonly SessionEntry[]
): PersistedHerdrWatch | null | undefined {
  const entry = entries
    .filter((item) => item.type === "custom" && item.customType === SUSPENDED_WATCH_ENTRY_TYPE)
    .at(-1);
  if (entry?.type !== "custom") return null;
  return Value.Check(suspensionSchema, entry.data)
    ? entry.data.watch
    : undefined;
}
