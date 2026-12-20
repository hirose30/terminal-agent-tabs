# Terminal Agent Tabs - Development Guidelines

## Tech Stack
- TypeScript 5.x (ES2018 target)
- Obsidian API
- @xterm/xterm, @xterm/addon-fit, @xterm/addon-webgl, @xterm/addon-unicode11

## Commands
```bash
npm run build      # Production build
npm run dev        # Watch mode
npm test           # Run unit tests (vitest)
npm run test:watch # Watch mode for tests
```

## Project Structure
```
src/
├── main.ts              # Plugin entry, commands, lifecycle
├── ClaudeSessionView.ts # Terminal tab view (xterm.js)
├── SessionManager.ts    # Session lifecycle & PTY management
├── agents/              # Claude, Codex, Grok, agy and none definitions, rules and strategies
├── ActivitySignals.ts   # Source priority and activity transitions
├── TurnSettlement.ts    # Rendered screen timing for wait since=
├── AgentProfile.ts      # Agent kind, resume strategy, and conversation paths
├── SessionSidebarView.ts # Sidebar with sessions & notifications
├── NotificationStore.ts # In-memory notification state
├── HookEventMonitor.ts  # JSONL hook event polling & classification
├── OutputMonitor.ts     # Terminal output pattern detection
├── EmbeddedResources.ts # Extract bundled Python helpers to <plugin>/resources/
├── DockBadge.ts         # macOS dock badge
├── OscParser.ts         # OSC escape sequence parser
├── PublicApi.ts         # Versioned public API (plugin.api) — stable session snapshot shape
├── SpawnEnv.ts          # Strip inherited session/terminal identity env vars before spawning a tab
├── TerminalKeys.ts      # Terminal keyboard shortcuts and input sequences
├── TerminalTheme.ts     # Theme interface
├── BundledThemes.ts     # Built-in dark theme
├── GhosttyThemeLoader.ts # Ghostty theme loader
├── settings.ts          # Settings tab UI
├── SettingsMigration.ts # Legacy settings migration
├── types.ts             # Interfaces & defaults
├── utils.ts             # Utilities
└── resources.d.ts       # TypeScript module declaration for *.py imports
resources/
├── pty-helper.py        # Python PTY helper (bundled into main.js at build)
└── hook-relay.py        # Hook event relay (bundled into main.js at build)
```

## Distribution model

Obsidian community plugin installer only deploys `main.js` / `manifest.json` /
`styles.css`. The Python helpers are embedded in `main.js` (esbuild `.py` text
loader) and written to `<vault>/.obsidian/plugins/terminal-agent-tabs/resources/`
by `ensureEmbeddedResources()` on every plugin load. The release ships only
those three files; `scripts/release.sh` does not attach the `.py` files.

## Releasing

Public releases go to `hirose30/terminal-agent-tabs` (the `public` remote) via a
staged, audited flow: `release/<ver>` branch → `prepare-release.sh` → CHANGELOG →
`audit-release.sh` (gate) → PR → merge → `release.sh` (re-audits, then publishes).
See **`RELEASING.md`** for the full procedure. Never run `release.sh` without the
audit passing — it enforces this itself.

## Development Flow
- Never push directly to main. Always create a branch and merge via pull request.

## Unit Tests

Vitest covers pure logic modules that have no Obsidian API dependency:

| File | What's tested |
|------|--------------|
| `agents/rules.ts` | `AgentRules.test.ts` covers precedence, captured screens, question footers, hooks-off replay, prompt sampling and notification delay. |
| `agents/hooks.ts`, `agents/resume.ts` | `AgentLaunch.test.ts` covers launch flags, Codex picker restores and API resumes, environment isolation, hook routing, resume arguments and capture overrides. |
| `TurnSettlement.ts`, `ActivitySignals.ts` | `TurnSettlement.test.ts` covers immediate title and Stop transitions, interrupts, redraw caps, newer prompts and teardown. |
| `agents/AgyAgent.ts` | `AgyAgent.test.ts` covers hook installation and relay isolation, Stop reasons, approval and interruption screens, per-tab UUID persistence and 300-line `agy-transcript` replies. Public API and CLI tests cover required agy `resumeId`, readiness and submission. |
| `AgentProfile.ts` | `AgentProfile.test.ts`: automatic/explicit kind including Grok and agy executables, paths, IDs and wrappers, resume overrides, config directories and transcript paths |
| `SettingsMigration.ts` | `SettingsMigration.test.ts`: preserve valid resume/agent fields in array and object formats; discard invalid values |
| `agents/CodexSessionCapture.ts` | `CodexSessionCapture.test.ts`: process start and first-write windows, competing tabs, late first prompts, rollout baseline/claims, ID-less resumes across creation dates, late picker choices and completion delivery, date ranges, metadata size, configured sessions directory isolation |
| `OscParser.ts` | OSC sequence parsing, split-chunk buffering, reset, per-agent title activity |
| `TerminalKeys.ts` | `TerminalKeys.test.ts` covers shortcut bytes, settings, platform, modifiers, IME and event phases |
| `AgentReadiness.ts` | First idle title, output quiet period, redraw cap, startup spinners, blocked and Stop signals and unsupported kinds |
| `CliCommands.ts` | Startup waits, bounded screen quiet for `wait since=`, Stop grace period, delayed Stops and agent-driven waits, readiness guard and submission confirmation with fake clocks, `send` whitespace, key bytes, pacing, the `read` action notification count, validation and control checks, `profiles` response, `reply` time filtering, errors and retries |
| `AgentActivity.ts` | `AgentActivity.test.ts`: activity transitions; `CodexActivityReplay.test.ts`: sanitized recorded OSC titles through parsing and transitions |
| `OutputMonitor.ts` | ANSI stripping, last-line tracking, pattern detection (fake timers), suppression of duplicate agent alerts |
| `ManagedHooks.ts` | Grok and agy tests cover shared installation, preservation of unrelated hooks and tab-specific relay paths. ManagedHooks and SettingsMigration tests cover the default-on switch, disabled launches and existing files. |
| `HookEventMonitor.ts`, `agents/ClaudeHooks.ts` | `classifyHookEvent()` — event classification and relay timestamp parsing. AgentRules tests cover failed rotation, startup and cursor replay after truncation |
| `NotificationStore.ts` | Add/dismiss/clear, per-session counts, action notification callbacks, onChange subscriptions |
| `LastReply.ts`, `agents/CodexMessage.ts` | `LastReply.test.ts` covers Stop text, Codex completion parsing and UTF-8 truncation |
| `agents/CodexReply.ts` | `LastReply.test.ts` covers rollout lookup and bounded tail reads |
| `PublicApi.ts` | `listSessions()` public shape including `agentKind` and `agentReadyAt` (null for `none` and during startup screens, input footer for `agy`), copy semantics, `getLastReply()` returning a `PublicReply` copy (`text`, `endedAt`, `source`, optional `truncated`) or null, `createSession()` option validation (`resolveCreateSessionOptions`), `sendInput()` gating, version, `TAT_SESSION_ID`, `listProfiles()` fresh `PublicProfileInfo` copies (`id`, `name`, `agentKind`, `isDefault`, `supportsResume`) |
| `agents/GrokAgent.ts` | `GrokAgent.test.ts` covers titles, UUID and workspace checks, managed hook isolation, relay routing, permission requests, silent cancellations and failures, 300-line and clipped answers. Grok uses `assign-id`, supports readiness, submission and Stop waits, and adds `grok-stop-hook` to `PublicReply.source`. |
| `SpawnEnv.ts` | `sessionEnv()` sets fresh `TAT_SESSION_ID` and `TAT_VAULT` after `scrubInheritedEnv()` removes agent/herdr/terminal identity markers, keeps user config (`CLAUDE_CODE_ENABLE_TELEMETRY`, `CLAUDE_CONFIG_DIR`, …) |
| `StartupScreen.ts` | Rendered trust, consent, sign-in and announcement screens, wrapped text and false positives. CLI tests cover `confirmation_pending`, key access and readiness timeout `reason`. Public API tests cover the `startupScreen` guard before delayed Enter. |
| `agents/CodexCompletion.ts` | Appended replies, resume history, split writes, turn aborts, quick turns during title fallback, forward reads across large appends, repeated polls and rewinds |
| `SessionManager.ts` | `SessionSignals.test.ts` covers Grok and agy question dialogs through redraws and busy titles, Claude question alerts, Codex resume picker readiness, picker navigation, answers across resumed spinners, consecutive approvals, field edits below old approvals, brief composers after digit declines with and without Stop logging, startup, relay availability and delayed completion with mocked Obsidian and PTY dependencies. |

Tests live in `src/__tests__/`. Use manual UAT for views, plugin lifecycle and real terminal sessions.

## ESLint (Obsidian Community Plugin Validation)

The Obsidian PR bot (`ObsidianReviewBot`) runs `eslint-plugin-obsidianmd` against the source before human review. **Always run ESLint locally and fix all errors before pushing.**

```bash
npx eslint src/        # Check all source files
npx eslint src/ --fix  # Auto-fix where possible (few rules support this)
```

The local config (`eslint.config.mjs`) uses the same plugin version (`eslint-plugin-obsidianmd@0.1.9`) and has browser/Node globals configured to match the bot's environment.

### Key rules to watch

| Rule | What to do |
|------|-----------|
| `obsidianmd/no-forbidden-elements` | Never `document.createElement('style')` — put CSS in `styles.css` |
| `obsidianmd/no-static-styles-assignment` | Never `el.style.foo = ...` — use CSS classes or `el.setCssProps({...})` |
| `obsidianmd/ui/sentence-case` | All UI strings must be sentence case (`'New session'` not `'New Session'`). Unknown acronyms (OSC, PTY, JSONL) are lowercased — reword to avoid them |
| `obsidianmd/settings-tab/no-problematic-settings-headings` | Heading text must not contain the words "settings" or "options" |
| `@typescript-eslint/no-floating-promises` | Add `void` before fire-and-forget async calls (e.g. `void this.app.workspace.revealLeaf(leaf)`) |
| `@typescript-eslint/no-misused-promises` | `onunload()` in Plugin must be `onunload(): void`, not `async onunload()` |
| `@typescript-eslint/no-unnecessary-type-assertion` | Remove casts after `instanceof` checks |

## Agent conformance check

Run the black-box TAT checks **only against a test vault**, with a dedicated
test folder. They open real agent tabs and may create files under the root.

```sh
python3 scripts/agent-check.py --vault <test-vault> --profile <cliId> --root <test-folder>
```

The real end is the last screen change through the input box, confirmed by
three seconds of quiet with `line 300` visible. The check ignores up to two
non-empty footer rows below the input box and Claude’s right-aligned effort
badge immediately above the composer. If no prompt matches below `line 300` near the bottom,
it compares the entire screen. Visible cancel, interrupt, approval or trust prompts
and running stop hooks prevent end confirmation. A later meaningful change restarts
the quiet period. C3 still requires the first settled wait at or after the end.

If the timed prompt send hangs, the check retries once in a fresh tab. C1 and
K1 retain evidence from both attempts and fail if either fails. A second
timeout skips S1, S2 and C3 because observation started late. A cleanup failure
after all requested checks have results goes to stderr and sets exit status 1
while preserving those results.

Q1 asks for a Red/Blue question in a separate tab. It checks for blocked within
five seconds of the dialog, one action notification and a return to working or
idle within five seconds of answering. A printed question without a waiting
dialog is a SKIP. Run it alone with `--only Q1`.

The regular checks use `<test-folder>/work`. Use `--cwd` for an already trusted
test folder. Fresh-folder confirmations are left unanswered. Use `--only K1,C1`
to select checks, `--slow` for S5 or `--with-trial --callee <cliId>` for A1.
S3 (sidebar checkmark and sound) and R1 (two conversations after reload)
require manual verification.
