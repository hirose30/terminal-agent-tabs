import { Plugin, WorkspaceLeaf, Notice, FuzzySuggestModal, App, Editor, FileSystemAdapter } from 'obsidian';
import * as fs from 'fs';
import * as path from 'path';
import { ClaudeSessionView, VIEW_TYPE_CLAUDE_SESSION } from './ClaudeSessionView';
import {
	SessionManager,
	SPECIAL_CLI_ID_DEFAULT_SHELL
} from './SessionManager';
import { resolveAgentKind } from './AgentProfile';
import { NotificationStore } from './NotificationStore';
import { OutputMonitor } from './OutputMonitor';
import { HookEventMonitor, resolveHookSessionId } from './HookEventMonitor';
import { DockBadge } from './DockBadge';
import { ensureEmbeddedResources } from './EmbeddedResources';
import { SessionSidebarView, VIEW_TYPE_SESSION_SIDEBAR } from './SessionSidebarView';
import { ClaudeCodeTabsSettingTab } from './settings';
import {
	ClaudeCodeTabsSettings,
	DEFAULT_SETTINGS,
	DEFAULT_TERMINAL_FONT_FAMILY,
	type CliProfile,
	type PendingTabLaunch,
	type Session,
	type SessionListDensity,
	type TabLaunchConfig,
} from './types';
import { hookActivityEvent, preToolUseActivityEvent } from './AgentActivity';
import { migrateCliProfiles, migrateHookInstallation, type LegacySettingsShape } from './SettingsMigration';
import { trimLogFileIfOversized } from './HookLogMaintenance';
import {
	createPublicApi,
	type CreateSessionContext,
	type ResolvedCreateSession,
	type TerminalAgentTabsApi
} from './PublicApi';
import { registerCliCommands, type CliRegistrar } from './CliCommands';

/** How long api.createSession() waits for the new tab's session to register. */
const API_SESSION_START_TIMEOUT_MS = 10000;

/** Electron shell/beep API exposed via window.require('electron') in Obsidian desktop */
interface ElectronShellModule {
	shell?: { beep(): void };
}
interface ElectronRequireWindow extends Window {
	require?: (module: 'electron') => ElectronShellModule;
	AudioContext?: typeof AudioContext;
	webkitAudioContext?: typeof AudioContext;
}

function sanitizeTerminalFontFamily(value: unknown): string {
	if (typeof value !== 'string') return DEFAULT_TERMINAL_FONT_FAMILY;
	const trimmed = value.trim();
	if (!trimmed) return DEFAULT_TERMINAL_FONT_FAMILY;
	if (trimmed.includes('var(')) return DEFAULT_TERMINAL_FONT_FAMILY;
	return trimmed;
}

function sanitizeTerminalCustomGlyphs(value: unknown): boolean {
	if (typeof value === 'boolean') return value;
	return DEFAULT_SETTINGS.terminalCustomGlyphs;
}

export default class ClaudeCodeTabsPlugin extends Plugin {
	settings: ClaudeCodeTabsSettings;
	sessionManager: SessionManager;
	notificationStore: NotificationStore;
	outputMonitor: OutputMonitor;
	/** Public, versioned entry point for external callers (see README "Public API"). */
	api: TerminalAgentTabsApi;
	private hookEventMonitor: HookEventMonitor;
	private dockBadge: DockBadge;
	private pendingLaunch: PendingTabLaunch | null = null;
	// Serializes API-driven tab opens: the pending-launch slot is consumed by the next
	// view's onOpen, so back-to-back opens must not overwrite each other's slot.
	private tabOpenQueue: Promise<void> = Promise.resolve();
	// Who opened each API session (createSession's openedBy). In memory only.
	private sessionOpeners = new Map<string, string>();

	async onload() {
		await this.loadSettings();

		this.sessionManager = new SessionManager(this);
		this.api = createPublicApi({
			getSessions: () => this.sessionManager.getAllSessions(),
			getCreateSessionContext: () => this.getCreateSessionContext(),
			openSession: (request) => this.openApiSession(request),
			getSession: (sessionId) => this.sessionManager.getSession(sessionId),
			writeToSession: (sessionId, text) => this.sessionManager.writeToSession(sessionId, text),
			markUserInput: (sessionId) => this.sessionManager.updateSessionActivity(sessionId, 'user-input'),
			getOpenedBy: (sessionId) => this.sessionOpeners.get(sessionId) ?? null,
			getLastReply: (sessionId) => this.sessionManager.getLastReply(sessionId),
			readScreen: (sessionId, lines) => {
				const view = this.findSessionView(sessionId);
				return view ? view.readScreenText(lines) : null;
			},
			closeSession: (sessionId) => this.closeSessionTab(sessionId),
			delay: (ms) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))
		});
		// `obsidian terminal-agent-tabs:<action>` commands. registerCliHandler exists only on
		// Obsidian 1.12.2+ (minAppVersion is lower), so look it up instead of assuming it.
		const cliHost = this as unknown as { registerCliHandler?: CliRegistrar };
		registerCliCommands(
			typeof cliHost.registerCliHandler === 'function'
				? (command, description, flags, handler) => cliHost.registerCliHandler?.(command, description, flags, handler)
				: undefined,
			{
				api: this.api,
				agentSignalChangedAt: (id) => this.sessionManager.getSession(id)?.agentSignalChangedAtMs,
				replyMode: (id) => this.sessionManager.getReplyMode(id),
				now: () => Date.now(),
				sleep: (ms) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))
			}
		);
		ensureEmbeddedResources(this.sessionManager.getPluginDir());
		// Phase 4: drop scrollback files from tabs closed long ago (recent ones survive for restore).
		this.sessionManager.pruneScrollback(14 * 24 * 60 * 60 * 1000);
		this.notificationStore = new NotificationStore();
		this.outputMonitor = new OutputMonitor();
		this.dockBadge = new DockBadge();

		// Dock badge counts sessions currently blocked on the user — an
		// actionable number, unlike an unread-notification total. Activity
		// transitions fire sessionManager's notifyChange, so this stays live.
		this.sessionManager.onChange(() => {
			this.dockBadge.update(this.sessionManager.getBlockedSessionCount());
		});
		this.hookEventMonitor = new HookEventMonitor({
			pollIntervalMs: this.settings.hookEventsPollIntervalMs,
			debugLogging: this.settings.enableDebugLogging,
			maxSizeBytes: this.getHookLogMaxSizeBytes(),
			maxGenerations: this.settings.hookLogMaxGenerations,
			callback: (event) => this.handleHookEvent(event)
		});
		// Safety valve (D): a pre-existing oversized log (e.g. from before rotation shipped)
		// won't shrink on its own via rotation, since that only triggers on new growth.
		try {
			await trimLogFileIfOversized(this.getEffectiveHookEventsFilePath(), this.getHookLogMaxSizeBytes());
		} catch (error) {
			if (this.settings.enableDebugLogging) {
				console.debug('[TerminalAgentTabs] startup hook log trim failed:', error);
			}
		}

		// Auto-generate notifications from terminal output patterns
		this.outputMonitor.onEvent((sessionId, event) => {
			const session = this.sessionManager.getSession(sessionId);
			if (!session || session.startupScreen || session.managedHooksDisabled) return;
			if (event.kind === 'agy_screen') {
				const activity = session.agentActivity;
				if (event.screen === 'interrupted') this.sessionManager.updateSessionActivity(sessionId, 'hook-stop');
				else if (activity === 'blocked') this.sessionManager.updateSessionActivity(sessionId, 'hook-working');
				else if (event.screen === 'ready') this.sessionManager.updateSessionActivity(sessionId, 'screen-ready');
			} else if (event.kind === 'activity_update') {
				this.sessionManager.updateSessionActivity(sessionId, 'screen-unblocked');
			} else if (event.kind === 'action_needed') {
				if (event.agentActivity === 'blocked') {
					this.sessionManager.updateSessionActivity(sessionId, 'screen-blocked');
				}
				this.notificationStore.addNotification(
					sessionId, 'action_needed', 'Action Needed', event.message, 'terminal'
				);
				this.playHookNotificationSound('action');
			} else if (event.kind === 'task_complete') {
				this.notificationStore.addNotification(
					sessionId, 'task_complete', 'Task Complete', event.message, 'terminal'
				);
				this.playHookNotificationSound('complete');
			}
		});

		// Register custom view
		this.registerView(
			VIEW_TYPE_CLAUDE_SESSION,
			(leaf: WorkspaceLeaf) => new ClaudeSessionView(leaf, this)
		);

		// Register sidebar view
		this.registerView(
			VIEW_TYPE_SESSION_SIDEBAR,
			(leaf: WorkspaceLeaf) => new SessionSidebarView(leaf, this)
		);

		// Ribbon icon to toggle sidebar
		this.addRibbonIcon('terminal', 'Agent sessions', () => {
			void this.toggleSidebar();
		});

		// Command: New Session Tab
		this.addCommand({
			id: 'new-session-tab',
			name: 'New session tab',
			callback: () => { void this.openNewSession({ cliId: this.settings.defaultCliId }); }
		});

		// Command: New Session Tab (Choose Target)
		this.addCommand({
			id: 'new-session-tab-choose-target',
			name: 'New session tab (choose target)',
			callback: () => { void this.openNewSessionWithPicker(); }
		});

		// Command: Send Selection to Current Session
		this.addCommand({
			id: 'send-selection',
			name: 'Send selection to current session',
			editorCallback: (editor) => this.sendSelection(editor)
		});

		// Command: Increase Font Size (this tab)
		this.addCommand({
			id: 'increase-font-size',
			name: 'Increase font size (this tab)',
			checkCallback: (checking: boolean) => {
				const view = this.getActiveClaudeSessionView();
				if (view) {
					if (!checking) {
						view.increaseFontSize();
					}
					return true;
				}
				return false;
			}
		});

		// Command: Decrease Font Size (this tab)
		this.addCommand({
			id: 'decrease-font-size',
			name: 'Decrease font size (this tab)',
			checkCallback: (checking: boolean) => {
				const view = this.getActiveClaudeSessionView();
				if (view) {
					if (!checking) {
						view.decreaseFontSize();
					}
					return true;
				}
				return false;
			}
		});

		// Command: Reset Font Size (this tab)
		this.addCommand({
			id: 'reset-font-size',
			name: 'Reset font size (this tab)',
			checkCallback: (checking: boolean) => {
				const view = this.getActiveClaudeSessionView();
				if (view) {
					if (!checking) {
						view.resetFontSize();
					}
					return true;
				}
				return false;
			}
		});

		// Command: Toggle Session Sidebar
		this.addCommand({
			id: 'toggle-session-sidebar',
			name: 'Toggle session sidebar',
			callback: () => { void this.toggleSidebar(); }
		});

		// Command: Focus Active Session
		this.addCommand({
			id: 'focus-active-session',
			name: 'Focus active session',
			callback: () => this.focusActiveSession()
		});

		// Command: Focus Next Session
		this.addCommand({
			id: 'focus-next-session',
			name: 'Focus next session',
			callback: () => this.focusSessionByOffset(1)
		});

		// Command: Focus Previous Session
		this.addCommand({
			id: 'focus-previous-session',
			name: 'Focus previous session',
			callback: () => this.focusSessionByOffset(-1)
		});

		// Command: Split Session Horizontal
		this.addCommand({
			id: 'split-session-horizontal',
			name: 'Split session (horizontal)',
			callback: () => { void this.splitSession('horizontal'); }
		});

		// Command: Split Session Vertical
		this.addCommand({
			id: 'split-session-vertical',
			name: 'Split session (vertical)',
			callback: () => { void this.splitSession('vertical'); }
		});

		// Track active session for Send Selection + mark notifications as read.
		// Also focus the terminal itself: switching to a session tab (by clicking
		// its header, cycling panes, etc.) should let the user type immediately
		// rather than leaving focus wherever it was on the previously active leaf.
		this.registerEvent(
			this.app.workspace.on('active-leaf-change', (leaf) => {
				if (leaf?.view instanceof ClaudeSessionView) {
					const view = leaf.view;
					this.sessionManager.setActiveSession(view.sessionId);
					this.notificationStore.dismissAllForSession(view.sessionId);
					view.focusTerminal();
				}
			})
		);

		// Add settings tab
		this.addSettingTab(new ClaudeCodeTabsSettingTab(this.app, this));
		this.restartHookEventMonitor();

		// Window unload handler for emergency cleanup
		this.registerEvent(
			this.app.workspace.on('quit', () => {
				void this.sessionManager.terminateAllSessions();
			})
		);
	}

	onunload(): void {
		this.hookEventMonitor.stop();
		this.dockBadge.clear();
		this.outputMonitor.destroy();
		void this.sessionManager.terminateAllSessions();
	}

	async loadSettings() {
		const loaded = ((await this.loadData()) || {}) as LegacySettingsShape;
		const cliProfiles = migrateCliProfiles(loaded);
		const legacyDefault = loaded.defaultCliId;
		const isSpecialDefault = legacyDefault === SPECIAL_CLI_ID_DEFAULT_SHELL;
		const resolvedDefaultCliId = cliProfiles.some((profile) => profile.id === legacyDefault) || isSpecialDefault
			? (legacyDefault as string)
			: (cliProfiles.find((profile) => profile.id === 'claude')?.id || cliProfiles[0].id);

		// 'detailed' was removed; migrate persisted values to 'normal'. Anything
		// else unrecognized falls back to the default.
		let sessionListDensity: SessionListDensity = DEFAULT_SETTINGS.sessionListDensity;
		if (loaded.sessionListDensity === 'compact' || loaded.sessionListDensity === 'normal') {
			sessionListDensity = loaded.sessionListDensity;
		} else if (loaded.sessionListDensity === 'detailed') {
			sessionListDensity = 'normal';
		}

		this.settings = {
			shiftEnterNewline: loaded.shiftEnterNewline ?? DEFAULT_SETTINGS.shiftEnterNewline,
			macLineNavigation: loaded.macLineNavigation ?? DEFAULT_SETTINGS.macLineNavigation,
			defaultFontSize: loaded.defaultFontSize ?? DEFAULT_SETTINGS.defaultFontSize,
			terminalFontFamily: sanitizeTerminalFontFamily(loaded.terminalFontFamily),
			terminalCustomGlyphs: sanitizeTerminalCustomGlyphs(loaded.terminalCustomGlyphs),
			enableWebglRenderer:
				typeof loaded.enableWebglRenderer === 'boolean'
					? loaded.enableWebglRenderer
					: DEFAULT_SETTINGS.enableWebglRenderer,
			enableOsc52ClipboardSync:
				loaded.enableOsc52ClipboardSync ?? DEFAULT_SETTINGS.enableOsc52ClipboardSync,
			enableShellCwdTracking:
				loaded.enableShellCwdTracking ?? DEFAULT_SETTINGS.enableShellCwdTracking,
			installManagedHooks: migrateHookInstallation(loaded),
			enableHookNotifications:
				loaded.enableHookNotifications ?? DEFAULT_SETTINGS.enableHookNotifications,
			enableHookNotificationSound:
				loaded.enableHookNotificationSound ?? DEFAULT_SETTINGS.enableHookNotificationSound,
			hookEventsFilePath:
				typeof loaded.hookEventsFilePath === 'string'
					? loaded.hookEventsFilePath
					: DEFAULT_SETTINGS.hookEventsFilePath,
			hookEventsPollIntervalMs:
				typeof loaded.hookEventsPollIntervalMs === 'number' && Number.isFinite(loaded.hookEventsPollIntervalMs)
					? Math.max(250, Math.min(10000, Math.floor(loaded.hookEventsPollIntervalMs)))
					: DEFAULT_SETTINGS.hookEventsPollIntervalMs,
			hookLogNotificationEnabled:
				loaded.hookLogNotificationEnabled ?? DEFAULT_SETTINGS.hookLogNotificationEnabled,
			hookLogStopEnabled:
				loaded.hookLogStopEnabled ?? DEFAULT_SETTINGS.hookLogStopEnabled,
			hookLogPreToolUseEnabled:
				loaded.hookLogPreToolUseEnabled ?? DEFAULT_SETTINGS.hookLogPreToolUseEnabled,
			hookLogMaxSizeMb:
				typeof loaded.hookLogMaxSizeMb === 'number' && Number.isFinite(loaded.hookLogMaxSizeMb) && loaded.hookLogMaxSizeMb > 0
					? loaded.hookLogMaxSizeMb
					: DEFAULT_SETTINGS.hookLogMaxSizeMb,
			hookLogMaxGenerations:
				typeof loaded.hookLogMaxGenerations === 'number' && Number.isFinite(loaded.hookLogMaxGenerations) && loaded.hookLogMaxGenerations >= 1
					? Math.floor(loaded.hookLogMaxGenerations)
					: DEFAULT_SETTINGS.hookLogMaxGenerations,
			wrapSelectionInCodeBlock:
				loaded.wrapSelectionInCodeBlock ?? DEFAULT_SETTINGS.wrapSelectionInCodeBlock,
			includeNotePathInSelectionSend:
				loaded.includeNotePathInSelectionSend ?? DEFAULT_SETTINGS.includeNotePathInSelectionSend,
			enableDebugLogging: loaded.enableDebugLogging ?? DEFAULT_SETTINGS.enableDebugLogging,
			defaultCliId: resolvedDefaultCliId,
			terminalThemeName:
				typeof loaded.terminalThemeName === 'string'
					? loaded.terminalThemeName
					: DEFAULT_SETTINGS.terminalThemeName,
			sessionListDensity,
			cliProfiles
		};
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	getDefaultHookEventsFilePath(): string {
		const adapter = this.app.vault.adapter;
		const vaultPath = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : '';
		const configDir = this.app.vault.configDir;
		return path.join(vaultPath, configDir, 'plugins', this.manifest.id, 'agent-events.jsonl');
	}

	getEffectiveHookEventsFilePath(): string {
		const configured = this.settings.hookEventsFilePath?.trim();
		return configured || this.getDefaultHookEventsFilePath();
	}

	getHookLogMaxSizeBytes(): number {
		return Math.max(1, Math.floor(this.settings.hookLogMaxSizeMb * 1024 * 1024));
	}

	restartHookEventMonitor(): void {
		this.hookEventMonitor.updateConfig({
			pollIntervalMs: this.settings.hookEventsPollIntervalMs,
			debugLogging: this.settings.enableDebugLogging,
			maxSizeBytes: this.getHookLogMaxSizeBytes(),
			maxGenerations: this.settings.hookLogMaxGenerations
		});
		this.hookEventMonitor.start(this.getEffectiveHookEventsFilePath());
	}

	private handleHookEvent(event: import('./HookEventMonitor').HookEvent): void {
		// A repeated relay record must not emit a second completion or sound.
		if (event.notificationType === 'task_complete' && event.tatSessionId && event.loggedAtMs !== undefined) {
			const endedAt = this.sessionManager.getSession(event.tatSessionId)?.lastTurnEndedAt;
			if (endedAt && event.loggedAtMs <= endedAt.getTime()) return;
		}
		if (event.agy && !this.sessionManager.applyAgyHook(event.tatSessionId, event.agy, event.loggedAtMs)) return;
		if (event.source === 'grok') {
			const id = event.tatSessionId;
			const session = id && this.sessionManager.getSession(id);
			if (!session || session.agentKind !== 'grok') return;
			if (event.silentActivity) {
				this.sessionManager.updateSessionActivity(session.sessionId, event.silentActivity, { loggedAtMs: event.loggedAtMs });
				return;
			}
		}
		// AskUserQuestion shows its picker without firing any Notification
		// hook, so its PreToolUse line is the only "waiting on the user"
		// signal. Flip the activity dot only — like every agent_event it
		// stays silent (no notification, no sound).
		const preToolUseEvent = preToolUseActivityEvent(event.toolName);
		if (preToolUseEvent) {
			const target = this.resolveHookTargetSessionId(event);
			if (target) {
				this.sessionManager.updateSessionActivity(target, preToolUseEvent);
			}
		}

		// Skip agent_event notifications (e.g. pre-tool-use) as they are
		// high-frequency informational events that don't require user attention.
		if (event.notificationType === 'agent_event') {
			return;
		}

		const targetSessionId = this.resolveHookTargetSessionId(event);

		// Drive the agent activity state from the hook stream. The heuristic
		// fallback can still mis-attribute the event when several sessions
		// run at once; that is self-repairing: if 'blocked' lands on a
		// session that is actually mid-turn, its next braille spinner title
		// flips it straight back to 'working'.
		if (targetSessionId && !event.agy) {
			const activityEvent = hookActivityEvent(event.notificationType, event.rawNotificationType);
			if (activityEvent) {
				// Never attach reply text to a heuristic fallback tab.
				const reply = targetSessionId === event.tatSessionId ? event.lastAssistantMessage : undefined;
				this.sessionManager.updateSessionActivity(targetSessionId, activityEvent, { reply, loggedAtMs: event.loggedAtMs });
			}
		}

		this.notificationStore.addNotification(
			targetSessionId,
			event.notificationType,
			event.notificationTitle,
			event.message,
			event.source
		);

		if (this.settings.enableHookNotifications) {
			const noticeTimeout = event.notificationType === 'action_needed' ? 10000 : 5000;
			new Notice(`[${event.notificationTitle}] ${event.message}`, noticeTimeout);
		}
		this.playHookNotificationSound(event.soundKind);
	}

	/** See resolveHookSessionId() for the resolution order and rationale. */
	private resolveHookTargetSessionId(event: import('./HookEventMonitor').HookEvent): string {
		return resolveHookSessionId(event, {
			hasSession: (sessionId) => !!this.sessionManager.getSession(sessionId),
			findByAgentSessionId: (agentSessionId) =>
				this.sessionManager.findSessionIdByAgentSessionId(agentSessionId),
			fallback: () => this.sessionManager.resolveNotificationSessionId()
		});
	}

	notifyTerminal(id: string, type: 'action_needed' | 'task_complete', message: string): void {
		const complete = type === 'task_complete';
		const title = complete ? 'Task complete' : 'Action needed';
		this.notificationStore.addNotification(id, type, title, message, 'terminal');
		if (this.settings.enableHookNotifications) new Notice('[' + title + '] ' + message, complete ? 5000 : 10000);
		this.playHookNotificationSound(complete ? 'complete' : 'action');
	}

	private playHookNotificationSound(kind: 'action' | 'complete' | 'event'): void {
		if (!this.settings.enableHookNotificationSound) return;

		try {
			const electron = (window as ElectronRequireWindow).require?.('electron');
			if (electron?.shell?.beep) {
				electron.shell.beep();
				if (kind === 'action') {
					window.setTimeout(() => {
						try {
							electron.shell.beep();
						} catch {
							// ignore
						}
					}, 120);
				}
				return;
			}
		} catch {
			// fallback to web audio below
		}

		try {
			const w = window as ElectronRequireWindow;
			const AudioCtx = w.AudioContext ?? w.webkitAudioContext;
			if (!AudioCtx) return;
			const ctx = new AudioCtx();
			const osc = ctx.createOscillator();
			const gain = ctx.createGain();
			osc.type = 'sine';
			osc.frequency.value = kind === 'action' ? 920 : kind === 'complete' ? 740 : 620;
			gain.gain.value = 0.03;
			osc.connect(gain);
			gain.connect(ctx.destination);
			const now = ctx.currentTime;
			osc.start(now);
			osc.stop(now + 0.08);
			osc.onended = () => {
				void ctx.close();
			};
		} catch {
			// no-op if audio APIs are unavailable
		}
	}

	private async toggleSidebar(): Promise<void> {
		const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_SESSION_SIDEBAR);
		if (existing.length > 0) {
			existing[0].detach();
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		if (leaf) {
			await leaf.setViewState({
				type: VIEW_TYPE_SESSION_SIDEBAR,
				active: true
			});
			void this.app.workspace.revealLeaf(leaf);
		}
	}

	private async splitSession(direction: 'horizontal' | 'vertical'): Promise<void> {
		const launchConfig: Partial<TabLaunchConfig> = { cliId: this.settings.defaultCliId };
		this.pendingLaunch = { config: launchConfig };
		const leaf = this.app.workspace.getLeaf('split', direction);
		await leaf.setViewState({
			type: VIEW_TYPE_CLAUDE_SESSION,
			state: { initialLaunchConfig: launchConfig },
			active: true
		});
		void this.app.workspace.revealLeaf(leaf);
	}

	async openNewSession(initialLaunchConfig?: Partial<TabLaunchConfig>) {
		this.pendingLaunch = initialLaunchConfig ? { config: initialLaunchConfig } : null;
		const leaf = this.app.workspace.getLeaf('tab');
		await leaf.setViewState({
			type: VIEW_TYPE_CLAUDE_SESSION,
			state: initialLaunchConfig ? { initialLaunchConfig } : {},
			active: true
		});
		void this.app.workspace.revealLeaf(leaf);
	}

	consumePendingLaunch(): PendingTabLaunch | null {
		const pending = this.pendingLaunch;
		this.pendingLaunch = null;
		return pending;
	}

	private getCreateSessionContext(): CreateSessionContext {
		const manager = this.sessionManager;
		return {
			defaultCliId: manager.getDefaultLaunchConfig().cliId,
			defaultCwd: manager.getVaultPath(),
			profiles: manager.getCliProfiles().map((profile) => {
				const config: TabLaunchConfig = { cliId: profile.id, additionalArgs: [] };
				return {
					id: profile.id,
					name: profile.displayName,
					agentKind: resolveAgentKind(profile),
					resumeStrategy: manager.getResumeStrategy(config),
					supportsResume: manager.isResumeSupportedForConfig(config)
				};
			}),
			isAbsolutePath: (p) => path.isAbsolute(p),
			directoryExists: (p) => {
				try {
					return fs.statSync(p).isDirectory();
				} catch {
					return false;
				}
			},
			claudeTranscriptExists: (cwd, id, cliId) => manager.claudeTranscriptExists(cwd, id, cliId)
		};
	}

	private findSessionView(sessionId: string): ClaudeSessionView | null {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDE_SESSION)) {
			if (leaf.view instanceof ClaudeSessionView && leaf.view.sessionId === sessionId) {
				return leaf.view;
			}
		}
		return null;
	}

	/**
	 * Close a session's tab for the API without moving the user: detaching a leaf can
	 * activate a neighbor (which may also wake a restored tab that hadn't started), so
	 * put the previously active leaf back when the closed tab wasn't the active one.
	 */
	private closeSessionTab(sessionId: string): boolean {
		const view = this.findSessionView(sessionId);
		if (!view) return false;
		const workspace = this.app.workspace;
		const target = view.leaf;
		const previous = workspace.getMostRecentLeaf();
		target.detach();
		if (previous && previous !== target && workspace.getMostRecentLeaf() !== previous) {
			workspace.setActiveLeaf(previous, { focus: false });
		}
		this.sessionOpeners.delete(sessionId);
		return true;
	}

	/**
	 * Create a tab leaf for an API open. Foreground: a new tab like the "New session tab"
	 * command. Background: a tab appended to the most recent tab group, with the previously
	 * active leaf re-activated in the same tick so the user's view and focus don't move.
	 */
	private createApiLeaf(background: boolean): WorkspaceLeaf {
		const workspace = this.app.workspace;
		if (!background) return workspace.getLeaf('tab');
		const anchor = workspace.getMostRecentLeaf();
		const parent = anchor?.parent;
		if (!anchor || !parent) return workspace.getLeaf('tab');
		// `children` is not in the public typings, but every tab group has it; append at the end.
		const siblings = (parent as unknown as { children?: unknown[] }).children;
		const leaf = workspace.createLeafInParent(parent, siblings ? siblings.length : 0);
		workspace.setActiveLeaf(anchor, { focus: true });
		return leaf;
	}

	/**
	 * Open a session tab with exactly the validated request's parameters and resolve
	 * once its session is registered. The session id is assigned here (and handed to the
	 * view through the pending slot) so we know what to wait for.
	 */
	private openApiSession(request: ResolvedCreateSession): Promise<Session> {
		const sessionId = crypto.randomUUID();
		const config: TabLaunchConfig = { cliId: request.cliId, additionalArgs: request.additionalArgs };
		const pending: PendingTabLaunch = {
			config,
			explicit: {
				sessionId,
				cwd: request.cwd,
				startMode: request.startMode === 'resume' ? 'continue' : 'new',
				resumeKey: request.resumeKey,
				codexSessionId: request.codexSessionId,
				agyConversationId: request.agyConversationId,
				background: request.background
			}
		};
		if (request.openedBy) this.sessionOpeners.set(sessionId, request.openedBy);

		const open = async (): Promise<void> => {
			this.pendingLaunch = pending;
			try {
				const leaf = this.createApiLeaf(request.background);
				await leaf.setViewState({
					type: VIEW_TYPE_CLAUDE_SESSION,
					state: { initialLaunchConfig: config },
					active: !request.background
				});
				if (!request.background) void this.app.workspace.revealLeaf(leaf);
			} finally {
				// If no view consumed the slot, don't let the next user-opened tab inherit it.
				if (this.pendingLaunch === pending) this.pendingLaunch = null;
			}
		};
		const run = this.tabOpenQueue.then(open);
		this.tabOpenQueue = run.catch(() => undefined);

		return new Promise<Session>((resolve, reject) => {
			const startedAt = Date.now();
			let settled = false;
			const settle = (finish: () => void): void => {
				if (settled) return;
				settled = true;
				window.clearInterval(poll);
				unsubscribe();
				if (!this.sessionManager.getSession(sessionId)) this.sessionOpeners.delete(sessionId);
				finish();
			};
			const check = (): void => {
				const session = this.sessionManager.getSession(sessionId);
				if (session) {
					settle(() => resolve(session));
				} else if (Date.now() - startedAt > API_SESSION_START_TIMEOUT_MS) {
					settle(() => reject(new Error(`createSession: session ${sessionId} did not start within ${API_SESSION_START_TIMEOUT_MS} ms`)));
				}
			};
			// onChange fires synchronously when a spawned session is registered, so a process
			// that exits (and is dropped) right away is still caught. The poll covers spawn
			// failures, which register an 'error' session without emitting a change.
			const unsubscribe = this.sessionManager.onChange(check);
			const poll = window.setInterval(check, 50);
			run.catch((error: unknown) => {
				settle(() => reject(error instanceof Error ? error : new Error(String(error))));
			});
		});
	}

	applyTerminalAppearanceToOpenSessions(options?: { resetFontSize?: boolean }): void {
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDE_SESSION);
		for (const leaf of leaves) {
			if (leaf.view instanceof ClaudeSessionView) {
				leaf.view.applyTerminalAppearanceSettings(options);
			}
		}
	}

	refreshSessionSidebars(): void {
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_SESSION_SIDEBAR);
		for (const leaf of leaves) {
			if (leaf.view instanceof SessionSidebarView) {
				leaf.view.render();
			}
		}
	}

	private focusActiveSession(): void {
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDE_SESSION);
		if (leaves.length === 0) return;

		// Try last active session first (regardless of running status)
		const lastActiveId = this.sessionManager.getLastActiveSessionId();
		if (lastActiveId) {
			const leaf = leaves.find((l) =>
				l.view instanceof ClaudeSessionView && l.view.sessionId === lastActiveId
			);
			if (leaf) {
				void this.app.workspace.revealLeaf(leaf);
				(leaf.view as ClaudeSessionView).focusTerminal();
				return;
			}
		}
		// Fallback to first session tab
		void this.app.workspace.revealLeaf(leaves[0]);
		if (leaves[0].view instanceof ClaudeSessionView) {
			leaves[0].view.focusTerminal();
		}
	}

	private focusSessionByOffset(offset: number): void {
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDE_SESSION);
		if (leaves.length === 0) return;

		const currentLeaf = this.app.workspace.getMostRecentLeaf();
		const currentIndex = leaves.findIndex((l) => l === currentLeaf);
		let nextIndex: number;
		if (currentIndex < 0) {
			nextIndex = 0;
		} else {
			nextIndex = (currentIndex + offset + leaves.length) % leaves.length;
		}
		void this.app.workspace.revealLeaf(leaves[nextIndex]);
		if (leaves[nextIndex].view instanceof ClaudeSessionView) {
			(leaves[nextIndex].view as ClaudeSessionView).focusTerminal();
		}
	}

	private async openNewSessionWithPicker(): Promise<void> {
		const cliProfiles = this.sessionManager.getCliProfiles();
		if (cliProfiles.length === 0) {
			new Notice('No session targets available. Configure at least one CLI profile.');
			return;
		}

		const selected = await this.pickSessionTarget(cliProfiles);
		if (!selected) {
			return;
		}
		if (this.settings.enableDebugLogging) {
			console.debug('[TerminalAgentTabs] Choose Target selected:', selected.id, selected.displayName);
		}

		await this.openNewSession({ cliId: selected.id });
	}

	private async pickSessionTarget(targets: CliProfile[]): Promise<CliProfile | null> {
		return new Promise((resolve) => {
			const modal = new SessionTargetSuggestModal(this.app, targets, resolve);
			modal.open();
		});
	}

	getActiveClaudeSessionView(): ClaudeSessionView | null {
		return this.app.workspace.getActiveViewOfType(ClaudeSessionView);
	}

	sendSelection(editor: Editor) {
		const selection = editor.getSelection();
		if (!selection) {
			return;
		}

		const session = this.sessionManager.getActiveSession();
		if (!session || !session.process) {
			new Notice('No active coding session');
			return;
		}

		let text = selection;

		if (this.settings.includeNotePathInSelectionSend) {
			const file = this.app.workspace.getActiveFile();
			if (file) {
				text = `File: ${file.path}\n\n${text}`;
			}
		}

		if (this.settings.wrapSelectionInCodeBlock) {
			text = '```\n' + text + '\n```\n';
		}

		this.sessionManager.writeToSession(session.sessionId, text);
		this.focusActiveSession();
	}
}

class SessionTargetSuggestModal extends FuzzySuggestModal<CliProfile> {
	private targets: CliProfile[];
	private resolver: (value: CliProfile | null) => void;
	private resolved: boolean = false;

	constructor(app: App, targets: CliProfile[], resolver: (value: CliProfile | null) => void) {
		super(app);
		this.targets = targets;
		this.resolver = resolver;
		this.setPlaceholder('Select session target');
	}

	getItems(): CliProfile[] {
		return this.targets;
	}

	getItemText(item: CliProfile): string {
		if (item.id === SPECIAL_CLI_ID_DEFAULT_SHELL) {
			return 'Default Shell';
		}
		return `${item.displayName} (${item.id})`;
	}

	onChooseItem(item: CliProfile): void {
		this.resolve(item);
	}

	onClose(): void {
		super.onClose();
		window.setTimeout(() => {
			if (!this.resolved) {
				this.resolve(null);
			}
		}, 0);
	}

	private resolve(value: CliProfile | null): void {
		if (this.resolved) return;
		this.resolved = true;
		this.resolver(value);
	}
}
