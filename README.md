# dsh-outage-handoff

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin that continues a session in Claude Code, Cursor, Codex or another command-line agent when your model provider is down, rate limited or out of budget.

![The notice above the composer: the provider is not responding, continuing in Claude Code in 15 seconds](docs/notice.png)

It saves the conversation to a file, opens a terminal tab in DSH's sidebar, and starts the vendor's own CLI there, under your own login, with a prompt to read a short brief and carry on. No model is needed for the handoff, so it works with your provider offline.

It starts a new conversation in the other tool. To stay in the same DSH session, set up a second provider in DSH instead.

## Install

Needs DSH 0.4, Linux or macOS, and at least one of these, signed in: [Claude Code](https://code.claude.com/docs) (`claude`), the Cursor CLI (`cursor-agent`) or [Codex](https://developers.openai.com/codex/cli) (`codex`, tested with 0.180.0).

```sh
dsh plugin --profile web add dsh-outage-handoff
```

DSH installs a new release only 24 hours after it came out. To get it sooner, name the version: `dsh-outage-handoff@0.4.0`.

## Use

- **By hand:** open a session's **More actions** menu and pick **Continue in Claude Code**, or another tool you have installed.
- **When the provider fails:** a notice above the composer offers the same buttons.
- **Automatically:** turn on **Hand off automatically** under **Plugins > dsh-outage-handoff**. It is off by default. The notice then counts down 15 seconds, with a Cancel button, and starts the first tool that is installed and signed in. It only does this for a session you have open.

DSH stops working on the session first. Messages you had queued move to the other tool. If DSH then wakes by itself, for example because a background job finished, the plugin stops that turn while the other tool is running. Write to DSH again and it has the session back. Switching from one tool to the other closes the first tool's tab, unless Claude Code had finished its answer with no background job left, or had failed. Claude Code keeps a closed conversation for `claude --resume`. Picking the tool that already has the session does nothing while it is open there, unless Claude Code had finished or failed; close its tab to start over.

| Session's access mode in DSH | What happens in the terminal tab |
|---|---|
| Auto review, Full access | Starts right away, in the tool's own reviewed mode (`--permission-mode auto`, `--auto-review`, `--approve-for-me`) |
| Anything else | The command is typed and waits for you to press Enter; normal prompts apply |

If Claude Code reports that its plan is used up before it has changed anything, an automatic handoff moves on to the next tool, even if you have since switched to another session. If work may have begun, the notice asks you instead. Each tool is tried once. Only Claude Code reports a used-up plan, so nothing moves on from another tool by itself; keep Claude Code ahead of them in the order.

| Setting | Default | Meaning |
|---|---|---|
| `automatic` | `false` | Hand off without a click |
| `order` | `[claude, cursor]` | Tools to try, first to last. Add `codex`, or `custom` for your own command |
| `customName`, `customCommand` | empty | One more tool, see below |
| `outageMinutes` | `3` | How long retries may go on before a provider counts as down |

### Another tool

Any CLI that starts an interactive session with a prompt as its last argument can be added under **Plugins > dsh-outage-handoff**: give it a name and a command, for example `copilot -i` or `opencode --prompt`. The command runs in your shell as you typed it. The plugin cannot know what such a tool does without asking, so it always waits for you to press Enter, in every access mode.

## Know before you turn it on

- **DSH's guards do not come along.** Its sandbox, approvals and any policy plugin (a `kubectl` guard, for example) check only what DSH runs. After a handoff, only the other tool's own rules apply. For sessions that touch production, use Workspace Write so the handoff waits for Enter, or give those tools equivalent rules.
- **Cursor set to "Run Everything"** ignores `--auto-review`, so the plugin never starts it by itself. It waits for Enter and says why. Setting `approvalMode` to `auto-review` in `~/.cursor/cli-config.json` lets it start by itself.
- **Codex always gets a sandbox:** `read-only` for a Read Only session in DSH and `workspace-write` for the others, whatever your `config.toml` says.
- **Codex with your own model provider** reports that it is not logged in, so an automatic handoff skips it. Picking it by hand works.
- **New folders:** the tools ask whether to trust a folder the first time. An automatic handoff waits there for your answer.
- **DSH learns what the other tool did only from its log.** The tool is asked to note each finished step in a file in your temp folder. When you write to DSH again, the log is added to your message, as information and not as instructions. A tool may forget a step, or have no permission to write the file, so check before repeating anything that sends or publishes. It is kept for 7 days after the last entry, but a reboot can clear the temp folder sooner.
- **The conversation goes to the other tool's provider,** tool output and any secrets the session saw included. The file is written to `~/.local/state/dsh-outage-handoff`, readable only by you, and deleted after 7 days, the next time DSH starts or hands off a session.
- **A long conversation is not read whole.** Over 60,000 characters, the brief gives the tool your latest requests, DSH's last summary, reply and to-do list, and the last failed step, all cut to size. The full conversation is there to search. This sends less at first, but the tool can still open all of it, and nothing is redacted.
- Tool results are included, but model reasoning, images and subagent conversations are not.
- Background jobs and subagents that DSH had already started may keep running, and can still change files. The other tool gets a list of the background jobs, and DSH adds a line to it when one ends. It is asked to check a job with no recorded end before repeating it, but nothing locks the files. Subagents are not on the list.

## How it notices a failure

It reads DSH's session log events (`llm/retry`, `turn/end`), not the agent's request hook, which was renamed between DSH 0.3 and 0.4. `engines.dsh` allows only the DSH versions this was tested on, so a newer DSH refuses to load it rather than letting it fail silently.

## Test

```sh
npm test
```

runs the unit tests. To add the end-to-end tests, which run a real DSH, a browser and a failing model provider, set `DSH_BIN` (the dsh CLI's `lib/bin.js`), `CHROMIUM` (a Chrome or Chromium binary) and `PLAYWRIGHT_CORE` (the `playwright-core` package folder), with `pnpm` on `PATH`. They use stand-in CLIs and cost nothing.

## License

MIT
