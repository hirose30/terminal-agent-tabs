/**
 * Monitors terminal output to extract meaningful status information
 * and detect notification-worthy events (like permission prompts).
 *
 * Legacy rules inspect stripped recent output. CLI-specific rules inspect the
 * rendered xterm screen after output settles, so full-screen TUI redraws do
 * not leave stale prompt text behind.
 */

import { schedule } from './Timer';
import { definition } from './agents';
import { matchRule, regions } from './agents/rules';

export type OutputEvent =
	| { kind: 'screen'; screen: 'idle' | 'working' | 'interrupted' }
	| { kind: 'action_needed'; message: string; agentActivity?: 'blocked'; permission?: boolean; questionKeys?: readonly string[] }
	| { kind: 'activity_update'; agentActivity: 'unblocked' }
	| { kind: 'task_complete'; message: string }
	| { kind: 'status_update'; message: string };

/** Return false to retry a guarded event on the next sample. */
export type OutputEventCallback = (sessionId: string, event: OutputEvent) => boolean | void;

/** CLI-specific visible-screen rules. Unknown CLIs keep the legacy text checks only. */
export type OutputDetectionProfile = import('./AgentProfile').ResolvedAgentKind | 'generic';

export interface OutputFeedContext {
	/** Actual tab kind, even when notifications use a fallback profile. */
	agentKind?: import('./AgentProfile').ResolvedAgentKind;
	profile: OutputDetectionProfile;
	hooks?: boolean;
	/** Report prompt transitions separately from debounced notifications. */
	onPrompt?: (blocked: boolean) => boolean | void;
	/** Read the current active xterm screen after output has settled. */
	getVisibleText?: () => string;
}

/** Strip ANSI escape sequences from text. */
function stripAnsi(text: string): string {
	/* eslint-disable no-control-regex -- ANSI stripping requires control character literals (\x1b ESC, \x07 BEL, etc.) */
	return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')  // OSC sequences
		.replace(/\x1b[()][0-9A-Za-z]/g, '')                  // charset switches
		.replace(/\x1b[=>]/g, '')                              // keypad modes
		.replace(/\x1b\[[?]?[0-9;]*[hlrs]/g, '')              // mode set/reset
		.replace(/[\x00-\x08\x0e-\x1f]/g, '');                // control characters (keep \t \n \r)
	/* eslint-enable no-control-regex -- end of ANSI stripping block */
}

export class OutputMonitor {
	private sessionBuffers: Map<string, {
		lastLine: string;
		lastLines: string[];
		hooks: boolean;
		blocked: boolean | 'question';
		sampledPrompt?: boolean;
		idleComposer?: RegExp;
		agentKind?: OutputFeedContext['agentKind'];
		permission?: { screen: string; answered: boolean };
		onPrompt?: OutputFeedContext['onPrompt'];
		sampleTimer: (() => void) | null;
		lastNotifiedPattern: string;
		idleTimer: (() => void) | null;
		profile: OutputDetectionProfile;
		getVisibleText?: () => string;
	}> = new Map();

	private readonly questions = new Map<string, string[]>();
	private listeners: Set<OutputEventCallback> = new Set();
	private maxLastLines = 5;

	onEvent(callback: OutputEventCallback): () => void {
		this.listeners.add(callback);
		return () => { this.listeners.delete(callback); };
	}

	/** Feed terminal output data for a session. */
	feed(sessionId: string, rawData: string, context?: OutputFeedContext): void {
		let buf = this.sessionBuffers.get(sessionId);
		if (!buf) {
			buf = {
				lastLine: '',
				lastLines: [],
				hooks: context?.hooks ?? true,
				blocked: false,
				sampleTimer: null,
				lastNotifiedPattern: '',
				idleTimer: null,
				profile: context?.profile ?? 'generic',
				getVisibleText: context?.getVisibleText,
			};
			this.sessionBuffers.set(sessionId, buf);
		}
		if (context) {
			buf.profile = context.profile;
			buf.agentKind = context.agentKind;
			buf.idleComposer = definition(context.agentKind ?? context.profile).idleComposer;
			buf.onPrompt = context.onPrompt;
			buf.hooks = context.hooks ?? true;
			buf.getVisibleText = context.getVisibleText;
		}

		// Codex rewrites its title about every second while a prompt is open (measured on codex-cli 0.172.0–0.179.0).
		// eslint-disable-next-line no-control-regex -- Match complete OSC sequences with BEL or ST terminators only.
		if (rawData.length > 0 && rawData.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') === '') return;

		// Strip ANSI and extract lines
		const clean = stripAnsi(rawData);
		const lines = clean.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l.length > 0);

		if (lines.length > 0) {
			// Update last lines buffer
			buf.lastLines.push(...lines);
			if (buf.lastLines.length > this.maxLastLines) {
				buf.lastLines = buf.lastLines.slice(-this.maxLastLines);
			}
			buf.lastLine = lines[lines.length - 1];
		} else if (!buf.getVisibleText) {
			return;
		}

		this.sample(sessionId);
		const delay = definition(buf.profile).screenDelayMs;
		if (!delay) return;
		buf.idleTimer?.();
		buf.idleTimer = schedule(() => {
			buf.idleTimer = null;
			this.checkPatterns(sessionId, true);
		}, delay);
	}

	/** Throttle with a trailing sample of the parsed screen, even during streaming. */
	sample(sessionId: string, rendered?: string): void {
		const buf = this.sessionBuffers.get(sessionId);
		if (!buf) return;
		// Typing can replace the empty composer before the trailing sample.
		if (rendered !== undefined && buf.hooks && buf.idleComposer?.test(regions(rendered).lines)) {
			this.emit(sessionId, { kind: 'screen', screen: 'idle' });
		}
		// Preserve even a single parsed working frame between trailing samples.
		if (rendered !== undefined && !buf.hooks && !definition(buf.profile).screenDelayMs) {
			this.checkPatterns(sessionId, false, rendered);
		}
		if (buf.sampleTimer) return;
		buf.sampleTimer = schedule(() => {
			buf.sampleTimer = null;
			this.checkPatterns(sessionId, false);
		}, 250);
	}

	/** Get the last meaningful output line for a session. */
	getLastLine(sessionId: string): string {
		return this.sessionBuffers.get(sessionId)?.lastLine || '';
	}

	/** The hook can arrive before the first terminal output or after the dialog was drawn. */
	rememberQuestions(sessionId: string, texts: string[]): void {
		const previous = this.questions.get(sessionId) ?? [];
		this.questions.set(sessionId, previous.concat(texts).slice(-8));
	}

	/** Discard buffered option lines before the next delayed action sample. */
	retireQuestion(sessionId: string): void {
		const buf = this.sessionBuffers.get(sessionId);
		if (!buf) return;
		buf.lastLines = [];
	}

	/** Allow the next command to use the same approval wording, even if the
	 * two dialogs replace each other between samples. Ignore the old frame. */
	answerPermission(sessionId: string): void {
		const buf = this.sessionBuffers.get(sessionId);
		if (!buf?.permission) return;
		buf.permission.answered = true;
		buf.lastLines = [];
	}

	/** A second approval can replace the first between two samples. */
	answerPrompt(sessionId: string, data: string): void {
		const buf = this.sessionBuffers.get(sessionId);
		// Selecting or editing an answer can leave the same dialog visible.
		if (!buf || buf.blocked === 'question' || (!buf.blocked && !buf.sampledPrompt)) return;
		if (data !== '\r' && data !== '\x1b' && data !== '\x03') {
			if (!/^\d$/.test(data)) return;
			// A prior menu can remain visible above the current field.
			const agent = definition(buf.profile);
			const screen = buf.getVisibleText?.() ?? '';
			const input = regions(agent.promptRegion?.(screen) ?? screen);
			if (!matchRule(agent.screens, input, buf.hooks)?.numbered) return;
		}
		buf.blocked = false;
		buf.sampledPrompt = false;
		buf.lastNotifiedPattern = '';
	}

	/** Clean up when a session is destroyed. */
	removeSession(sessionId: string): void {
		const buf = this.sessionBuffers.get(sessionId);
		buf?.idleTimer?.();
		buf?.sampleTimer?.();
		this.sessionBuffers.delete(sessionId);
		this.questions.delete(sessionId);
	}

	private checkPatterns(sessionId: string, settled: boolean, rendered?: string): void {
		const buf = this.sessionBuffers.get(sessionId);
		if (!buf) return;
		let text = '';
		try {
			text = rendered ?? buf.getVisibleText?.() ?? '';
		} catch {
			// The tab may have closed while the sample was pending.
		}
		const agent = definition(buf.profile);
		const recent = buf.lastLines.join('\n');
		const screen = rendered ?? (buf.getVisibleText ? text : recent);
		const input = regions(agent.promptRegion?.(screen) ?? screen, recent);
		const questions = this.questions.get(sessionId);
		if (questions) {
			input.recentActions = buf.lastLines.filter(line =>
				!questions.some(text => line.includes(text))).join('\n');
		}
		// A fallback profile supplies generic notifications, but the actual
		// agent still owns its rendered permission dialogs.
		const actual = buf.agentKind ? definition(buf.agentKind) : agent;
		const renderedRule = matchRule(actual.screens, input, buf.hooks);
		const rule = actual === agent || renderedRule?.outcome.type === 'screen'
			? renderedRule : matchRule(agent.screens, input, buf.hooks);
		const outcome = rule?.outcome;
		if (rendered !== undefined && !(outcome?.type === 'screen' && outcome.state === 'working')) return;
		// A structured approval is actionable on the first sample. Never replay
		// its option text through the delayed generic notification rules.
		if (outcome?.type === 'screen' && outcome.permission) {
			const pattern = outcome.message;
			const message = typeof pattern === 'string' ? pattern : (pattern && input.lines.match(pattern)?.[0]) ?? '';
			buf.lastLines = [];
			if (buf.permission && (!buf.permission.answered || buf.permission.screen === input.lines)) return;
			if (this.emit(sessionId, { kind: 'action_needed', agentActivity: 'blocked', permission: true, message })) {
				buf.permission = { screen: input.lines, answered: false };
				buf.lastNotifiedPattern = '';
			}
			return;
		}
		if (buf.permission !== undefined) {
			// Navigation or a partial redraw can temporarily hide the selected row.
			if (!buf.permission.answered) {
				buf.lastLines = [];
				return;
			}
			buf.permission = undefined;
		}
		const blocked = outcome?.type === 'screen' && outcome.state === 'blocked';
		if (agent.screenDelayMs && !settled) {
			if (buf.hooks && buf.idleComposer?.test(input.lines)) {
				this.emit(sessionId, { kind: 'screen', screen: 'idle' });
			}
			// Prompt state can change during redraws. Preserve the original
			// quiet threshold for the notification and sound.
			if (!!buf.sampledPrompt !== blocked && buf.onPrompt?.(blocked) === false) return;
			buf.sampledPrompt = blocked;
			return;
		}
		const question = outcome?.type === 'screen' && outcome.questionKeys;
		if (buf.blocked === 'question' ? !question : buf.blocked && !blocked && outcome?.type !== 'screen') {
			if (!this.emit(sessionId, { kind: 'activity_update', agentActivity: 'unblocked' })) return;
			buf.blocked = false;
		}
		const key = rule?.id ?? '';
		if (key === buf.lastNotifiedPattern) return;
		let accepted = true;
		if (outcome?.type === 'notify') {
			accepted = this.emit(sessionId, { kind: outcome.notification, message: buf.lastLine });
		} else if (outcome?.type === 'screen') {
			if (outcome.state === 'blocked') {
				const pattern = outcome.message;
				const message = typeof pattern === 'string' ? pattern
					: pattern && (input.lines.match(pattern)?.[0] ?? input.flat.match(pattern)?.[0]);
				accepted = this.emit(sessionId, { kind: 'action_needed', message: message ?? '', agentActivity: 'blocked',
					...(question && { questionKeys: question }) });
			} else {
				accepted = this.emit(sessionId, { kind: 'screen', screen: outcome.interrupt ? 'interrupted' : outcome.state });
			}
		}
		buf.lastNotifiedPattern = accepted ? key : '';
		if (accepted) buf.blocked = question ? 'question' : blocked;
	}

	private emit(sessionId: string, event: OutputEvent): boolean {
		let accepted = true;
		for (const cb of this.listeners) {
			try { if (cb(sessionId, event) === false) accepted = false; } catch { /* ignore */ }
		}
		return accepted;
	}

	destroy(): void {
		for (const buf of this.sessionBuffers.values()) {
			buf.idleTimer?.();
			buf.sampleTimer?.();
		}
		this.sessionBuffers.clear();
		this.questions.clear();
		this.listeners.clear();
	}
}
