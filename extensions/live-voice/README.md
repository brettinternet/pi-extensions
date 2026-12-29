# pi-live-voice

Realtime voice mode for the Pi coding agent, supporting OpenRouter, OpenAI Codex, OpenAI Realtime, Google Gemini Live, and xAI Grok Voice.

```sh
pi install npm:pi-live-voice
```

Requires Node 22.19+ and a microphone.

## Providers

Configure any supported provider and `/live` selects it automatically (matching your active Pi chat model's provider when live-capable, otherwise falling back in order: `openrouter` → `openai-codex` → `openai` → `google` → `xai`):

| Provider | Auth | Default model |
| --- | --- | --- |
| `openrouter` | `OPENROUTER_API_KEY` (or Pi auth) | `openai/gpt-realtime-2.1` |
| `openai-codex` | `/login openai-codex` | `gpt-live-1-codex` |
| `openai` | `OPENAI_API_KEY` (or Pi auth) | `gpt-realtime-2.1` |
| `google` | `GEMINI_API_KEY` (or Pi auth) | `gemini-live-1` |
| `xai` | `XAI_API_KEY` (or Pi auth) | `grok-voice-latest` |

On OpenRouter, any voice-capable realtime model works directly (for example `openai/gpt-realtime-2.1`, `openai/gpt-live-1.2`, `google/gemini-live-1`, `google/gemini-live-duplex-1`, `x-ai/grok-voice`, `elevenlabs/realtime-v1-mini`, `meta/muse-realtime-voice-1.0`).

## Usage

```text
/live                               start or stop voice mode
/live <voice>                       start with a voice (e.g. marin, sol, Puck, eve)
/live <provider> [voice]            start with a provider (openrouter, codex, openai, google, xai)
/live <model> [voice]               start with a model (e.g. openai/gpt-live-1.2 marin)
/live use <provider|model> [voice]  save default in ~/.pi/agent/live-voice.json
/live models                        list configured providers and OpenRouter realtime models
/live-memory [preview|on|off|note|forget]  share recent Pi context with Codex voice
/live-transcript [status|on|off]           save Codex voice turns in Pi chat
/live-relay [start|stop|status]     share this machine's audio over SSH
```

CLI flags: `--live-provider`, `--live-model`, `--live-voice`, `--live-transcript-limit`.

| Key | Action |
| --- | --- |
| `Ctrl+L` | Toggle live mode |
| `Esc` | End voice mode |
| `Space` (empty editor) | Mute or resume |
| Type or paste, then `Enter` | Share text with voice without starting work |

Shared text appears in the live transcript and reaches voice immediately as silent reference context. Then describe what you want aloud; the next backend request includes the text. Enter alone does not request analysis or approve an action.

Drop image files into the session to attach them to the next backend request. Voice receives the filenames, not the image contents; it can discuss the images after the backend returns its findings. Dropping images does not start work. Clipboard image paste is not supported by the live editor.

Requests made while one is running are queued, with status updates and cancellation. Voice also tracks background work such as subagents, can cancel it, and can answer confirmation requests from other extensions.

Only one Pi session owns the microphone at a time. Starting voice in another session asks to move it, then pauses the first; it keeps its transcript and drafts, and its work keeps running. Resuming keeps voice quiet until you speak. Pending work updates are separate from the history setting below.

## Codex voice and Pi chat

On the first `/live codex` call (or when `/live` selects `openai-codex`), choose **Neither** (default), either direction, or **Both**. You can preview the Pi excerpts first. Esc cancels before connecting. These options don't apply to other voice providers.

**Voice → Pi.** With `/live-transcript on`, each nonblank finalized utterance becomes a native user or assistant message. Press Esc and continue by typing, or resume the session later. Pi gets the full transcript text, not a summary, audio, partial captions or staged notes. `--live-transcript-limit` only affects the editor. Normal compaction still applies, and `--no-session` remains temporary.

- Saved speech can include sensitive text and is visible to models, extensions and exports like any other chat. `/live-transcript off` stops saving future calls; it doesn't delete existing turns or disable normal task delegation.
- Saving doesn't submit prompts or start work. During a coding run, speech waits in memory until Pi delivers a new user prompt or the run settles. Esc doesn't discard buffered turns; wait for them to appear in chat before quitting. End the call before navigating the session tree.
- Native saving uses a Pi 1.10–1.12 compatibility adapter. The public extension API can't silently append native turns. On opt-in, the adapter wraps `AgentSession.getContextUsage` for one synchronous call to identify the session, restores it, and uses Pi's session manager, context refresh and internal UI events. If unavailable, use `/live-transcript off` to continue without saving.

**Pi → voice.** This direction is independent of saving.

- `/live-memory` previews the current selection without starting a call or changing your choice. It’s a snapshot: each connection uses the latest active branch.
- `/live-memory on` shares recent Pi conversation text, available compaction and branch summaries, and recent spoken turns with Codex voice. `/live-memory note` pins up to 700 characters. Submit a blank note to clear it.
- `/live-memory forget` clears the pin and spoken cache but leaves Pi history enabled if you opted in. `/live-memory off` clears both and disables history sharing. Neither command edits Pi chat or retracts previously sent text.

Use these commands outside a call. A maximum of 24 recent chat messages and 40 completed voice turns compete with summaries, your note and unheard updates for a 12,000-character JSON budget. The preview excludes direct tool output, thinking and images, but chat text and summaries may still contain sensitive information. Review before sharing. Ending a call retains both choices, unsaved voice memory and the pin. Switching sessions, navigating the session tree or reloading resets them. Saved voice turns remain part of Pi chat, including after `/live-memory forget`.

**Interrupting and reconnecting.** Saying “stop” alone is not a request to cancel work. To cancel a voice-started foreground task, say “cancel the current task.” For a background activity, explicitly ask to cancel the background job. Codex requires a final user transcript for cancellation and an exact spoken “approve” or “deny” for confirmations. If the connected Codex link drops, the controller normally pauses while active and queued work continues. Press Space with an empty editor to reconnect; there is no automatic retry. Startup failures and disconnects with pending confirmations still end the call. Esc ends the controller and discards requests still in its local queue, not work already sent to Pi.

## Over SSH

Voice uses the microphone and speaker of the machine Pi runs on. To talk to a remote Pi (plain SSH or Herdr) through your local machine, run a relay locally and forward its socket:

```text
/live-relay            in a local Pi; keep it open
```

```sh
ssh -N -R /home/you/.pi/live-voice-relay.sock:$HOME/.pi/live-voice-relay.sock remote
```

Then `/live` on the remote. Any Pi that can reach `~/.pi/live-voice-relay.sock` uses the relay, including local ones (both WebRTC for Codex and PCM audio for WebSocket providers). Starting voice while another session uses the relay offers to move it, as on one machine. The relay's footer status shows `⇄ relay` while idle and `⇄ <host>` while a session uses it.

The remote `~/.pi` directory must exist. Set `StreamLocalBindUnlink yes` in the remote `sshd_config`, or remove the stale socket, before reconnecting. Use a dedicated forward: Herdr's own SSH connection closes when idle.
