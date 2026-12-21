# Terminal Agent Tabs for Obsidian

An Obsidian plugin that lets you run multiple agent CLI sessions as tabs within Obsidian. CLIs include Claude Code, Codex, Gemini CLI, Grok and agy.

> **Platform support**: only macOS is actively tested and supported. The plugin relies on a POSIX PTY (`os.openpty` / `fcntl`) provided by the bundled `pty-helper.py`, so **Windows is not supported** and will not work. **Linux** may work in principle since the PTY APIs exist, but it has not been verified — use at your own risk and please report results.

## Features

- **Multiple Sessions**: Run multiple CLI sessions in parallel as Obsidian tabs
- **Configurable CLI Profiles**: Add profiles for any agent CLI, including Grok and agy
- **Session Sidebar**: Overview of all sessions with status, notifications, and quick navigation
- **Per-Tab Font Size**: Adjust font size independently for each tab (Ctrl/Cmd +/-)
- **Send Selection**: Send selected text from your notes to the active session
- **Agent status**: Tabs and the sidebar show whether Claude Code, Codex, Grok or agy is working, waiting for you or idle, and alert you when it finishes or needs you (see [Supported agents](#supported-agents))
- **Dynamic Titles**: Tab titles auto-update based on terminal output (OSC sequences)
- **Session Resume**: Resume previous sessions from termination screen or tab menu
- **Split Views**: Split session tabs horizontally or vertically
- **Hook Notifications**: Watch a JSONL event file and show notices for hook events (permissions, errors, task completion)
- **Notification Sound**: Optional audible alerts for hook events
- **Dock Badge**: macOS dock badge counts tabs blocked on input
- **Ghostty Themes**: Load terminal color themes from Ghostty config
- **OSC 52 Clipboard**: Sync terminal clipboard events to system clipboard

### Keyboard

Both keyboard settings are on by default. Changes under **Keyboard** apply to open tabs.

- **Shift+Enter** sends Option+Enter (Esc then Return), which inserts a new line in Claude Code. Turn off **Shift+Enter inserts a new line** to submit like Enter.
- **Cmd+Left / Cmd+Right** move to the start or end of the line on macOS. Turn off **macOS line navigation keys** to leave these shortcuts to Obsidian.
- **Option+Left / Option+Right** move one word at a time on macOS in programs that support these shortcuts. Turning off **macOS line navigation keys** restores xterm’s default Option+Arrow behavior.

## Supported agents

| | Claude Code | Codex | Grok | agy |
| --- | --- | --- | --- | --- |
| Working, waiting for you, idle | ✓ | ✓ | ✓ | ✓ |
| Alert when a turn finishes | ✓¹ | ✓ | ✓¹ | ✓¹ |
| Alert on approval prompts | ✓ | ✓ | ✓ | ✓ |
| Alert on multiple-choice questions | ✓¹ | –² | ✓ | ✓ |
| Full last answer through `reply` | ✓¹ | ✓ | ✓¹ | ✓¹ |
| Reopen the same conversation | ✓ | ✓ | ✓ | ✓¹ |

¹ Uses the agent's hooks, which TAT sets up by default. For Claude Code they follow **Record notification events** and **Record turn-complete events**; for Grok and agy, **Install managed hooks** (all under **Agent hook notifications** in the settings).
² The tab shows waiting for you, without an alert.

When Obsidian restores a Codex tab, TAT resumes the conversation the tab had. A tab without a saved conversation (tabs saved by earlier versions can lack one) opens Codex's session picker for its folder instead, and the tab shows as waiting for you. Pick the conversation, or press Esc to start a new one; TAT remembers it for the next restore.

Codex tabs show a task completion notification for each completed turn in the conversation file. A recorded interruption ends the turn silently. If the file is unavailable, TAT uses a working-to-idle title change and cannot tell whether the turn was interrupted.

### Known limitations

- An agy tab keeps its default name (such as "agy Session") until agy first stops for an approval or a question. agy writes its conversation name to the terminal title only then, and TAT takes the name from the title.
- A Codex multiple-choice question turns the tab to waiting for you but raises no alert. The CLI commands cannot answer it, because Codex needs Shift+Left to reach the answer. Answer it in the tab.
- In a tab narrower than about 80 columns, Grok's and agy's status line wraps, and a multiple-choice question may not turn the tab to waiting for you. Widen the tab if a question goes unnoticed.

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

- **Agent kind**: Auto detect (the default) shows the detected kind next to the dropdown. It recognizes executable names and profile IDs `claude`, `codex`, `grok` and `agy`, plus wrappers starting with those names followed by a hyphen, such as `claude-sg` and `codex-priv`. Choose the agent kind for other wrappers, or None for an unrelated command such as `claude-squad`. The kind controls conversation resume, hook integration, title activity and screen detection. An explicit `resumeStrategy` in saved settings still takes precedence for resume. Without one, profiles that resolve to None with Supports resume enabled show a reminder that resume args alone cannot target a specific conversation. If Auto detect finds None but the executable name contains `claude` or `codex`, TAT also shows a notice at launch once per profile per plugin load.
- **Configuration directory**: Shown for Claude and Codex. Leave blank for `~/.claude` or `~/.codex`, or enter the same configuration directory your wrapper uses (for example, `~/.claude-sg` or `~/.codex-private`). TAT cannot see directories set inside a wrapper. The field shows where TAT searches for conversations after expanding `~/` to your home directory, including `projects` for Claude or `sessions` for Codex. An absolute, non-default directory after expansion also sets `CLAUDE_CONFIG_DIR` or `CODEX_HOME` at launch, so a plain `claude` or `codex` uses that directory. Empty fields, default paths (including a trailing slash), and relative paths do not override the inherited environment.

**Install managed hooks** is on by default. On first launch, TAT writes `~/.grok/hooks/terminal-agent-tabs.json` for Grok (under `GROK_HOME` if set) or adds the `terminal-agent-tabs` entry to `~/.gemini/config/hooks.json` for agy. The hooks do nothing outside TAT tabs. Turn off **Agent hook notifications → Install managed hooks** to prevent writes and relay variables in new Grok and agy tabs. They still track activity, readiness and submissions through titles and screens. They skip completion alerts and Stop waits, return `reply_unavailable`, and capture no new conversation IDs. Saved agy IDs remain usable. Tabs without one start fresh on restore. Disabling or uninstalling TAT leaves the hooks in place. To remove them, delete the Grok file and only the named agy entry.

Relative executable names (e.g. `claude`) are resolved through your login shell (`$SHELL -l -i`), so binaries installed via Homebrew, nvm, asdf, mise, npm-global, etc. are reachable even when Obsidian is launched from the macOS dock. If you prefer to skip shell resolution, enter an absolute path instead.

### Antigravity CLI (agy)

The hook runs the bundled Python relay only when the tab supplies `TAT_SESSION_ID`, `TAT_AGY_RELAY` and `TAT_AGY_EVENTS`. Wrappers must preserve these variables. The log records event metadata including conversation ID, transcript path and termination reason. It omits prompt and reply text. The Claude hook recording switches do not control agy.

TAT detects the input footer and command approval menu on the rendered screen. The first prompt starts the conversation. With managed hooks enabled, TAT saves its ID for that tab and restores with `--conversation <id>`. A tab without an ID starts fresh. Each `PreInvocation` marks work in progress. A normal Stop (`NO_TOOL_CALL`) triggers **Task complete** and saves the final answer in memory. Other Stops and the interruption screen return to idle silently.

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

### Grok tabs

TAT starts Grok with `-s <uuid>` and restores the same conversation with `-r <uuid>`. Leave those arguments out of the profile. TAT looks in `~/.grok` or the absolute `GROK_HOME` inherited by Obsidian. It cannot see a different home set inside a wrapper.

With managed hooks enabled, Grok runs these hooks in trusted folders. They record startup, submission, permission requests and turn endings in the hook events file. Successful turns include the final reply, which may contain sensitive text. The notification and turn-complete recording switches apply at launch. Esc can leave an approval pending. Use `send key=ctrl-c` to cancel the turn.

### Send Selection Options
- Wrap selection in code block
- Include note file path

## Public API

The plugin exposes a small, versioned API for reading and driving sessions from outside the plugin — for example from an agent running in a TAT tab, an external terminal, or another plugin. It lives on the plugin instance:

```js
app.plugins.plugins["terminal-agent-tabs"].api
```

> Since 1.4.0, the members and fields below and the [CLI commands](#cli-commands) are covered by the compatibility promise under [Stability](#stability). In 1.3.0 the API was experimental.

| Member | Type | Description |
|--------|------|-------------|
| `version` | `number` | API version. Currently `1`. |
| `listSessions()` | `() => PublicSessionInfo[]` | Snapshot of every session. Returns fresh plain objects on each call (safe to `JSON.stringify`; mutating them has no effect on the plugin). |
| `listProfiles()` | `() => PublicProfileInfo[]` | Fresh copies of the profiles accepted by `createSession()`, including the plain shell. |
| `createSession(options?)` | `(CreateSessionOptions) => Promise<PublicSessionInfo>` | Open a new session tab. See [Opening a session](#opening-a-session). |
| `sendInput(sessionId, text)` | `(string, string) => boolean` | Type into a session. See [Sending input](#sending-input). |
| `sendMessage(sessionId, text)` | `(string, string) => Promise<boolean>` | Type text, then press Enter as a separate keystroke. See [Sending input](#sending-input). |
| `getLastReply(sessionId)` | `(string) => Promise<PublicReply \| null>` | Latest completed [agent reply](#agent-replies), independent of screen size. |
| `readScreen(sessionId, options?)` | `(string, { lines?: number }) => string \| null` | Text on a session's screen. See [Reading the screen](#reading-the-screen). |
| `closeSession(sessionId)` | `(string) => boolean` | Close a session's tab. See [Closing a session](#closing-a-session). |

Agents and scripts usually find the [CLI commands](#cli-commands) easier than `obsidian-cli eval`: they wrap these members, answer with one line of JSON, and keep agents from typing into tabs they did not open.

### PublicProfileInfo fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Pass as `cliId` or CLI `profile=`. The plain shell uses `__default_shell__`. |
| `name` | `string` | Display name, such as `Default Shell`. |
| `agentKind` | `'claude' \| 'codex' \| 'none' \| 'grok' \| 'agy'` | Resolved kind after automatic detection or an explicit choice. |
| `isDefault` | `boolean` | Whether `new` uses this profile when you omit `profile=`. |
| `supportsResume` | `boolean` | Whether the profile can resume a conversation. |

The snapshot excludes executable paths and arguments.

### Calling it from a terminal

With Obsidian's command line interface enabled (Settings → Advanced → Command line interface; Obsidian 1.12.4+), Obsidian adds its app folder to your `PATH`. Call it as `obsidian-cli`:

```sh
obsidian-cli eval code='JSON.stringify(app.plugins.plugins["terminal-agent-tabs"].api.listSessions())'
```

If `obsidian-cli` is not on your `PATH`, use the absolute path `/Applications/Obsidian.app/Contents/MacOS/obsidian-cli`.

Use `obsidian-cli`, not `obsidian`. On macOS, Obsidian's app folder holds two programs: the app itself (`Obsidian`) and the command line client (`obsidian-cli`). File names on macOS ignore case, so `obsidian` runs the app program, which hands the command to the running Obsidian through a second app process. When its output goes to a pipe or a command substitution (`| jq`, `$(…)`), that process often stays running after it has printed, so the caller waits forever and the process is left behind. On Obsidian 1.15.1, `obsidian vault=<name> commands | cat` did not finish in 10 of 10 runs; `obsidian-cli vault=<name> commands | cat` finished every time. Inside a sandbox the app program also exits without any message, while `obsidian-cli` says that it cannot reach Obsidian (see [Sandboxes](#sandboxes)).

Run `obsidian-cli` calls one at a time, because calls that overlap occasionally print their answer and then do not exit.

Only call it while Obsidian is already running and fully started. If Obsidian is not running or is still starting up, the CLI can start a second Obsidian instance. That instance opens the same vault, and its tabs launch duplicate sessions.

Prefer launching Obsidian from the Dock or Finder. An app launched from a terminal (for example with `open -a Obsidian`) inherits that shell's environment. Before starting a tab, TAT removes the variables that identify the launching session or terminal: agent session markers such as `CLAUDE_CODE_SESSION_ID`, plus `HERDR_*`, `TMUX`, and `TERM_PROGRAM`. Every other variable still reaches every tab, for example a modified `PATH` or `CLAUDE_CONFIG_DIR`.

Example output (formatted):

```json
[
  {
    "sessionId": "97b0d7b8-2169-429b-8a75-b8a08bc14189",
    "cliId": "claude",
    "status": "running",
    "agentKind": "claude",
    "agentReadyAt": "2026-10-12T07:55:03.000Z",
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
| `agentKind` | `"claude" \| "codex" \| "none" \| "grok" \| "agy"` | Agent kind resolved from the profile at launch. Custom profile IDs can also report a detected kind. With managed hooks off, new Grok and agy sessions keep their detected kind and use title and screen detection. |
| `agentReadyAt` | `string \| null` | ISO 8601 time the UI first appeared ready in this launch. Stays `null` during startup and for `none`. An idle title or the agy input footer followed by one second of quiet qualifies, with a five-second cap if the UI keeps redrawing while idle. A working spinner interrupts that interval. An in-turn blocked prompt or a Stop hook qualifies immediately. A recognized startup screen keeps this field null for every kind. |
| `agentActivity` | `"working" \| "blocked" \| "idle" \| "unknown"` | What the agent is doing. `blocked` = waiting for the user (e.g. a permission prompt). `unknown` = no signal available (e.g. plain shells). |
| `agentActivityChangedAt` | `string \| null` | ISO 8601 time of the last `agentActivity` change, or `null` if it has not changed since launch. |
| `lastTurnEndedAt` | `string \| null` | ISO 8601 time the agent last reported finishing a turn (Claude Code or agy Stop, agy interruption, Codex completion or interruption, or Grok Stop, StopCancelled or StopFailure), or `null`. It is set even when `agentActivity` did not change, for example after a reply so quick that `working` was never observed. |
| `cwd` | `string` | Directory the session was launched in. This is not updated when a shell `cd`s elsewhere. |
| `title` | `string` | Tab title, without the activity marker. |
| `createdAt` | `string` | ISO 8601 time the session was spawned. |
| `exitCode` | `number \| null` | Exit code once the process has exited, otherwise `null`. Because exited sessions leave the list, this is normally `null`. |
| `openedBy` | `string \| null` | The `openedBy` name given to `createSession()` (the CLI commands pass `caller`). `null` for tabs the user opened and for API tabs opened without a name. Not kept across Obsidian restarts. |
| `startupScreen` | optional `string` | Present while a recognized startup screen blocks input. Begins with `Announcement:` or `Confirmation:` and names the screen. |

### Opening a session

`createSession()` opens a new tab and focuses it, the same way the "New session tab" command does, unless `background` is `true`. It resolves with the new session's `PublicSessionInfo` once the session has been registered. `obsidian-cli eval` waits for the promise:

```sh
obsidian-cli eval code='app.plugins.plugins["terminal-agent-tabs"].api.createSession({cliId:"codex", cwd:"/Users/me/repo"}).then(JSON.stringify)'
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `cliId` | `string` | The default CLI in settings | CLI profile id, e.g. `claude`, `codex`, or `__default_shell__`. |
| `cwd` | `string` | Vault root | Absolute path of an existing directory. |
| `additionalArgs` | `string[]` | `[]` | Extra arguments appended to the CLI command line. |
| `startMode` | `"new" \| "resume"` | `"new"` | `"new"` always starts a fresh conversation. Codex too: it does not resume just because a `cwd` is given. `"resume"` continues an earlier conversation. |
| `resumeId` | `string` | — | Conversation to resume (`startMode: "resume"` only). Claude and Grok: required, the conversation's session id. Codex: optional, a Codex session id; omit it to resume the latest Codex session in `cwd`. For agy, supply the conversation UUID from `agy conversations list`. |
| `background` | `boolean` | `false` | Open the tab behind the active one, so the user's view and keyboard focus stay where they are. |
| `openedBy` | `string` | — | Name of who is opening the tab, at most 128 characters. It is reported back as `openedBy` in `PublicSessionInfo`. |

A tab opened in the background keeps its initial size of 80 columns by 24 rows until it is shown. For terminals with scrollback, read long output with `readScreen(id, { lines })`. For Claude Code, Codex, Grok and agy replies, use `await api.getLastReply(id)` or the `reply` command.

The promise rejects without opening a tab when an option is invalid. Examples: an unknown `cliId`, a relative or missing `cwd`, resuming a Claude conversation without `resumeId` or with an id that has no conversation in `cwd`, and `resumeId` with `startMode: "new"`. It also rejects if the session does not start within 10 seconds.

A CLI that can't be run, for example because its executable doesn't exist, does not make the promise reject. The promise resolves with `status: "running"`, the tab shows the error, and the session leaves `listSessions()` shortly after (within 1.5 seconds in testing). To confirm that the CLI really started, wait briefly and check that the session is still in `listSessions()`. `status: "error"` means that TAT could not start its own Python helper process, not that the CLI failed.

### Sending input

`sendInput(sessionId, text)` writes `text` to the session's terminal exactly as if it were typed, and returns `true`. Use `\r` for Enter and `\x1b` for Esc:

```sh
obsidian-cli eval code='app.plugins.plugins["terminal-agent-tabs"].api.sendInput("<sessionId>", "npm test\r")'
```

It returns `false` and writes nothing if the session doesn't exist or is no longer running. As with typing in the tab, Enter or a lone Esc clears an ordinary `blocked` state. Startup screens stay blocked until they disappear. Raw `sendInput` can answer them.

To submit a prompt to a full-screen agent UI such as Claude Code, send the text and the `\r` in two separate calls. These UIs may treat a multi-character write as a paste. A `\r` inside a paste is not taken as Enter, so the text stays in the input box unsent. In testing with Claude Code, a short prompt with a trailing `\r` was submitted, but a longer one was not:

```js
api.sendInput(id, "Summarize the open TODOs");
api.sendInput(id, "\r");
```

`sendMessage(sessionId, text)` does this for you. It types `text`, waits 300 ms, presses Enter, and resolves `true`. It resolves `false` and writes nothing if the session doesn't exist or is no longer running. An empty `text` throws. A recognized startup screen makes `sendMessage` return false. If it appears during the delay, TAT withholds Enter after typing the text.

For Claude Code, Codex, Grok and agy, poll `listSessions()` until `agentReadyAt` is set and `agentActivity` is no longer `working` before the first prompt. The direct API reports whether it wrote the input. The [CLI commands](#cli-commands) add startup waiting (`new ready` or `wait until=ready`), a `not_ready` guard and submission checks (`submitted` or `not_submitted`).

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
  source: 'claude-stop-hook' | 'codex-transcript' | 'grok-stop-hook' | 'agy-transcript'
  truncated?: true
}
```

TAT keeps the last successful Claude Code or Grok Stop message in memory for the life of the tab. For missing or clipped Grok text, the relay checks the last assistant row in the unified transcript supplied by the hook. If recovery fails, the hook text may still contain Grok’s clipping marker. Its completion time is when the relay received the hook. For older records TAT uses the time it read the hook. For Codex, TAT reads the latest recorded completion from the last 8 MiB of the conversation transcript on demand, including for resumed conversations. If the first prompt comes late, TAT checks again for the transcript when Codex starts working and when you request a reply. TAT checks process start and first-write times and leaves ambiguous matches unclaimed. For agy, TAT reads the final model response from the last 8 MiB of the local transcript under `~/.gemini/antigravity-cli/brain/<id>/` after a normal Stop. The timestamp is when the relay received Stop. A resumed tab needs a new completion before it has a reply. All sources return up to 1 MiB of UTF-8 text and include `truncated: true` only when the message exceeds that limit.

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

Every tab receives the vault name in `TAT_VAULT`. Inside a tab, use `vault="$TAT_VAULT"`. Put `vault=<name>` before the command. Placed after the command, it is ignored and the command goes to the active vault.

```sh
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:list
```

When a command reaches the plugin, `obsidian-cli` exits with 0 even on failure. Check `ok` in the single line of JSON that TAT returns. Success looks like `{"ok":true,...}` and failure looks like `{"ok":false,"error":{"code":"...","message":"..."}}`. Obsidian itself prints a plain-text (non-JSON) error for unknown commands. If `obsidian-cli` cannot reach Obsidian, see [Sandboxes](#sandboxes).

| Command | Flags | Result |
|---------|-------|--------|
| `list` | — | `apiVersion` and `sessions` (an array of [`PublicSessionInfo`](#publicsessioninfo-fields)). |
| `profiles` | — | `profiles`, an array of [PublicProfileInfo](#publicprofileinfo-fields) objects. Use an `id` as `profile=` for `new`. |
| `new` | `caller=` (required), `profile=<cliId>`, `cwd=<absolute path>`, `foreground`, `ready`, `timeout=<ms>` | `session` for the new tab, plus `ready` when requested. It opens behind the active tab unless `foreground` is given, and its `openedBy` is `caller`. |
| `send` | `caller=`, `id=` and exactly one of `text=` or `key=` required, optional `noenter`, `force` | `sessionId`, `sentAt` and `submitted`. With `key=`, also returns normalized `keys` and timestamps the first key. |
| `read` | `id=` (required), `lines=<n>` | `sessionId`, `agentActivity`, `text` and `actionNeededCount`. The count includes all `action_needed` notifications since this session started, including dismissed ones. Claude Code in full-screen mode and Codex keep no scrollback, so `lines` cannot recover earlier output. Use `reply` for the final message. |
| `reply` | `id=` (required), `since=<ISO time>` | `sessionId`, `agentActivity` and the [PublicReply fields](#agent-replies). |
| `wait` | `id=` (required), `until=settled` or `until=ready`, `since=<ISO time>`, `timeout=<ms>` | `sessionId`, `settled`, `agentActivity` and `waitedMs`. See below. |
| `close` | `caller=`, `id=` (both required), `force` | `sessionId` and `closed`. |

With `text=`, TAT preserves leading and trailing whitespace. A single space is valid. Empty text is rejected. Use `\n` for a newline, `\t` for a tab and `\\` for a backslash. TAT presses Enter after the text unless you pass `noenter`.

With `key=`, send up to 32 comma-separated names, case-insensitive. Valid names are `enter`, `esc` (alias `escape`), `tab`, `shift-tab`, `backspace`, `space`, `up`, `down`, `left`, `right`, `ctrl-c` and digits `0`–`9`. TAT validates the whole list, then sends each key separately about 80 ms apart. It adds no Enter and ignores `noenter`.

```sh
# Choose the next item in a picker and confirm.
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:send caller="$TAT_SESSION_ID" id="$child" key=down,enter
# Dismiss a dialog.
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:send caller="$TAT_SESSION_ID" id="$child" key=esc
```

`caller` names who is calling. Inside a TAT tab, pass `$TAT_SESSION_ID`. Elsewhere, pick a stable name such as `planner`. `send` and `close` only act on tabs opened with the same `caller`. Pass `force` to act on another tab anyway, for example one the user opened. A tab can never send to or close itself, even with `force`. `send` also refuses a tab whose agent is `working`, unless `force` is given. The name is not verified: it prevents mistakes between cooperating agents, not impersonation. `read` and `reply` can read any tab without `caller`.

Use `new ... ready` before the first send. It returns a refreshed session and `ready: true` once `agentReadyAt` is set and the agent is no longer `working`. It returns `ready: false` on timeout (default 30000 ms, maximum 85000) or immediately for unsupported kinds. To keep waiting or check an existing tab, use `wait id=<id> until=ready`. Check `settled` for the result. This mode accepts `unknown` during startup, ignores the `since` threshold and reports `ready_unknown` for unsupported kinds. The first ready timestamp persists through later turns, but both readiness waits hold while the agent is working. While a recognized startup screen is visible, the tab stays `blocked` and both waits keep waiting. On timeout, `new ready` returns `ready: false` and `wait until=ready` returns `settled: false`, each with a `reason` matching `session.startupScreen`.

On every profile, `send text=` returns `confirmation_pending` while a recognized startup screen is visible, even with `force` or `noenter`. The error message names the screen. Check with `read`. For an announcement such as Codex Recap, dismiss with `send key=esc`, then `wait until=ready`. Never answer confirmations (trust, consent or sign-in). Tell the person. Key input remains available.

For Claude Code, Codex, Grok and agy, `send` returns `not_ready` during startup unless you pass `force`. When TAT presses Enter after `text=`, it waits up to five seconds for an activity change or a turn end later than `sentAt`. A confirmed send returns `submitted: true`. For all key sends (including `key=enter`), `noenter` or other agent kinds, it skips confirmation and returns `submitted: null`. If you get `not_submitted`, use `read` to check the screen. If the text is still in the input box, press Enter with `send key=enter`. Resending the text could duplicate the prompt.

`wait` (default `until=settled`) returns as soon as the tab's agent is not `working`. With `since`, Claude Code and Grok tabs with Stop logging enabled wait for a Stop hook or a new `blocked` prompt after that time. If the agent goes idle after `since` and no Stop arrives within five seconds, the wait also settles and `reply since=` can return `no_new_reply`. Other tabs require an agent-driven state change or a finished turn after that time. Enter or Esc can clear a blocked prompt locally and update `agentActivityChangedAt` without satisfying the wait. Pass the `sentAt` from `send` so that `wait` does not settle on the idle state from before the message. It blocks for at most `timeout` ms (default 60000, maximum 85000) and then returns `settled: false`; call it again to keep waiting. It fails with `activity_unknown` for tabs that don't report agent activity, such as plain shells.

TAT publishes idle and any completion alert as soon as it receives the corresponding signal. Only `wait since=` waits for the visible screen to stop changing after a turn ends. The delay is capped per agent. Title updates alone do not extend it. A new blocked prompt still returns immediately. Replies keep their original completion timestamps.

If `wait` reports `blocked`, inspect the prompt with `read` and follow the startup rules above. Once idle, call `reply` with the same `since`. Only replies that ended strictly after that time qualify. An older or equal reply gives `no_new_reply`. An idle title can arrive before a Claude Code or Grok Stop hook or a Codex transcript update. With `since`, TAT retries an idle Claude Code, Codex, Grok or agy tab for up to two seconds and returns `no_new_reply` if still waiting, even on the first turn. Retry briefly if that happens. Otherwise, `no_reply` means no finished reply is known yet. For `reply_unavailable` (unsupported agent or disabled Stop logging), use `read` to inspect the screen.

The example below shows a full round trip from inside a tab. Check `ok` at each step, `ready` before sending and `settled` before reading the result.

```sh
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:profiles
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:new caller="$TAT_SESSION_ID" profile=claude cwd=/Users/me/repo ready
# {"ok":true,"session":{"sessionId":"<id>",...,"openedBy":"<your TAT_SESSION_ID>"},"ready":true}
child="<id>"  # Use the sessionId returned by new.
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:send caller="$TAT_SESSION_ID" id="$child" text="Run the tests and list the failures"
# {"ok":true,"sessionId":"<id>","sentAt":"2026-11-29T01:02:03.000Z","submitted":true}
sentAt="2026-11-29T01:02:03.000Z"  # Use the sentAt returned by send.
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:wait id="$child" since="$sentAt"
# {"ok":true,"sessionId":"<id>","settled":true,"agentActivity":"idle","waitedMs":41250}
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:reply id="$child" since="$sentAt"
# {"ok":true,"sessionId":"<id>","text":"All tests passed.","endedAt":"2026-11-29T01:02:44.250Z","source":"claude-stop-hook","agentActivity":"idle"}
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:close caller="$TAT_SESSION_ID" id="$child"
```

Error codes: `missing_flag`, `bad_flag`, `not_found`, `self_target`, `not_opened_by_caller`, `busy`, `ready_unknown`, `not_ready`, `not_submitted`, `not_accepting_input`, `activity_unknown`, `reply_unavailable`, `no_reply`, `no_new_reply`, `confirmation_pending`, and `failed` for anything else.

### Sandboxes

`obsidian-cli` talks to Obsidian through a socket in your home folder, `~/.obsidian-cli.sock`. An agent that runs its shell commands in a sandbox cannot reach it unless the sandbox allows that socket. `obsidian-cli` then prints `The CLI is unable to find Obsidian. Please make sure Obsidian is running and try again.` and no JSON.

- **Claude Code** (sandbox enabled): allow the socket in `settings.json`. Use the absolute path.

  ```json
  {
    "sandbox": {
      "network": {
        "allowUnixSockets": ["/Users/<you>/.obsidian-cli.sock"]
      }
    }
  }
  ```

- **Codex** (`workspace-write` sandbox): the socket is reachable when the sandbox allows network access. Either turn it on in `~/.codex/config.toml` (this also allows other network access):

  ```toml
  [sandbox_workspace_write]
  network_access = true
  ```

  or let Codex run `obsidian-cli` outside the sandbox when it asks for approval.

Without a sandbox, nothing needs to be allowed.

### Instructions for agents

Agents do not know about TAT unless you tell them. Paste this into the instructions file your agents read (`CLAUDE.md`, `AGENTS.md`, …):

````markdown
## Handing work to other agents (Terminal Agent Tabs)

You may be running in a Terminal Agent Tabs tab in Obsidian (then `$TAT_SESSION_ID` is set). You can open tabs for other agents, give them work and read their answers:

```sh
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:profiles        # profile ids you can open
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:new caller="$TAT_SESSION_ID" profile=<id> cwd=<absolute path> ready
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:send caller="$TAT_SESSION_ID" id=<sessionId> text="<task>"   # keep sentAt
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:wait id=<sessionId> since=<sentAt>    # repeat while "settled" is false
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:reply id=<sessionId> since=<sentAt>   # the full final answer
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:read id=<sessionId>                    # what its screen shows now
obsidian-cli vault="$TAT_VAULT" terminal-agent-tabs:close caller="$TAT_SESSION_ID" id=<sessionId>
```

- Every command prints one line of JSON. Check `"ok"`; the exit code is always 0.
- Use `obsidian-cli`, never `obsidian` (it can hang when piped).
- Run `obsidian-cli` calls one at a time, never several in parallel: overlapping calls occasionally print their JSON and never exit (stop such a process with `kill -9`). Treat the JSON line as the answer; `wait` can take up to 85 seconds.
- Check `ready` before sending. On `blocked` or `confirmation_pending`, use `read`. Dismiss announcements with `send key=esc`, then `wait until=ready`. Never answer confirmations (trust, consent, sign-in). Tell the person.
- Only send to and close tabs you opened.
````

### Security

Any code that runs inside Obsidian can use the API: other plugins, and any program running as your user that calls `obsidian-cli eval` or the [CLI commands](#cli-commands). Such code could already reach the plugin's internals. The API makes it easy, though: it can open a terminal and type commands into it, and those commands run with your account's permissions. Only install plugins you trust, and only turn on Obsidian's command line interface if you use it. TAT doesn't open any network port for the API.

### Stability

Starting with 1.4.0, the API object, its documented object shapes (`PublicSessionInfo`, `PublicProfileInfo`, `PublicReply`), and the CLI commands with their flags, answer fields and error codes are a compatibility promise. (In 1.3.0 the API was experimental.)

- Within a `version`, the documented members, fields, commands and flags will not be removed, renamed, or change type.
- New fields, members, commands, flags and error codes may be added without changing `version`. Ignore fields you don't recognize, and treat an unknown error code like `failed`.
- Enumerations such as `agentKind` may gain new values without changing `version`, which remains 1. Callers must treat an unfamiliar `agentKind` like `none`.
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
