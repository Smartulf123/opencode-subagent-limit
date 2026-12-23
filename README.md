# OpenCode Subagent Limit

Set how many [OpenCode](https://opencode.ai) subagents may work at the same time. When the agent starts more than that, the extra ones wait in a queue and start as soon as a running one finishes. Nothing is dropped, and the agent gets every result as usual.

It's the "max parallel subagents" setting people have asked for ([anomalyco/opencode#27110](https://github.com/anomalyco/opencode/issues/27110)), as a plugin.

Use it when running many subagents at once:

- hits your provider's **rate limits** or burns through a plan's quota in minutes,
- **overloads a local model** (LM Studio, Ollama, vLLM, llama.cpp) that can only serve a few requests at a time,
- makes **costs spike** or your computer slow down.

Works in the **OpenCode CLI and the OpenCode desktop app**, on Windows, macOS and Linux. It's a small TypeScript plugin with no native code and no dependencies.

## Install

Needs OpenCode 2.2 or newer. Tested with 2.2.5 and 2.6.7.

```bash
opencode plugin add opencode-subagent-limit
```

Then restart OpenCode. For the desktop app, quit it fully and open it again; if it still isn't active, run `opencode service restart`.

That's all: from now on, at most **3** subagents work at once.

## Settings

Options go in OpenCode's server config, `opencode.json`: `~/.config/opencode/opencode.json` for every project (on Windows `%USERPROFILE%\.config\opencode\opencode.json`), or an `opencode.json` in a project folder for just that project. Note this is `opencode.json`, not the terminal's `cli.json`.

Give the plugin entry an `options` object:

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
| `scope` | `"all"` | `"all"`: one limit shared by everything running on this computer's OpenCode server, across all sessions, windows and the desktop app. `"session"`: each top-level session gets its own limit. |

To try a limit without editing the config, set the `OPENCODE_SUBAGENT_LIMIT` environment variable (for example `OPENCODE_SUBAGENT_LIMIT=1`). It overrides `max`. Restart OpenCode after changing either.

## How it works

OpenCode starts a subagent with its built-in `subagent` tool. The plugin wraps that tool:

1. When a new subagent is asked for and fewer than `max` are working, it starts right away.
2. Otherwise the call waits. The agent's turn pauses there, and the subagent row in OpenCode keeps spinning.
3. When a subagent finishes (or fails, or is stopped), the oldest waiting call starts. First come, first served.
4. A subagent that had to wait says so in its tool result, for example: *(This subagent waited 12s in the queue: 3 of 3 subagent slots were busy.)* That tells the agent why it took a while.

Some details:

- **Only subagents count.** The sessions you start yourself never use up slots.
- **Follow-ups.** Sending more instructions to a subagent that is still working goes straight through. Waking up one that has finished counts as new work and waits for a slot like a new one.
- **Stopping.** If you stop the agent while a subagent is waiting, the waiting one is cancelled and never starts.
- **Nested subagents.** A subagent may start subagents of its own (OpenCode allows two levels by default). If every slot is held by subagents that are themselves waiting to start one, nothing could ever finish. In that case the plugin lets one through, going over the limit by one for a moment, instead of leaving everything stuck.

## Limits

- **Code Mode is not held back.** Code Mode's `agent()` (an experimental feature that is off by default) and a few other ways OpenCode can start child sessions, such as subtask commands and automations, don't go through the `subagent` tool. Those children still count while they work, so they delay new subagents, but they themselves are never queued.
- **One computer.** The limit applies to one OpenCode server. Several computers, or several separate servers, each have their own limit.
- **Built-in version.** OpenCode may one day get this as a built-in setting ([anomalyco/opencode#68415](https://github.com/anomalyco/opencode/pull/68415) proposes one). If it does, use that instead.

## Troubleshooting

Set `OPENCODE_SUBAGENT_LIMIT_LOG` to a file path before starting OpenCode. The plugin then writes one line per event to that file: loaded, queued, admitted, ended. It's an easy way to see the limit at work:

```json
{"event":"loaded","max":1,"scope":"all"}
{"event":"admitted","pool":"all","waited":0,"inUse":1}
{"event":"queued","pool":"all","inUse":1,"queued":1}
{"event":"ended","sessionID":"ses_…","pool":"all","inUse":0}
{"event":"admitted","pool":"all","waited":3381,"inUse":1}
```

If `max` or `scope` has a value the plugin can't use, it falls back to the default and logs a warning.

## Development

```bash
bun install
bun test              # unit tests
bun run typecheck
bun run e2e           # real OpenCode with a free model; set OPENCODE_BIN to pick the binary
```

The end-to-end test runs OpenCode with its own config and data folders under `playground/` and a private server, so it doesn't touch your own setup. It checks:

- with `max: 1`, three subagents run one after another;
- with `max: 2`, four subagents run two at a time;
- a subagent that starts its own subagent finishes instead of getting stuck.

## License

MIT
