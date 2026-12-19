/**
 * Strip environment variables that identify the session or terminal Obsidian itself was
 * launched from, before passing the environment to a tab's process (#44).
 *
 * When Obsidian is started from a terminal (`open -a Obsidian`, or the `obsidian` CLI
 * starting the app), it inherits that shell's environment, and every tab would inherit it in
 * turn. Markers such as CLAUDE_CODE_CHILD_SESSION make Claude Code in a tab believe it is a
 * child of the launching agent (it then stops saving transcripts); HERDR_* / TMUX make tools
 * believe they run inside the launching multiplexer pane; TERM_PROGRAM / GHOSTTY_* make CLIs
 * enable terminal features xterm.js doesn't have.
 *
 * Only identity markers are removed. Configuration a user may have set on purpose is kept,
 * e.g. CLAUDE_CODE_ENABLE_TELEMETRY, CLAUDE_CODE_USE_BEDROCK, CLAUDE_CONFIG_DIR,
 * ANTHROPIC_*, PATH, LANG, COLORTERM. The goal is the environment a Dock-launched Obsidian
 * would have, not an empty one.
 */

import { SESSION_ID_ENV_VAR, VAULT_ENV_VAR } from './PublicApi';

/** Exact variable names to remove. */
const INHERITED_IDENTITY_VARS: ReadonlySet<string> = new Set([
	// Claude Code: marks a process as running inside / spawned by a Claude Code session.
	'CLAUDECODE',
	'CLAUDE_CODE_ENTRYPOINT',
	'CLAUDE_CODE_CHILD_SESSION',
	'CLAUDE_CODE_SESSION_ID',
	'CLAUDE_CODE_BRIDGE_SESSION_ID',
	'CLAUDE_CODE_MESSAGING_SOCKET',
	'CLAUDE_CODE_MESSAGING_TOKEN',
	'CLAUDE_CODE_SESSION_ATTENDED',
	'CLAUDE_CODE_EXECPATH',
	'CLAUDE_CODE_SSE_PORT',
	'CLAUDE_PID',
	'CLAUDE_PLUGIN_DATA',
	// Codex companion session of the launching agent.
	'CODEX_COMPANION_SESSION_ID',
	// Terminal emulator identity.
	'TERM_PROGRAM',
	'TERM_PROGRAM_VERSION',
	'TERM_SESSION_ID',
	'LC_TERMINAL',
	'LC_TERMINAL_VERSION',
	// Terminal multiplexers.
	'TMUX',
	'TMUX_PANE',
	'STY',
	'ZELLIJ'
]);

/** Variable name prefixes to remove. */
const INHERITED_IDENTITY_PREFIXES: readonly string[] = [
	'HERDR_',
	'GHOSTTY_',
	'ITERM_',
	'KITTY_',
	'WEZTERM_',
	// Not VSCODE_*: a VS Code terminal also exports GIT_ASKPASS, whose helper reads
	// VSCODE_GIT_* — removing one without the other would break git credential prompts.
	'ZELLIJ_',
	// An outer TAT tab's own markers (TAT sets fresh values for its tabs).
	'TAT_'
];

/** Whether `name` identifies the session/terminal Obsidian was launched from. */
export function isInheritedIdentityVar(name: string): boolean {
	return INHERITED_IDENTITY_VARS.has(name)
		|| INHERITED_IDENTITY_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export interface ScrubbedEnv {
	env: NodeJS.ProcessEnv;
	/** Names of the removed variables, sorted. Never includes values (they may be secrets). */
	removed: string[];
}

/** Return a copy of `env` without inherited identity markers. The input is not modified. */
export function scrubInheritedEnv(env: NodeJS.ProcessEnv): ScrubbedEnv {
	const out: NodeJS.ProcessEnv = {};
	const removed: string[] = [];
	for (const [name, value] of Object.entries(env)) {
		if (isInheritedIdentityVar(name)) {
			removed.push(name);
		} else {
			out[name] = value;
		}
	}
	removed.sort();
	return { env: out, removed };
}

/** Install the tab's own identity only after removing all inherited TAT_* markers. */
export function sessionEnv(parent: NodeJS.ProcessEnv, sessionId: string, vault: string): ScrubbedEnv {
	const result = scrubInheritedEnv(parent);
	result.env[SESSION_ID_ENV_VAR] = sessionId;
	result.env[VAULT_ENV_VAR] = vault;
	return result;
}
