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
	const session = { sessionId: 'tab', agentKind: kind, agentActivity: 'working', status: 'running', settlement, capabilities: caps,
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

	it('publishes idle and preserves reply time before the final render', () => {
		const { settlement, session, signal, changed } = launch('grok');
		signal('osc-idle');
		expect(session.agentActivity).toBe('idle');
		signal('hook-stop', 980);
		expect(session.lastTurnEndedAt?.getTime()).toBe(980);
		expect(session.lastReply?.endedAt).toBe(new Date(980).toISOString());
		vi.advanceTimersByTime(200);
		settlement.render('final');
		vi.advanceTimersByTime(249);
		settlement.render('final');
		signal('osc-idle');
		expect(settlement.settled(1000, Date.now())).toBe(false);
		vi.advanceTimersByTime(1);
		expect(settlement.settled(1000, Date.now())).toBe(true);
		expect(changed).toHaveBeenCalledOnce();
	});

	it('records an interrupt immediately and ignores unchanged frames', () => {
		const { session, signal, settlement } = launch();
		settlement.render('interrupted');
		signal('hook-stop');
		expect(session.agentActivity).toBe('idle');
		expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
		vi.advanceTimersByTime(200);
		settlement.render('interrupted');
		expect(settlement.settled(1000, 1250)).toBe(true);
	});

	it.each(['screen-blocked','hook-blocked','hook-working'] as const)('protects the new state on %s', event => {
		const { session, signal } = launch();
		signal('hook-stop', 1000);
		vi.advanceTimersByTime(50);
		signal(event);
		vi.advanceTimersByTime(1500);
		expect(session.agentActivity).toBe(event === 'hook-working' ? 'working' : 'blocked');
		expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
	});

	it('caps continuous redraws and repeated idle titles without inventing a Stop', () => {
		const { session, settlement, signal } = launch('codex');
		signal('osc-clear-idle');
		for (let i = 0; i < 10; i++) {
			expect(session.agentActivity).toBe('idle');
			settlement.render(String(i));
			signal('osc-clear-idle');
			expect(settlement.settled(session.agentSignalChangedAtMs!, Date.now())).toBe(false);
			vi.advanceTimersByTime(100);
		}
		expect(settlement.settled(session.agentSignalChangedAtMs!, Date.now())).toBe(true);
		expect(session.lastTurnEndedAt).toBeUndefined();
	});

	it('records a transcript end without waiting for a title', () => {
		const { session, signal } = launch('codex');
		signal('osc-working');
		signal('hook-stop', 1000);
		expect(session.agentActivity).toBe('idle');
		expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
	});

	it('counts already quiet time when a hook poll trails the screen', () => {
		const { session, settlement, signal } = launch();
		settlement.render('final');
		vi.advanceTimersByTime(500);
		signal('hook-stop', 1000);
		expect(settlement.settled(session.agentSignalChangedAtMs!, Date.now())).toBe(true);
	});

	it('ignores hook-owned screen idle and events after teardown', () => {
		const { session, signal } = launch();
		signal('screen-ready');
		signal('screen-idle');
		expect(session.agentActivity).toBe('working');
		session.status = 'exited';
		signal('hook-stop');
		expect(vi.getTimerCount()).toBe(0);
		expect(session.lastTurnEndedAt).toBeUndefined();
	});

	it.each(['Stop', 'StopCancelled', 'StopFailure'])('delivers %s immediately once or silently', hook_event_name => {
		const { session, settlement, notify, changed } = launch('grok');
		const event = parseHookLine(JSON.stringify({ hook: 'grok', tat_session_id: 'tab', tat_logged_at: 1000,
			hook_event_name, lastAssistantMessage: 'answer' }));
		if (!event) throw new Error('expected hook');
		const send = () => dispatchHook(event, session, '/', notify, (activity, reply) =>
			applyActivity(session, activity, { hook: true, loggedAtMs: 1000, reply }, 'grok-stop-hook', changed));
		send();
		expect(session.agentActivity).toBe('idle');
		expect(session.lastTurnEndedAt?.getTime()).toBe(1000);
		expect(notify).toHaveBeenCalledTimes(hook_event_name === 'Stop' ? 1 : 0);
		vi.advanceTimersByTime(220);
		settlement.render('last frame');
		send();
		vi.advanceTimersByTime(1000);
		send();
		expect(changed).toHaveBeenCalledOnce();
		expect(notify).toHaveBeenCalledTimes(hook_event_name === 'Stop' ? 1 : 0);
	});
});
