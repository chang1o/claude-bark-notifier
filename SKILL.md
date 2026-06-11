---
name: apple-watch-notifier
description: Decide whether Claude Code should push important agent status to Apple Watch through Bark, and send the notification when appropriate. Use when the user asks about Apple Watch/Bark/mobile notifications, wants completion alerts, asks to notify on completion/failure/blockers, or when a task reaches a high-signal state such as needing user input, credentials, approval, long-running job completion, CI/deploy/test result, PR readiness, or a hard blocker. Claude Code Notification/Stop hooks provide automatic coverage; manual sends should follow this policy.
---

# Apple Watch Notifier

Use the bundled Bark notifier:

```bash
node "$SKILL_DIR/scripts/agent-watch-notify.mjs"
```

Replace `$SKILL_DIR` with this skill's install directory (e.g. `~/.claude/skills/apple-watch-notifier`).

## Policy

- Notify when the user explicitly asks to be notified.
- Notify when Claude needs user attention: permission, credentials, OTP/login, approval, manual action, or a blocking decision.
- Notify at important terminal states: long-running task completed/failed, tests or CI passed/failed, deployment completed/failed, PR ready/opened, subagent/background job finished with a decision.
- Skip routine progress, short acknowledgements, ordinary intermediate tool output, and anything that would expose secrets or excessive logs.
- Keep watch text compact: title under 120 chars, body under roughly 6 short lines, no tokens, keys, URLs with secrets, or raw stack traces.

## Commands

Send when the policy says yes:

```bash
node "$SKILL_DIR/scripts/agent-watch-notify.mjs" \
  --send \
  --title "Claude Code needs your confirmation" \
  --body "Project foo: a command needs permission or login; return to the terminal." \
  --reason needs-input
```

Ask the policy first when unsure:

```bash
node "$SKILL_DIR/scripts/agent-watch-notify.mjs" \
  --decide \
  --event task-complete \
  --title "Tests finished" \
  --body "tests passed; PR ready for review" \
  --reason high-signal
```

Smoke test Bark:

```bash
node "$SKILL_DIR/scripts/agent-watch-notify.mjs" --test
```

## Configuration

- Bark key (one of):
  - env `BARK_DEVICE_KEY`
  - file pointed to by env `BARK_DEVICE_KEY_FILE`
  - default file: `$AGENT_WATCH_HOME/secrets/bark_device_key` (falls back to `~/.codex/secrets/bark_device_key`)
- Endpoint: env `BARK_ENDPOINT` (default `https://api.day.app/push`)
- State/dedupe: `$AGENT_WATCH_HOME/state/agent-watch-notify.json`
- Logs: `$AGENT_WATCH_HOME/log/agent-watch-notify.jsonl`
- Dry run: prefix with `AGENT_WATCH_DRY_RUN=1`.

If a send fails, inspect the log and do not expose the Bark key in chat.
