# pi-herdr-jobs

Run and monitor observable background commands in visible Herdr panes without blocking Pi.

- Launches commands in a real Herdr pane (`auto` split, `right`, `down`, or new `tab`) without stealing focus.
- Delivers exact exit codes and trailing output over a private Unix control socket; the command text is never echoed into shell history or PTY scrollback.
- Supports event-driven output monitoring (`match` or `regex`):
  - `matchMode: "once"` wakes when a service becomes ready (e.g. `"Listening on"`).
  - `matchMode: "every"` wakes on newly appended matching lines with scrollback diffing, cooldowns, and `maxWakes` flood protection.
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
