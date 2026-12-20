import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { HookEventMonitor, type HookEventCallback } from '../HookEventMonitor';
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
		expect(session.agentActivity).toBe('idle');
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

it('checks for agy Stop on the returning composer instead of waiting for the next 1500 ms poll', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'tat-ready-'));
	const file = join(dir, 'events.jsonl');
	vi.useFakeTimers();
	vi.setSystemTime(1000);
	vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval });
	const monitor = new OutputMonitor();
	const onHook = vi.fn<HookEventCallback>();
	const hooks = new HookEventMonitor({ pollIntervalMs: 1500, debugLogging: false, callback: onHook });
	try {
		hooks.start(file);
		const capabilities = launchCapabilities('agy', DEFAULT_SETTINGS);
		const session = { status: 'running', agentKind: 'agy', agentActivity: 'working', capabilities,
			settlement: new TurnSettlement(agents.agy.settle!) } as Session;
		onHook.mockImplementation(event => {
			applyActivity(session, 'hook-stop', { loggedAtMs: event.loggedAtMs }, capabilities.reply, () => {});
		});
		let poll: Promise<void> | undefined;
		monitor.onEvent((_id, event) => {
			const activity = screenActivity(session, event, () => { poll = hooks.poll(); });
			if (activity) applyActivity(session, activity, {}, capabilities.reply, () => {});
		});
		const draw = (text: string) => {
			session.settlement?.render(text);
			monitor.feed('tab', 'frame', { profile: 'agy', hooks: true, getVisibleText: () => text });
		};
		draw(screens['agy-working']);
		vi.advanceTimersByTime(10);
		writeFileSync(file, JSON.stringify({ hook: 'agy', hookEventName: 'Stop', tat_session_id: 'tab',
			tat_logged_at: Date.now(), conversationId: '12345678-1234-1234-1234-123456789abc',
			terminationReason: 'NO_TOOL_CALL' }) + '\n');
		vi.advanceTimersByTime(80);
		draw(screens['agy-idle']);
		vi.advanceTimersByTime(160);
		await poll;
		expect(session.agentActivity).toBe('idle');
		expect(session.settlement?.settled(1010, Date.now())).toBe(false);
		vi.advanceTimersByTime(90);
		expect(session.settlement?.settled(1010, Date.now())).toBe(true);
		expect(session.lastTurnEndedAt?.getTime()).toBe(1010);
		await hooks.poll();
		expect(onHook).toHaveBeenCalledOnce();
	} finally {
		hooks.stop();
		monitor.destroy();
		vi.unstubAllGlobals();
		vi.useRealTimers();
		rmSync(dir, { recursive: true });
	}
});

it('delivers appended Stops once and skips old rows on a hook log rewind', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'tat-rewind-'));
	const file = join(dir, 'events.jsonl');
	vi.stubGlobal('window', { setInterval, clearInterval });
	const callback = vi.fn<HookEventCallback>();
	const monitor = new HookEventMonitor({ pollIntervalMs: 60000, debugLogging: false, callback });
	const row = (tat_logged_at: number, hook = 'Stop') => JSON.stringify({ hook, tat_logged_at }) + '\n';
	try {
		monitor.start(file);
		writeFileSync(file, Array.from({ length: 300 }, (_, i) => row(i)).join(''));
		await monitor.poll();
		await monitor.poll();
		expect(callback).toHaveBeenCalledTimes(300);
		appendFileSync(file, row(300, 'Notification'));
		await monitor.poll();
		expect(callback).toHaveBeenCalledTimes(301);
		writeFileSync(file, row(0) + row(300, 'Notification') + row(301));
		await monitor.poll();
		expect(callback).toHaveBeenCalledTimes(302);
		expect(callback.mock.lastCall?.[0].loggedAtMs).toBe(301);
		appendFileSync(file, row(250));
		await monitor.poll();
		expect(callback.mock.lastCall?.[0].loggedAtMs).toBe(250);
	} finally {
		monitor.stop();
		vi.unstubAllGlobals();
		rmSync(dir, { recursive: true });
	}
});

it('keeps the log cursor across failed rotation and reads the next append once', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'tat-rotation-'));
	const file = join(dir, 'events.jsonl');
	vi.stubGlobal('window', { setInterval, clearInterval });
	const callback = vi.fn<HookEventCallback>();
	const monitor = new HookEventMonitor({ pollIntervalMs: 60000, debugLogging: false, callback, maxSizeBytes: 1 });
	try {
		mkdirSync(file + '.2'); // Rotation cannot unlink a directory.
		monitor.start(file);
		writeFileSync(file, '{"hook":"Stop"}\n{"hook":"Notification"}\n');
		await monitor.poll();
		await monitor.poll();
		await monitor.poll();
		expect(callback).toHaveBeenCalledTimes(2);
		appendFileSync(file, '{"hook":"Stop"}\n');
		await monitor.poll();
		expect(callback).toHaveBeenCalledTimes(3);
	} finally {
		monitor.stop();
		vi.unstubAllGlobals();
		rmSync(dir, { recursive: true });
	}
});

it('skips pre-launch and unstamped rows on the first rewind only', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'tat-start-rewind-'));
	const file = join(dir, 'events.jsonl');
	vi.stubGlobal('window', { setInterval, clearInterval });
	const callback = vi.fn<HookEventCallback>();
	const monitor = new HookEventMonitor({ pollIntervalMs: 60000, debugLogging: false, callback });
	try {
		const old = '{"hook":"Stop","tat_logged_at":1000}\n{"hook":"Notification"}\n';
		writeFileSync(file, old.repeat(5));
		monitor.start(file);
		writeFileSync(file, old + JSON.stringify({ hook: 'Stop', tat_logged_at: Date.now() + 100 }) + '\n');
		await monitor.poll();
		expect(callback).toHaveBeenCalledOnce();
		expect(callback.mock.lastCall?.[0].loggedAtMs).toBeGreaterThan(1000);
		appendFileSync(file, '{"hook":"Notification"}\n');
		await monitor.poll();
		expect(callback).toHaveBeenCalledTimes(2);
	} finally {
		monitor.stop();
		vi.unstubAllGlobals();
		rmSync(dir, { recursive: true });
	}
});

it('matches question controls at the bottom and ignores stale or non-question hints', () => {
	for (const kind of ['agy', 'grok'] as const) {
		const rules = agents[kind].screens;
		const question = screens[kind + '-question'];
		expect(matchRule(rules, regions(screens[kind + '-working'] + '\n' + question))?.id).toBe('question');
		expect(matchRule(rules, regions(question + '\n' + screens[kind + '-idle']))?.id).not.toBe('question');
	}
	expect(matchRule(agents.grok.screens, regions('Esc:unselect │ Tab:scrollback │ Shift+x:dismiss'))?.id).toBe('question');
	expect(matchRule(agents.agy.screens, regions('↑/↓ Navigate · enter Select · tab Complete'))).toBeUndefined();
});
