# Terminal Agent Tabs for Obsidian

An Obsidian plugin that lets you run multiple agent CLI sessions (Claude Code, Codex, Gemini CLI, etc.) as tabs within Obsidian.

> **Platform support**: only macOS is actively tested and supported. The plugin relies on a POSIX PTY (`os.openpty` / `fcntl`) provided by the bundled `pty-helper.py`, so **Windows is not supported** and will not work. **Linux** may work in principle since the PTY APIs exist, but it has not been verified — use at your own risk and please report results.

## Features

- **Multiple Sessions**: Run multiple CLI sessions in parallel as Obsidian tabs
- **Configurable CLI Profiles**: Add profiles for any agent CLI (Claude Code, Codex, Gemini, Grok, etc.)
- **Session Sidebar**: Overview of all sessions with status, notifications, and quick navigation
- **Per-Tab Font Size**: Adjust font size independently for each tab (Ctrl/Cmd +/-)
- **Send Selection**: Send selected text from your notes to the active session
- **Agent activity**: Codex tabs show working, idle, and blocked from Codex’s terminal title. Approval prompts also retain screen-based detection and “Action needed” notifications.
- **Dynamic Titles**: Tab titles auto-update based on terminal output (OSC sequences)
- **Session Resume**: Resume previous sessions from termination screen or tab menu
- **Split Views**: Split session tabs horizontally or vertically
- **Hook Notifications**: Watch a JSONL event file and show notices for hook events (permissions, errors, task completion)
- **Notification Sound**: Optional audible alerts for hook events
- **Dock Badge**: macOS dock badge shows notification count
- **Ghostty Themes**: Load terminal color themes from Ghostty config
- **OSC 52 Clipboard**: Sync terminal clipboard events to system clipboard

### Keyboard

Both keyboard settings are on by default. Changes under **Keyboard** apply to open tabs.

- **Shift+Enter** sends Option+Enter (Esc then Return), which inserts a new line in Claude Code. Turn off **Shift+Enter inserts a new line** to submit like Enter.
- **Cmd+Left / Cmd+Right** move to the start or end of the line on macOS. Turn off **macOS line navigation keys** to leave these shortcuts to Obsidian.
- **Option+Left / Option+Right** move one word at a time on macOS in programs that support these shortcuts. Turning off **macOS line navigation keys** restores xterm’s default Option+Arrow behavior.

## Requirements

- Obsidian Desktop 1.0.0+
- macOS (primary supported platform)
- At least one CLI available locally (default profile uses `claude`)

## Installation

### From the Obsidian community directory (recommended)

1. Open **Settings → Community plugins → Browse**
2. Search for **Terminal Agent Tabs** and install
3. Enable the plugin

The Python helper scripts that drive the PTY are bundled inside `main.js` and extracted automatically to `<plugin>/resources/` on first load — no manual setup is required.

> **Note on 1.0.0 and 1.0.1**: those releases shipped `pty-helper.py` and `hook-relay.py` as separate files in the GitHub release. Because the Obsidian community installer only ships `main.js` / `manifest.json` / `styles.css`, users installing through the directory ended up without these helpers and sessions never started. **1.0.2 fixes this by embedding the helpers in `main.js` and writing them to disk at startup.** If you were affected, just update to 1.0.2 — the missing files are restored automatically.

### From GitHub Release

1. Go to the [latest release](https://github.com/hirose30/terminal-agent-tabs/releases/latest)
2. Download `main.js`, `manifest.json`, `styles.css`
3. Place them in `<vault>/.obsidian/plugins/terminal-agent-tabs/`
4. Reload Obsidian and enable the plugin in Settings → Community plugins

### From Source

1. Clone this repository
2. Run `npm install && npm run build`
3. Copy `main.js`, `manifest.json`, `styles.css` to `<vault>/.obsidian/plugins/terminal-agent-tabs/`
4. Reload Obsidian and enable the plugin in Settings → Community plugins

## Commands

| Command | Description |
|---------|-------------|
| New session tab | Open a new session with the default CLI |
| New session tab (choose target) | Open a new session after selecting a CLI profile |
| Send selection to current session | Send selected text to the active session |
| Toggle session sidebar | Show/hide the session sidebar |
| Focus active session | Jump to the last active session tab |
| Focus next / previous session | Cycle through session tabs |
| Split session (horizontal / vertical) | Split the current session view |
| Increase / decrease / reset font size | Adjust font size in the current tab |

## Settings

### CLI Profiles
Configure one or more CLI profiles with custom executable paths, default arguments, and resume support.

- **Agent kind**: Auto detect (the default) shows the detected kind next to the dropdown. It recognizes `claude` and `codex` as well as wrappers starting with `claude-` or `codex-`, such as `claude-sg` and `codex-priv`. Choose Claude or Codex for other wrappers, or Neither for an unrelated command such as `claude-squad`. The kind controls conversation resume, Claude hooks, and Codex title activity and screen detection. An explicit `resumeStrategy` in saved settings still takes precedence for resume. Without one, profiles that resolve to Neither with Supports resume enabled show a reminder that resume args alone cannot target a specific conversation. If Auto detect finds Neither but the executable name contains `claude` or `codex`, TAT also shows a notice at launch once per profile per plugin load.
- **Configuration directory**: Shown for Claude and Codex. Leave blank for `~/.claude` or `~/.codex`, or enter the same configuration directory your wrapper uses (for example, `~/.claude-sg` or `~/.codex-private`). TAT cannot see directories set inside a wrapper. The field shows where TAT searches for conversations after expanding `~/` to your home directory, including `projects` for Claude or `sessions` for Codex. An absolute, non-default directory after expansion also sets `CLAUDE_CONFIG_DIR` or `CODEX_HOME` at launch, so a plain `claude` or `codex` uses that directory. Empty fields, default paths (including a trailing slash), and relative paths do not override the inherited environment.

Relative executable names (e.g. `claude`) are resolved through your login shell (`$SHELL -l -i`), so binaries installed via Homebrew, nvm, asdf, mise, npm-global, etc. are reachable even when Obsidian is launched from the macOS dock. If you prefer to skip shell resolution, enter an absolute path instead.

### Terminal Appearance
- Color theme (Ghostty themes supported)
- Font size and font family
- Custom block glyphs toggle
- OSC 52 clipboard sync

### Hook Notifications
Monitor a JSONL file for agent hook events and display notifications.

1. Enable **Agent Hook Notifications** in plugin settings
2. Optionally enable **Play notification sound**
3. Set **Hook events file path** (or leave empty for default)
4. Append JSON objects from your CLI hook script:

```json
{"event":"stop","source":"claude","message":"Task finished"}
```

### Send Selection Options
- Wrap selection in code block
- Include note file path

## Public API

The plugin exposes a small, versioned API for reading and driving sessions from outside the plugin — for example from an agent running in a TAT tab, an external terminal, or another plugin. It lives on the plugin instance:

```js
app.plugins.plugins["terminal-agent-tabs"].api
```

> **Experimental in 1.3.0.** The members and fields below may still change in 1.4.0. The compatibility promise under [Stability](#stability) starts with 1.4.0.

| Member | Type | Description |
|--------|------|-------------|
| `version` | `number` | API version. Currently `1`. |
| `listSessions()` | `() => PublicSessionInfo[]` | Snapshot of every session. Returns fresh plain objects on each call (safe to `JSON.stringify`; mutating them has no effect on the plugin). |
| `createSession(options?)` | `(CreateSessionOptions) => Promise<PublicSessionInfo>` | Open a new session tab. See [Opening a session](#opening-a-session). |
| `sendInput(sessionId, text)` | `(string, string) => boolean` | Type into a session. See [Sending input](#sending-input). |
| `sendMessage(sessionId, text)` | `(string, string) => Promise<boolean>` | Type text, then press Enter as a separate keystroke. See [Sending input](#sending-input). |
| `getLastReply(sessionId)` | `(string) => Promise<PublicReply \| null>` | Latest completed [agent reply](#agent-replies), independent of screen size. |
| `readScreen(sessionId, options?)` | `(string, { lines?: number }) => string \| null` | Text on a session's screen. See [Reading the screen](#reading-the-screen). |
| `closeSession(sessionId)` | `(string) => boolean` | Close a session's tab. See [Closing a session](#closing-a-session). |

Agents and scripts usually find the [CLI commands](#cli-commands) easier than `obsidian eval`: they wrap these members, answer with one line of JSON, and keep agents from typing into tabs they did not open.

### Calling it from a terminal

With Obsidian's command line interface enabled (Settings → Advanced → Command line interface; Obsidian 1.12.4+):

```sh
obsidian eval code='JSON.stringify(app.plugins.plugins["terminal-agent-tabs"].api.listSessions())'
```

If `obsidian` is not on your `PATH`, use the absolute path `/Applications/Obsidian.app/Contents/MacOS/obsidian`.

Only call it while Obsidian is already running and fully started. If Obsidian is not running or is still starting up, the CLI binary can start a second Obsidian instance. That instance opens the same vault, and its tabs launch duplicate sessions.

Prefer launching Obsidian from the Dock or Finder. An app launched from a terminal (for example with `open -a Obsidian`) inherits that shell's environment. Before starting a tab, TAT removes the variables that identify the launching session or terminal: agent session markers such as `CLAUDE_CODE_SESSION_ID`, plus `HERDR_*`, `TMUX`, and `TERM_PROGRAM`. Every other variable still reaches every tab, for example a modified `PATH` or `CLAUDE_CONFIG_DIR`.

Example output (formatted):

```json
[
  {
    "sessionId": "97b0d7b8-2169-429b-8a75-b8a08bc14189",
    "cliId": "claude",
    "status": "running",
    "agentActivity": "blocked",
    "agentActivityChangedAt": "2026-10-12T08:01:12.345Z",
    "lastTurnEndedAt": "2026-10-12T07:58:40.120Z",
    "cwd": "/Users/me/vault",
    "title": "Refactor parser",
    "createdAt": "2026-10-12T07:55:00.000Z",
    "exitCode": null,
    "openedBy": null
  }
]
```

### `PublicSessionInfo` fields

| Field | Type | Description |
|-------|------|-------------|
| `sessionId` | `string` | Unique id of the tab's session. It stays the same across in-place restarts of the tab, but a new id is assigned when Obsidian restarts. Also available inside the session as `$TAT_SESSION_ID`. |
| `cliId` | `string` | CLI profile id (e.g. `claude`), or `__default_shell__` for a plain shell tab. |
| `status` | `"running" \| "exited" \| "error"` | Process liveness. `error` = the CLI failed to start. A session is removed from the list once its process exits, while its tab stays open until restarted or closed. So `exited` is normally not observed. |
| `agentActivity` | `"working" \| "blocked" \| "idle" \| "unknown"` | What the agent is doing. `blocked` = waiting for the user (e.g. a permission prompt). `unknown` = no signal available (e.g. plain shells). |
| `agentActivityChangedAt` | `string \| null` | ISO 8601 time of the last `agentActivity` change, or `null` if it has not changed since launch. |
| `lastTurnEndedAt` | `string \| null` | ISO 8601 time the agent last reported finishing a turn (Claude Code's Stop hook), or `null`. It is set even when `agentActivity` did not change, for example after a reply so quick that `working` was never observed. |
| `cwd` | `string` | Directory the session was launched in. This is not updated when a shell `cd`s elsewhere. |
| `title` | `string` | Tab title, without the activity marker. |
| `createdAt` | `string` | ISO 8601 time the session was spawned. |
| `exitCode` | `number \| null` | Exit code once the process has exited, otherwise `null`. Because exited sessions leave the list, this is normally `null`. |
| `openedBy` | `string \| null` | The `openedBy` name given to `createSession()` (the CLI commands pass `caller`). `null` for tabs the user opened and for API tabs opened without a name. Not kept across Obsidian restarts. |

### Opening a session

`createSession()` opens a new tab and focuses it, the same way the "New session tab" command does, unless `background` is `true`. It resolves with the new session's `PublicSessionInfo` once the session has been registered. `obsidian eval` waits for the promise:

```sh
obsidian eval code='app.plugins.plugins["terminal-agent-tabs"].api.createSession({cliId:"codex", cwd:"/Users/me/repo"}).then(JSON.stringify)'
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `cliId` | `string` | The default CLI in settings | CLI profile id, e.g. `claude`, `codex`, or `__default_shell__`. |
| `cwd` | `string` | Vault root | Absolute path of an existing directory. |
| `additionalArgs` | `string[]` | `[]` | Extra arguments appended to the CLI command line. |
| `startMode` | `"new" \| "resume"` | `"new"` | `"new"` always starts a fresh conversation. Codex too: it does not resume just because a `cwd` is given. `"resume"` continues an earlier conversation. |
| `resumeId` | `string` | — | Conversation to resume (`startMode: "resume"` only). Claude: required, the conversation's session id. Codex: optional, a Codex session id; omit it to resume the latest Codex session in `cwd`. |
| `background` | `boolean` | `false` | Open the tab behind the active one, so the user's view and keyboard focus stay where they are. |
| `openedBy` | `string` | — | Name of who is opening the tab, at most 128 characters. It is reported back as `openedBy` in `PublicSessionInfo`. |

A tab opened in the background keeps its initial size of 80 columns by 24 rows until it is shown. For terminals with scrollback, read long output with `readScreen(id, { lines })`. For Claude Code and Codex replies, use `await api.getLastReply(id)` or the `reply` command.

The promise rejects without opening a tab when an option is invalid. Examples: an unknown `cliId`, a relative or missing `cwd`, resuming a Claude conversation without `resumeId` or with an id that has no conversation in `cwd`, and `resumeId` with `startMode: "new"`. It also rejects if the session does not start within 10 seconds.

A CLI that can't be run, for example because its executable doesn't exist, does not make the promise reject. The promise resolves with `status: "running"`, the tab shows the error, and the session leaves `listSessions()` shortly after (within 1.5 seconds in testing). To confirm that the CLI really started, wait briefly and check that the session is still in `listSessions()`. `status: "error"` means that TAT could not start its own Python helper process, not that the CLI failed.

### Sending input

`sendInput(sessionId, text)` writes `text` to the session's terminal exactly as if it were typed, and returns `true`. Use `\r` for Enter and `\x1b` for Esc:

```sh
obsidian eval code='app.plugins.plugins["terminal-agent-tabs"].api.sendInput("<sessionId>", "npm test\r")'
```

It returns `false` and writes nothing if the session doesn't exist or is no longer running. As with typing in the tab, sending Enter or a lone Esc clears a `blocked` state.

To submit a prompt to a full-screen agent UI such as Claude Code, send the text and the `\r` in two separate calls. These UIs may treat a multi-character write as a paste. A `\r` inside a paste is not taken as Enter, so the text stays in the input box unsent. In testing with Claude Code, a short prompt with a trailing `\r` was submitted, but a longer one was not:

```js
api.sendInput(id, "Summarize the open TODOs");
api.sendInput(id, "\r");
```

`sendMessage(sessionId, text)` does this for you. It types `text`, waits 300 ms, presses Enter, and resolves `true`. It resolves `false` and writes nothing if the session doesn't exist or is no longer running. An empty `text` throws.

Before sending to other sessions, check `$TAT_SESSION_ID` (below) so an agent doesn't type into its own tab.

### Reading the screen

`readScreen(sessionId)` returns the plain text currently visible in the session's terminal, with trailing blank lines removed. `readScreen(sessionId, { lines: n })` returns the last `n` lines of the terminal buffer instead, scrollback included (`n` from 1 to 5000). It returns `null` if the session has no open tab.

Claude Code in full-screen mode and Codex keep no scrollback. Even `lines: 5000` cannot recover text that scrolled away. Use `getLastReply` or the CLI command `reply` for the final message.

### Agent replies

`await api.getLastReply(sessionId)` resolves to the latest known final message, even if another turn is underway. It resolves to `null` for a missing tab, an unsupported agent, disabled Stop logging, a missing transcript or no known reply.

```ts
interface PublicReply {
  text: string
  endedAt: string // ISO 8601
  source: 'claude-stop-hook' | 'codex-transcript'
  truncated?: true
}
```

TAT keeps Claude Code's last Stop message in memory for the life of the tab. Its completion time is when TAT observes the hook. For Codex, TAT reads the latest recorded completion from the last 8 MiB of the conversation transcript on demand, including for resumed conversations. Both sources return up to 1 MiB of UTF-8 text and include `truncated: true` only when the message exceeds that limit.

### Closing a session

`closeSession(sessionId)` closes the session's tab, which ends its process, and returns `true`. The active tab stays where it is. It returns `false` if the session has no open tab.

### Identifying the current session

Every session is started with the environment variable `TAT_SESSION_ID` set to its `sessionId`. A process running inside a tab (an agent, a script, a shell) can use it to find its own entry in `listSessions()`, for example to exclude its own tab before acting on others:

```sh
echo "$TAT_SESSION_ID"
```

The variable is always set by TAT itself, so a value inherited from an outer tab is overwritten.

### CLI commands

With Obsidian's command line interface enabled (see [Calling it from a terminal](#calling-it-from-a-terminal)), TAT adds commands named `terminal-agent-tabs:<action>`. They let an agent open tabs for other agents, hand them work, wait, read the result and close the tabs. On an Obsidian version without plugin CLI commands, TAT adds none and nothing else changes.

Put `vault=<name>` before the command. Placed after the command, it is ignored and the command goes to the active vault.

```sh
obsidian vault=MyVault terminal-agent-tabs:list
```

Every command prints one line of JSON: `{"ok":true,...}` on success, or `{"ok":false,"error":{"code":"...","message":"..."}}` on failure. The `obsidian` command exits with 0 even when a command fails, so check `ok` instead of the exit code.

| Command | Flags | Result |
|---------|-------|--------|
| `list` | — | `apiVersion` and `sessions` (an array of [`PublicSessionInfo`](#publicsessioninfo-fields)). |
| `new` | `caller=` (required), `profile=<cliId>`, `cwd=<absolute path>`, `foreground` | `session`: the new tab. It opens behind the active tab unless `foreground` is given, and its `openedBy` is `caller`. |
| `send` | `caller=`, `id=`, `text=` (all required), `noenter`, `force` | `sessionId` and `sentAt`. Types `text` and presses Enter, like `sendMessage()`. With `noenter`, it only types. In `text`, `\n` is a newline, `\t` a tab and `\\` a backslash. |
| `read` | `id=` (required), `lines=<n>` | `sessionId`, `agentActivity` and `text`, like `readScreen()`. Claude Code in full-screen mode and Codex keep no scrollback, so `lines` cannot recover earlier output. Use `reply` for the final message. |
| `reply` | `id=` (required), `since=<ISO time>` | `sessionId`, `agentActivity` and the [PublicReply fields](#agent-replies). |
| `wait` | `id=` (required), `since=<ISO time>`, `timeout=<ms>` | `sessionId`, `settled`, `agentActivity` and `waitedMs`. See below. |
| `close` | `caller=`, `id=` (both required), `force` | `sessionId` and `closed`. |

`caller` names who is calling. Inside a TAT tab, pass `$TAT_SESSION_ID`. Elsewhere, pick a stable name such as `planner`. `send` and `close` only act on tabs opened with the same `caller`. Pass `force` to act on another tab anyway, for example one the user opened. A tab can never send to or close itself, even with `force`. `send` also refuses a tab whose agent is `working`, unless `force` is given. The name is not verified: it prevents mistakes between cooperating agents, not impersonation. `read` and `reply` can read any tab without `caller`.

`wait` returns as soon as the tab's agent is not `working`. With `since`, it also requires a state change or a finished turn after that time. Pass the `sentAt` from `send` so that `wait` does not settle on the idle state from before the message. It blocks for at most `timeout` ms (default 60000, maximum 85000) and then returns `settled: false`; call it again to keep waiting. It fails with `activity_unknown` for tabs that don't report agent activity, such as plain shells.

After `wait` settles, call `reply` with the same `since`. Only replies that ended strictly after that time qualify. An older or equal reply gives `no_new_reply`. Codex sometimes reports idle before it writes the completion. With `since`, TAT retries an idle Codex tab for up to two seconds and returns `no_new_reply` if still waiting, even on the first turn. Retry briefly if that happens. Otherwise, `no_reply` means no finished reply is known yet. For `reply_unavailable` (unsupported agent or disabled Stop logging), use `read` to inspect the screen.

A full round trip from inside a tab:

```sh
obsidian vault=MyVault terminal-agent-tabs:new caller="$TAT_SESSION_ID" profile=claude cwd=/Users/me/repo
# {"ok":true,"session":{"sessionId":"<id>",...,"openedBy":"<your TAT_SESSION_ID>"}}
obsidian vault=MyVault terminal-agent-tabs:send caller="$TAT_SESSION_ID" id=<id> text="Run the tests and list the failures"
# {"ok":true,"sessionId":"<id>","sentAt":"2026-11-29T01:02:03.000Z"}
obsidian vault=MyVault terminal-agent-tabs:wait id=<id> since=2026-11-29T01:02:03.000Z
# {"ok":true,"sessionId":"<id>","settled":true,"agentActivity":"idle","waitedMs":41250}
obsidian vault=MyVault terminal-agent-tabs:reply id=<id> since=2026-11-29T01:02:03.000Z
# {"ok":true,"sessionId":"<id>","text":"All tests passed.","endedAt":"2026-11-29T01:02:44.250Z","source":"claude-stop-hook","agentActivity":"idle"}
```

A new agent tab takes a few seconds to start. Use `read` to check that its prompt is up before the first `send`.

Error codes: `missing_flag`, `bad_flag`, `not_found`, `self_target`, `not_opened_by_caller`, `busy`, `not_accepting_input`, `activity_unknown`, `reply_unavailable`, `no_reply`, `no_new_reply`, and `failed` for anything else.

### Security

Any code that runs inside Obsidian can use the API: other plugins, and any program running as your user that calls `obsidian eval` or the [CLI commands](#cli-commands). Such code could already reach the plugin's internals. The API makes it easy, though: it can open a terminal and type commands into it, and those commands run with your account's permissions. Only install plugins you trust, and only turn on Obsidian's command line interface if you use it. TAT doesn't open any network port for the API.

### Stability

In 1.3.0 the API is experimental: anything above may change in 1.4.0, without a change of `version`. Starting with 1.4.0, the API object and the `PublicSessionInfo` shape are a compatibility promise:

- Within a `version`, the documented members and fields will not be removed, renamed, or change type.
- New fields or members may be added without changing `version`. Ignore fields you don't recognize.
- Any breaking change increments `version`. Check it before relying on the shape.

Everything else on the plugin instance (`sessionManager`, view state passed to `setViewState`, internal fields) is implementation detail and may change in any release without notice.

## Development

```bash
npm install
npm run dev    # Watch mode
npm run build  # Production build
```

## License

MIT
