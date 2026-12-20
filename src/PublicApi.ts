import { readyAt } from './AgentReadiness';
import type { ResolvedAgentKind } from './AgentProfile';
import type { ResumeStrategy, Session } from './types';
import { isAgyId } from './AgyAgent';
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
export const VAULT_ENV_VAR = 'TAT_VAULT';

export interface PublicProfileInfo {
	id: string;
	name: string;
	agentKind: ResolvedAgentKind;
	isDefault: boolean;
	supportsResume: boolean;
}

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
	/** Resolved at launch, including custom profiles. */
	agentKind: ResolvedAgentKind;
	/** First observed readiness (ISO 8601), or null during startup and for other CLIs. */
	agentReadyAt: string | null;
	/** What the agent is doing; 'unknown' when no signal is available (plain shells). */
	agentActivity: 'working' | 'blocked' | 'idle' | 'unknown';
	/** ISO 8601 time of the last agentActivity change, or null if it never changed. */
	agentActivityChangedAt: string | null;
	/**
	 * ISO 8601 time the agent last reported finishing a turn (Claude Code or Grok Stop
	 * hook), or null. Set even when agentActivity did not change, e.g. a reply so
	 * quick that 'working' was never observed.
	 */
	lastTurnEndedAt: string | null;
	/** Directory the session was launched in (not the shell's live cwd). */
	cwd: string;
	/** Tab title, with the activity marker stripped. */
	title: string;
	/** ISO 8601 time the session was spawned. */
	createdAt: string;
	/** Process exit code once exited, otherwise null (see `status`). */
	exitCode: number | null;
	/**
	 * Who opened the tab through the API (`createSession({ openedBy })`), e.g. a
	 * calling tab's sessionId or an outside agent's name. null for tabs the user
	 * opened, and for API tabs opened without a name. Not kept across restarts.
	 */
	openedBy: string | null;
	// Present only while a recognized announcement or confirmation covers the input.
	startupScreen?: string;
}

/** Longest `openedBy` name accepted. */
export const MAX_OPENED_BY_LENGTH = 128;

export interface PublicReply {
	text: string;
	/** ISO 8601 completion time. */
	endedAt: string;
	source: 'claude-stop-hook' | 'codex-transcript' | 'grok-stop-hook' | 'agy-transcript';
	truncated?: true;
}

/** Options accepted by `readScreen()`. */
export interface ReadScreenOptions {
	/**
	 * Return the last N lines of the terminal buffer (scrollback included)
	 * instead of only the visible screen.
	 */
	lines?: number;
}

/** Largest `lines` value readScreen accepts. */
export const MAX_READ_LINES = 5000;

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
	 * Conversation to resume (only with startMode 'resume'). Required for Claude and Grok
	 * (its session id); optional for Codex (omit to resume the latest in cwd).
	 */
	resumeId?: string;
	/**
	 * Open the tab behind the active one instead of switching to it, so the
	 * user's current view and keyboard focus stay where they are. Default false.
	 */
	background?: boolean;
	/** Name of who is opening the tab, reported back as `openedBy` (max 128 chars). */
	openedBy?: string;
}

export interface TerminalAgentTabsApi {
	readonly version: number;
	/** Snapshot of all sessions. Each call returns fresh copies. */
	listSessions(): PublicSessionInfo[];
	listProfiles(): PublicProfileInfo[];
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
	/**
	 * Type `text` into the session and then press Enter as a separate keystroke,
	 * so agent TUIs that treat a fast multi-character write as a paste still
	 * submit it. Resolves false (and writes nothing) when the session is unknown
	 * or no longer accepts input. A startup screen stops the next write, even mid-paste.
	 */
	sendMessage(sessionId: string, text: string): Promise<boolean>;
	/**
	 * Plain text of the session's terminal: the visible screen, or the last
	 * `options.lines` lines including scrollback. null when the session has no
	 * open tab. A tab opened in the background keeps its initial size (80x24)
	 * until it is shown, so read long output with `lines`.
	 */
	readScreen(sessionId: string, options?: ReadScreenOptions): string | null;
	getLastReply(sessionId: string): Promise<PublicReply | null>;
	/**
	 * Close the session's tab (ending its process), keeping the active tab where
	 * it is. Returns false when the session has no open tab.
	 */
	closeSession(sessionId: string): boolean;
}

/** What the plugin knows about a CLI profile, as far as createSession validation needs. */
export interface CreateSessionProfileInfo {
	id: string;
	name: string;
	agentKind: PublicProfileInfo['agentKind'];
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
	agyConversationId?: string;
	background: boolean;
	openedBy: string | null;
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

	const rawBackground = obj.background;
	if (rawBackground !== undefined && rawBackground !== null && typeof rawBackground !== 'boolean') {
		throw new Error('createSession: background must be a boolean');
	}
	const background = rawBackground === true;

	const openedBy = optionalString(obj, 'openedBy') ?? null;
	if (openedBy !== null && openedBy.length > MAX_OPENED_BY_LENGTH) {
		throw new Error(`createSession: openedBy must be at most ${MAX_OPENED_BY_LENGTH} characters`);
	}

	const resolved: ResolvedCreateSession = { cliId, cwd, additionalArgs, startMode, background, openedBy };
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
	} else if (profile.resumeStrategy === 'agy-conversation') {
		if (!isAgyId(resumeId)) throw new Error('createSession: agy requires a conversation UUID as resumeId');
		resolved.agyConversationId = resumeId;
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
	/** Who opened the session through the API, if recorded. */
	getOpenedBy(sessionId: string): string | null;
	/** Terminal text of the session's open tab, or null when it has none. */
	readScreen(sessionId: string, lines: number | undefined): string | null;
	getLastReply(sessionId: string): Promise<PublicReply | null>;
	/** Close the session's tab; false when it has none. */
	closeSession(sessionId: string): boolean;
	/** Wait between typing a message and pressing Enter (injected for tests). */
	delay(ms: number): Promise<void>;
}

/** Pause between a message's text and its Enter, so TUIs finish ingesting the paste first. */
export const SUBMIT_DELAY_MS = 300;

/** Whether a session can take input right now: running with a writable stdin. */
export function canAcceptInput(session: Session): boolean {
	return session.status === 'running' && !!session.process?.stdin?.writable;
}

export function toPublicSessionInfo(session: Session, openedBy: string | null = null): PublicSessionInfo {
	return {
		sessionId: session.sessionId,
		cliId: session.cliId,
		status: session.status,
		agentKind: session.agentKind,
		...(session.startupScreen && { startupScreen: session.startupScreen }),
		agentReadyAt: session.startupScreen ? null : readyAt(session.agentKind, session.readiness, Date.now()),
		agentActivity: session.agentActivity,
		agentActivityChangedAt: session.agentActivityChangedAt ? session.agentActivityChangedAt.toISOString() : null,
		lastTurnEndedAt: session.lastTurnEndedAt ? session.lastTurnEndedAt.toISOString() : null,
		cwd: session.launchCwd,
		title: session.headerText,
		createdAt: session.createdAt.toISOString(),
		exitCode: session.exitCode,
		openedBy
	};
}

function requireString(method: string, name: string, value: unknown): asserts value is string {
	if (typeof value !== 'string') {
		throw new Error(`${method}: ${name} must be a string`);
	}
}

/** Validate readScreen's `lines` option; undefined means "visible screen only". */
export function resolveReadLines(options: unknown): number | undefined {
	if (options === undefined || options === null) return undefined;
	if (typeof options !== 'object' || Array.isArray(options)) {
		throw new Error('readScreen: options must be an object');
	}
	const lines = (options as Record<string, unknown>).lines;
	if (lines === undefined || lines === null) return undefined;
	if (typeof lines !== 'number' || !Number.isInteger(lines) || lines < 1 || lines > MAX_READ_LINES) {
		throw new Error(`readScreen: lines must be an integer from 1 to ${MAX_READ_LINES}`);
	}
	return lines;
}

export function createPublicApi(deps: PublicApiDeps): TerminalAgentTabsApi {
	const info = (session: Session): PublicSessionInfo =>
		toPublicSessionInfo(session, deps.getOpenedBy(session.sessionId));
	const writeInput = (sessionId: string, text: string): boolean => {
		const session = deps.getSession(sessionId);
		if (!session || !canAcceptInput(session)) return false;
		// Mirror the tab's own keyboard path: Enter / lone Esc answers a blocked prompt.
		if (isBlockedClearingInput(text)) deps.markUserInput(sessionId);
		deps.writeToSession(sessionId, text);
		return true;
	};
	return Object.freeze({
		version: PUBLIC_API_VERSION,
		listSessions: (): PublicSessionInfo[] => Array.from(deps.getSessions(), info),
		listProfiles: (): PublicProfileInfo[] => {
			const { profiles, defaultCliId } = deps.getCreateSessionContext();
			return profiles.map(({ id, name, agentKind, supportsResume }) => ({
				id, name, agentKind, isDefault: id === defaultCliId, supportsResume
			}));
		},
		createSession: async (options?: CreateSessionOptions): Promise<PublicSessionInfo> => {
			const request = resolveCreateSessionOptions(options, deps.getCreateSessionContext());
			return info(await deps.openSession(request));
		},
		sendInput: (sessionId: string, text: string): boolean => {
			if (typeof sessionId !== 'string' || typeof text !== 'string') {
				throw new Error('sendInput: sessionId and text must be strings');
			}
			return writeInput(sessionId, text);
		},
		sendMessage: async (sessionId: string, text: string): Promise<boolean> => {
			requireString('sendMessage', 'sessionId', sessionId);
			requireString('sendMessage', 'text', text);
			if (!text) throw new Error('sendMessage: text must not be empty');
			if (deps.getSession(sessionId)?.startupScreen || !writeInput(sessionId, text)) return false;
			await deps.delay(SUBMIT_DELAY_MS);
			return !deps.getSession(sessionId)?.startupScreen && writeInput(sessionId, '\r');
		},
		getLastReply: async (sessionId: string): Promise<PublicReply | null> => {
			requireString('getLastReply', 'sessionId', sessionId);
			const reply = await deps.getLastReply(sessionId);
			return reply ? { ...reply } : null;
		},
		readScreen: (sessionId: string, options?: ReadScreenOptions): string | null => {
			requireString('readScreen', 'sessionId', sessionId);
			return deps.readScreen(sessionId, resolveReadLines(options));
		},
		closeSession: (sessionId: string): boolean => {
			requireString('closeSession', 'sessionId', sessionId);
			return deps.closeSession(sessionId);
		}
	});
}
