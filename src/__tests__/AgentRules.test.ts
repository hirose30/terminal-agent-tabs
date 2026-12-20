import { readFileSync } from 'fs';
import { OutputMonitor } from '../OutputMonitor';
import { launchCapabilities } from '../agents/hooks';
import { applyActivity, screenActivity } from '../ActivitySignals';
import { TurnSettlement } from '../TurnSettlement';
import { DEFAULT_SETTINGS, type Session } from '../types';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { agents } from '../agents';
import { matchRule, regions, titleResult, type Rule } from '../agents/rules';
import { startupScreen } from '../StartupScreen';

const screens = JSON.parse(readFileSync(new URL('./fixtures/agent-screens.json', import.meta.url), 'utf8')) as Record<string, string>;

describe('screen and title rules', () => {
	it('uses priority then declaration order, including silent matches', () => {
		const rule: Rule = { id: 'first', priority: 1, region: 'flat', all: [/ok/], outcome: { type: 'skip' } };
		const other = { ...rule, id: 'second' };
		expect(matchRule([rule, other], regions('ok'))).toBe(rule);
		expect(matchRule([rule, { ...other, priority: 2 }], regions('ok'))?.id).toBe('second');
	});
	for (const agent of Object.values(agents)) {
		it(agent.kind + ' has no implicit ready state', () => {
			expect(matchRule(agent.screens, regions('unrecognized'))).toBeUndefined();
			expect(titleResult(agent.titles, '').state).toBeNull();
		});
	}
	for (const kind of ['agy', 'grok', 'codex'] as const) {
		for (const state of ['idle','working','blocked'] as const) {
			const screen = screens[kind + '-' + state];
			if (screen) it(kind + ' recognizes ' + state, () => {
				expect(matchRule(agents[kind].screens, regions(screen))?.outcome).toMatchObject({ type: 'screen', state });
			});
		}
	}
	it('keeps blocked sticky only for the prefix idle signal', () => {
		expect(titleResult(agents.claude.titles, '✳ Task')).toEqual({ state: 'idle', cleanTitle: 'Task', clearsBlocked: false });
		expect(titleResult(agents.codex.titles, 'Task').clearsBlocked).toBe(true);
		expect(matchRule(agents.claude.screens, regions(screens['claude-idle']))).toBeUndefined();
		expect(startupScreen(screens['none-trust'])).toBe('Confirmation: folder trust');
	});
});

describe('rendered state', () => {
	afterEach(() => { vi.useRealTimers(); });
	it.each(['agy','grok'] as const)('replays %s without hooks under continuous output', agentKind => {
		vi.useFakeTimers();
		const monitor = new OutputMonitor();
		const capabilities = launchCapabilities(agentKind, { ...DEFAULT_SETTINGS, installManagedHooks: false });
		const session = { status: 'running', agentKind, agentActivity: 'unknown', capabilities,
			settlement: new TurnSettlement({ settleMs: 250, maxSettleMs: 1000 }) } as Session;
		const events: string[] = [];
		monitor.onEvent((_id, event) => {
			const signal = screenActivity(session, event);
			if (signal) applyActivity(session, signal, {}, capabilities.reply, () => events.push(session.agentActivity));
		});
		const draw = (state: string) => {
			const text = screens[agentKind + '-' + state];
			session.settlement?.render(text);
			monitor.feed('tab', 'redraw', { profile: agentKind, hooks: false, getVisibleText: () => text });
		};
		for (const state of ['idle','working','blocked','working','idle']) {
			for (let frame = 0; frame < 5; frame++) {
				draw(state);
				vi.advanceTimersByTime(50);
			}
		}
		expect(session.agentActivity).toBe('working');
		vi.advanceTimersByTime(250);
		expect(events).toEqual(['idle','working','blocked','working','idle']);
		expect(session.lastTurnEndedAt).toBeUndefined();
		monitor.destroy();
	});
	it('samples a prompt and its disappearance independently of delayed alerts', () => {
		vi.useFakeTimers();
		const monitor = new OutputMonitor();
		const alert = vi.fn();
		const onPrompt = vi.fn();
		monitor.onEvent(alert);
		let text = screens['codex-blocked'];
		const feed = () => monitor.feed('tab', 'redraw', { profile: 'codex', getVisibleText: () => text, onPrompt });
		feed();
		vi.advanceTimersByTime(240);
		feed();
		vi.advanceTimersByTime(10);
		expect(onPrompt).toHaveBeenCalledWith(true);
		text = '';
		monitor.sample('tab');
		vi.advanceTimersByTime(3000);
		expect(onPrompt).toHaveBeenLastCalledWith(false);
		expect(alert).not.toHaveBeenCalled();
		monitor.destroy();
	});
});

it('plain Grok title clears a permission prompt cancelled by Ctrl+C', () => {
	expect(titleResult(agents.grok.titles, 'task - grok').clearsBlocked).toBe(true);
});

it('retries a composer rejected by a startup or title guard', () => {
	vi.useFakeTimers();
	const monitor = new OutputMonitor();
	try {
		const accept = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
		monitor.onEvent(accept);
		for (let i = 0; i < 3; i++) {
			monitor.feed('tab', 'frame', { profile: 'grok', hooks: false, getVisibleText: () => screens['grok-idle'] });
			vi.advanceTimersByTime(250);
		}
		expect(accept).toHaveBeenCalledTimes(2);
	} finally {
		monitor.destroy();
		vi.useRealTimers();
	}
});
