# claude-bark-notifier

A Claude Code / Codex skill that pushes high-signal agent status to your iPhone / Apple Watch via [Bark](https://github.com/Finb/Bark).

It is more than a `curl` wrapper:

- **Policy layer** — decides whether an event is worth a notification (needs-input, blocker, goal complete, CI/test/deploy result) and skips routine progress noise.
- **Dedupe & retry suppression** — the same event is never sent twice; transient send failures back off for 10 minutes.
- **Hook integrations** — works as a Claude Code `Notification`/`Stop`/`SubagentStop` hook (`--claude-hook`, reads hook JSON from stdin) and as a Codex `notify` hook (`--codex-notify-hook`, detects `/goal` completion from session transcripts).
- **Secret hygiene** — redacts tokens and Bark keys from logs and error output.

## Install as a skill

```bash
git clone https://github.com/chang1o/claude-bark-notifier ~/.claude/skills/apple-watch-notifier
```

## Configure the Bark key

Get your device key from the Bark iOS app, then either:

```bash
export BARK_DEVICE_KEY=xxxxxxxx
```

or store it in a file (default location):

```bash
mkdir -p ~/.codex/secrets
echo xxxxxxxx > ~/.codex/secrets/bark_device_key
chmod 600 ~/.codex/secrets/bark_device_key
```

`AGENT_WATCH_HOME` overrides the base directory for secrets/state/logs; `BARK_DEVICE_KEY_FILE` overrides the key file path; `BARK_ENDPOINT` overrides the Bark server (default `https://api.day.app/push`, self-hosted servers work).

## Usage

```bash
# smoke test
node scripts/agent-watch-notify.mjs --test

# manual send
node scripts/agent-watch-notify.mjs --send --title "Build done" --body "all tests passed" --reason explicit

# ask the policy whether an event deserves a push
node scripts/agent-watch-notify.mjs --decide --event task-complete --title "Tests finished" --body "tests passed"
```

## Claude Code hooks (optional)

Add to `~/.claude/settings.json` for automatic coverage:

```json
{
  "hooks": {
    "Notification": [{ "hooks": [{ "type": "command", "command": "node ~/.claude/skills/apple-watch-notifier/scripts/agent-watch-notify.mjs --claude-hook" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node ~/.claude/skills/apple-watch-notifier/scripts/agent-watch-notify.mjs --claude-hook" }] }]
  }
}
```

## Environment variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `BARK_DEVICE_KEY` | Bark device key | — |
| `BARK_DEVICE_KEY_FILE` | Path to key file | `$AGENT_WATCH_HOME/secrets/bark_device_key` |
| `AGENT_WATCH_HOME` | Base dir for secrets/state/logs | `~/.codex` |
| `BARK_ENDPOINT` | Bark push endpoint | `https://api.day.app/push` |
| `BARK_LEVEL` | Notification level | `timeSensitive` |
| `BARK_SOUND` | Notification sound | — |
| `BARK_TAP_URL` | URL opened on tap | — |
| `AGENT_WATCH_GROUP` | Bark group name | `agent-watch` |
| `AGENT_WATCH_DRY_RUN` | `1` = log only, no send | — |

## License

MIT
