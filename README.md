# OpenCode Subagent Limit

A plugin for [OpenCode](https://opencode.ai) that sets how many subagents can work at the same time. When the agent starts more than that, the extra subagents wait in a queue and start as soon as a running one finishes. Nothing is dropped, and the agent gets every result as usual.

Use it to:

- **stay under your provider's rate limits** and make your plan's quota last,
- **avoid overloading a local model** (LM Studio, Ollama, vLLM, llama.cpp),
- **keep costs and your computer's load under control.**

Works in the OpenCode CLI and the OpenCode desktop app, on Windows, macOS and Linux. No dependencies.

## Install

Needs OpenCode 2.2 or newer.

```bash
opencode plugin add opencode-subagent-limit
```

Restart OpenCode. For the desktop app, quit it fully and open it again. If the limit still isn't active, run `opencode service restart`.

By default, at most **3** subagents work at once.

## Settings

Set options in `opencode.json`:

- `~/.config/opencode/opencode.json` for all projects (on Windows: `%USERPROFILE%\.config\opencode\opencode.json`),
- or an `opencode.json` in a project folder for that project only.

```json
{
  "plugins": [
    { "package": "opencode-subagent-limit", "options": { "max": 2 } }
  ]
}
```

| Option | Default | What it does |
|---|---|---|
| `max` | `3` | The most subagents working at the same time. |
| `scope` | `"all"` | `"all"`: one limit for everything on this computer, across all sessions, windows and the desktop app. `"session"`: a separate limit for each top-level session. |

The environment variable `OPENCODE_SUBAGENT_LIMIT` overrides `max`, for example `OPENCODE_SUBAGENT_LIMIT=1`.

Restart OpenCode after changing a setting.

## How it works

1. When the agent starts a subagent and fewer than `max` are working, it starts right away.
2. Otherwise it waits in the queue. The subagent's row in OpenCode keeps spinning while it waits.
3. When a subagent finishes, fails or is stopped, the next one in the queue starts. First come, first served.
4. A subagent that had to wait says so in its result, for example: *(This subagent waited 12s in the queue: 3 of 3 subagent slots were busy.)*

Details:

- **Only subagents count.** Sessions you start yourself never take a slot.
- **Follow-ups.** A message to a subagent that is still working goes straight through. Waking a subagent that has finished counts as new work and waits for a slot.
- **Stopping.** If you stop the agent, subagents still waiting in the queue are cancelled and never start.
- **Nested subagents.** A subagent can start subagents of its own. If every slot is held by subagents that are themselves waiting for a slot, the plugin lets one through, going over the limit by one for a moment, so nothing gets stuck.

## Limits

- Subagents started by Code Mode's `agent()`, subtask commands and automations are not queued. They do count while they work, so new subagents wait for them.
- The limit applies to one OpenCode server. Each computer has its own limit.

## Troubleshooting

Set `OPENCODE_SUBAGENT_LIMIT_LOG` to a file path before starting OpenCode. The plugin then writes one line per event to that file:

```json
{"event":"loaded","max":1,"scope":"all"}
{"event":"admitted","pool":"all","waited":0,"inUse":1}
{"event":"queued","pool":"all","inUse":1,"queued":1}
{"event":"ended","sessionID":"ses_…","pool":"all","inUse":0}
{"event":"admitted","pool":"all","waited":3381,"inUse":1}
```

If `max` or `scope` has an invalid value, the plugin uses the default and logs a warning.

## Development

```bash
bun install
bun test              # unit tests
bun run typecheck
bun run e2e           # end-to-end test in a real OpenCode; set OPENCODE_BIN to choose the binary
```

The end-to-end test uses its own config and data folders under `playground/` and a private server, so it leaves your own OpenCode setup alone. It checks that:

- with `max: 1`, three subagents run one after another,
- with `max: 2`, four subagents run two at a time,
- a subagent that starts its own subagent finishes instead of getting stuck.

## License

MIT
