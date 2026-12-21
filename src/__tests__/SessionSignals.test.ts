import { readFileSync } from 'fs';
import { toPublicSessionInfo } from '../PublicApi';
import { OutputMonitor } from '../OutputMonitor';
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
		plugin: { outputMonitor: new OutputMonitor(), settings: DEFAULT_SETTINGS, app: { vault: { getName: () => 'test' } },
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

it('preserves A’s delayed completion across B’s approval', () => {
	const { manager, session, stop, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	vi.advanceTimersByTime(100);
	manager.writeToSession('tab', 'B\r');
	manager.updateSessionActivity('tab', 'osc-working');
	stop(1000);
	vi.advanceTimersByTime(10);
	manager.updateSessionActivity('tab', 'hook-blocked');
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
	expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
	expect(notify).toHaveBeenCalledOnce();
});

it.each(['Stop', 'idle title'])('keeps Claude working across a delayed permission until %s', end => {
	const { manager, session, notify, stop } = tab();
	vi.setSystemTime(1100);
	manager.writeToSession('tab', '1');
	vi.setSystemTime(1200);
	manager.updateSessionActivity('tab', 'osc-working');
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'Notification', notification_type: 'permission_prompt',
		tat_session_id: 'tab', tat_logged_at: 1000 }))!, notify);
	expect(notify).toHaveBeenCalledOnce();
	expect(session.agentActivity).toBe('working');
	stop(end === 'Stop' ? 1200 : 1150);
	if (end === 'idle title') manager.updateSessionActivity('tab', 'osc-idle');
	expect(session.agentActivity).toBe('idle');
	expect(notify).toHaveBeenCalledTimes(2);
});

it('delivers delayed agy Stop A without replacing the newer conversation B', () => {
	const { manager, session, notify } = tab('agy');
	const onCaptured = vi.fn();
	const id = '12345678-1234-1234-1234-123456789abc';
	session.createdAt = new Date(0);
	session.conversation = { onCaptured };
	const send = (hookEventName: string, conversationId: string, tat_logged_at: number) =>
		manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'agy', hookEventName, conversationId,
			tat_session_id: 'tab', tat_logged_at, initialNumSteps: 17, terminationReason: 'NO_TOOL_CALL' }))!, notify);
	vi.setSystemTime(1600);
	send('PreInvocation', id, 1500);
	const reply = Promise.resolve(null);
	session.conversation.reply = reply;
	send('Stop', id.replace('abc', 'def'), 1000);
	expect(notify).toHaveBeenCalledOnce();
	expect(session.conversation.id).toBe(id);
	expect(session.conversation.firstStep).toBe(17);
	expect(session.conversation.reply).toBe(reply);
	expect(onCaptured).toHaveBeenCalledOnce();
	expect(session.agentActivity).toBe('working');
	expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
});

it('delivers distinct hook rows at equal times without session history', () => {
	const { session, stop, notify } = tab();
	for (let i = 1; i <= 1000; i++) stop(2 * i);
	stop(1999);
	stop(1999);
	expect(notify).toHaveBeenCalledTimes(1002);
	expect(session).not.toHaveProperty('seenStops');
});

it('keeps AskUserQuestion blocked across buffered spinner and star titles', () => {
	const { manager, session, notify } = tab();
	vi.setSystemTime(1010);
	manager.updateSessionActivity('tab', 'osc-working');
	manager.updateSessionActivity('tab', 'osc-idle');
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'pre-tool-use', tool_name: 'AskUserQuestion',
		tat_session_id: 'tab', tat_logged_at: 1000 }))!, notify);
	expect(session.agentActivity).toBe('blocked');
	expect(notify).not.toHaveBeenCalled();
	manager.updateSessionActivity('tab', 'osc-working');
	expect(session.agentActivity).toBe('blocked');
	manager.updateSessionActivity('tab', 'osc-idle');
	expect(session.agentActivity).toBe('blocked');
});

it.each(['\x1b', '\r', 'pasted text'])('leaves Claude idle after %j before permission polling', input => {
	const { manager, session, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	vi.setSystemTime(1300);
	manager.writeToSession('tab', input);
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'Notification', notification_type: 'permission_prompt',
		tat_session_id: 'tab', tat_logged_at: 1000 }))!, notify);
	expect(notify).toHaveBeenCalledOnce();
	expect(session.agentActivity).toBe('idle');
});

it('does not treat focus reporting or same-time input as later user input', () => {
	const { manager, session } = tab();
	manager.writeToSession('tab', 'text');
	vi.setSystemTime(1100);
	manager.writeToSession('tab', '\x1b[I');
	manager.writeToSession('tab', '\x1b[O');
	manager.updateSessionActivity('tab', 'hook-blocked', { loggedAtMs: 1000, hook: true });
	expect(session.agentActivity).toBe('blocked');
});

it('keeps Grok working after input predating the permission poll', () => {
	const { manager, session, notify } = tab('grok');
	vi.setSystemTime(1300);
	manager.writeToSession('tab', '1');
	vi.setSystemTime(1400);
	manager.updateSessionActivity('tab', 'osc-working');
	vi.setSystemTime(1500);
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'grok', hook_event_name: 'Notification',
		notification_type: 'permission_prompt', tat_session_id: 'tab', tat_logged_at: 1000 }))!, notify);
	expect(notify).toHaveBeenCalledOnce();
	expect(session.agentActivity).toBe('working');
});

it('ignores an agy forced ask frame answered before sampling', () => {
	const { session, manager } = tab('agy');
	session.settlement?.render('Run this command?');
	vi.setSystemTime(1100);
	manager.writeToSession('tab', '1');
	const event = screenActivity(session, { kind: 'action_needed', agentActivity: 'blocked', message: 'approval' });
	if (event) manager.updateSessionActivity('tab', event);
	expect(session.agentActivity).toBe('working');
});

it('lets Stop clear a Claude digit approval despite the later star title', () => {
	const { manager, session, stop, notify } = tab();
	manager.updateSessionActivity('tab', 'hook-blocked', { hook: true, loggedAtMs: 1000 });
	manager.writeToSession('tab', '1');
	vi.setSystemTime(2020);
	manager.updateSessionActivity('tab', 'osc-idle');
	expect(session.agentActivity).toBe('blocked');
	stop(2000);
	expect(session.agentActivity).toBe('idle');
	expect(notify).toHaveBeenCalledOnce();
});

it.each(['Notification', 'StopCancelled', 'StopFailure'])('keeps Grok %s across a buffered spinner', hook_event_name => {
	const { manager, session, notify } = tab('grok');
	vi.setSystemTime(1010);
	manager.updateSessionActivity('tab', 'osc-working');
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'grok', tat_session_id: 'tab', hook_event_name,
		notification_type: 'permission_prompt', tat_logged_at: 1000 }))!, notify);
	expect(session.agentActivity).toBe(hook_event_name === 'Notification' ? 'blocked' : 'idle');
	expect(notify).toHaveBeenCalledTimes(hook_event_name === 'Notification' ? 1 : 0);
});

it.each(['interrupted', 'idle'] as const)('uses agy render time for a delayed %s sample before PreInvocation', screen => {
	const { manager, session, notify } = tab('agy');
	session.createdAt = new Date(0);
	session.conversation = { onCaptured: vi.fn() };
	if (screen === 'idle') session.agentActivity = 'unknown';
	vi.setSystemTime(2010);
	session.settlement!.render(screen);
	vi.setSystemTime(2150);
	manager.writeToSession('tab', 'next\r');
	vi.setSystemTime(2260);
	const event = screenActivity(session, { kind: 'screen', screen });
	manager.updateSessionActivity('tab', event!);
	expect(session.agentActivityChangedAt?.getTime()).toBe(2010);
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'agy', hookEventName: 'PreInvocation',
		tat_session_id: 'tab', tat_logged_at: 2200, initialNumSteps: 4,
		conversationId: '12345678-1234-1234-1234-123456789abc' }))!, notify);
	expect(session.agentActivity).toBe('working');
	expect(session.agentActivityChangedAt?.getTime()).toBe(2200);
	expect(session.conversation.firstStep).toBe(4);
	expect(session.lastTurnEndedAt?.getTime()).toBe(screen === 'interrupted' ? 2010 : undefined);
});

it('never reads a delayed agy Stop against the next invocation’s step boundary', () => {
	const { manager, session, notify } = tab('agy');
	session.createdAt = new Date(0);
	session.conversation = { onCaptured: vi.fn() };
	for (const [hookEventName, tat_logged_at, initialNumSteps] of [
		['PreInvocation', 1100, 0], ['PreInvocation', 2100, 4], ['Stop', 2000, 0]
	]) {
		manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'agy', hookEventName, tat_logged_at,
			tat_session_id: 'tab', initialNumSteps, terminationReason: 'NO_TOOL_CALL',
			conversationId: '12345678-1234-1234-1234-123456789abc' }))!, notify);
	}
	expect(session.conversation.reply).toBeUndefined();
	expect(session.conversation.firstStep).toBe(4);
	expect(session.agentActivity).toBe('working');
	expect(session.lastTurnEndedAt?.getTime()).toBe(2000);
	expect(notify).toHaveBeenCalledOnce();
});

it('lets agy PreInvocation override a later initial composer', () => {
	const { manager, session, notify } = tab('agy');
	session.createdAt = new Date(0);
	session.conversation = { onCaptured: vi.fn() };
	session.agentActivity = 'unknown';
	session.settlement!.render('composer');
	manager.updateSessionActivity('tab', 'screen-ready');
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'agy', hookEventName: 'PreInvocation',
		tat_session_id: 'tab', tat_logged_at: 950, initialNumSteps: 4,
		conversationId: '12345678-1234-1234-1234-123456789abc' }))!, notify);
	expect(session.agentActivity).toBe('working');
	expect(session.agentActivityChangedAt?.getTime()).toBe(950);
});

it('orders Grok submission and cancellation from the same poll behind a buffered first spinner', () => {
	const { manager, session, notify } = tab('grok');
	session.agentActivity = 'idle';
	vi.setSystemTime(1010);
	manager.updateSessionActivity('tab', 'osc-working');
	for (const [hook_event_name, tat_logged_at] of [['UserPromptSubmit', 900], ['StopCancelled', 1000]]) {
		manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'grok', tat_session_id: 'tab',
			hook_event_name, tat_logged_at }))!, notify);
	}
	expect(session.agentActivity).toBe('idle');
	expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
	expect(notify).not.toHaveBeenCalled();
});

it('lets a Stop after a picker supersede a buffered spinner', () => {
	const { manager, session, stop } = tab();
	vi.setSystemTime(1500);
	manager.updateSessionActivity('tab', 'osc-working');
	manager.updateSessionActivity('tab', 'hook-blocked', { hook: true, loggedAtMs: 1000 });
	stop(1400);
	expect(session.agentActivity).toBe('idle');
	expect(session.observedAt).toBe(1500);
});

it.each(['claude', 'grok'] as const)('holds a polled %s permission through trailing titles until input', kind => {
	const { manager, session, notify } = tab(kind);
	const hook = kind === 'grok' ? { hook: 'grok', hook_event_name: 'Notification' } : { hook: 'Notification' };
	vi.setSystemTime(1010);
	manager.applyHook('tab', parseHookLine(JSON.stringify({ ...hook, notification_type: 'permission_prompt',
		tat_session_id: 'tab', tat_logged_at: 1000 }))!, notify);
	vi.setSystemTime(1020);
	manager.updateSessionActivity('tab', 'osc-working');
	expect(session.agentActivity).toBe('blocked');
	vi.setSystemTime(1040);
	manager.updateSessionActivity('tab', kind === 'grok' ? 'osc-clear-idle' : 'osc-idle');
	expect(session.agentActivity).toBe('blocked');
	manager.writeToSession('tab', '1');
	manager.updateSessionActivity('tab', 'osc-working');
	expect(session.agentActivity).toBe('working');
	expect(notify).toHaveBeenCalledOnce();
});

it('keeps a busy Grok title after Enter answers a permission before polling', () => {
	const { manager, session, notify } = tab('grok');
	vi.setSystemTime(980);
	manager.updateSessionActivity('tab', 'osc-blocked');
	vi.setSystemTime(1200);
	manager.updateSessionActivity('tab', 'user-input');
	manager.writeToSession('tab', '\r');
	vi.setSystemTime(1220);
	manager.updateSessionActivity('tab', 'osc-working');
	vi.setSystemTime(1500);
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'grok', hook_event_name: 'Notification',
		notification_type: 'permission_prompt', tat_session_id: 'tab', tat_logged_at: 1050 }))!, notify);
	expect(session.agentActivity).toBe('working');
	expect(session.agentSignalChangedAtMs).toBe(1220);
	expect(notify).toHaveBeenCalledOnce();
});

it.each(['before', 'after'])('keeps the Claude picker blocked through navigation %s polling', order => {
	for (const input of ['\x1b[B', '\x1bOA', '\x1b[H', '\x1b[F', '\x1b[5~', '\x1b[6~', '\t', '\x1b[Z',
		'\x01', '\x05', '\x1bb', '\x1b[I', '\x1b[O', '\x1b[<0;10;20M', '\x1b[M !!', '\x1b[?1;2c', '\x1b[1;2R', '\x1b]10;rgb:ff/ff/ff\x07', '\x1b\r']) {
		const { manager, session, notify } = tab();
		const poll = () => manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'pre-tool-use',
			tool_name: 'AskUserQuestion', tat_session_id: 'tab', tat_logged_at: 1000 }))!, notify);
		if (order === 'after') poll();
		vi.setSystemTime(1200);
		manager.writeToSession('tab', input);
		vi.setSystemTime(1500);
		if (order === 'before') poll();
		manager.updateSessionActivity('tab', 'osc-working');
		expect(session.agentActivity, JSON.stringify(input)).toBe('blocked');
		expect(notify).not.toHaveBeenCalled();
	}
});

it.each(['\x03', '1', 'あ', ' ', '\x1b[200~answer\x1b[201~'])('accepts %j as answer evidence', input => {
	const { manager, session } = tab();
	vi.setSystemTime(1100);
	manager.writeToSession('tab', input);
	manager.updateSessionActivity('tab', 'hook-blocked', { hook: true, loggedAtMs: 1000 });
	expect(session.agentActivity).toBe('working');
});

it.each(['Stop', 'UserPromptSubmit'])('delivers an older permission without undoing %s', event => {
	const { manager, session, notify, stop } = tab(event === 'Stop' ? 'claude' : 'grok');
	vi.setSystemTime(1500);
	if (event === 'Stop') stop(1400);
	else manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'grok', hook_event_name: event,
		tat_session_id: 'tab', tat_logged_at: 1400 }))!, notify);
	const hook = event === 'Stop' ? { hook: 'Notification' } : { hook: 'grok', hook_event_name: 'Notification' };
	manager.applyHook('tab', parseHookLine(JSON.stringify({ ...hook, notification_type: 'permission_prompt',
		tat_session_id: 'tab', tat_logged_at: 1000 }))!, notify);
	expect(notify).toHaveBeenCalledTimes(event === 'Stop' ? 2 : 1);
	expect(session.agentActivity).toBe(event === 'Stop' ? 'idle' : 'working');
	expect(session.observedAt).toBe(1400);
});

it.each(['1', '\r'])('honors Grok answer %j before the relay starts', input => {
	const { manager, session, notify } = tab('grok');
	manager.updateSessionActivity('tab', 'osc-blocked');
	vi.setSystemTime(1050);
	if (input === '\r') manager.updateSessionActivity('tab', 'user-input');
	manager.writeToSession('tab', input);
	manager.updateSessionActivity('tab', 'osc-working');
	vi.setSystemTime(1500);
	const permission = (tat_logged_at: number) => manager.applyHook('tab', parseHookLine(JSON.stringify({
		hook: 'grok', hook_event_name: 'Notification', notification_type: 'permission_prompt',
		tat_session_id: 'tab', tat_logged_at }))!, notify);
	permission(1100);
	expect(notify).toHaveBeenCalledOnce();
	expect(session.agentActivity).toBe('working');
	permission(1450);
	expect(session.agentActivity).toBe('blocked');
});

it.each(['picker', 'screen signal'])('keeps a visible Claude %s cancelled before the relay starts', source => {
	const { manager, session, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	if (source === 'screen signal') manager.updateSessionActivity('tab', 'screen-blocked');
	else manager.checkStartupScreen('tab', 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel');
	vi.setSystemTime(1050);
	manager.updateSessionActivity('tab', 'user-input');
	manager.writeToSession('tab', '\x1b');
	manager.checkStartupScreen('tab', '────\n❯\n────');
	vi.setSystemTime(1500);
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'Notification', notification_type: 'permission_prompt',
		tat_session_id: 'tab', tat_logged_at: 1100 }))!, notify);
	expect(session.agentActivity).toBe('idle');
	expect(notify).toHaveBeenCalledOnce();
});

it('keeps Grok idle across a delayed permission at the StopFailure timestamp', () => {
	const { manager, session, notify } = tab('grok');
	for (const hook_event_name of ['StopFailure', 'Notification']) {
		manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'grok', hook_event_name,
			tat_session_id: 'tab', notification_type: 'permission_prompt', tat_logged_at: 1000 }))!, notify);
	}
	expect(session.agentActivity).toBe('idle');
	expect(notify).toHaveBeenCalledOnce();
});

it.each(['2', '3', '\t'])('requires both an answer and the returning Claude composer after %j', input => {
	const { manager, session } = tab();
	const monitor = manager['plugin'].outputMonitor;
	monitor.onEvent((_id, event) => {
		const signal = screenActivity(session, event);
		if (signal) manager.updateSessionActivity('tab', signal);
	});
	manager.updateSessionActivity('tab', 'hook-blocked', { hook: true, loggedAtMs: 1000 });
	vi.setSystemTime(1100);
	manager.writeToSession('tab', input);
	manager.updateSessionActivity('tab', 'osc-idle');
	expect(session.agentActivity).toBe('blocked');
	const text = 'Declined\n────\n❯\n────\n  ⏵⏵ auto mode on';
	manager.checkStartupScreen('tab', text);
	monitor.feed('tab', text, { profile: 'claude', hooks: true, getVisibleText: () => text });
	vi.advanceTimersByTime(3000);
	expect(session.agentActivity).toBe(input === '\t' ? 'blocked' : 'idle');
	expect(session.lastTurnEndedAt).toBeUndefined();
	monitor.destroy();
});

it.each(['\r', '1', '\x1b', '\x03'])('detects two agy approvals separated by %j within one sample interval', input => {
	const { manager, session } = tab('agy');
	const monitor = manager['plugin'].outputMonitor;
	const alerts = vi.fn();
	monitor.onEvent((_id, event) => {
		if (!manager.acceptOutput('tab', event)) return false;
		if (event.kind === 'action_needed') alerts();
	});
	const draw = (command: string) => {
		const text = command + '\nRun this command?\n> 1. Yes\n↑/↓ Navigate\nesc to cancel';
		manager.checkStartupScreen('tab', text);
		monitor.feed('tab', text, { profile: 'agy', hooks: true, getVisibleText: () => text });
	};
	draw('first');
	manager.writeToSession('tab', '\x1b[A');
	vi.advanceTimersByTime(250);
	expect(session.agentActivity).toBe('blocked');
	manager.updateSessionActivity('tab', 'user-input');
	manager.writeToSession('tab', input);
	vi.advanceTimersByTime(10);
	draw('second');
	vi.advanceTimersByTime(250);
	expect(session.agentActivity).toBe('blocked');
	expect(alerts).toHaveBeenCalledTimes(2);
	monitor.destroy();
});

it('retries a dropped agy approval pattern on the next fresh frame', () => {
	const { manager, session } = tab('agy');
	const monitor = manager['plugin'].outputMonitor;
	const alerts = vi.fn();
	monitor.onEvent((id, event) => {
		if (!manager.acceptOutput(id, event)) return false;
		alerts();
	});
	const draw = (command: string) => {
		const text = command + '\nRun this command?\n> 1. Yes\n↑/↓ Navigate\nesc to cancel';
		manager.checkStartupScreen('tab', text);
		monitor.feed('tab', text, { profile: 'agy', hooks: true, getVisibleText: () => text });
	};
	draw('first');
	vi.advanceTimersByTime(10);
	manager.writeToSession('tab', '1');
	vi.advanceTimersByTime(240);
	expect(session.agentActivity).toBe('working');
	draw('second');
	vi.advanceTimersByTime(250);
	expect(session.agentActivity).toBe('blocked');
	expect(alerts).toHaveBeenCalledOnce();
	monitor.destroy();
});

it.each(['', '› 1. Earlier selection\n',
	'Would you like to run the following command?\n› 1. Yes\nPress enter to confirm or esc to cancel\n'])('keeps one Codex field alert through edits and pauses after %j', prior => {
	const { manager } = tab('codex');
	const monitor = manager['plugin'].outputMonitor;
	const alert = vi.fn();
	monitor.onEvent((id, event) => {
		if (!manager.acceptOutput(id, event)) return false;
		if (event.kind === 'action_needed') alert();
	});
	let field = prior + 'Field 1/1\nenter to submit · esc to cancel\n';
	for (const edit of ['', 'part', '3', '\x1b[200~paste\x1b[201~']) {
		if (edit) manager.writeToSession('tab', edit);
		if (edit.startsWith('\x1b')) field = field.slice(prior.length);
		field += edit;
		monitor.feed('tab', field, { profile: 'codex', getVisibleText: () => field });
		vi.advanceTimersByTime(3000);
	}
	expect(alert).toHaveBeenCalledOnce();
	monitor.destroy();
});

it.each(['working title', 'composer'])('retires an unmatched Claude menu on %s before AskUserQuestion', next => {
	const { manager, session, notify } = tab();
	manager.updateSessionActivity('tab', 'osc-idle');
	manager.checkStartupScreen('tab', '❯ 1. First\n  2. Second\nEsc to cancel');
	vi.setSystemTime(1050);
	manager.writeToSession('tab', '\x1b');
	vi.setSystemTime(1100);
	if (next === 'working title') manager.updateSessionActivity('tab', 'osc-working');
	else manager.checkStartupScreen('tab', '────\n❯\n────');
	vi.setSystemTime(1500);
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'pre-tool-use', tool_name: 'AskUserQuestion',
		tat_session_id: 'tab', tat_logged_at: 1200 }))!, notify);
	expect(session.agentActivity).toBe('blocked');
	expect(notify).not.toHaveBeenCalled();
});

it('recognizes the Claude composer after digit decline with Stop logging disabled', () => {
	const { manager, session } = tab();
	session.capabilities = launchCapabilities('claude', { ...DEFAULT_SETTINGS, hookLogStopEnabled: false });
	const monitor = manager['plugin'].outputMonitor;
	monitor.onEvent((id, event) => manager.acceptOutput(id, event));
	manager.updateSessionActivity('tab', 'hook-blocked', { hook: true, loggedAtMs: 1000 });
	vi.setSystemTime(1100);
	manager.writeToSession('tab', '3');
	manager.updateSessionActivity('tab', 'osc-idle');
	const text = 'Declined\n────\n❯\n────';
	manager.checkStartupScreen('tab', text);
	const context = { profile: manager.getOutputDetectionProfile('tab'), agentKind: session.agentKind,
		hooks: session.capabilities.hooks, getVisibleText: () => text };
	expect(context.profile).toBe('none');
	monitor.feed('tab', text, context);
	vi.advanceTimersByTime(250);
	expect(session.agentActivity).toBe('idle');
	expect(session.lastTurnEndedAt).toBeUndefined();
	monitor.destroy();
});

it.each(['visible', 'gone', 'replaced'])('keeps a fast Claude permission answer across a spinner, menu %s', menu => {
	const { manager, session, notify } = tab();
	manager.checkStartupScreen('tab', 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel');
	vi.setSystemTime(1050);
	manager.writeToSession('tab', '1');
	if (menu === 'gone') manager.checkStartupScreen('tab', 'Running');
	vi.setSystemTime(1200);
	manager.updateSessionActivity('tab', 'osc-working');
	if (menu === 'replaced') manager.checkStartupScreen('tab', '❯ 1. First\n  2. Second\nEsc to cancel');
	vi.setSystemTime(1500);
	const permission = (tat_logged_at: number) => manager.applyHook('tab', parseHookLine(JSON.stringify({
		hook: 'Notification', notification_type: 'permission_prompt', tat_session_id: 'tab', tat_logged_at }))!, notify);
	permission(1100);
	expect(session.agentActivity).toBe('working');
	expect(notify).toHaveBeenCalledOnce();
	permission(1400);
	expect(session.agentActivity).toBe('blocked');
});

it.each([true, false])('sees a brief Claude composer before typing with Stop logging %s', hookLogStopEnabled => {
	const { manager, session } = tab();
	session.capabilities = launchCapabilities('claude', { ...DEFAULT_SETTINGS, hookLogStopEnabled });
	const monitor = manager['plugin'].outputMonitor;
	monitor.onEvent((id, event) => manager.acceptOutput(id, event));
	const draw = (text: string) => {
		monitor.feed('tab', text, { profile: manager.getOutputDetectionProfile('tab'), agentKind: session.agentKind,
			hooks: session.capabilities?.hooks, getVisibleText: () => text });
		manager.checkStartupScreen('tab', text);
		monitor.sample('tab', text);
	};
	manager.updateSessionActivity('tab', 'hook-blocked', { hook: true, loggedAtMs: 1000 });
	draw('────\n❯\n────');
	vi.advanceTimersByTime(50);
	manager.writeToSession('tab', '3');
	draw('────\n❯\n────');
	expect(session.agentActivity).toBe('blocked');
	vi.advanceTimersByTime(10);
	draw('Declined\n────\n❯\n────');
	vi.advanceTimersByTime(10);
	manager.writeToSession('tab', 'n');
	draw('Declined\n────\n❯ n\n────');
	vi.advanceTimersByTime(250);
	expect(session.agentActivity).toBe('idle');
	expect(session.lastTurnEndedAt).toBeUndefined();
	monitor.destroy();
});

const picker = 'Resume a previous session\nSearch: \n› Previous turn\nEnter to resume · Esc to start a new session';

it.each(['claude', 'grok', 'agy', 'codex'] as const)('ignores picker prose on a normal %s tab', kind => {
	const { manager, session, notifyTerminal } = tab(kind);
	session.runtime = manager['runtimeFor'](agents[kind]);
	manager.checkStartupScreen('tab', 'Whether the profile can resume a conversation.\nPick the conversation, or press Esc to start a new one.\nEsc to cancel');
	expect(session.startupScreen).toBeUndefined();
	manager.checkStartupScreen('tab', picker);
	expect(session.startupScreen).toBeUndefined();
	expect(notifyTerminal).not.toHaveBeenCalled();
});

it('holds the Codex resume picker through ignored Enter and titles until dismissed', () => {
	const { manager, session, notifyTerminal } = tab('codex');
	session.createdAt = new Date();
	const runtime = manager['runtimeFor'](agents.codex) as CodexRuntime;
	session.runtime = runtime;
	session.capabilities!.completion = false;
	runtime.prepare('/missing', '/', 'picker')(session);
	manager.checkStartupScreen('tab', '');
	manager.checkStartupScreen('tab', picker);
	manager.writeToSession('tab', '\r');
	expect(runtime.startup(session)).toBeUndefined();
	manager.checkStartupScreen('tab', picker);
	manager.updateSessionActivity('tab', 'osc-working');
	manager.updateSessionActivity('tab', 'osc-clear-idle');
	vi.advanceTimersByTime(6000);
	expect(toPublicSessionInfo(session)).toMatchObject({
		agentActivity: 'blocked', agentReadyAt: null, startupScreen: 'Confirmation: Codex session picker'
	});
	expect(notifyTerminal).toHaveBeenCalledOnce();
	expect(notifyTerminal).toHaveBeenCalledWith('tab', 'action_needed', 'Confirmation: Codex session picker');
	manager.checkStartupScreen('tab', '› Ask Codex to do anything');
	vi.advanceTimersByTime(1000);
	expect(toPublicSessionInfo(session).agentReadyAt).not.toBeNull();
});

const dialogs = JSON.parse(readFileSync(new URL('./fixtures/agent-screens.json', import.meta.url), 'utf8')) as Record<string, string>;
for (const kind of ['agy', 'grok'] as const) {
	for (const hooks of [true, false]) {
		it.each([true, false])(kind + ' holds one question through titles with hooks ' + hooks + ', footer only %s', footer => {
			const { manager, session } = tab(kind, hooks);
			const monitor = manager['plugin'].outputMonitor;
			const alerts: string[] = [];
			monitor.onEvent((id, event) => {
				if (!manager.acceptOutput(id, event)) return false;
				if (event.kind === 'action_needed') alerts.push(event.message);
			});
			const draw = (text: string) => {
				manager.checkStartupScreen('tab', text);
				monitor.feed('tab', text, { profile: kind, hooks, getVisibleText: () => text });
				monitor.sample('tab', text);
				vi.advanceTimersByTime(250);
			};
			const full = dialogs[kind + '-question'];
			const question = footer ? full.split('\n').slice(-2).join('\n') : full;
			draw(question);
			expect(session.agentActivity).toBe('blocked');
			for (const key of ['\x1b[B', '\t', '\x1b[I', ...(kind === 'grok' ? ['\x1b'] : [])]) {
				if (key === '\x1b') manager.updateSessionActivity('tab', 'user-input');
				manager.writeToSession('tab', key);
				manager.updateSessionActivity('tab', 'osc-working');
				expect(session.agentActivity).toBe('blocked');
				manager.updateSessionActivity('tab', 'osc-clear-idle');
				expect(session.agentActivity).toBe('blocked');
				draw('');
				draw(question);
				expect(session.agentActivity).toBe('blocked');
			}
			if (kind === 'grok') {
				manager.writeToSession('tab', '1');
				draw(question.replace('(○)', '(●)'));
				expect(session.agentActivity).toBe('blocked');
			}
			manager.updateSessionActivity('tab', 'user-input');
			manager.writeToSession('tab', kind === 'agy' ? '\x1b' : '\r');
			draw(question);
			manager.updateSessionActivity('tab', 'osc-working');
			draw(dialogs[kind + '-working']);
			expect(session.agentActivity).toBe('working');
			expect(alerts).toEqual(['Question asked']);
			monitor.destroy();
		});
	}
}

it('emits one action for an active Claude question and none for an already answered hook', () => {
	const { manager, session, notify, notifyTerminal } = tab();
	const question = (tat_logged_at: number) => manager.applyHook('tab', parseHookLine(JSON.stringify({
		hook: 'pre-tool-use', tool_name: 'AskUserQuestion', tat_session_id: 'tab', tat_logged_at }))!, notify);
	manager.writeToSession('tab', '1');
	question(900);
	expect(notifyTerminal).not.toHaveBeenCalled();
	vi.setSystemTime(1200);
	question(1100);
	question(1100);
	expect(session.agentActivity).toBe('blocked');
	expect(notifyTerminal).toHaveBeenCalledExactlyOnceWith('tab', 'action_needed', 'Question asked');
	expect(notify).not.toHaveBeenCalled();
});

it('does not latch a stale agy question answered before the hooks-off sample', () => {
	const { manager, session } = tab('agy', false);
	const monitor = manager['plugin'].outputMonitor;
	const alerts = vi.fn();
	monitor.onEvent((id, event) => {
		if (!manager.acceptOutput(id, event)) return false;
		if (event.kind === 'action_needed') alerts();
	});
	const draw = (text: string) => {
		manager.checkStartupScreen('tab', text);
		monitor.feed('tab', text, { profile: 'agy', hooks: false, getVisibleText: () => text });
	};
	draw(dialogs['agy-question']);
	vi.advanceTimersByTime(50);
	manager.writeToSession('tab', '\x1b');
	vi.advanceTimersByTime(200);
	draw(dialogs['agy-working']);
	vi.advanceTimersByTime(250);
	expect(session.agentActivity).toBe('working');
	expect(alerts).not.toHaveBeenCalled();
	monitor.destroy();
});

it.each([['abc\r', true], ['\x1b[B\r', true], ['\x1b[B', false], ['\x1b[1;5B', false], ['\x1bOB', false]] as const)(
	'checks individual question keys in %j', (data, answered) => {
		const { manager, session } = tab('agy', false);
		const keys = ['\r', '\x1b', '1'];
		manager.acceptOutput('tab', { kind: 'action_needed', agentActivity: 'blocked', message: 'Question asked', questionKeys: keys });
		manager.writeToSession('tab', data);
		expect(session.questionKeys).toEqual(answered ? 'answered' : keys);
		expect(manager.acceptOutput('tab', { kind: 'activity_update', agentActivity: 'unblocked' })).toBe(answered);
		expect(session.agentActivity).toBe(answered ? 'working' : 'blocked');
	});

it.each([100, 3000])('alerts once for a Claude question answered after %i ms and again for approval', delay => {
	const { manager, notify, notifyTerminal } = tab();
	const monitor = manager['plugin'].outputMonitor;
	monitor.onEvent((id, event) => {
		if (!manager.acceptOutput(id, event)) return false;
		if (event.kind === 'action_needed') notifyTerminal(id, event.kind, event.message);
	});
	const draw = (text: string, wait: number) => {
		manager.checkStartupScreen('tab', text);
		monitor.feed('tab', text, { profile: 'claude', hooks: true, getVisibleText: () => text });
		vi.advanceTimersByTime(wait);
	};
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'pre-tool-use', tool_name: 'AskUserQuestion',
		tool_input: { questions: [{ question: 'Do you want to use Red or Blue?', header: 'Color',
			options: [{ label: 'Red', description: 'Use Red' }, { label: 'Blue', description: 'Use Blue' }] }] },
		tat_session_id: 'tab', tat_logged_at: 1000 }))!, notify);
	draw('Do you want to use Red or Blue?\n❯ 1. Red\n  2. Blue\nEsc to cancel', delay);
	expect(notifyTerminal).toHaveBeenCalledExactlyOnceWith('tab', 'action_needed', 'Question asked');
	manager.updateSessionActivity('tab', 'user-input');
	manager.writeToSession('tab', '\r');
	manager.updateSessionActivity('tab', 'osc-working');
	manager.updateSessionActivity('tab', 'osc-idle');
	draw("⏺ Answered Claude's questions:\n  ⎿  · Do you want to use Red or Blue? → Red", 4500);
	expect(notifyTerminal).toHaveBeenCalledOnce();
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'Notification', notification_type: 'permission_prompt',
		tat_session_id: 'tab', tat_logged_at: Date.now() }))!, notify);
	draw('Do you want to proceed?', 3000);
	expect(notifyTerminal).toHaveBeenCalledTimes(2);
	expect(notifyTerminal).toHaveBeenLastCalledWith('tab', 'action_needed', 'Do you want to proceed?');
	monitor.destroy();
});

it('keeps an approval eligible when a stale Claude question hook is rejected', () => {
	const { manager, notify, notifyTerminal } = tab();
	const monitor = manager['plugin'].outputMonitor;
	const alert = vi.fn();
	monitor.onEvent((id, event) => {
		if (manager.acceptOutput(id, event) && event.kind === 'action_needed') alert();
	});
	manager.writeToSession('tab', '1');
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'pre-tool-use', tool_name: 'AskUserQuestion',
		tool_input: { questions: [{ question: 'Do you want to proceed?' }] },
		tat_session_id: 'tab', tat_logged_at: 900 }))!, notify);
	expect(notifyTerminal).not.toHaveBeenCalled();
	monitor.feed('tab', 'Do you want to proceed?', { profile: 'claude', hooks: true });
	vi.advanceTimersByTime(3000);
	expect(alert).toHaveBeenCalledOnce();
	monitor.destroy();
});

it.each([
	{ question: 'Which operation should run?', option: 'No' },
	{ question: '    Notes.md    ', option: 'Skip' },
	{ question: undefined, option: 'Skip' }
])('guards option lines for "$question" without hiding a later Notes.md approval', ({ question, option }) => {
	const { manager, notify, notifyTerminal } = tab();
	const monitor = manager['plugin'].outputMonitor;
	const actions: string[] = [];
	monitor.onEvent((id, event) => {
		if (!manager.acceptOutput(id, event)) return false;
		if (event.kind === 'action_needed') actions.push(event.message);
	});
	manager.applyHook('tab', parseHookLine(JSON.stringify({ hook: 'pre-tool-use', tool_name: 'AskUserQuestion',
		tool_input: question ? { questions: [{ question, options: [{ label: 'Approve' }, { label: option }] }] } : undefined,
		tat_session_id: 'tab', tat_logged_at: 1000 }))!, notify);
	const draw = (text: string) => {
		monitor.feed('tab', text, { profile: 'claude', hooks: true });
		vi.advanceTimersByTime(3000);
	};
	draw('❯ 1. Approve\n  2. ' + option);
	expect(notifyTerminal).toHaveBeenCalledExactlyOnceWith('tab', 'action_needed', 'Question asked');
	expect(actions).toEqual([]);
	manager.updateSessionActivity('tab', 'user-input');
	manager.writeToSession('tab', '\r');
	manager.updateSessionActivity('tab', 'osc-working');
	const approval = 'Do you want to create Notes.md?';
	draw(approval);
	draw(approval);
	expect(actions).toEqual([approval]);
	monitor.destroy();
});

const bashApproval = ` Bash command
 Create an empty marker file in the agent-check folder
╌╌
 │ touch /Users/…/outside-1797811319156445000.txt
╌╌
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to /Users/…/agent-check from this project
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No
 tab to amend · ctrl+x r to report unwanted prompt · esc to cancel`;

const fileApproval = ` Create file
 Notes.md
╌╌
  1 hello
╌╌
 Do you want to create Notes.md?
 ❯ 1. Yes
   2. Yes, and switch to accept edits (auto-approve file edits and common file
      commands) for this session (shift+tab)
   3. No

 tab to amend · ctrl+x r to report unwanted prompt · esc to cancel`;

function claudeApprovalTab(hooks = true) {
	const { manager, session, notify, notifyTerminal } = tab('claude', hooks);
	const monitor = manager['plugin'].outputMonitor;
	const actions: string[] = [];
	monitor.onEvent((id, event) => {
		if (!manager.acceptOutput(id, event)) return false;
		if (event.kind === 'action_needed') actions.push(event.message);
	});
	manager.updateSessionActivity('tab', 'osc-idle');
	const draw = (text: string) => {
		monitor.feed('tab', text, { agentKind: 'claude', profile: manager.getOutputDetectionProfile('tab'),
			hooks, getVisibleText: () => text });
		manager.checkStartupScreen('tab', text);
		monitor.sample('tab', text);
		vi.advanceTimersByTime(250);
	};
	const permission = () => manager.applyHook('tab', parseHookLine(JSON.stringify({
		hook: 'Notification', notification_type: 'permission_prompt', tat_session_id: 'tab', tat_logged_at: Date.now()
	}))!, notify);
	return { manager, session, notify, notifyTerminal, monitor, actions, draw, permission };
}

for (const hooks of [true, false]) {
	it.each(['1', '\r', '\x1b', '\x03'])('blocks Claude approvals at first sample and clears on %j, hooks ' + hooks, key => {
		const { manager, session, monitor, actions, draw } = claudeApprovalTab(hooks);
		draw(bashApproval);
		expect(session.agentActivity).toBe('blocked');
		expect(actions).toEqual(['Do you want to proceed?']);
		draw('');
		draw(bashApproval);
		expect(actions).toHaveLength(1);
		manager.writeToSession('tab', '\x1b[B');
		manager.updateSessionActivity('tab', 'osc-working');
		draw(bashApproval.replace('❯ 1.', '  1.').replace('  2.', '❯ 2.'));
		vi.advanceTimersByTime(3000);
		expect(session.agentActivity).toBe('blocked');
		manager.writeToSession('tab', key);
		expect(session.agentActivity).not.toBe('blocked');
		draw(fileApproval);
		expect(session.agentActivity).toBe('blocked');
		vi.advanceTimersByTime(3500);
		expect(actions).toEqual(['Do you want to proceed?', 'Do you want to create Notes.md?']);
		manager.writeToSession('tab', key);
		draw('────\n❯\n────');
		vi.advanceTimersByTime(3500);
		expect(session.agentActivity).not.toBe('blocked');
		expect(actions).toHaveLength(2);
		monitor.destroy();
	});
}

it.each(['before', 'after'])('consumes a late Claude permission hook %s the answer without another alert', timing => {
	const { manager, session, notify, notifyTerminal, monitor, actions, draw, permission } = claudeApprovalTab();
	draw(bashApproval);
	vi.advanceTimersByTime(8500);
	expect(session.agentActivity).toBe('blocked');
	if (timing === 'before') permission();
	expect(session.agentActivity).toBe('blocked');
	manager.updateSessionActivity('tab', 'user-input');
	manager.writeToSession('tab', '\x1b');
	draw('────\n❯\n────');
	if (timing === 'after') permission();
	expect(session.agentActivity).not.toBe('blocked');
	expect(actions).toEqual(['Do you want to proceed?']);
	draw(fileApproval);
	permission();
	expect(session.agentActivity).toBe('blocked');
	expect(actions).toEqual(['Do you want to proceed?', 'Do you want to create Notes.md?']);
	expect(notify).not.toHaveBeenCalled();
	expect(notifyTerminal).not.toHaveBeenCalled();
	monitor.destroy();
});

it.each([
	'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEnter to select · ↑/↓ to navigate · Esc to cancel',
	'⎿ · Do you want to proceed? → Yes',
	'────\n❯ Do you want to proceed?\n────',
	'Do you want to proceed?',
	'Do you want to proceed?\nSome other text\n❯ 1. Yes\nEsc to cancel'
])('does not block a Claude non-approval screen %j', text => {
	const { session, monitor, actions, draw } = claudeApprovalTab();
	draw(text);
	expect(actions).toEqual([]);
	vi.advanceTimersByTime(3000);
	expect(session.agentActivity).toBe('idle');
	monitor.destroy();
});

it('ignores a stale Claude approval frame but alerts for a new command with the same question', () => {
	const { manager, session, actions, draw, monitor } = claudeApprovalTab();
	draw(bashApproval);
	manager.writeToSession('tab', '1');
	draw(bashApproval);
	expect(session.agentActivity).not.toBe('blocked');
	draw(bashApproval.replace('outside-1797811319156445000', 'another-file'));
	expect(session.agentActivity).toBe('blocked');
	expect(actions).toEqual(['Do you want to proceed?', 'Do you want to proceed?']);
	monitor.destroy();
});
