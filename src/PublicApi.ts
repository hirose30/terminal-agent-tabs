import type { Session } from './types';

/**
 * Public, stability-promised entry point for reading TAT session state from
 * outside the plugin (e.g. `obsidian eval`, other plugins, agents running in a
 * tab). Exposed as `app.plugins.plugins["terminal-agent-tabs"].api`.
 *
 * Contract: the shape of `PublicSessionInfo` is stable within a version.
 * Fields may be added without a bump; removing/renaming a field or changing
 * its type bumps PUBLIC_API_VERSION. Everything else on the plugin instance
 * (sessionManager, view state shapes, ...) is internal and may change freely.
 */
export const PUBLIC_API_VERSION = 1;

/**
 * Environment variable set in every spawned session to that session's
 * `sessionId`, so a process running inside a tab can find itself in
 * `listSessions()`. Part of the public contract.
 */
export const SESSION_ID_ENV_VAR = 'TAT_SESSION_ID';

/**
 * JSON-serializable snapshot of one session. Declared with explicit primitive
 * types (not derived from Session) so internal refactors can't silently change
 * the public shape.
 */
export interface PublicSessionInfo {
	sessionId: string;
	/** CLI profile id, or '__default_shell__' for a plain shell tab. */
	cliId: string;
	/** Process liveness. */
	status: 'running' | 'exited' | 'error';
	/** What the agent is doing; 'unknown' when no signal is available (plain shells). */
	agentActivity: 'working' | 'blocked' | 'idle' | 'unknown';
	/** ISO 8601 time of the last agentActivity change, or null if it never changed. */
	agentActivityChangedAt: string | null;
	/** Directory the session was launched in (not the shell's live cwd). */
	cwd: string;
	/** Tab title, with the activity marker stripped. */
	title: string;
	/** ISO 8601 time the session was spawned. */
	createdAt: string;
	/** Process exit code once exited, otherwise null. */
	exitCode: number | null;
}

export interface TerminalAgentTabsApi {
	readonly version: number;
	/** Snapshot of all sessions. Each call returns fresh copies. */
	listSessions(): PublicSessionInfo[];
}

export function toPublicSessionInfo(session: Session): PublicSessionInfo {
	return {
		sessionId: session.sessionId,
		cliId: session.cliId,
		status: session.status,
		agentActivity: session.agentActivity,
		agentActivityChangedAt: session.agentActivityChangedAt ? session.agentActivityChangedAt.toISOString() : null,
		cwd: session.launchCwd,
		title: session.headerText,
		createdAt: session.createdAt.toISOString(),
		exitCode: session.exitCode
	};
}

export function createPublicApi(getSessions: () => Iterable<Session>): TerminalAgentTabsApi {
	return Object.freeze({
		version: PUBLIC_API_VERSION,
		listSessions: (): PublicSessionInfo[] => Array.from(getSessions(), toPublicSessionInfo)
	});
}
