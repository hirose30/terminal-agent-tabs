import { spawn, ChildProcess } from 'child_process';
import { Writable } from 'stream';
import { StringDecoder } from 'string_decoder';
import { agents } from './agents';
import { launchCapabilities, dispatchHook, hookLaunch } from './agents/hooks';
import type { HookEvent } from './HookEventMonitor';
import type { AgentRuntime, Definition } from './agents/definition';
import { prepareManagedHooks } from './ManagedHooks';
import { isStopMode, type ReplyMode } from './LastReply';
import type { PublicReply } from './PublicApi';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { FileSystemAdapter, Notice } from 'obsidian';
import type ClaudeCodeTabsPlugin from './main';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import { TurnSettlement } from './TurnSettlement';
import { startupScreen } from './StartupScreen';
import { nextReadyTime } from './AgentReadiness';
import { resolveAgentKind, resolveResumeStrategy, agentConfigEnv, shouldShowAgentNotice } from './AgentProfile';
import type { OutputEvent } from './OutputMonitor';
import { applyActivity, retireVisiblePrompt, screenActivity, type ActivityOptions } from './ActivitySignals';
import { answersQuestion, countBlockedSessions, isPromptAnswer } from './AgentActivity';
import type { AgentActivityEvent } from './AgentActivity';
import type {
	Session,
	TabLaunchConfig,
	CliProfile,
	ResumeStrategy
} from './types';
import { isSafeResumeKey } from './PersistedSessionState';
import { resumeDefinition, launchArgs, implicitResume, type LaunchMode, supportsResume, transcriptRoot } from './agents/resume';
import { sessionEnv } from './SpawnEnv';
import type { OutputDetectionProfile } from './OutputMonitor';

export const SPECIAL_CLI_ID_DEFAULT_SHELL = '__default_shell__';

/** Phase 4: cap persisted scrollback to keep plugin-dir files small. */
const SCROLLBACK_MAX_CHARS = 400_000;

export type SessionChangeCallback = () => void;

/**
 * POSIX shell single-quote a string so it survives being passed via `sh -c`.
 * Wraps in single quotes; any embedded single quotes are split out and escaped.
 */
function shellQuote(arg: string): string {
	if (arg === '') return "''";
	if (/^[A-Za-z0-9_\-.,:/=@%+]+$/.test(arg)) return arg;
	return "'" + arg.replace(/'/g, "'\\''") + "'";
}

export class SessionManager {
	private plugin: ClaudeCodeTabsPlugin;
	private sessions: Map<string, Session> = new Map();
	private lastActiveSessionId: string | null = null;
	private vaultPath: string;
	private pluginDir: string;
	private changeListeners: Set<SessionChangeCallback> = new Set();
	private readonly notifiedAgentProfiles = new Set<string>();
	private readonly runtimes = new Map<Definition, AgentRuntime>();

	private runtimeFor(agent: Definition): AgentRuntime | undefined {
		if (!agent.runtime) return;
		let runtime = this.runtimes.get(agent);
		if (!runtime) {
			runtime = new agent.runtime({
				sessions: this.sessions,
				debug: (message, error) => { if (this.isDebugEnabled()) console.debug(message, error); },
				save: () => this.plugin.app.workspace.requestSaveLayout(),
				changed: () => this.notifyChange(),
				complete: (session, message, endedAt) => {
					this.updateSessionActivity(session.sessionId, 'hook-stop', { loggedAtMs: endedAt });
					if (message !== undefined) this.plugin.notifyTerminal(session.sessionId, 'task_complete', message);
				}
			});
			this.runtimes.set(agent, runtime);
		}
		return runtime;
	}

	constructor(plugin: ClaudeCodeTabsPlugin) {
		this.plugin = plugin;
		const adapter = this.plugin.app.vault.adapter;
		this.vaultPath = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : '';
		this.pluginDir = this.resolvePluginDir();
		this.writeShellIntegration();
	}

	getPluginDir(): string {
		return this.pluginDir;
	}

	private shellIntegrationDir(): string {
		return path.join(this.pluginDir, 'shell-integration');
	}

	/**
	 * Phase 3 enabler: a self-contained ZDOTDIR whose rc files source the user's real zsh
	 * config (via $TAT_REAL_ZDOTDIR, falling back to $HOME so config always loads) and then add
	 * an OSC 7 precmd so the shell reports its live cwd. Activated by setting ZDOTDIR to this dir
	 * (see getSpawnEnv). Written idempotently on load; harmless when ZDOTDIR isn't pointed here.
	 */
	private writeShellIntegration(): void {
		try {
			const dir = this.shellIntegrationDir();
			fs.mkdirSync(dir, { recursive: true });
			// CRITICAL: source the user's real rc with ZDOTDIR pointed at THEIR dir, so frameworks
			// that read $ZDOTDIR (zimfw uses $ZDOTDIR/.zim, prezto, etc.) locate their data
			// correctly. Only point ZDOTDIR back here to load the *next* integration file.
			const real = '${TAT_REAL_ZDOTDIR:-$HOME}';
			const chain = (file: string) => [
				'_tat_mine="$ZDOTDIR"',
				`export ZDOTDIR="${real}"`,
				`[ -f "$ZDOTDIR/${file}" ] && source "$ZDOTDIR/${file}"`,
				// capture any ZDOTDIR the user's rc set, then return to the integration dir.
				'export TAT_REAL_ZDOTDIR="$ZDOTDIR"',
				'ZDOTDIR="$_tat_mine"',
				'unset _tat_mine',
				''
			].join('\n');
			fs.writeFileSync(path.join(dir, '.zshenv'), chain('.zshenv'), { mode: 0o600 });
			fs.writeFileSync(path.join(dir, '.zprofile'), chain('.zprofile'), { mode: 0o600 });
			const zshrc = [
				// .zshrc is the last interactive init file: keep ZDOTDIR at the real dir while
				// sourcing AND afterwards, so the user's framework + subshells + .zlogin use their
				// own config dir (and are never re-injected).
				`export ZDOTDIR="${real}"`,
				`[ -f "$ZDOTDIR/.zshrc" ] && source "$ZDOTDIR/.zshrc"`,
				'# Report the live working directory via OSC 7 for session persistence.',
				`_tat_osc7_cwd() { printf '\\033]7;file://%s%s\\007' "\${HOST}" "\${PWD}"; }`,
				'autoload -Uz add-zsh-hook 2>/dev/null && add-zsh-hook precmd _tat_osc7_cwd || precmd_functions+=(_tat_osc7_cwd)',
				''
			].join('\n');
			fs.writeFileSync(path.join(dir, '.zshrc'), zshrc, { mode: 0o600 });
		} catch (e) {
			console.debug('[TerminalAgentTabs] Failed to write shell integration:', e);
		}
	}

	private scrollbackDir(): string {
		return path.join(this.pluginDir, 'scrollback');
	}

	/** Phase 4: persist a tab's serialized terminal buffer (keyed by a stable per-tab id). Best-effort. */
	saveScrollback(key: string, content: string): void {
		if (!isSafeResumeKey(key) || !content) return;
		try {
			const dir = this.scrollbackDir();
			fs.mkdirSync(dir, { recursive: true });
			// Keep the tail when over the cap — the most recent screen matters most.
			const capped = content.length > SCROLLBACK_MAX_CHARS
				? content.slice(content.length - SCROLLBACK_MAX_CHARS)
				: content;
			fs.writeFileSync(path.join(dir, `${key}.txt`), capped, { mode: 0o600 });
		} catch (e) {
			console.debug('[TerminalAgentTabs] Failed to save scrollback:', e);
		}
	}

	/** Load a tab's persisted scrollback for repaint, or null if none. */
	loadScrollback(key: string): string | null {
		if (!isSafeResumeKey(key)) return null;
		try {
			const file = path.join(this.scrollbackDir(), `${key}.txt`);
			if (!fs.existsSync(file)) return null;
			return fs.readFileSync(file, 'utf8');
		} catch {
			return null;
		}
	}

	/**
	 * Prune scrollback files older than maxAgeMs (orphans from closed tabs). Recently
	 * saved files (e.g. from the last quit) keep a fresh mtime and survive for restore.
	 */
	pruneScrollback(maxAgeMs: number): void {
		try {
			const dir = this.scrollbackDir();
			if (!fs.existsSync(dir)) return;
			const now = Date.now();
			for (const name of fs.readdirSync(dir)) {
				if (!name.endsWith('.txt')) continue;
				const file = path.join(dir, name);
				try {
					if (now - fs.statSync(file).mtimeMs > maxAgeMs) fs.unlinkSync(file);
				} catch { /* ignore individual file errors */ }
			}
		} catch { /* ignore */ }
	}

	private getPtyHelperPath(): string {
		return path.join(this.pluginDir, 'resources', 'pty-helper.py');
	}

	private resolvePluginDir(): string {
		const configDir = this.plugin.app.vault.configDir;
		const candidates = [
			path.join(this.vaultPath, configDir, 'plugins', this.plugin.manifest.id),
			path.join(this.vaultPath, configDir, 'plugins', 'obsidian-claude-code-tabs')
		];

		for (const dir of candidates) {
			try {
				if (fs.existsSync(dir)) return dir;
			} catch {
				// ignore fs errors and try next candidate
			}
		}

		return candidates[0];
	}

	private buildPathEnv(envPath: string): string {
		const sep = process.platform === 'win32' ? ';' : ':';
		const existing = envPath.split(sep).filter(Boolean);
		const additional = process.platform === 'win32'
			? []
			: ['/opt/homebrew/bin', '/usr/local/bin'];
		const missing = additional.filter((p) => !existing.includes(p));
		return [...missing, ...existing].join(sep);
	}

	private getSpawnEnv(sessionId: string, profile: CliProfile, resumeKey?: string) {
		const envPath = process.env.PATH || '';
		// Drop markers of the session/terminal Obsidian was launched from (#44), so a
		// terminal-launched Obsidian gives its tabs the same environment as a Dock launch.
		const { env: inherited, removed } = sessionEnv(process.env, sessionId, this.plugin.app.vault.getName());
		if (removed.length > 0 && this.isDebugEnabled()) {
			console.debug('[TerminalAgentTabs] Not passing inherited env to session:', removed.join(', '));
		}
		const configEnv = agentConfigEnv(profile, os.homedir());
		if (this.isDebugEnabled()) {
			for (const [name, value] of Object.entries(configEnv)) {
				console.debug('[TerminalAgentTabs] Setting agent configuration env:', name, value);
			}
		}
		const env: NodeJS.ProcessEnv = {
			...inherited,
			...configEnv,
			PATH: this.buildPathEnv(envPath),
			TERM: 'xterm-256color',
			CLICOLOR: this.isDebugEnabled() ? '0' : process.env.CLICOLOR
		};
		// Phase 3: point zsh at the integration ZDOTDIR so it reports cwd via OSC 7.
		// Only for zsh (other shells ignore ZDOTDIR); the integration sources the user's
		// real config so this never breaks their shell, just adds cwd reporting.
		const shell = process.env.SHELL || '';
		if (this.plugin.settings.enableShellCwdTracking && shell.endsWith('zsh')) {
			env.TAT_REAL_ZDOTDIR = process.env.ZDOTDIR || os.homedir();
			env.ZDOTDIR = this.shellIntegrationDir();
		}
		const kind = resolveAgentKind(profile);
		const settings = this.plugin.settings;
		const relay = path.join(this.pluginDir, 'resources', 'hook-relay.py');
		const log = this.plugin.getEffectiveHookEventsFilePath();
		const strategy = agents[kind].hooks;
		let capabilities = launchCapabilities(kind, settings, !strategy || fs.existsSync(relay), profile);
		try {
			const prepared = prepareManagedHooks(kind, capabilities.hooks, os.homedir(), relay, log);
			Object.assign(env, prepared.env);
		} catch (error) {
			capabilities = launchCapabilities(kind, settings, false, profile);
			console.warn('[TerminalAgentTabs] Cannot install hooks for', kind, error);
			new Notice(`Could not install hooks for ${profile.displayName}. Check the console for details.`);
		}
		const key = resumeDefinition(profile).args?.assign ? resumeKey : undefined;
		const launch = hookLaunch(kind, capabilities, relay, log, sessionId, key);
		Object.assign(env, launch.env);
		return { kind, env, capabilities, hookArgs: launch.args };
	}

	/** Register a listener for session state changes. Returns an unsubscribe function. */
	onChange(callback: SessionChangeCallback): () => void {
		this.changeListeners.add(callback);
		return () => { this.changeListeners.delete(callback); };
	}

	private notifyChange(): void {
		for (const cb of this.changeListeners) {
			try { cb(); } catch { /* ignore listener errors */ }
		}
	}

	private dropSession(sessionId: string): void {
		const session = this.sessions.get(sessionId);
		session?.runtime?.drop(sessionId);
		this.sessions.delete(sessionId);
		if (this.lastActiveSessionId === sessionId) {
			this.lastActiveSessionId = null;
		}
	}

	private isDebugEnabled(): boolean {
		const envFlag = process.env.CLAUDE_TABS_DEBUG;
		const envEnabled = envFlag === '1' || envFlag === 'true';
		return !!(this.plugin.settings.enableDebugLogging || envEnabled);
	}

	private prepareDebugLog(sessionId: string): { logPath: string; stream: fs.WriteStream } | null {
		try {
			if (!this.isDebugEnabled()) return null;
			const debugDir = path.join(this.pluginDir, 'debug');
			fs.mkdirSync(debugDir, { recursive: true });
			const logPath = path.join(debugDir, `${sessionId}.log`);
			const stream = fs.createWriteStream(logPath, { flags: 'w', mode: 0o600 });
			return { logPath, stream };
		} catch (e) {
			console.debug('[TerminalAgentTabs] Failed to prepare debug log:', e);
			return null;
		}
	}

	private resolveLaunchConfig(launchConfig?: Partial<TabLaunchConfig>): TabLaunchConfig {
		const defaultCliId = this.plugin.settings.defaultCliId || this.plugin.settings.cliProfiles[0]?.id || 'claude';
		return {
			cliId: launchConfig?.cliId ?? defaultCliId,
			additionalArgs: launchConfig?.additionalArgs ?? []
		};
	}

	/** Vault root on disk ('' when the vault is not file-system backed). */
	getVaultPath(): string {
		return this.vaultPath;
	}

	getDefaultLaunchConfig(): TabLaunchConfig {
		return this.resolveLaunchConfig();
	}

	getCliProfiles(): CliProfile[] {
		return [
			...this.plugin.settings.cliProfiles,
			{
				id: SPECIAL_CLI_ID_DEFAULT_SHELL,
				displayName: 'Default Shell',
				agentKind: 'none',
				executablePath: process.env.SHELL || '/bin/sh',
				defaultArgs: [],
				supportsResume: false,
				resumeArgs: []
			}
		];
	}

	getCliDisplayName(cliId: string): string {
		const profile = this.getCliProfiles().find((item) => item.id === cliId);
		return profile?.displayName || cliId;
	}

	/** Select CLI-specific screen rules without exposing profile internals to the view. */
	getOutputDetectionProfile(sessionId: string): OutputDetectionProfile {
		const session = this.sessions.get(sessionId);
		return session?.capabilities?.screenProfile ?? 'generic';
	}

	private resolveCliProfile(cliId: string): CliProfile {
		const profile = this.getCliProfiles().find((item) => item.id === cliId);
		if (profile) return profile;
		const fallback = this.plugin.settings.cliProfiles[0];
		if (fallback) return fallback;
		throw new Error('No CLI profile is configured. Add one in plugin settings.');
	}

	/**
	 * Resolve a profile's Tier1 resume strategy. Explicit `resumeStrategy` wins;
	 * otherwise use the resolved agent kind so existing claude/codex profiles work
	 * without reconfiguration. Everything else → 'none'.
	 */
	private resolveResumeStrategy(profile: CliProfile): ResumeStrategy {
		return resolveResumeStrategy(profile);
	}

	getResumeStrategy(launchConfig: TabLaunchConfig): ResumeStrategy {
		return this.resolveResumeStrategy(this.resolveCliProfile(launchConfig.cliId));
	}

	/**
	 * Whether a Claude transcript exists for (cwd, sessionId), used to decide if an
	 * `assign-id` tab can be resumed. Read-only check against the profile’s projects directory.
	 * Claude encodes the cwd by realpath-ing it and replacing '/' and '.' with '-'.
	 */
	conversationExists(cwd: string, sessionId: string, cliId: string): boolean {
		if (!cwd || !sessionId) return false;
		try {
			let real = cwd;
			try { real = fs.realpathSync(cwd); } catch { /* fall back to the raw path */ }
			const profile = this.resolveCliProfile(cliId);
			const agent = resumeDefinition(profile);
			const home = os.homedir();
			return agent.exists?.(home, real, sessionId, transcriptRoot(agent, profile, home)) ?? false;
		} catch {
			return false;
		}
	}

	private buildLaunchCommand(profile: CliProfile, hookArgs: string[], startMode: LaunchMode, additionalArgs: string[], resumeKey?: string, agentId?: string, conversationId?: string) {
		const canResume = supportsResume(profile);
		const args = launchArgs(profile, hookArgs, startMode, additionalArgs, resumeKey, agentId, conversationId);

		// GUI-launched Obsidian inherits launchd's minimal PATH and never loads
		// the user's shell rc files (.zprofile/.zshrc/.bashrc). When the user
		// configures a relative executable name (the default for `claude`),
		// resolving it requires the same PATH their interactive terminal sees.
		// Wrap the launch in a login + interactive shell so binaries installed
		// via brew, nvm, asdf, mise, npm-global, cmux, etc. are reachable.
		// This is what VSCode / iTerm integrated terminals do.
		if (!path.isAbsolute(profile.executablePath)) {
			const userShell = process.env.SHELL || '/bin/zsh';
			const quoted = [profile.executablePath, ...args].map(shellQuote).join(' ');
			return {
				executablePath: userShell,
				args: ['-l', '-i', '-c', `exec ${quoted}`],
				supportsResume: canResume
			};
		}

		return {
			executablePath: profile.executablePath,
			args,
			supportsResume: canResume
		};
	}

	isResumeSupportedForConfig(launchConfig: TabLaunchConfig): boolean {
		const profile = this.resolveCliProfile(launchConfig.cliId);
		return supportsResume(profile);
	}

	createSession(
		sessionId: string,
		onData: (data: string) => void,
		onExit: (exitCode: number) => void,
		startMode: LaunchMode = 'new',
		launchConfig?: Partial<TabLaunchConfig>,
		cwd?: string,
		resumeKey?: string,
		agentId?: string,
		onCaptured?: (agentId: string) => void,
		conversation?: Session['conversation']
	): Session {
		const resolvedLaunchConfig = this.resolveLaunchConfig(launchConfig);
		// Phase 1 (Tier0): launch in the persisted/requested cwd, defaulting to the vault.
		// Graceful: if the persisted cwd no longer exists, fall back to the vault so spawn
		// can't throw on a stale/deleted directory.
		const requestedCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : this.vaultPath;
		let launchCwd = requestedCwd;
		try {
			if (!fs.existsSync(requestedCwd)) launchCwd = this.vaultPath;
		} catch {
			launchCwd = this.vaultPath;
		}
		const profile = this.resolveCliProfile(resolvedLaunchConfig.cliId);
		if (shouldShowAgentNotice(profile, this.notifiedAgentProfiles)) {
			this.notifiedAgentProfiles.add(profile.id);
			const message = agents.none.launchNotice?.(profile.displayName);
			if (message) new Notice(message);
		}
		const { kind, env, capabilities, hookArgs } = this.getSpawnEnv(sessionId, profile, resumeKey);
		const captureAgent = capabilities.captureAgent;
		const runtime = captureAgent && this.runtimeFor(captureAgent);
		const root = captureAgent && transcriptRoot(captureAgent, profile, os.homedir());
		const launchCommand = this.buildLaunchCommand(
			profile,
			hookArgs,
			startMode,
			resolvedLaunchConfig.additionalArgs,
			resumeKey,
			agentId,
			conversation?.id
		);

		const commandPath = launchCommand.executablePath;
		const commandArgs = launchCommand.args;

		const helperPath = this.getPtyHelperPath();
		const debugTarget = this.prepareDebugLog(sessionId);

		let childProcess: ChildProcess;
		let winsizePipe: Writable | null = null;
		const stdoutDecoder = new StringDecoder('utf8');
		const stderrDecoder = new StringDecoder('utf8');
		const defaultHeader = `${profile.displayName} Session`;

		const attach = root ? runtime?.prepare(root, launchCwd, implicitResume(profile, startMode, agentId)) : undefined;
		try {
			childProcess = spawn('python3', [helperPath, commandPath, ...commandArgs], {
				cwd: launchCwd,
				stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
				env
			});

			if (childProcess.stdio && childProcess.stdio[3]) {
				winsizePipe = childProcess.stdio[3] as Writable;
			}
		} catch (error: unknown) {
			const session: Session = {
				sessionId,
				process: null,
				winsizePipe: null,
				terminal: null,
				fitAddon: null,
				fontSize: this.plugin.settings.defaultFontSize,
				headerText: defaultHeader,
				status: 'error',
				agentKind: kind,
				agentActivity: 'unknown',
				agentActivityChangedAt: null,
				exitCode: null,
				createdAt: new Date(),
				cliId: profile.id,
				supportsResume: launchCommand.supportsResume,
				launchCwd,
				resumeKey,
				tabLaunchConfig: resolvedLaunchConfig
			};
			this.sessions.set(sessionId, session);
			throw new Error(`Failed to spawn ${profile.displayName}: ${error instanceof Error ? error.message : String(error)}`);
		}

		const session: Session = {
			sessionId,
			process: childProcess,
			winsizePipe,
			terminal: null,
			fitAddon: null,
			fontSize: this.plugin.settings.defaultFontSize,
			headerText: defaultHeader,
			status: 'running',
			agentKind: kind,
			capabilities,
			agentActivity: 'unknown',
			agentActivityChangedAt: null,
			exitCode: null,
			createdAt: new Date(),
			cliId: profile.id,
			conversation: capabilities.hooks && agents[kind].capture === 'hook' ? conversation : undefined,
			runtime,
			supportsResume: launchCommand.supportsResume,
			launchCwd,
			// Seed with the restored id (if any); the post-launch capture below refreshes it.
			agentSessionId: agentId,
			resumeKey,
			tabLaunchConfig: resolvedLaunchConfig,
			debugLogPath: debugTarget?.logPath,
			debugStream: debugTarget?.stream ?? null
		};

		const timing = agents[kind].settle;
		if (timing) session.settlement = new TurnSettlement(timing);
		this.sessions.set(sessionId, session);
		this.lastActiveSessionId = sessionId;
		this.notifyChange();

		attach?.(session, onCaptured);
		if (runtime?.startup?.(session)) this.checkStartupScreen(sessionId, '');

		if (childProcess.stdout) {
			childProcess.stdout.on('data', (data: Buffer) => {
				session.readiness = nextReadyTime(session.agentKind, session.readiness, 'output', Date.now());
				const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
				if (session.debugStream) {
					session.debugStream.write(`\n[${new Date().toISOString()}] STDOUT ${chunk.length} bytes\n`);
					session.debugStream.write(chunk);
					session.debugStream.write('\n');
				}
				const decoded = stdoutDecoder.write(chunk);
				if (decoded) onData(decoded);
			});
		}

		if (childProcess.stderr) {
			childProcess.stderr.on('data', (data: Buffer) => {
				session.readiness = nextReadyTime(session.agentKind, session.readiness, 'output', Date.now());
				const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
				if (session.debugStream) {
					session.debugStream.write(`\n[${new Date().toISOString()}] STDERR ${chunk.length} bytes\n`);
					session.debugStream.write(chunk);
					session.debugStream.write('\n');
				}
				const decoded = stderrDecoder.write(chunk);
				if (decoded) onData(decoded);
			});
		}

		childProcess.on('exit', (code: number | null) => {
			session.status = 'exited';
			session.agentActivity = 'unknown';
			session.exitCode = code ?? 0;
			if (session.debugStream) {
				try {
					session.debugStream.write(`\n[${new Date().toISOString()}] EXIT code=${session.exitCode}\n`);
					session.debugStream.end();
				} catch {
					// ignore
				}
			}
			this.dropSession(sessionId);
			this.notifyChange();
			onExit(code ?? 0);
		});

		childProcess.on('error', (error: Error) => {
			session.status = 'error';
			session.agentActivity = 'unknown';
			session.exitCode = 1;
			if (session.debugStream) {
				try {
					session.debugStream.write(`\n[${new Date().toISOString()}] ERROR ${error.message}\n`);
					session.debugStream.end();
				} catch {
					// ignore
				}
			}
			this.dropSession(sessionId);
			this.notifyChange();
			onData(`\r\nError: ${error.message}\r\n`);
			onExit(1);
		});

		if (childProcess.stdin) {
			childProcess.stdin.on('close', () => {
				if (session.status === 'running') {
					session.status = 'exited';
					if (session.readiness !== undefined && session.readiness.deadline > Date.now()) session.readiness = undefined;
					// This path keeps the session in the map (no dropSession),
					// so a stale working/blocked would otherwise survive exit.
					session.agentActivity = 'unknown';
					onExit(0);
				}
			});
		}

		return session;
	}

	async terminateSession(sessionId: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (!session?.process) {
			this.dropSession(sessionId);
			return;
		}

		if (session.debugStream) {
			try {
				session.debugStream.end();
			} catch {
				// ignore
			}
		}

		return new Promise<void>((resolve) => {
			const proc = session.process!;

			const killTimeout = setTimeout(() => {
				try {
					proc.kill('SIGKILL');
				} catch {
					// Process may already be dead
				}
				this.dropSession(sessionId);
				resolve();
			}, 5000);

			proc.on('exit', () => {
				clearTimeout(killTimeout);
				this.dropSession(sessionId);
				resolve();
			});

			try {
				proc.kill('SIGTERM');
			} catch {
				clearTimeout(killTimeout);
				this.dropSession(sessionId);
				resolve();
			}
		});
	}

	async terminateAllSessions(): Promise<void> {
		const promises = Array.from(this.sessions.values()).map((session) =>
			this.terminateSession(session.sessionId)
		);
		await Promise.all(promises);
	}

	getSession(sessionId: string): Session | undefined {
		return this.sessions.get(sessionId);
	}

	getRetainedSessionId(sessionId: string): string | undefined {
		for (const runtime of this.runtimes.values()) {
			const id = runtime.retained(sessionId);
			if (id) return id;
		}
	}

	getAllSessions(): Session[] {
		return Array.from(this.sessions.values());
	}

	getLastActiveSessionId(): string | null {
		return this.lastActiveSessionId;
	}

	getActiveSession(): Session | undefined {
		if (!this.lastActiveSessionId) return undefined;
		const session = this.sessions.get(this.lastActiveSessionId);
		if (!session) return undefined;
		const isRunning = session.status === 'running' && !!session.process && !session.process.killed;
		return isRunning ? session : undefined;
	}

	/** Number of running sessions currently blocked on the user (dock badge). */
	getBlockedSessionCount(): number {
		return countBlockedSessions(this.sessions.values());
	}

	/**
	 * Resolve the plugin-side session id for an agent-reported session id
	 * (Claude Code's session_id from a hook payload). Deterministic because
	 * assign-id launches pass the tab's resumeKey as --session-id. Returns
	 * null when no live session matches (e.g. a --resume launch forked to a
	 * new agent session id, or the hook came from a session TAT doesn't own).
	 */
	findSessionIdByAgentSessionId(agentSessionId: string): string | null {
		if (!agentSessionId) return null;
		for (const session of this.sessions.values()) {
			if (session.resumeKey === agentSessionId) {
				return session.sessionId;
			}
		}
		return null;
	}

	/**
	 * Resolve the best session ID to associate with a notification.
	 * If only one running session exists, use it. Otherwise use the last active.
	 */
	resolveNotificationSessionId(): string {
		const running = Array.from(this.sessions.values()).filter(
			(s) => s.status === 'running' && !!s.process && !s.process.killed
		);
		if (running.length === 1) {
			return running[0].sessionId;
		}
		if (this.lastActiveSessionId && this.sessions.has(this.lastActiveSessionId)) {
			return this.lastActiveSessionId;
		}
		if (running.length > 0) {
			return running[0].sessionId;
		}
		return '';
	}

	setActiveSession(sessionId: string): void {
		const session = this.sessions.get(sessionId);
		if (session && session.status === 'running') {
			this.lastActiveSessionId = sessionId;
		}
	}

	resizeSession(sessionId: string, cols: number, rows: number): void {
		const session = this.sessions.get(sessionId);
		if (session?.winsizePipe) {
			const buffer = Buffer.alloc(8);
			buffer.writeUInt16LE(rows, 0);
			buffer.writeUInt16LE(cols, 2);
			buffer.writeUInt16LE(0, 4);
			buffer.writeUInt16LE(0, 6);
			try {
				session.winsizePipe.write(buffer);
			} catch {
				// Pipe may be closed
			}
		}
	}

	writeToSession(sessionId: string, data: string): void {
		const session = this.sessions.get(sessionId);
		if (session?.process?.stdin) {
			try {
				session.process.stdin.write(data);
				if (session.questionKeys && session.questionKeys !== 'answered' && answersQuestion(data, session.questionKeys)) {
					session.questionKeys = 'answered';
				}
				if (session.screenPermission && session.screenPermission !== 'answered'
					&& answersQuestion(data, ['\r', '\x1b', '\x03', ...'0123456789'])) {
					session.screenPermission = session.screenPermission === 'waiting' && session.capabilities?.hooks
						? 'answered' : undefined;
					session.pendingPrompt = undefined;
					this.plugin.outputMonitor.answerPermission(sessionId);
					this.updateSessionActivity(sessionId, 'user-input');
				}
				if (isPromptAnswer(data)) {
					session.lastInputAt = Date.now();
					this.plugin.outputMonitor.answerPrompt(sessionId, data);
				}
				// A hooks-off working frame can supersede the pre-submit idle title.
				if (!session.capabilities?.hooks && session.titleState === 'idle' && !session.startupScreen && data !== '\x1b\r' && data.includes('\r')) {
					session.titleState = undefined;
				}
				session.runtime?.input(session, data);
			} catch {
				// stdin may be closed
			}
		}
	}

	updateSessionTerminal(sessionId: string, terminal: Terminal | null, fitAddon: FitAddon | null): void {
		const session = this.sessions.get(sessionId);
		if (session) {
			session.terminal = terminal;
			session.fitAddon = fitAddon;
		}
	}

	/** A rejected sample must remain eligible for the next redraw. */
	acceptOutput(id: string, event: OutputEvent, pollHooks?: () => void): boolean {
		const session = this.sessions.get(id);
		if (!session || session.startupScreen) return false;
		// Claude's generic text rules also match the question already announced by PreToolUse.
		if (session.blockedByQuestionHook && event.kind === 'action_needed' && !event.agentActivity) return false;
		if (event.kind === 'activity_update' && session.questionKeys) {
			if (session.questionKeys !== 'answered') return false;
			session.questionKeys = undefined;
			this.updateSessionActivity(id, session.titleState === 'idle' ? 'osc-clear-idle' : 'hook-working');
			return true;
		}
		const activity = screenActivity(session, event, pollHooks);
		if (activity && event.kind === 'action_needed') {
			if (event.questionKeys) session.questionKeys = event.questionKeys;
			if (event.permission) {
				session.screenPermission = 'waiting';
				session.answeredPermission = false;
			}
		}
		if (activity) this.updateSessionActivity(id, activity);
		else if (event.kind === 'screen' || (event.kind === 'action_needed' && event.agentActivity === 'blocked')
			|| (event.kind === 'activity_update' && session.titleState === 'blocked')) return false;
		return true;
	}

	applyHook(id: string, event: HookEvent, notify: () => void): void {
		const session = this.sessions.get(id);
		// The screen already raised the alert. Consume its delayed Notification
		// even if the user has since answered and the composer is back.
		if (session?.screenPermission && event.rawNotificationType === 'permission_prompt') {
			session.screenPermission = session.screenPermission === 'answered' ? undefined : 'confirmed';
			session.answeredPermission = false;
			session.pendingPrompt = undefined;
			return;
		}
		dispatchHook(event, session, os.homedir(), notify, (activity, reply) => {
			const wasBlocked = session?.agentActivity === 'blocked';
			this.updateSessionActivity(id, activity, { reply, loggedAtMs: event.loggedAtMs, hook: true,
				// Option lines can look like approvals even when the prompt itself is known.
				question: event.toolName === 'AskUserQuestion',
				onBlocked: () => {
					if (event.questionTexts?.length) this.plugin.outputMonitor.rememberQuestions(id, event.questionTexts);
				},
				permission: event.rawNotificationType === 'permission_prompt' });
			// A question's PreToolUse signal has no accompanying notification.
			if (activity === 'hook-blocked' && event.notificationType === 'agent_event'
				&& !wasBlocked && session?.agentActivity === 'blocked') {
				this.plugin.notifyTerminal(id, 'action_needed', 'Question asked');
			}
		});
	}

	getReplyMode(sessionId: string): ReplyMode {
		const mode = this.sessions.get(sessionId)?.capabilities?.reply ?? 'unsupported';
		if (isStopMode(mode) && !this.plugin.settings.hookLogStopEnabled) return 'stop-disabled';
		return mode;
	}

	async getLastReply(sessionId: string): Promise<PublicReply | null> {
		const session = this.sessions.get(sessionId);
		if (!session) return null;
		const mode = this.getReplyMode(sessionId);
		if (isStopMode(mode)) return session.lastReply ?? null;
		if (mode === 'unsupported' || mode === 'stop-disabled') return null;
		return agents[session.agentKind].readReply?.(session) ?? null;
	}

	/** Run after xterm parses output, before the slower settled-output rules. */
	checkStartupScreen(id: string, text: string): void {
		const session = this.sessions.get(id);
		if (!session || session.status !== 'running') return;
		session.settlement?.render(text);
		const screen = startupScreen(text, session.agentKind, session.runtime?.pendingPicker?.(session))
			?? session.runtime?.startup?.(session);
		const prompt = agents[session.agentKind].visiblePrompt;
		if (prompt && session.capabilities?.hooks && session.blockedByHookAt === undefined) {
			if (!screen && prompt.test(text)) {
				session.pendingPrompt ??= Date.now();
			} else {
				retireVisiblePrompt(session);
			}
		}
		if (screen === session.startupScreen) return;
		session.startupScreen = screen;
		session.readiness = undefined;
		if (screen) {
			this.updateSessionActivity(id, 'screen-blocked');
			this.plugin.notifyTerminal(id, 'action_needed', screen);
		} else {
			this.updateSessionActivity(id, 'screen-unblocked');
			// Replay only an observed title. Dismissal itself says nothing about readiness.
			if (!session.capabilities?.readiness) return;
			if (session.titleState === 'idle') this.updateSessionActivity(id, 'osc-idle');
			if (session.titleState === 'working') this.updateSessionActivity(id, 'osc-working');
		}
	}

	/**
	 * Apply an observed activity event (OSC title prefix or hook) through the
	 * transition rules in AgentActivity.ts. No-ops when the state does not
	 * change: while working, the spinner retitles at high frequency and must
	 * not trigger a sidebar re-render per frame.
	 */
	updateSessionActivity(
		sessionId: string,
		event: AgentActivityEvent,
		options: ActivityOptions = {}
	): void {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		const wasQuestion = session.blockedByQuestionHook;
		const permission = session.screenPermission;
		applyActivity(session, event, options, this.getReplyMode(sessionId), () => this.notifyChange());
		if (permission && !session.screenPermission) this.plugin.outputMonitor.answerPermission(sessionId);
		if (wasQuestion && !session.blockedByQuestionHook && !options.permission) {
			this.plugin.outputMonitor.retireQuestion(sessionId);
		}
	}

	updateSessionHeader(sessionId: string, headerText: string): void {
		const session = this.sessions.get(sessionId);
		if (session && session.headerText !== headerText) {
			session.headerText = headerText;
			this.notifyChange();
		}
	}

	private lastOutputNotifyTimer: ReturnType<typeof setTimeout> | null = null;

	updateSessionLastOutput(sessionId: string, line: string): void {
		const session = this.sessions.get(sessionId);
		if (session && session.lastOutputLine !== line) {
			session.lastOutputLine = line;
			// Throttle notifyChange for last-output updates to avoid sidebar flicker
			if (!this.lastOutputNotifyTimer) {
				this.lastOutputNotifyTimer = setTimeout(() => {
					this.lastOutputNotifyTimer = null;
					this.notifyChange();
				}, 500);
			}
		}
	}

	updateSessionFontSize(sessionId: string, fontSize: number): void {
		const session = this.sessions.get(sessionId);
		if (session) {
			session.fontSize = fontSize;
		}
	}
}
