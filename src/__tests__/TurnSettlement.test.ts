import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TurnSettlement } from '../TurnSettlement';
import { applyActivity } from '../ActivitySignals';
import { parseHookLine } from '../HookEventMonitor';
import { dispatchHook, launchCapabilities } from '../agents/hooks';
import { DEFAULT_SETTINGS, type Session } from '../types';
import type { AgentActivityEvent } from '../AgentActivity';

function launch(kind: Session['agentKind'] = 'agy') {
	const settlement = new TurnSettlement({ settleMs: 250, maxSettleMs: 1000 });
	const caps = launchCapabilities(kind, DEFAULT_SETTINGS);
	const session = { agentKind: kind, agentActivity: 'working', status: 'running', settlement, capabilities: caps,
		agentActivityChangedAt: new Date(100), createdAt: new Date(0) } as Session;
	const changed = vi.fn();
	const notify = vi.fn();
	const signal = (event: AgentActivityEvent, loggedAtMs?: number) =>
		applyActivity(session, event, { loggedAtMs, reply: 'answer' }, caps.reply, changed);
	return { settlement, session, signal, changed, notify };
}

describe('turn settlement', () => {
	beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1000); });
	afterEach(() => { vi.useRealTimers(); });

	it('holds state, timestamp and notification together while preserving reply association', () => {
		const { settlement, session, signal, changed, notify } = launch('grok');
		signal('osc-idle');
		signal('hook-stop', 980);
		settlement.notify(notify);
		vi.advanceTimersByTime(200);
		settlement.render('final');
		signal('hook-stop', 980);
		settlement.notify(notify);
		vi.advanceTimersByTime(249);
		settlement.render('final');
		signal('osc-idle');
		expect(session.agentActivity).toBe('working');
		expect(session.lastTurnEndedAt).toBeUndefined();
		expect(notify).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(session.agentActivity).toBe('idle');
		expect(session.lastTurnEndedAt?.getTime()).toBe(980);
		expect(session.lastReply?.endedAt).toBe(new Date(980).toISOString());
		expect(changed).toHaveBeenCalledOnce();
		expect(notify).toHaveBeenCalledOnce();
		expect(settlement.seen(980)).toBe(true);
	});

	it('silently settles an interrupt and ignores title-only traffic', () => {
		const { session, signal, settlement, notify } = launch();
		settlement.render('interrupted');
		signal('hook-stop');
		vi.advanceTimersByTime(200);
		settlement.render('interrupted');
		vi.advanceTimersByTime(50);
		expect(session.agentActivity).toBe('idle');
		expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
		expect(notify).not.toHaveBeenCalled();
	});

	it.each(['screen-blocked','hook-blocked','hook-working'] as const)('protects the new state on %s', event => {
		const { session, settlement, signal, notify } = launch();
		signal('hook-stop', 1000);
		settlement.notify(notify);
		vi.advanceTimersByTime(50);
		signal(event);
		vi.advanceTimersByTime(1500);
		expect(session.agentActivity).toBe(event === 'hook-working' ? 'working' : 'blocked');
		expect(session.lastTurnEndedAt?.getTime()).toBe(event === 'hook-working' ? 1000 : undefined);
		expect(notify).toHaveBeenCalledTimes(event === 'hook-working' ? 1 : 0);
	});

	it('caps continuous redraws and repeated title idle without inventing a Stop', () => {
		const { session, settlement, signal, notify } = launch('codex');
		signal('osc-clear-idle');
		settlement.notify(notify);
		for (let i = 0; i < 10; i++) {
			expect(session.agentActivity).toBe('working');
			settlement.render(String(i));
			signal('osc-clear-idle');
			vi.advanceTimersByTime(100);
		}
		expect(session.agentActivity).toBe('idle');
		expect(session.lastTurnEndedAt).toBeUndefined();
		expect(notify).toHaveBeenCalledOnce();
	});

	it('pairs early transcript notification with the final title despite spinner frames', () => {
		const { session, signal, settlement, notify } = launch('codex');
		signal('osc-working');
		settlement.notify(notify, true);
		vi.advanceTimersByTime(300);
		signal('osc-working');
		expect(notify).not.toHaveBeenCalled();
		signal('osc-clear-idle');
		vi.advanceTimersByTime(249);
		expect(notify).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(notify).toHaveBeenCalledOnce();
		expect(session.agentActivity).toBe('idle');
	});

	it('counts already quiet time when a hook poll trails the screen', () => {
		const { session, settlement, signal } = launch();
		settlement.render('final');
		vi.advanceTimersByTime(500);
		signal('hook-stop', 1000);
		vi.advanceTimersByTime(0);
		expect(session.agentActivity).toBe('idle');
	});

	it('ignores screen idle while hooks own the turn and cancels on teardown', () => {
		const { session, settlement, signal, notify } = launch();
		signal('screen-ready');
		signal('screen-idle');
		vi.advanceTimersByTime(500);
		expect(session.agentActivity).toBe('working');
		signal('hook-stop');
		settlement.notify(notify);
		settlement.close();
		vi.advanceTimersByTime(1000);
		expect(notify).not.toHaveBeenCalled();
		expect(session.lastTurnEndedAt).toBeUndefined();
	});
});

describe('hook delivery through settlement', () => {
	afterEach(() => { vi.useRealTimers(); });
	it.each(['Stop', 'StopCancelled', 'StopFailure'])('delivers %s once or silently', hook_event_name => {
		vi.useFakeTimers();
		vi.setSystemTime(1000);
		const { session, settlement, notify, changed } = launch('grok');
		session.sessionId = 'tab';
		const event = parseHookLine(JSON.stringify({ hook: 'grok', tat_session_id: 'tab', tat_logged_at: 1000,
			hook_event_name, lastAssistantMessage: 'answer' }));
		if (!event) throw new Error('expected hook');
		const send = () => dispatchHook(event, session, '/', notify, (activity, reply, completion) =>
			applyActivity(session, activity, { notify: completion, hook: true, loggedAtMs: 1000, reply }, 'grok-stop-hook', changed));
		send();
		vi.advanceTimersByTime(220);
		settlement.render('last frame');
		send();
		vi.advanceTimersByTime(249);
		expect(notify).not.toHaveBeenCalled();
		expect(session.agentActivity).toBe('working');
		vi.advanceTimersByTime(1);
		send();
		vi.advanceTimersByTime(1000);
		expect(session.agentActivity).toBe('idle');
		expect(changed).toHaveBeenCalledOnce();
		expect(notify).toHaveBeenCalledTimes(hook_event_name === 'Stop' ? 1 : 0);
	});
});
