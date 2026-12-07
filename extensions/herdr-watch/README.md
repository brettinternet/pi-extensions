# pi-herdr-watch

Event-driven watcher for sibling Herdr agents over the Herdr Unix socket, with a live status widget above the Pi editor.

## Tool

```ts
herdr_watch({
  action: "start",
  names: ["bl-19", "bl-20", "bl-21"],
  until: ["blocked", "done", "idle", "unknown"], // absent always wakes
  ignoreFocused: true, // default: avoid spinning on panes the user is viewing
  timeoutSeconds: 1800,
  label: "workers",
});
```

- If any watched agent already matches when `start` runs, `herdr_watch` returns the match immediately in the tool result without opening a lingering subscription.
- Otherwise it subscribes directly to Herdr socket events (`pane.agent_status_changed`, `pane.closed`, `pane.exited`, `pane.focused`, `pane.agent_detected`), mounts a compact live status widget, and wakes Pi with a follow-up containing both matched events and every watched agent's snapshot as soon as any unfocused agent transitions or exits.
- Calling `action: "start"` replaces any prior active watch for the session. Use `action: "status"` or `action: "cancel"` to inspect or stop it.

## Command

```text
/herdr-watch watch bl-19 bl-20
/herdr-watch status
/herdr-watch cancel
```

## Development

```sh
bun install
bun run check
bun test test/herdr-watch
```
