import { prepareManagedHooks } from '../ManagedHooks';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionManager } from '../SessionManager';
import { TurnSettlement } from '../TurnSettlement';
import { agents } from '../agents';
import { launchCapabilities } from '../agents/hooks';
import { DEFAULT_SETTINGS, type Session } from '../types';
import type { HookEvent } from '../HookEventMonitor';

vi.mock('obsidian', () => ({ Notice: class {} }));
vi.mock('../ManagedHooks', () => ({ prepareManagedHooks: vi.fn(() => ({ env: {} })) }));

// Exercise the PTY, hook and startup wiring without constructing a vault or spawning a shell.
function tab(agentKind: Session['agentKind'] = 'claude', hooks = true) {
	const session = { sessionId: 'tab', agentKind, status: 'running', agentActivity: 'working',
		titleState: 'working', agentActivityChangedAt: new Date(100),
		process: { stdin: { write: vi.fn() } },
		capabilities: launchCapabilities(agentKind, DEFAULT_SETTINGS, hooks),
		settlement: new TurnSettlement(agents[agentKind].settle!)
	} as unknown as Session;
	const manager = Object.assign(Object.create(SessionManager.prototype), {
		pluginDir: '/missing-tat-plugin', changeListeners: new Set(), sessions: new Map([['tab', session]]),
		plugin: { settings: DEFAULT_SETTINGS, app: { vault: { getName: () => 'test' } },
			getEffectiveHookEventsFilePath: () => '/log', notifyTerminal: vi.fn() }
	}) as SessionManager;
	const notify = vi.fn();
	const stop = (loggedAtMs: number, tatSessionId = 'tab') => manager.applyHook('tab', {
		notificationType: 'task_complete', source: 'stop', lastAssistantMessage: 'answer', loggedAtMs, tatSessionId
	} as HookEvent, notify);
	return { session, manager, notify, stop };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1000); });
afterEach(() => { vi.useRealTimers(); });

it.each(['\x1b\r','\r','/status\r'])('keeps pending idle and Stop through %j', input => {
	const { manager, session, stop, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	stop(990);
	manager.writeToSession('tab', input);
	vi.runAllTimers();
	expect(session.agentActivity).toBe('idle');
	expect(session.titleState).toBe('idle');
	expect(session.lastTurnEndedAt?.getTime()).toBe(990);
	expect(notify).toHaveBeenCalledOnce();
});

it('restores readiness after startup Enter with no fresh title', () => {
	const { manager, session } = tab();
	session.titleState = undefined;
	session.startupScreen = 'Confirmation: folder trust';
	session.agentActivity = 'blocked';
	manager.writeToSession('tab', '\r');
	manager.checkStartupScreen('tab', 'composer');
	expect(session.agentActivity).toBe('idle');
	expect(session.readiness?.deadline).toBe(2000);
});

it('commits A before starting B during settlement', () => {
	const { manager, session, stop, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	stop(990);
	manager.writeToSession('tab', 'next\r');
	manager.updateSessionActivity('tab', 'osc-working');
	expect(session.lastTurnEndedAt?.getTime()).toBe(990);
	expect(notify).toHaveBeenCalledOnce();
	expect(session.agentActivity).toBe('working');
});

it('records delayed Stop A once without finishing B', () => {
	const { manager, session, stop, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	manager.writeToSession('tab', 'next\r');
	vi.advanceTimersByTime(10);
	manager.updateSessionActivity('tab', 'osc-working');
	stop(990);
	stop(990);
	vi.runAllTimers();
	expect(session.agentActivity).toBe('working');
	expect(session.lastTurnEndedAt?.getTime()).toBe(990);
	expect(session.lastReply?.endedAt).toBe(new Date(990).toISOString());
	expect(notify).toHaveBeenCalledOnce();
});

it('keeps completion when a buffered spinner follows the relay timestamp', () => {
	const { session, stop, notify } = tab();
	session.agentActivityChangedAt = new Date(999);
	stop(990);
	vi.runAllTimers();
	expect(session.lastTurnEndedAt?.getTime()).toBe(990);
	expect(notify).toHaveBeenCalledOnce();
});

it('settles Claude after 250 ms despite cosmetic footer updates', () => {
	const { session, stop } = tab();
	const frame = 'answer\n─────\n❯\n─────\n  ◆ccpr|Opus 5.5|';
	session.settlement?.render(frame + '10%\n  ⏵⏵ auto mode on ◉ xhigh · /effort');
	stop(1000);
	vi.advanceTimersByTime(180);
	session.settlement?.render(frame + '11%\n  ⏵⏵ auto mode on');
	vi.advanceTimersByTime(70);
	expect(session.agentActivity).toBe('idle');
	expect(agents.claude.settle?.maxSettleMs).toBe(1500);
});

it.each(['agy','grok'] as const)('disables %s hooks without a relay', kind => {
	const { manager } = tab(kind);
	const launch = manager['getSpawnEnv']('tab', { id: kind, executablePath: kind, displayName: kind,
		defaultArgs: [], resumeArgs: [], supportsResume: true });
	expect(launch.capabilities).toMatchObject({ hooks: false, completion: false, reply: 'unsupported' });
});

it.each(['agy','grok'] as const)('delivers legacy fallback notifications without updating hooks-off %s', kind => {
	const { session, stop, notify } = tab(kind, false);
	stop(1000, 'gone');
	vi.runAllTimers();
	expect(notify).toHaveBeenCalledOnce();
	expect(session.agentActivity).toBe('working');
	expect(session.lastTurnEndedAt).toBeUndefined();
});

it('protects an accepted submission even when the spinner never went idle', () => {
	const { manager, session, stop, notify } = tab();
	manager.writeToSession('tab', 'next\r');
	manager.updateSessionActivity('tab', 'osc-working');
	stop(990);
	vi.runAllTimers();
	expect(session.agentActivity).toBe('working');
	expect(session.lastTurnEndedAt?.getTime()).toBe(990);
	expect(notify).toHaveBeenCalledOnce();
});

it('keeps a pending Stop across startup confirmation and dismissal', () => {
	const { manager, session, stop, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	stop(990);
	manager.checkStartupScreen('tab', 'Do you trust the contents of this directory?\n Yes, proceed       y\n No, quit       n');
	expect(session.agentActivity).toBe('blocked');
	manager.writeToSession('tab', '\r');
	manager.checkStartupScreen('tab', 'composer');
	vi.runAllTimers();
	expect(session.agentActivity).toBe('idle');
	expect(session.lastTurnEndedAt?.getTime()).toBe(990);
	expect(notify).toHaveBeenCalledOnce();
});

it('keeps late Stop metadata separate from the next idle signal', () => {
	const { manager, session, stop, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	manager.writeToSession('tab', 'next\r');
	manager.updateSessionActivity('tab', 'osc-working');
	stop(990);
	vi.advanceTimersByTime(50);
	manager.updateSessionActivity('tab', 'osc-idle');
	vi.runAllTimers();
	expect(session.agentActivity).toBe('idle');
	expect(session.lastTurnEndedAt?.getTime()).toBe(990);
	expect(notify).toHaveBeenCalledOnce();
});

it.each(['agy','grok'] as const)('falls back when installing %s hooks fails', kind => {
	const { manager } = tab(kind);
	manager['pluginDir'] = process.cwd();
	vi.mocked(prepareManagedHooks).mockImplementationOnce(() => { throw new Error('conflict'); });
	const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		const launch = manager['getSpawnEnv']('tab', { id: kind, executablePath: kind, displayName: kind,
			defaultArgs: [], resumeArgs: [], supportsResume: true });
		expect(warning).toHaveBeenCalledOnce();
		expect(launch.capabilities).toMatchObject({ hooks: false, completion: false, reply: 'unsupported' });
		expect(launch.env[agents[kind].hooks!.managed!.relay]).toBeUndefined();
	} finally {
		warning.mockRestore();
	}
});

it('extends the Claude quiet interval for a real change above the footer', () => {
	const { session, stop } = tab();
	const footer = '\n─────\n❯\n─────\n  ◆ccpr|Opus 5.5|\n  ⏵⏵ auto mode on';
	session.settlement?.render('partial' + footer);
	stop(1000);
	vi.advanceTimersByTime(180);
	session.settlement?.render('complete' + footer);
	vi.advanceTimersByTime(249);
	expect(session.agentActivity).toBe('working');
	vi.advanceTimersByTime(1);
	expect(session.agentActivity).toBe('idle');
});
