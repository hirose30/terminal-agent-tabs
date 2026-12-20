import type { CodexRuntime } from '../agents/CodexRuntime';
import { screenActivity } from '../ActivitySignals';
import { prepareManagedHooks } from '../ManagedHooks';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionManager } from '../SessionManager';
import { TurnSettlement } from '../TurnSettlement';
import { agents } from '../agents';
import { launchCapabilities } from '../agents/hooks';
import { DEFAULT_SETTINGS, type Session } from '../types';
import { parseHookLine, type HookEvent } from '../HookEventMonitor';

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
	const notifyTerminal = vi.fn();
	const manager = Object.assign(Object.create(SessionManager.prototype), {
		runtimes: new Map(), pluginDir: '/missing-tat-plugin', changeListeners: new Set(), sessions: new Map([['tab', session]]),
		plugin: { settings: DEFAULT_SETTINGS, app: { vault: { getName: () => 'test' } },
			getEffectiveHookEventsFilePath: () => '/log', notifyTerminal }
	}) as SessionManager;
	const notify = vi.fn();
	const stop = (loggedAtMs: number, tatSessionId = 'tab') => manager.applyHook('tab', {
		notificationType: 'task_complete', source: 'stop', lastAssistantMessage: 'answer', loggedAtMs, tatSessionId
	} as HookEvent, notify);
	return { session, manager, notify, notifyTerminal, stop };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1000); });
afterEach(() => { vi.useRealTimers(); });

it.each(['\x1b\r','\r','/status\r'])('keeps idle and Stop through %j', input => {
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

it('restores readiness after startup Enter with an unchanged observed idle title', () => {
	const { manager, session } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	session.startupScreen = 'Confirmation: folder trust';
	session.agentActivity = 'blocked';
	manager.writeToSession('tab', '\r');
	manager.checkStartupScreen('tab', 'composer');
	expect(session.agentActivity).toBe('idle');
	expect(session.readiness?.deadline).toBe(2000);
});

it('commits A before starting B during the quiet period', () => {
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
	expect(session.settlement?.settled(1000, Date.now())).toBe(true);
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

it('keeps a Stop across startup confirmation and dismissal', () => {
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
	expect(session.agentActivity).toBe('idle');
	expect(session.settlement?.settled(session.agentActivityChangedAt!.getTime(), Date.now())).toBe(false);
	vi.advanceTimersByTime(1);
	expect(session.settlement?.settled(session.agentActivityChangedAt!.getTime(), Date.now())).toBe(true);
});

it('ignores a polled Grok UserPromptSubmit after its idle title without Stop logging', () => {
	const { manager, session, notify } = tab('grok');
	session.capabilities = launchCapabilities('grok', { ...DEFAULT_SETTINGS, hookLogStopEnabled: false });
	session.agentActivity = 'idle';
	session.titleState = 'idle';
	manager.writeToSession('tab', 'quick\r');
	manager.updateSessionActivity('tab', 'osc-working');
	vi.advanceTimersByTime(100);
	manager.updateSessionActivity('tab', 'osc-clear-idle');
	vi.advanceTimersByTime(10);
	const submit = parseHookLine(JSON.stringify({ hook: 'grok', hook_event_name: 'UserPromptSubmit',
		tat_session_id: 'tab', tat_logged_at: 1050 }));
	if (!submit) throw new Error('missing submission');
	manager.applyHook('tab', submit, notify);
	expect(session.agentActivity).toBe('idle');
	expect(session.agentActivityChangedAt?.getTime()).toBe(1100);
	expect(notify).not.toHaveBeenCalled();
});

it('does not apply A’s Stop cap to B’s idle or subsequent redraw', () => {
	const { manager, session, stop, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	vi.advanceTimersByTime(300);
	manager.writeToSession('tab', 'B\r');
	manager.updateSessionActivity('tab', 'osc-working');
	vi.advanceTimersByTime(1150);
	manager.updateSessionActivity('tab', 'osc-idle');
	vi.advanceTimersByTime(10);
	stop(1000);
	vi.advanceTimersByTime(40);
	expect(session.agentActivity).toBe('idle');
	expect(session.settlement?.settled(2450, Date.now())).toBe(false);
	expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
	expect(notify).toHaveBeenCalledOnce();
	vi.advanceTimersByTime(100);
	session.settlement?.render('last line of B');
	vi.advanceTimersByTime(249);
	expect(session.agentActivity).toBe('idle');
	expect(session.settlement?.settled(session.agentActivityChangedAt!.getTime(), Date.now())).toBe(false);
	vi.advanceTimersByTime(1);
	expect(session.settlement?.settled(session.agentActivityChangedAt!.getTime(), Date.now())).toBe(true);
});

it('preserves A’s delayed completion across B’s approval and Stop replay', () => {
	const { manager, session, stop, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	vi.advanceTimersByTime(100);
	manager.writeToSession('tab', 'B\r');
	manager.updateSessionActivity('tab', 'osc-working');
	stop(1000);
	vi.advanceTimersByTime(10);
	manager.updateSessionActivity('tab', 'hook-blocked');
	stop(1000);
	vi.runAllTimers();
	expect(session.agentActivity).toBe('blocked');
	expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
	expect(session.lastReply?.endedAt).toBe(new Date(1000).toISOString());
	expect(notify).toHaveBeenCalledOnce();
});

it.each(['unknown','working'] as const)('waits for positive readiness after dismissal into %s', state => {
	const { manager, session } = tab();
	session.startupScreen = 'Confirmation: folder trust';
	session.agentActivity = 'blocked';
	session.titleState = undefined;
	if (state === 'working') manager.updateSessionActivity('tab', 'osc-working');
	manager.checkStartupScreen('tab', '');
	vi.advanceTimersByTime(6000);
	expect(session.agentActivity).toBe(state);
	expect(session.titleState).toBe(state === 'working' ? 'working' : undefined);
	expect(session.readiness).toBeUndefined();
	manager.updateSessionActivity('tab', 'osc-idle');
	vi.runAllTimers();
	expect(session.agentActivity).toBe('idle');
	expect(session.readiness?.deadline).toBeDefined();
});

it('ignores delayed submission even when a quick turn only emitted an idle title', () => {
	const { manager, session } = tab('grok');
	session.agentActivity = 'idle';
	session.titleState = 'idle';
	manager.writeToSession('tab', 'quick\r');
	vi.advanceTimersByTime(100);
	manager.updateSessionActivity('tab', 'osc-clear-idle');
	manager.updateSessionActivity('tab', 'osc-working', { hook: true, loggedAtMs: 1050 });
	expect(session.agentActivity).toBe('idle');
});

it('retains a genuine idle title after a buffered spinner and an earlier Stop', () => {
	const { manager, session, stop } = tab();
	session.agentActivityChangedAt = new Date(995);
	stop(990);
	vi.advanceTimersByTime(100);
	manager.updateSessionActivity('tab', 'osc-idle');
	vi.runAllTimers();
	expect(session.agentActivity).toBe('idle');
});

it('keeps a late Codex rollout completion independent of B’s approval', () => {
	const { manager, session, notifyTerminal } = tab('codex');
	manager.updateSessionActivity('tab', 'osc-clear-idle');
	vi.advanceTimersByTime(300);
	manager.writeToSession('tab', 'B\r');
	manager.updateSessionActivity('tab', 'osc-working');
	const runtime = manager['runtimeFor'](agents.codex) as CodexRuntime;
	runtime['host'].complete(session, 'A', 1000);
	expect(notifyTerminal).toHaveBeenCalledWith('tab', 'task_complete', 'A');
	expect(session.agentActivity).toBe('working');
	expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
	manager.updateSessionActivity('tab', 'osc-blocked');
	vi.runAllTimers();
	expect(session.agentActivity).toBe('blocked');
	runtime['host'].complete(session, undefined, 1400);
	expect(session.agentActivity).toBe('idle');
	expect(session.lastTurnEndedAt?.getTime()).toBe(1400);
	expect(notifyTerminal).toHaveBeenCalledOnce();
});

it('records delayed A while B’s newer Stop is already recorded without replacing B’s reply', () => {
	const { manager, session, stop, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	vi.advanceTimersByTime(300);
	manager.writeToSession('tab', 'B\r');
	manager.updateSessionActivity('tab', 'osc-working');
	vi.advanceTimersByTime(300);
	stop(1600);
	stop(1000);
	stop(1000);
	expect(session.lastReply?.endedAt).toBe(new Date(1600).toISOString());
	expect(session.agentActivity).toBe('idle');
	expect(session.lastTurnEndedAt?.getTime()).toBe(1600);
	expect(notify).toHaveBeenCalledTimes(2);
});

it.each(['before', 'after'])('keeps queued Claude B working when A’s Stop is polled %s B’s spinner', order => {
	const { manager, session, stop, notify } = tab();
	vi.advanceTimersByTime(1000);
	manager.writeToSession('tab', 'queued B');
	manager.writeToSession('tab', '\r');
	vi.advanceTimersByTime(80);
	manager.updateSessionActivity('tab', 'osc-working');
	vi.advanceTimersByTime(2920);
	if (order === 'before') stop(5000);
	vi.advanceTimersByTime(80);
	manager.updateSessionActivity('tab', 'osc-working');
	if (order === 'after') stop(5000);
	vi.advanceTimersByTime(1500);
	expect(session.agentActivity).toBe('working');
	expect(session.lastTurnEndedAt?.getTime()).toBe(5000);
	expect(notify).toHaveBeenCalledOnce();
	stop(6500);
	manager.updateSessionActivity('tab', 'osc-idle');
	vi.runAllTimers();
	expect(session.agentActivity).toBe('idle');
	expect(session.lastTurnEndedAt?.getTime()).toBe(6500);
	expect(notify).toHaveBeenCalledTimes(2);
});

it('does not treat a pre-Stop spinner as acceptance of a queued prompt', () => {
	const { manager, session, stop, notify } = tab();
	manager.writeToSession('tab', '\r');
	vi.advanceTimersByTime(80);
	manager.updateSessionActivity('tab', 'osc-working');
	vi.advanceTimersByTime(20);
	stop(1100);
	vi.runAllTimers();
	expect(session.agentActivity).toBe('idle');
	expect(notify).toHaveBeenCalledOnce();
});

it('uses the new spinner after a brief idle as the start of queued B', () => {
	const { manager, session, stop, notify } = tab();
	manager.writeToSession('tab', 'queued B\r');
	vi.advanceTimersByTime(50);
	manager.updateSessionActivity('tab', 'osc-working');
	vi.advanceTimersByTime(100);
	manager.updateSessionActivity('tab', 'osc-idle');
	vi.advanceTimersByTime(50);
	manager.updateSessionActivity('tab', 'osc-working');
	stop(1140);
	vi.runAllTimers();
	expect(session.agentActivity).toBe('working');
	expect(notify).toHaveBeenCalledOnce();
});

it('keeps queued B’s idle deadline when the poll trails both spinners and the final title', () => {
	const { manager, session, stop, notify } = tab();
	manager.writeToSession('tab', 'queued B\r');
	vi.advanceTimersByTime(50);
	manager.updateSessionActivity('tab', 'osc-working');
	vi.advanceTimersByTime(200);
	manager.updateSessionActivity('tab', 'osc-working');
	vi.advanceTimersByTime(1200);
	manager.updateSessionActivity('tab', 'osc-idle');
	stop(1100);
	vi.advanceTimersByTime(249);
	expect(session.agentActivity).toBe('idle');
	expect(session.settlement?.settled(2450, Date.now())).toBe(false);
	expect(session.lastTurnEndedAt?.getTime()).toBe(1100);
	expect(notify).toHaveBeenCalledOnce();
	vi.advanceTimersByTime(1);
	expect(session.agentActivity).toBe('idle');
});

it('starts Grok on SessionStart and UserPromptSubmit in the same poll', () => {
	const { manager, session, notify } = tab('grok');
	session.agentActivity = 'idle';
	session.titleState = 'idle';
	vi.setSystemTime(1500);
	for (const [hook_event_name, tat_logged_at] of [['SessionStart', 1000], ['UserPromptSubmit', 1200]]) {
		const event = parseHookLine(JSON.stringify({ hook: 'grok', tat_session_id: 'tab', hook_event_name, tat_logged_at }));
		manager.applyHook('tab', event!, notify);
	}
	expect(session.agentActivity).toBe('working');
	expect(session.agentActivityChangedAt?.getTime()).toBe(1200);
});

it('polls and finishes agy after a digit approval and a fast command', () => {
	const { manager, session, notify } = tab('agy');
	session.createdAt = new Date(0);
	session.conversation = { onCaptured: vi.fn() };
	manager.updateSessionActivity('tab', 'screen-blocked');
	manager.writeToSession('tab', '1');
	vi.setSystemTime(2250);
	const poll = vi.fn();
	const signal = screenActivity(session, { kind: 'screen', screen: 'idle' }, poll);
	manager.updateSessionActivity('tab', signal!);
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'agy', hookEventName: 'Stop',
		tat_session_id: 'tab', tat_logged_at: 2050, conversationId: '12345678-1234-1234-1234-123456789abc',
		terminationReason: 'NO_TOOL_CALL' }))!, notify);
	vi.runAllTimers();
	expect(session.agentActivity).toBe('idle');
	expect(poll).toHaveBeenCalledOnce();
	expect(notify).toHaveBeenCalledOnce();
});

it('alerts once for delayed A after B ended without rolling back the latest end', () => {
	const { session, stop, notify } = tab();
	vi.setSystemTime(1600);
	stop(1600);
	vi.advanceTimersByTime(500);
	stop(1000);
	stop(1000);
	expect(notify).toHaveBeenCalledTimes(2);
	expect(session.lastTurnEndedAt?.getTime()).toBe(1600);
});

it.each(['before', 'after'])('tracks Claude B and C queued during A with Stops %s the next spinner', order => {
	const { manager, session, stop, notify } = tab();
	for (const prompt of ['B', 'C']) {
		vi.advanceTimersByTime(100);
		manager.writeToSession('tab', prompt + '\r');
		manager.updateSessionActivity('tab', 'osc-working');
	}
	for (const end of [2000, 3000]) {
		if (order === 'before') {
			vi.setSystemTime(end);
			stop(end);
			expect(session.agentActivity).toBe('idle');
		}
		vi.setSystemTime(end + 80);
		manager.updateSessionActivity('tab', 'osc-working');
		if (order === 'after') stop(end);
		vi.advanceTimersByTime(300);
		expect(session.agentActivity).toBe('working');
		expect(session.lastTurnEndedAt?.getTime()).toBe(end);
	}
	vi.setSystemTime(4000);
	stop(4000);
	expect(session.agentActivity).toBe('idle');
	expect(notify).toHaveBeenCalledTimes(3);
});

it('keeps the agy interrupt time and alerts once for an earlier Stop on the first poll', () => {
	const { manager, session, notify } = tab('agy');
	session.createdAt = new Date(0);
	session.conversation = { onCaptured: vi.fn() };
	manager.updateSessionActivity('tab', 'hook-stop');
	const event = parseHookLine(JSON.stringify({ hook: 'agy', hookEventName: 'Stop', tat_session_id: 'tab',
		tat_logged_at: 900, conversationId: '12345678-1234-1234-1234-123456789abc', terminationReason: 'NO_TOOL_CALL' }));
	manager.applyHook('tab', event!, notify);
	manager.applyHook('tab', event!, notify);
	expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
	expect(notify).toHaveBeenCalledOnce();
});
