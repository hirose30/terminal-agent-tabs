import { describe, it, expect } from 'vitest';
import { isInheritedIdentityVar, scrubInheritedEnv, sessionEnv } from '../SpawnEnv';

it('replaces inherited tab identity with the current session and vault after scrubbing', () => {
	const parent = { TAT_SESSION_ID: 'old', TAT_VAULT: 'outer', PATH: '/bin' };
	expect(sessionEnv(parent, 'new', 'Work Notes')).toEqual({
		env: { TAT_SESSION_ID: 'new', TAT_VAULT: 'Work Notes', PATH: '/bin' },
		removed: ['TAT_SESSION_ID', 'TAT_VAULT']
	});
});

// Variables found in a Claude Code shell running under herdr in Ghostty (2026-11-16, #44).
const AGENT_SHELL_ENV: NodeJS.ProcessEnv = {
	PATH: '/usr/bin:/bin',
	HOME: '/Users/me',
	LANG: 'ja_JP.UTF-8',
	SHELL: '/bin/zsh',
	COLORTERM: 'truecolor',
	CLAUDECODE: '1',
	CLAUDE_CODE_ENTRYPOINT: 'cli',
	CLAUDE_CODE_CHILD_SESSION: '1',
	CLAUDE_CODE_SESSION_ID: 'outer-session',
	CLAUDE_CODE_BRIDGE_SESSION_ID: 'bridge',
	CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/sock',
	CLAUDE_CODE_MESSAGING_TOKEN: 'secret-token',
	CLAUDE_CODE_SESSION_ATTENDED: '1',
	CLAUDE_CODE_EXECPATH: '/usr/local/bin/claude',
	CLAUDE_PID: '123',
	CLAUDE_PLUGIN_DATA: '/tmp/plugin',
	CODEX_COMPANION_SESSION_ID: 'companion',
	HERDR_ENV: '1',
	HERDR_PANE_ID: 'p1',
	HERDR_SOCKET_PATH: '/tmp/herdr.sock',
	HERDR_TAB_ID: 't1',
	HERDR_WORKSPACE_ID: 'w1',
	HERDR_BIN_PATH: '/usr/local/bin/herdr',
	GHOSTTY_BIN_DIR: '/Applications/Ghostty.app/Contents/MacOS',
	GHOSTTY_RESOURCES_DIR: '/Applications/Ghostty.app/Contents/Resources/ghostty',
	GHOSTTY_SHELL_FEATURES: 'cursor,title',
	GHOSTTY_SURFACE_ID: 's1',
	TERM_PROGRAM: 'ghostty',
	TERM_PROGRAM_VERSION: '1.2.0',
	// User configuration that must survive.
	CLAUDE_CODE_ENABLE_TELEMETRY: '1',
	CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
	CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '80',
	CLAUDE_EFFORT: 'high',
	CLAUDE_CONFIG_DIR: '/Users/me/.claude-private',
	ANTHROPIC_MODEL: 'claude-opus-5-5'
};

describe('scrubInheritedEnv', () => {
	it('removes the launching agent session, herdr pane and terminal markers', () => {
		const { env } = scrubInheritedEnv(AGENT_SHELL_ENV);
		for (const name of [
			'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
			'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PID',
			'CODEX_COMPANION_SESSION_ID', 'HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_SOCKET_PATH',
			'GHOSTTY_SURFACE_ID', 'GHOSTTY_RESOURCES_DIR', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION'
		]) {
			expect(env, name).not.toHaveProperty(name);
		}
	});

	it('keeps user configuration and basic environment', () => {
		const { env } = scrubInheritedEnv(AGENT_SHELL_ENV);
		expect(env).toEqual({
			PATH: '/usr/bin:/bin',
			HOME: '/Users/me',
			LANG: 'ja_JP.UTF-8',
			SHELL: '/bin/zsh',
			COLORTERM: 'truecolor',
			CLAUDE_CODE_ENABLE_TELEMETRY: '1',
			CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
			CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '80',
			CLAUDE_EFFORT: 'high',
			CLAUDE_CONFIG_DIR: '/Users/me/.claude-private',
			ANTHROPIC_MODEL: 'claude-opus-5-5'
		});
	});

	it('reports removed names sorted, without values', () => {
		const { removed } = scrubInheritedEnv({
			HERDR_PANE_ID: 'p', CLAUDE_CODE_MESSAGING_TOKEN: 'secret-token', CLAUDECODE: '1', HOME: '/h'
		});
		expect(removed).toEqual(['CLAUDECODE', 'CLAUDE_CODE_MESSAGING_TOKEN', 'HERDR_PANE_ID']);
		expect(removed.join(' ')).not.toContain('secret-token');
	});

	it('does not modify the input', () => {
		const input: NodeJS.ProcessEnv = { CLAUDECODE: '1', HOME: '/h' };
		scrubInheritedEnv(input);
		expect(input).toEqual({ CLAUDECODE: '1', HOME: '/h' });
	});

	it('returns an empty removal list for a Dock-launched environment', () => {
		const dock = { PATH: '/usr/bin', HOME: '/h', SHELL: '/bin/zsh', LANG: 'en_US.UTF-8' };
		const { env, removed } = scrubInheritedEnv(dock);
		expect(removed).toEqual([]);
		expect(env).toEqual(dock);
	});
});

describe('isInheritedIdentityVar', () => {
	it('matches multiplexer and other terminal markers', () => {
		for (const name of ['TMUX', 'TMUX_PANE', 'STY', 'ZELLIJ', 'ZELLIJ_SESSION_NAME',
			'ITERM_SESSION_ID', 'KITTY_WINDOW_ID', 'WEZTERM_PANE',
			'TERM_SESSION_ID', 'LC_TERMINAL']) {
			expect(isInheritedIdentityVar(name), name).toBe(true);
		}
	});

	it("matches an outer TAT tab's own markers", () => {
		expect(isInheritedIdentityVar('TAT_SESSION_ID')).toBe(true);
		expect(isInheritedIdentityVar('TAT_REAL_ZDOTDIR')).toBe(true);
	});

	it('keeps VS Code terminal variables, which GIT_ASKPASS depends on', () => {
		const { env, removed } = scrubInheritedEnv({
			GIT_ASKPASS: '/vscode/askpass.sh',
			VSCODE_GIT_ASKPASS_NODE: '/vscode/node',
			VSCODE_GIT_IPC_HANDLE: '/tmp/vscode-git.sock'
		});
		expect(removed).toEqual([]);
		expect(env).toHaveProperty('VSCODE_GIT_IPC_HANDLE');
	});

	it('does not match look-alike names', () => {
		for (const name of ['TERM', 'TMUXINATOR_CONFIG', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CONFIG_DIR',
			'HERDR', 'GHOSTTY', 'COLORTERM']) {
			expect(isInheritedIdentityVar(name), name).toBe(false);
		}
	});
});
