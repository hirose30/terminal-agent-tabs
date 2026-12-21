# Changelog

All notable changes to Terminal Agent Tabs are documented here.

## 1.5.0 - 2026-12-21

Codex, Grok and Antigravity CLI (agy) tabs now work like Claude Code tabs.
Each tab shows whether its agent is working, waiting for you or idle,
alerts you when a turn finishes or the agent asks for approval, returns its
full last answer through `reply`, and reopens the same conversation when
Obsidian restores it. Agents can hand work to all four through the CLI
commands. See "Supported agents" in the README for what each agent gets.

### When you update

- On first launch TAT writes hooks for Grok and agy (see "Managed hooks for
  Grok and agy" below). Turn off "Install managed hooks" to prevent this.
- A Codex tab saved without a conversation ID opens Codex's session picker
  once. Pick the conversation, or press Esc to start a new one.

### Added

- **Grok and agy tabs.** TAT recognizes Grok and Antigravity CLI (`agy`).
  Their tabs show working, waiting for you and idle, alert when a turn
  finishes, return the last answer through `reply`, and reopen the same
  conversation when Obsidian restores the tab. An agy tab takes its
  conversation's name once agy shows it in the terminal title.
- **Managed hooks for Grok and agy.** On first launch TAT writes
  `~/.grok/hooks/terminal-agent-tabs.json` and adds a `terminal-agent-tabs`
  entry to `~/.gemini/config/hooks.json`. The hooks do nothing outside TAT
  tabs. Turn off "Install managed hooks" under Agent hook notifications to
  stop TAT from writing them; Grok and agy tabs then follow the screen only,
  and `reply` returns `reply_unavailable`.
- **Codex completion alerts.** Codex tabs alert once for each finished
  turn, read from the conversation file. A turn you interrupt ends without
  an alert.
- **Startup screens.** While an agent shows an announcement or a trust
  prompt at startup, `send` refuses the tab and `new ... ready` keeps
  waiting, for Claude Code, Codex, Grok and agy.
- **Question dialogs.** When Grok or agy asks you a multiple-choice
  question, the tab shows "waiting for you" and alerts once until you
  answer. Claude Code's questions now alert as well.
- **`actionNeededCount` in `read`.** The CLI `read` command reports how
  many "action needed" alerts the tab has raised.

### Changed

- Claude Code approval prompts turn the tab to "waiting for you" and alert
  as soon as they appear, also with Claude's hooks off. Before, the tab
  changed only when Claude's notification arrived several seconds later.
- A tab's state changes as soon as the agent reports the end of a turn.
  `wait since=` also waits until the screen stops changing, so a `read`
  right after it sees the whole answer.
- Only keys that answer a prompt clear a "waiting for you" state: Enter,
  Esc, Ctrl-C, typed or pasted text, or a number in a menu. Arrow keys and
  Tab no longer do.
- `agentKind` can be `grok` or `agy`. Within API version 1, enum values
  may be added; see "Stability" in the README.

### Fixed

- Claude Code tabs no longer stay in "waiting for you" after you decline a
  permission with a number key, or press Esc before TAT reads the
  notification.
- A permission notification that arrives after you have already answered
  no longer turns a working tab back to "waiting for you".
- After the shared hook log is trimmed or fails to rotate, old
  notifications are not shown again.
- Codex tabs saved without a conversation ID (tabs from earlier versions
  can lack one) no longer all reopen the newest conversation in their
  folder. They show Codex's session picker; the conversation you pick, or
  a new one, is remembered for the next restore.

### Known limitations

- An agy tab keeps its default name (such as "agy Session") until agy first
  stops for an approval or a question. agy writes its conversation name to
  the terminal title only then.
- A Codex multiple-choice question turns the tab to "waiting for you" but
  raises no alert, and the CLI commands cannot answer it (Codex needs
  Shift+Left). Answer it in the tab.
- In a tab narrower than about 80 columns, Grok's and agy's status line
  wraps, and a multiple-choice question may not turn the tab to "waiting for
  you".

## 1.4.0 - 2026-12-20

### Added

- **Agents can hand work to other agents.** With Obsidian's command line
  interface turned on, TAT adds commands that an agent (in a TAT tab or
  anywhere else) runs as `obsidian-cli terminal-agent-tabs:<action>`:
  `profiles`, `list`, `new`, `send`, `wait`, `reply`, `read` and `close`.
  An agent can open a tab for Claude Code or Codex, give it a task, wait
  for it to finish, get its full answer and close the tab. Each command
  prints one line of JSON. See "CLI commands" and "Instructions for
  agents" in the README.
- **Full replies.** `reply` returns the agent's last answer in full, even
  when it no longer fits on the screen: Claude Code's from its Stop hook,
  Codex's from its conversation file.
- **Ready and submitted checks.** `new ... ready` waits until the agent in
  the new tab can take input. `send` refuses a tab that is still starting,
  and reports `not_submitted` when Claude Code or Codex shows no sign of
  taking the prompt, instead of claiming success.
- **Keys.** `send key=down,enter` (and `esc`, `tab`, arrows, digits, ...)
  answers pickers and dialogs.
- **`TAT_VAULT`.** Every tab gets the vault's name, so agents inside a tab
  can pass `vault="$TAT_VAULT"`.
- **Public API additions.** `listProfiles()`, `getLastReply()`, and the
  session fields `agentKind` and `agentReadyAt`.

### Changed

- The public API is no longer experimental. From 1.4.0 on, documented
  members and fields stay compatible within an API `version` (see
  "Stability" in the README).
- The README now calls Obsidian's CLI as `obsidian-cli`. On macOS,
  `obsidian` starts the Obsidian app program, which often does not exit
  when its output goes to a pipe.

### Fixed

- Codex tabs whose first prompt came more than 15 seconds after launch
  were not linked to their conversation, so they could not be resumed.
  Codex now writes its conversation file only at the first prompt; TAT
  looks for it again when the tab starts working.

## 1.3.1 - 2026-12-19

### Added

- **Shift+Enter inserts a new line.** In a session tab, Shift+Enter now
  sends Option+Enter (Esc then Return), which Claude Code and Codex read as
  a new line, instead of submitting the prompt. Plain Enter still submits.
  Turn off "Shift+Enter inserts a new line" under Keyboard to get the old
  behaviour.
- **macOS line navigation keys.** Cmd+Left and Cmd+Right move to the start
  and end of the line, and Option+Left and Option+Right move one word at a
  time. Inside Obsidian, Option+Left and Option+Right used to send
  Ctrl+Arrow sequences instead. Turn off "macOS line navigation keys" under
  Keyboard to leave Cmd+Left and Cmd+Right to Obsidian.

Both settings are on by default and apply to open tabs. These keys are
left alone while a Japanese (or other IME) conversion is open.

## 1.3.0 - 2026-12-19

### Added

- **Codex activity.** Codex tabs now show working, idle and waiting for
  approval (red), read from Codex's terminal title. Previously a Codex tab
  turned yellow at its first turn and stayed yellow.
- **Agent kind and configuration directory per CLI profile.** Wrapper
  commands such as `claude-priv` or `codex-priv` can be marked as Claude or
  Codex, so they get conversation resume, Claude hooks and Codex detection.
  The configuration directory tells TAT where the agent stores
  conversations, and an absolute non-default directory is also passed to
  plain `claude` / `codex` at launch.
- **Option to turn off the WebGL renderer.** If text in several tabs
  becomes garbled (a known xterm.js issue with a shared glyph cache, common
  with Japanese and other CJK text), turn off "Use WebGL renderer" to fall
  back to the DOM renderer. Takes effect on open tabs.
- **Public API (experimental).** A small API at
  `app.plugins.plugins["terminal-agent-tabs"].api` lets other plugins and
  `obsidian eval` list sessions with their activity, open a tab and type
  into a session. Every tab also gets `TAT_SESSION_ID`, so a program can
  tell which tab it runs in. The API may still change in 1.4.0.

### Changed

- **Auto detect recognises wrappers.** Executables whose name starts with
  `claude-` or `codex-` are detected as Claude or Codex. The settings now
  show what Auto detect decided and where TAT looks for conversations, and
  remind you when a profile can only resume by passing resume args. A
  profile whose command looks like Claude or Codex but is not detected shows
  a notice once when it starts a tab.
- **Send selection** adds a newline after the closing code fence and then
  focuses the target session's tab.

### Fixed

- **Claude tabs show "working" again.** Recent Claude Code versions
  (2.1.353 tested) show `◐◑◒◓` while working, which TAT did not recognise,
  so Claude tabs never turned yellow.
- **Codex approval notifications.** "Needs input", the warning icon on the
  session card and the sound now appear while Codex waits for approval.
  They were suppressed because Codex keeps rewriting its title during the
  prompt.
- **Variables from the launching session no longer leak into tabs.** When
  Obsidian was started from a terminal, tabs inherited that session's
  identity variables (for example `CLAUDE_CODE_CHILD_SESSION`, `HERDR_*`,
  `TMUX`, `TERM_PROGRAM`). Claude Code then stopped saving the tab's
  conversations. TAT now removes them before starting a tab.

## 1.2.1 - 2026-08-15

### Fixed

- **Switching tabs now focuses the terminal.** Clicking a session tab's
  header (or cycling panes) used to leave keyboard focus wherever it was
  on the previously active tab, so you had to click into the terminal
  before typing. Tab switching now focuses the terminal the same way the
  Focus next/previous session commands and sidebar clicks already did.
- **Escape no longer blurs the terminal.** Pressing Escape inside a
  session used to move focus away to elsewhere in Obsidian. Focus now
  stays in the terminal, and the CLI underneath still receives Escape as
  before (its interrupt/cancel key).

## 1.2.0 - 2026-07-22

### Added

- **Agent activity at a glance.** Each session now shows what the agent is
  doing right now: a pulsing red dot when it is waiting for your response
  (a permission prompt or a question), a pulsing yellow dot while it is
  working, and green when idle. The dot appears in the sidebar and on the
  tab header, and the macOS dock badge now counts sessions waiting for
  your input instead of unread notifications.
- **Session list density.** A new "Session list density" setting switches
  the sidebar between a one-line compact view (default) and a normal view
  with a one-line subtitle. Full details for every session are always
  available in the hover tooltip (status, CLI, folder, age, last output,
  latest notification).

### Changed

- Session tab titles no longer include the agent's spinner/status glyph
  prefix — the state is shown by the activity dot instead.
- The sidebar subtitle now prefers the latest notification body over the
  CLI status-bar line, so it shows something meaningful while an agent is
  waiting.
- Numeric unread-count badges (tab header, dock) were replaced by the
  activity indicators above.

### Removed

- The Notifications section in the sidebar. Unread state still drives the
  per-session icons (needs-input triangle / complete check) and is cleared
  when you open the session.

## 1.1.1 - 2026-07-14

### Fixed

- **Obsidian community directory review compliance.** `minAppVersion` is now
  `1.7.2`, matching the newest Obsidian APIs the plugin actually uses
  (`Workspace.revealLeaf` as a promise, `ItemView.addAction`). The terminal
  container background is applied via `setCssStyles` instead of `setCssProps`
  with a literal property name, per the `no-static-styles-assignment` rule.

### Changed

- Bumped `eslint-plugin-obsidianmd` to `^0.4.1` so local lint matches the
  directory review bot.

## 1.1.0 - 2026-07-12

### Added

- **Session persistence.** Agent CLI sessions now survive an Obsidian reload
  or restart: reopening the vault restores each tab's working directory and
  resumes the underlying CLI session (Claude via `--resume`, Codex via
  `resume`) instead of starting fresh. Scrollback for recently closed tabs
  is kept for a couple of weeks so a restored tab isn't blank.

### Fixed

- **Agent event log no longer grows without bound.** The hook event log
  (`agent-events.jsonl`) used for notifications is now capped: it rotates
  once it reaches a configurable size (keeping a configurable number of
  backups), and pre-existing oversized logs are trimmed down automatically
  the next time the plugin loads. The high-frequency tool-use event type is
  now off by default (configurable, along with the other event types, under
  "Agent event log" in settings) since it was the main contributor to log
  growth.

## 1.0.2 — 2026-05-24

### Fixed

- **Helper scripts are now bundled and auto-extracted.** Previous releases
  shipped `pty-helper.py` and `hook-relay.py` as separate GitHub release
  assets. The Obsidian community directory installer only deploys
  `main.js` / `manifest.json` / `styles.css`, so users installing through
  the directory ended up missing these helpers and the plugin failed to
  start any session. They are now embedded in `main.js` at build time and
  written to `<plugin>/resources/` on plugin load (idempotent — the on-disk
  copy is refreshed only when the embedded content differs). Existing users
  on 1.0.0 / 1.0.1 are healed automatically the next time they update or
  reload the plugin.
- **CLI executables are resolved through the user's login shell.** When the
  profile's executable is a relative name like `claude`, the command is now
  launched via `$SHELL -l -i -c`, mirroring how VSCode / iTerm integrated
  terminals work. This means binaries installed via Homebrew, nvm, asdf,
  mise, npm-global, cmux, etc. are reachable even when Obsidian is launched
  from the macOS dock and inherits launchd's minimal `PATH`. Previously,
  sessions ended immediately ("Session ended normally") because the
  spawn could not locate the configured executable.

### Internal

- Added `src/EmbeddedResources.ts` (resource extraction).
- Added `src/resources.d.ts` (TypeScript module declaration for embedded
  `.py` imports).
- Added `.py` text loader to `esbuild.config.mjs`.
- `scripts/release.sh` no longer attaches `pty-helper.py` / `hook-relay.py`
  to the GitHub release.

## 1.0.1 — 2026-05-19

### Internal

- Resolved all ESLint required issues for community plugin submission.
- Moved xterm CSS from inline `createElement('style')` to `styles.css`.
- Added unit tests for `OscParser`, `OutputMonitor`, `HookEventMonitor`,
  `NotificationStore`.
- Removed deprecated `activeLeaf` usage in favor of `getMostRecentLeaf()`
  and `getActiveViewOfType()`.

### Known issue

- Sessions never started for users installing through the community
  directory — fixed in 1.0.2.

## 1.0.0 — 2026-03-27

Initial public release.
