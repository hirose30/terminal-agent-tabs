import type { StoredIds } from './agents/ids';
import type { ResolvedAgentKind } from './AgentProfile';
import type { ChildProcess } from 'child_process';
import type { Writable } from 'stream';
import type { WriteStream } from 'fs';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';

export type SessionStatus = 'running' | 'exited' | 'error';

/**
 * What the agent inside the terminal is doing, as reported via its OSC title
 * prefix and hook events. Orthogonal to SessionStatus (process liveness): a
 * session can be 'running' while the agent is idle. 'blocked' means the agent
 * is waiting for the user's answer (permission prompt etc., detected via
 * notification hooks or strict CLI-specific screen rules). 'unknown' means no
 * recognizable signal is currently available (e.g. plain shells), keeping
 * legacy behavior.
 */
export type AgentActivityState = 'working' | 'blocked' | 'idle' | 'unknown';

export type StartMode = 'new' | 'continue';

/**
 * How densely the session sidebar renders each session card.
 * - 'compact': single line (status dot + title + trailing status icon).
 * - 'normal': compact plus a one-line subtitle.
 * Full detail for either mode is always available through the card tooltip.
 */
export type SessionListDensity = 'compact' | 'normal';

/**
 * Tier1 logical-resume strategy for a CLI profile (Phase 2).
 * - 'assign-id': assign a deterministic --session-id on launch, resume it by id (Claude).
 * - 'continue-latest': resume by ID or use the cwd picker on restore and latest on API resume (Codex).
 * - 'none': no automatic resume (plain shells / unknown CLIs).
 * Optional + inferred from the executable when unset, so existing profiles keep working.
 */
export type ResumeStrategy = 'assign-id' | 'continue-latest' | 'none' | 'agy-conversation';

export type AgentKind = 'auto' | ResolvedAgentKind;

export interface CliProfile {
	id: string;
	displayName: string;
	executablePath: string;
	defaultArgs: string[];
	supportsResume: boolean;
	resumeArgs: string[];
	resumeStrategy?: ResumeStrategy;
	agentKind?: AgentKind;
	configDir?: string;
}

export interface TabLaunchConfig {
	cliId: string;
	additionalArgs: string[];
}

/**
 * Fixed launch parameters for a tab opened through the public API. Unlike a
 * restored tab, nothing is inferred: the session id, cwd and start mode are
 * exactly what the caller asked for (so e.g. Codex never resumes implicitly).
 */
export interface ExplicitTabLaunch extends StoredIds {
	sessionId: string;
	cwd: string;
	startMode: StartMode;
	/** Opened behind the active tab: don't take keyboard focus when the session starts. */
	background?: boolean;
}

/** Tab-open request handed from the plugin to the next session view (consumed in onOpen). */
export interface PendingTabLaunch {
	config: Partial<TabLaunchConfig>;
	explicit?: ExplicitTabLaunch;
}

export interface Session {
	sessionId: string;
	process: ChildProcess | null;
	winsizePipe: Writable | null;
	terminal: Terminal | null;
	fitAddon: FitAddon | null;
	fontSize: number;
	headerText: string;
	status: SessionStatus;
	agentKind: ResolvedAgentKind;
	capabilities?: import('./agents/hooks').Capabilities;
	settlement?: import('./TurnSettlement').TurnSettlement;
	startupScreen?: string;
	titleState?: AgentActivityState;
	/** Latest evidence that can supersede a delayed hook, including continuous Claude spinners. */
	observedAt?: number;
	lastInputAt?: number;
	lastSubmissionAt?: number;
	blockedByHookAt?: number;
	blockedByQuestionHook?: boolean;
	/** A rendered question owns blocked until an answer and a changed screen. */
	questionKeys?: readonly string[] | 'answered';
	actionNeededCount?: number;
	pendingPrompt?: number;
	answeredPermission?: boolean;
	/** A rendered approval can precede its Notification hook by several seconds. */
	screenPermission?: 'waiting' | 'confirmed' | 'answered';
	readiness?: import('./AgentReadiness').Readiness;
	agentActivity: AgentActivityState;
	agentActivityChangedAt: Date | null;
	/** Excludes local input and generated headers, which can also change activity. */
	agentSignalChangedAtMs?: number;
	/** When the agent last reported the end of a turn (Stop or rollout completion), even without a state change. */
	lastTurnEndedAt?: Date | null;
	conversation?: {
		id?: string;
		observedAt?: number;
		firstStep?: number;
		onCaptured: (id: string) => void;
		reply?: Promise<import('./PublicApi').PublicReply | null>;
	};
	lastReply?: import('./PublicApi').PublicReply;
	runtime?: import('./agents/definition').AgentRuntime;
	transcriptRoot?: string;
	transcriptPath?: string;
	exitCode: number | null;
	createdAt: Date;
	cliId: string;
	supportsResume: boolean;
	/** Working directory the session was spawned in (Phase 1: persisted for cwd restore). */
	launchCwd: string;
	agentSessionId?: string;
	/**
	 * Tier1 (Claude) per-tab resume key. Under the assign-id strategy it is
	 * passed as --session-id, so hook payloads report it back as session_id —
	 * which lets hook events be linked to this session deterministically.
	 */
	resumeKey?: string;
	tabLaunchConfig?: TabLaunchConfig;
	lastOutputLine?: string;
	debugLogPath?: string;
	debugStream?: WriteStream | null;
}

export interface ClaudeCodeTabsSettings {
	shiftEnterNewline: boolean;
	macLineNavigation: boolean;
	defaultFontSize: number;
	terminalFontFamily: string;
	terminalCustomGlyphs: boolean;
	/**
	 * xterm's WebGL renderer shares one GPU glyph atlas across every terminal with
	 * matching font/theme (xtermjs/xterm.js#6014). Clearing it from one tab (e.g. a
	 * font-size change) can leave sibling tabs showing garbled or stale glyphs until
	 * something forces their own full redraw — CJK-heavy sessions hit this often
	 * since their huge glyph set fills the shared atlas fast. Off falls back to the
	 * DOM renderer, which doesn't share an atlas this way.
	 */
	enableWebglRenderer: boolean;
	enableOsc52ClipboardSync: boolean;
	/** Inject OSC 7 cwd reporting into spawned zsh shells so restore tracks the live directory. */
	enableShellCwdTracking: boolean;
	installManagedHooks: boolean;
	enableHookNotifications: boolean;
	enableHookNotificationSound: boolean;
	hookEventsFilePath: string;
	hookEventsPollIntervalMs: number;
	/** Inject the Notification hook (permission/idle prompts) into launched Claude Code sessions. */
	hookLogNotificationEnabled: boolean;
	/** Inject the Stop hook (turn completion) into launched Claude Code sessions. */
	hookLogStopEnabled: boolean;
	/** Inject the PreToolUse hook. High-frequency; off by default to limit log growth. */
	hookLogPreToolUseEnabled: boolean;
	/** Rotate agent-events.jsonl once it reaches this size. */
	hookLogMaxSizeMb: number;
	/** Rotated generations to retain (agent-events.jsonl.1 .. .N) before the oldest is deleted. */
	hookLogMaxGenerations: number;
	wrapSelectionInCodeBlock: boolean;
	includeNotePathInSelectionSend: boolean;
	enableDebugLogging: boolean;
	defaultCliId: string;
	terminalThemeName: string;
	/** How densely the session sidebar renders each session card. */
	sessionListDensity: SessionListDensity;
	cliProfiles: CliProfile[];
}

export type NotificationType = 'action_needed' | 'needs_input' | 'task_complete' | 'agent_event';

export interface AgentNotification {
	id: string;
	sessionId: string;
	type: NotificationType;
	title: string;
	body: string;
	source: string;
	timestamp: Date;
}

export const DEFAULT_TERMINAL_FONT_FAMILY = 'Menlo, Monaco, "Courier New", monospace';

export const DEFAULT_SETTINGS: ClaudeCodeTabsSettings = {
	shiftEnterNewline: true,
	macLineNavigation: true,
	defaultFontSize: 14,
	terminalFontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
	terminalCustomGlyphs: true,
	enableWebglRenderer: true,
	enableOsc52ClipboardSync: true,
	enableShellCwdTracking: true,
	installManagedHooks: true,
	enableHookNotifications: false,
	enableHookNotificationSound: false,
	hookEventsFilePath: '',
	hookEventsPollIntervalMs: 1500,
	hookLogNotificationEnabled: true,
	hookLogStopEnabled: true,
	hookLogPreToolUseEnabled: false,
	hookLogMaxSizeMb: 5,
	hookLogMaxGenerations: 2,
	wrapSelectionInCodeBlock: false,
	includeNotePathInSelectionSend: false,
	enableDebugLogging: false,
	defaultCliId: 'claude',
	terminalThemeName: '',
	sessionListDensity: 'compact',
	cliProfiles: [
		{
			id: 'claude',
			displayName: 'Claude',
			executablePath: 'claude',
			defaultArgs: [],
			supportsResume: true,
			resumeArgs: ['--resume']
		}
	]
};
