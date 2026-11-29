import type { ResumeStrategy, Session } from './types';
import { isSafeCliSessionId, isSafeResumeKey } from './PersistedSessionState';
import { isBlockedClearingInput } from './AgentActivity';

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
	/**
	 * Process liveness. A session is removed from the list once its process exits,
	 * so 'exited' is only seen on a snapshot taken at the moment of exit.
	 */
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
	/** Process exit code once exited, otherwise null (see `status`). */
	exitCode: number | null;
}

/** Options accepted by `createSession()`. Every field is optional. */
export interface CreateSessionOptions {
	/** CLI profile id (e.g. 'claude', 'codex', '__default_shell__'). Defaults to the configured default CLI. */
	cliId?: string;
	/** Absolute path of an existing directory to launch in. Defaults to the vault root. */
	cwd?: string;
	/** Extra arguments appended to the CLI command line. */
	additionalArgs?: string[];
	/** 'new' (default) always starts a fresh conversation; 'resume' continues an earlier one. */
	startMode?: 'new' | 'resume';
	/**
	 * Conversation to resume (only with startMode 'resume'). Required for Claude
	 * (its session id); optional for Codex (omit to resume the latest in cwd).
	 */
	resumeId?: string;
}

export interface TerminalAgentTabsApi {
	readonly version: number;
	/** Snapshot of all sessions. Each call returns fresh copies. */
	listSessions(): PublicSessionInfo[];
	/**
	 * Open a new session tab (focused, like the "New session tab" command) and
	 * resolve with its snapshot once the session is registered. Rejects on
	 * invalid options or if the session does not appear in time. A spawn
	 * failure resolves with status 'error'.
	 */
	createSession(options?: CreateSessionOptions): Promise<PublicSessionInfo>;
	/**
	 * Write raw text to a session's terminal input, as if typed ('\r' is Enter).
	 * Returns false (and writes nothing) when the session is unknown or no longer
	 * accepts input.
	 */
	sendInput(sessionId: string, text: string): boolean;
}

/** What the plugin knows about a CLI profile, as far as createSession validation needs. */
export interface CreateSessionProfileInfo {
	id: string;
	resumeStrategy: ResumeStrategy;
	/** Whether the profile can resume at all (Tier1 strategy or legacy resumeArgs). */
	supportsResume: boolean;
}

/** Environment the createSession validator checks options against (injected for testability). */
export interface CreateSessionContext {
	defaultCliId: string;
	defaultCwd: string;
	profiles: CreateSessionProfileInfo[];
	isAbsolutePath(p: string): boolean;
	directoryExists(p: string): boolean;
	claudeTranscriptExists(cwd: string, sessionId: string, cliId: string): boolean;
}

/** Validated createSession request, ready to hand to the tab-opening code. */
export interface ResolvedCreateSession {
	cliId: string;
	cwd: string;
	additionalArgs: string[];
	startMode: 'new' | 'resume';
	/** Claude (assign-id) conversation id to resume. */
	resumeKey?: string;
	/** Codex (continue-latest) session id to resume; absent = latest in cwd. */
	codexSessionId?: string;
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
	const value = obj[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'string' || !value.trim()) {
		throw new Error(`createSession: "${key}" must be a non-empty string`);
	}
	return value.trim();
}

/**
 * Validate raw createSession options (callers may pass anything via eval) and
 * resolve defaults. Throws an Error with a caller-facing message instead of
 * letting internals silently fall back (unknown cliId → first profile, missing
 * cwd → vault, resume without an id → new conversation).
 */
export function resolveCreateSessionOptions(raw: unknown, ctx: CreateSessionContext): ResolvedCreateSession {
	if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
		throw new Error('createSession: options must be an object');
	}
	const obj = (raw ?? {}) as Record<string, unknown>;

	const cliId = optionalString(obj, 'cliId') ?? ctx.defaultCliId;
	const profile = ctx.profiles.find((p) => p.id === cliId);
	if (!profile) {
		const known = ctx.profiles.map((p) => p.id).join(', ');
		throw new Error(`createSession: unknown cliId "${cliId}" (available: ${known})`);
	}

	const cwd = optionalString(obj, 'cwd') ?? ctx.defaultCwd;
	if (!ctx.isAbsolutePath(cwd)) {
		throw new Error(`createSession: cwd must be an absolute path: ${cwd}`);
	}
	if (!ctx.directoryExists(cwd)) {
		throw new Error(`createSession: cwd is not an existing directory: ${cwd}`);
	}

	const rawArgs = obj.additionalArgs;
	if (rawArgs !== undefined && rawArgs !== null
		&& (!Array.isArray(rawArgs) || !rawArgs.every((a) => typeof a === 'string'))) {
		throw new Error('createSession: additionalArgs must be an array of strings');
	}
	const additionalArgs: string[] = Array.isArray(rawArgs) ? [...rawArgs] : [];

	const rawMode = obj.startMode;
	if (rawMode !== undefined && rawMode !== null && rawMode !== 'new' && rawMode !== 'resume') {
		throw new Error('createSession: startMode must be "new" or "resume"');
	}
	const startMode = rawMode === 'resume' ? 'resume' : 'new';
	const resumeId = optionalString(obj, 'resumeId');

	const resolved: ResolvedCreateSession = { cliId, cwd, additionalArgs, startMode };
	if (startMode === 'new') {
		if (resumeId !== undefined) {
			throw new Error('createSession: resumeId is only valid with startMode "resume"');
		}
		return resolved;
	}

	if (profile.resumeStrategy === 'assign-id') {
		if (resumeId === undefined) {
			throw new Error(`createSession: resuming "${cliId}" requires resumeId (the conversation's session id)`);
		}
		if (!isSafeResumeKey(resumeId)) {
			throw new Error('createSession: resumeId contains unsupported characters');
		}
		if (!ctx.claudeTranscriptExists(cwd, resumeId, cliId)) {
			throw new Error(`createSession: no conversation ${resumeId} found for cwd ${cwd}`);
		}
		resolved.resumeKey = resumeId;
	} else if (profile.resumeStrategy === 'continue-latest') {
		if (resumeId !== undefined) {
			if (!isSafeCliSessionId(resumeId)) {
				throw new Error('createSession: resumeId contains unsupported characters');
			}
			resolved.codexSessionId = resumeId;
		}
	} else {
		if (!profile.supportsResume) {
			throw new Error(`createSession: "${cliId}" does not support resume`);
		}
		if (resumeId !== undefined) {
			throw new Error(`createSession: "${cliId}" cannot resume a specific conversation; omit resumeId`);
		}
	}
	return resolved;
}

/** Plugin-side hooks the public API is built on (injected so the API stays testable). */
export interface PublicApiDeps {
	getSessions(): Iterable<Session>;
	getCreateSessionContext(): CreateSessionContext;
	/** Open a tab for a validated request; resolves once its session is registered. */
	openSession(request: ResolvedCreateSession): Promise<Session>;
	getSession(sessionId: string): Session | undefined;
	writeToSession(sessionId: string, text: string): void;
	/** Record that the user answered/cancelled (clears 'blocked'), as typing in the tab does. */
	markUserInput(sessionId: string): void;
}

/** Whether a session can take input right now: running with a writable stdin. */
export function canAcceptInput(session: Session): boolean {
	return session.status === 'running' && !!session.process?.stdin?.writable;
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

export function createPublicApi(deps: PublicApiDeps): TerminalAgentTabsApi {
	return Object.freeze({
		version: PUBLIC_API_VERSION,
		listSessions: (): PublicSessionInfo[] => Array.from(deps.getSessions(), toPublicSessionInfo),
		createSession: async (options?: CreateSessionOptions): Promise<PublicSessionInfo> => {
			const request = resolveCreateSessionOptions(options, deps.getCreateSessionContext());
			return toPublicSessionInfo(await deps.openSession(request));
		},
		sendInput: (sessionId: string, text: string): boolean => {
			if (typeof sessionId !== 'string' || typeof text !== 'string') {
				throw new Error('sendInput: sessionId and text must be strings');
			}
			const session = deps.getSession(sessionId);
			if (!session || !canAcceptInput(session)) return false;
			// Mirror the tab's own keyboard path: Enter / lone Esc answers a blocked prompt.
			if (isBlockedClearingInput(text)) deps.markUserInput(sessionId);
			deps.writeToSession(sessionId, text);
			return true;
		}
	});
}
