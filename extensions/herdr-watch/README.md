# pi-herdr-watch

Event-driven watcher for sibling Herdr or `herdr-core` (`hc`) agents over the runtime Unix socket, with a live status widget above the Pi editor. Automatically detects classic Herdr (`HERDR_ENV=1` + `HERDR_SOCKET_PATH`) or `herdr-core` (`HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET`).

## Tool

```ts
herdr_watch({
  action: "start",
  names: ["bl-19", "bl-20", "vps/t3"], // live agent names or herdr-core terminal names/addresses
  until: ["blocked", "done", "idle", "error", "unknown"], // absent always wakes
  ignoreFocused: true, // default: avoid spinning on panes the user is viewing (classic Herdr)
  timeoutSeconds: 1800,
  label: "workers",
});
```

- If any watched agent already matches when `start` runs, `herdr_watch` returns the match immediately in the tool result without opening a lingering subscription.
- Otherwise it subscribes directly to Herdr socket events (`pane.agent_status_changed`, `pane.closed`, `pane.exited`, `pane.focused`, `pane.agent_detected`), mounts a compact live status widget, and wakes Pi with a follow-up containing both matched events and every watched agent's snapshot as soon as any unfocused agent transitions or exits. The session shows a one-line summary; expand it for per-agent status.
- `absent` means the terminal is gone or, on `herdr-core`, that the agent exited and left its terminal at a shell prompt.
- Calling `action: "start"` replaces any prior active watch for the session. Use `action: "status"` or `action: "cancel"` to inspect or stop it.

- The active watch survives `/reload` with its original deadline and wakes for changes made meanwhile. Quitting, `/new`, `/resume`, and `/fork` end it.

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
