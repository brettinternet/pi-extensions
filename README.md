# Pi Extensions

Extensions and a theme for the [Pi coding agent](https://pi.dev).

| Extension | What it does |
| --- | --- |
| [Argument Hints](extensions/argument-hints/README.md) | Completes skill and prompt options from their `argument-hint` |
| [Ask User Question](extensions/ask-user-question/README.md) | Structured choices, custom answers, and previews via `ask_user_question` |
| [Copy Prompt](extensions/copy-prompt/README.md) | `Alt+C` copies the editor text |
| [Footer](extensions/footer/README.md) | Shows context, cache, cost, and Git status |
| [Agent State](extensions/agent-state/README.md) | Reports Pi and async subagent activity via OSC 7501 and Herdr |
| [Herdr Jobs](extensions/herdr-jobs/README.md) | Foreground-visible Herdr background jobs and output monitors via `herdr_job` |
| [Herdr Watch](extensions/herdr-watch/README.md) | Event-driven Herdr agent watcher and live status widget via `herdr_watch` |
| [Live Voice](extensions/live-voice/README.md) | Realtime voice mode via OpenRouter, OpenAI Codex, OpenAI, Google Gemini, and xAI |
| [Loop](extensions/loop/README.md) | `/loop 10 <prompt>` runs a prompt in fresh sessions |
| [Progress](extensions/progress/README.md) | Shows agent activity below the editor |
| [Prompt History](extensions/prompt-history/README.md) | `Ctrl+R` searches past prompts |
| [lsp](extensions/lsp/README.md) | Read-only LSP diagnostics, hover, definitions, references, and symbols |
| [Title](extensions/title/README.md) | Generates session titles |
| [Until](extensions/until/README.md) | Watches shell conditions and schedules follow-ups |
| [Wait](extensions/wait/README.md) | `/wait 10m <prompt>` sends a prompt later |

Every command completes arguments with `Tab`, including subcommands, voices, and models. Thinking levels complete after `:`.

## Theme

Select `terminal` in `/settings` to use your terminal's ANSI palette.

## Install

Everything:

```sh
pi install git:github.com/brettinternet/pi-extensions
```

One published extension:

```sh
pi install npm:@brettinternet/pi-copy-prompt
pi install npm:@brettinternet/pi-loop
pi install npm:@brettinternet/pi-progress
pi install npm:pi-agent-state
pi install npm:pi-live-voice
pi install npm:pi-title
pi install npm:pi-until
pi install npm:pi-wait
```

One local extension:

```sh
pi -e ./extensions/footer/index.ts
```

## Development

```sh
bun install
bun run check
bun test
```
