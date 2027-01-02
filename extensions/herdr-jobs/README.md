# pi-herdr-jobs

Run and monitor observable background commands in Herdr panes or `herdr-core` (`hc`) persistent terminals without blocking Pi. Automatically detects classic Herdr (`HERDR_ENV=1` + `HERDR_SOCKET_PATH`) or `herdr-core` (`HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET`).

- Classic Herdr: launches commands in a visible Herdr pane (`auto` split, `right`, `down`, or new `tab`) without stealing focus, delivering exact exit codes over a private Unix control socket without echoing command text into PTY scrollback.
- `herdr-core`: when `herdr-app` has an open window, creates visible splits/tabs via `herdr-app do` (which also appear in `hc-tui` via shared layout); otherwise falls back to `terminal.run` directly (inheriting `herdr.space`/`herdr.tab` labels for explicit `right`/`down`/`tab` placement in `hc-tui`), subscribes to `events.subscribe` for exit codes and lifecycle events, and uses `terminal.read`, `terminal.send`, `terminal.keys`, `terminal.kill`, and `terminal.rm`.
- App tabs are started with `terminal.run` and `herdr.space`/`herdr.tab` labels, which the app adopts as a tab. Don't use the app's `tab.new` with `argv`: it wraps the command in an interactive shell that outlives it, so the job never reports an exit. The app closes a job's split or tab when the command exits; its output stays available through `action: "read"` until the job is closed.
- Supports event-driven output monitoring (`match` or `regex`):
  - `matchMode: "once"` wakes when a service becomes ready (e.g. `"Listening on"`).
  - `matchMode: "every"` wakes on newly appended matching lines with scrollback diffing, cooldowns, and `maxWakes` flood protection.
- Jobs survive `/reload` on `herdr-core`, including output monitors, timeouts, and exits that happen during the reload. Classic Herdr jobs keep running but lose exit tracking, so Pi wakes once to say so. Quitting, `/new`, `/resume`, and `/fork` still detach every job.
- During `/loop`, a running job holds the iteration while it can still wake Pi: on exit, on an output match, or at `timeoutSeconds`. With `wakeOnExit: false` and neither of the others, it does not.
- Shows active and unclosed finished jobs in a live Pi widget, and exposes `/herdr-jobs` with Tab completions.

## Tool usage

```ts
// Start a dev server and wake once it is listening
herdr_job({
  action: "start",
  command: "bun dev",
  label: "dev server",
  match: "Listening on",
  matchMode: "once",
});

// Watch tests and wake on new failures (max 5 wakes, 10s cooldown)
herdr_job({
  action: "start",
  command: "bun test --watch",
  label: "tests",
  regex: "FAIL|ERROR",
  matchMode: "every",
  cooldownSeconds: 10,
  maxWakes: 5,
});

// Inspect, interact, stop (retain pane), or close
herdr_job({ action: "read", id: "a1b2c3", lines: 80 });
herdr_job({ action: "send", id: "a1b2c3", keys: ["ctrl+c"] });
herdr_job({ action: "stop", id: "a1b2c3" });
herdr_job({ action: "close", id: "a1b2c3" });
```

## Commands

```text
/herdr-jobs start <command>
/herdr-jobs status [id]
/herdr-jobs stop <id>
/herdr-jobs close <id>
/herdr-jobs clear
```

## Development

```sh
bun run check
bun test test/herdr-jobs
```
