import { agents } from '../agents';
import { schedule } from '../Timer';
import { OutputMonitor } from '../OutputMonitor';
import { TurnSettlement } from '../TurnSettlement';
import { applyActivity, screenActivity } from '../ActivitySignals';
import { launchCapabilities } from '../agents/hooks';
import { DEFAULT_SETTINGS } from '../types';
import { describe, expect, it, vi } from 'vitest';
import {
	CLI_COMMAND_PREFIX,
	CLI_COMMANDS,
	STOP_GRACE_MS,
	SUBMIT_CONFIRM_MS,
	SUBMIT_POLL_MS,
	WAIT_DEFAULT_TIMEOUT_MS,
	WAIT_POLL_MS,
	checkControl,
	cliError,
	handleClose,
	handleList,
	handleNew,
	handleRead,
	handleReply,
	handleSend,
	handleWait,
	isWaitSettled,
	registerCliCommands,
	unescapeText,
	wrapCliHandler,
	type CliCommandSpec,
	type CliContext,
} from '../CliCommands';
import { parseHookLine } from '../HookEventMonitor';
import { stopCompletion } from '../LastReply';
import type { PublicSessionInfo, TerminalAgentTabsApi } from '../PublicApi';

function info(overrides: Partial<PublicSessionInfo> = {}): PublicSessionInfo {
	return {
		sessionId: 'child',
		cliId: 'claude',
		agentKind: 'claude',
		agentReadyAt: '2026-11-26T00:00:00.000Z',
		status: 'running',
		agentActivity: 'idle',
		agentActivityChangedAt: '2026-11-26T00:00:00.000Z',
		lastTurnEndedAt: null,
		cwd: '/vault',
		title: 'claude',
		createdAt: '2026-11-26T00:00:00.000Z',
		exitCode: null,
		openedBy: 'parent',
		...overrides,
	};
}

function makeMocks() {
	return {
		createSession: vi.fn((_options?: unknown) => Promise.resolve(info())),
		sendInput: vi.fn((_id: string, _text: string) => true),
		sendMessage: vi.fn((_id: string, _text: string) => Promise.resolve(true)),
		getLastReply: vi.fn(() => Promise.resolve(null)),
		readScreen: vi.fn((_id: string, _options?: unknown): string | null => 'screen text'),
		closeSession: vi.fn((_id: string) => true),
	};
}

type ApiMocks = ReturnType<typeof makeMocks>;

function fakeApi(sessions: PublicSessionInfo[] = [], overrides: Partial<Record<keyof ApiMocks, unknown>> = {}) {
	const mocks = { ...makeMocks(), ...overrides } as ApiMocks;
	const api = { version: 1, listSessions: () => sessions, ...mocks } as unknown as TerminalAgentTabsApi;
	return Object.assign(api, { mocks });
}

function ctxOver(api: TerminalAgentTabsApi, start = Date.parse('2026-11-26T01:00:00.000Z')): CliContext & { clock: { t: number } } {
	const clock = { t: start };
	const screens = new Map<string, TurnSettlement>();
	for (const session of api.listSessions()) {
		const timing = agents[session.agentKind].settle;
		if (timing) screens.set(session.sessionId, new TurnSettlement(timing));
	}
	return {
		api,
		clock,
		settlement: id => screens.get(id),
		agentSignalChangedAt: () => undefined,
		replySource: () => 'claude-stop-hook',
		now: () => clock.t,
		sleep: (ms) => {
			clock.t += ms;
			return Promise.resolve();
		},
	};
}

const parse = (s: string) => JSON.parse(s) as Record<string, unknown>;

describe('handleList', () => {
	it('answers one line of JSON with ok, apiVersion and the sessions', () => {
		const out = handleList(fakeApi([info()]));
		expect(out).not.toContain('\n');
		expect(parse(out)).toEqual({ ok: true, apiVersion: 1, sessions: [info()] });
	});
});

describe('cliError', () => {
	it('answers ok:false with a code and message', () => {
		expect(parse(cliError('bad_flag', 'nope'))).toEqual({ ok: false, error: { code: 'bad_flag', message: 'nope' } });
	});
});

describe('checkControl', () => {
	const opts = { force: false, refuseWhileWorking: true };

	it('allows the caller that opened the tab', () => {
		expect(checkControl('parent', info(), opts)).toBeNull();
	});

	it('refuses a missing tab', () => {
		expect(checkControl('parent', undefined, opts)?.code).toBe('not_found');
	});

	it('refuses the caller\'s own tab, even with force', () => {
		const own = info({ sessionId: 'parent', openedBy: 'parent' });
		expect(checkControl('parent', own, opts)?.code).toBe('self_target');
		expect(checkControl('parent', own, { ...opts, force: true })?.code).toBe('self_target');
	});

	it('refuses tabs opened by someone else or by the user unless forced', () => {
		expect(checkControl('grok', info(), opts)?.code).toBe('not_opened_by_caller');
		const userTab = info({ openedBy: null });
		expect(checkControl('grok', userTab, opts)?.message).toMatch(/opened by the user/);
		expect(checkControl('grok', userTab, { ...opts, force: true })).toBeNull();
	});

	it('refuses a working agent for send unless forced', () => {
		const busy = info({ agentActivity: 'working' });
		expect(checkControl('parent', busy, opts)?.code).toBe('busy');
		expect(checkControl('parent', busy, { ...opts, force: true })).toBeNull();
		expect(checkControl('parent', busy, { force: false, refuseWhileWorking: false })).toBeNull();
	});
});

describe('isWaitSettled', () => {
	function settled(target: PublicSessionInfo, since?: number) {
		const changed = target.agentActivityChangedAt;
		return isWaitSettled(target, since, 'codex-transcript', changed ? Date.parse(changed) : undefined, Date.now());
	}

	it('is not settled while working', () => {
		expect(settled(info({ agentActivity: 'working' }), undefined)).toBe(false);
	});

	it('without since, settles on any non-working state', () => {
		expect(settled(info({ agentActivity: 'idle' }), undefined)).toBe(true);
		expect(settled(info({ agentActivity: 'blocked' }), undefined)).toBe(true);
	});

	it('with since, needs a state change after that time', () => {
		const since = Date.parse('2026-11-26T00:00:10.000Z');
		expect(settled(info({ agentActivityChangedAt: '2026-11-26T00:00:05.000Z' }), since)).toBe(false);
		expect(settled(info({ agentActivityChangedAt: '2026-11-26T00:00:20.000Z' }), since)).toBe(true);
		expect(settled(info({ agentActivityChangedAt: null }), since)).toBe(false);
	});

	it('with since, also settles on a turn that ended after it without a state change', () => {
		const since = Date.parse('2026-11-26T00:00:10.000Z');
		const quickReply = info({ agentActivityChangedAt: '2026-11-26T00:00:05.000Z', lastTurnEndedAt: '2026-11-26T00:00:12.000Z' });
		expect(settled(quickReply, since)).toBe(true);
		const olderTurn = info({ agentActivityChangedAt: '2026-11-26T00:00:05.000Z', lastTurnEndedAt: '2026-11-26T00:00:06.000Z' });
		expect(settled(olderTurn, since)).toBe(false);
	});
});

describe('unescapeText', () => {
	it('turns \\n and \\t into newline and tab, and \\\\ into a backslash', () => {
		expect(unescapeText('a\\nb\\tc\\\\n')).toBe('a\nb\tc\\n');
	});
});

describe('handleNew', () => {
	it('opens in the background by default, recording the caller', async () => {
		const api = fakeApi();
		const out = parse(await handleNew(ctxOver(api), { caller: 'grok', profile: 'codex', cwd: '/work' }));
		expect(api.mocks.createSession).toHaveBeenCalledWith({ cliId: 'codex', cwd: '/work', background: true, openedBy: 'grok' });
		expect(out).toEqual({ ok: true, session: info() });
	});

	it('opens in the foreground when asked', async () => {
		const api = fakeApi();
		await handleNew(ctxOver(api), { caller: 'grok', foreground: 'true' });
		expect(api.mocks.createSession).toHaveBeenCalledWith({ cliId: undefined, cwd: undefined, background: false, openedBy: 'grok' });
	});

	it('requires caller', async () => {
		const spec = CLI_COMMANDS.find((c) => c.action === 'new') as CliCommandSpec;
		const out = parse(await wrapCliHandler(ctxOver(fakeApi()), spec)({}));
		expect(out).toEqual({ ok: false, error: { code: 'missing_flag', message: 'caller=<value> is required' } });
	});
});

describe('handleSend', () => {
	it.each([false, true])('ignores the send-time unblock and waits for a later reply (noenter=%s)', async (noenter) => {
		const target = info({ agentActivity: 'blocked' });
		const api = fakeApi([target]);
		const ctx = ctxOver(api);
		const unblock = () => {
			ctx.clock.t += 300;
			target.agentActivity = 'idle';
			target.agentActivityChangedAt = new Date(ctx.clock.t).toISOString();
			return true;
		};
		api.mocks.sendMessage.mockImplementation(async () => {
			await Promise.resolve();
			return unblock();
		});
		api.mocks.sendInput.mockImplementation(unblock);
		const enterAt = new Date(ctx.now() + 300).toISOString();
		const tick = ctx.sleep;
		if (!noenter) ctx.sleep = async ms => {
			await tick(ms);
			target.agentActivity = 'working';
			target.agentActivityChangedAt = new Date(ctx.now()).toISOString();
		};
		// The mocks stand in for the write that clears the blocked state.
		const sent = parse(await handleSend(ctx, {
			caller: 'parent', id: 'child', text: 'y', noenter: String(noenter),
		}));
		expect(sent).toEqual({ ok: true, sessionId: 'child', sentAt: enterAt, submitted: noenter ? null : true });
		const since = sent.sentAt as string;
		expect(parse(await handleWait(ctx, { id: 'child', since, timeout: '0' })).settled).toBe(false);

		const advance = tick;
		let polls = 0;
		ctx.sleep = async (ms) => {
			await advance(ms);
			polls++;
			target.agentActivity = polls === 1 ? 'working' : 'idle';
			if (polls === 2) target.lastTurnEndedAt = new Date(ctx.now()).toISOString();
			target.agentActivityChangedAt = new Date(ctx.clock.t).toISOString();
		};
		expect(parse(await handleWait(ctx, { id: 'child', since, timeout: '1000' }))).toEqual({
			ok: true, sessionId: 'child', settled: true, agentActivity: 'idle', waitedMs: 3 * WAIT_POLL_MS,
		});
		expect(polls).toBe(3);
	});

	it.each(['claude', 'grok', 'agy'] as const)('sends the unescaped text to %s with Enter and returns sentAt', async agentKind => {
		const target = info({ agentKind });
		const api = fakeApi([target]);
		const ctx = ctxOver(api);
		const sentAt = new Date(ctx.now()).toISOString();
		const advance = ctx.sleep;
		ctx.sleep = async ms => {
			await advance(ms);
			target.lastTurnEndedAt = new Date(ctx.now()).toISOString();
		};
		const out = parse(await handleSend(ctx, { caller: 'parent', id: 'child', text: 'hi\\nthere' }));
		expect(api.mocks.sendMessage).toHaveBeenCalledWith('child', 'hi\nthere');
		expect(out).toEqual({ ok: true, sessionId: 'child', sentAt, submitted: true });
		expect(ctx.now()).toBe(Date.parse(sentAt) + SUBMIT_POLL_MS);
	});

	it('types without Enter when noenter is given', async () => {
		const api = fakeApi([info()]);
		await handleSend(ctxOver(api), { caller: 'parent', id: 'child', text: 'y', noenter: 'true' });
		expect(api.mocks.sendInput).toHaveBeenCalledWith('child', 'y');
		expect(api.mocks.sendMessage).not.toHaveBeenCalled();
	});

	it('refuses tabs the caller did not open, without sending', async () => {
		const api = fakeApi([info({ openedBy: null })]);
		const out = parse(await handleSend(ctxOver(api), { caller: 'grok', id: 'child', text: 'x' }));
		expect((out.error as { code: string }).code).toBe('not_opened_by_caller');
		expect(api.mocks.sendMessage).not.toHaveBeenCalled();
	});

	it('reports a tab that stopped accepting input', async () => {
		const api = fakeApi([info()], { sendMessage: vi.fn(() => Promise.resolve(false)) });
		const out = parse(await handleSend(ctxOver(api), { caller: 'parent', id: 'child', text: 'x' }));
		expect((out.error as { code: string }).code).toBe('not_accepting_input');
	});
});

describe('send payloads', () => {
	const target = { caller: 'parent', id: 'child' };
	const spec = CLI_COMMANDS.find((command) => command.action === 'send')!;

	it.each(['  x  ', ' ', '\t', 'true'])('preserves literal text %j and trims ids', async (text) => {
		const api = fakeApi([info()]);
		await handleSend(ctxOver(api), { caller: ' parent ', id: ' child ', text, noenter: 'true' });
		expect(api.mocks.sendInput).toHaveBeenCalledWith('child', text);
	});

	it('writes separate normal-mode inputs and timestamps the first key', async () => {
		const api = fakeApi([info()]);
		const ctx = ctxOver(api, 0);
		const times: number[] = [];
		api.mocks.sendInput.mockImplementation(() => {
			times.push(ctx.now());
			return true;
		});
		const out = await handleSend(ctx, {
			...target, key: 'Escape, UP,down,left,right,enter,tab,shift-tab,backspace,space,Ctrl-C,esc,0,1,2,3,4,5,6,7,8,9',
		});
		const inputs = ['\x1b', '\x1b[A', '\x1b[B', '\x1b[D', '\x1b[C', '\r', '\t', '\x1b[Z',
			'\x7f', ' ', '\x03', '\x1b', ...'0123456789'];
		expect(api.mocks.sendInput.mock.calls).toEqual(inputs.map((input) => ['child', input]));
		expect(times).toEqual(inputs.map((_, i) => i * 80));
		expect(ctx.now()).toBe(times[times.length - 1]);
		expect(api.mocks.sendMessage).not.toHaveBeenCalled();
		expect(parse(out)).toEqual({
			ok: true, sessionId: 'child', sentAt: new Date(0).toISOString(), submitted: null,
			keys: 'esc,up,down,left,right,enter,tab,shift-tab,backspace,space,ctrl-c,esc,0,1,2,3,4,5,6,7,8,9'.split(','),
		});
	});

	it('accepts 32 keys and ignores noenter', async () => {
		const api = fakeApi([info()]);
		await handleSend(ctxOver(api), { ...target, key: Array(32).fill('down').join(','), noenter: 'true' });
		expect(api.mocks.sendInput).toHaveBeenCalledTimes(32);
	});

	it('rejects the whole request before any input on invalid flags', async () => {
		const api = fakeApi([info()]);
		const send = wrapCliHandler(ctxOver(api), spec);
		for (const params of [target, { ...target, text: '' }]) {
			expect(parse(await send(params))).toMatchObject({ error: { code: 'missing_flag' } });
		}
		for (const key of ['up,', 'down,constructor', '1,bogus']) {
			expect(parse(await send({ ...target, key }))).toMatchObject({
				ok: false, error: { code: 'bad_flag', message: expect.stringContaining('shift-tab') },
			});
		}
		expect(parse(await send({ ...target, key: 'up', text: ' ' }))).toEqual({
			ok: false, error: { code: 'bad_flag', message: 'use text or key, not both' },
		});
		expect(parse(await send({ ...target, key: Array(33).fill('1').join(',') })))
			.toMatchObject({ error: { code: 'bad_flag' } });
		expect(api.mocks.sendInput).not.toHaveBeenCalled();
		expect(api.mocks.sendMessage).not.toHaveBeenCalled();
	});

	it('checks ownership, self and busy rules before sending keys', async () => {
		const api = fakeApi([info({ agentActivity: 'working' })]);
		const ctx = ctxOver(api);
		const params = { ...target, key: 'ctrl-c' };
		expect(await handleSend(ctx, params)).toContain('"busy"');
		expect(await handleSend(ctx, { ...params, caller: 'other' })).toContain('"not_opened_by_caller"');
		expect(await handleSend(ctx, { ...params, caller: 'child', force: 'true' })).toContain('"self_target"');
		expect(api.mocks.sendInput).not.toHaveBeenCalled();
		await handleSend(ctx, { ...params, force: 'true' });
		expect(api.mocks.sendInput).toHaveBeenCalledWith('child', '\x03');
	});

	it('validates keys before control and readiness checks and skips confirmation for forced Enter', async () => {
		const session = info({ agentKind: 'codex', agentReadyAt: null, agentActivity: 'working' });
		const api = fakeApi([session]);
		const ctx = ctxOver(api);
		const send = wrapCliHandler(ctx, spec);
		const params = { ...target, key: 'enter' };
		expect(parse(await send({ ...params, text: 'x' }))).toMatchObject({ error: { code: 'bad_flag' } });
		expect(parse(await send(params))).toMatchObject({ error: { code: 'busy' } });
		session.agentActivity = 'idle';
		expect(parse(await send(params))).toMatchObject({ error: { code: 'not_ready' } });
		expect(api.mocks.sendInput).not.toHaveBeenCalled();
		const start = ctx.now();
		expect(parse(await send({ ...params, force: 'true' }))).toEqual({
			ok: true, sessionId: 'child', sentAt: new Date(start).toISOString(), keys: ['enter'], submitted: null,
		});
		expect(ctx.now()).toBe(start);
		expect(api.mocks.sendInput).toHaveBeenCalledWith('child', '\r');
	});

	it('stops if the tab stops accepting input', async () => {
		const api = fakeApi([info()]);
		api.mocks.sendInput.mockReturnValueOnce(true).mockReturnValueOnce(false);
		expect(await handleSend(ctxOver(api), { ...target, key: '1,2,3' })).toContain('"not_accepting_input"');
		expect(api.mocks.sendInput).toHaveBeenCalledTimes(2);
	});
});

it('lists profiles without flags', async () => {
	const profiles = [{ id: 'alias', name: 'Work', isDefault: true, agentKind: 'codex' as const, supportsResume: true }];
	const spec = CLI_COMMANDS.find((command) => command.action === 'profiles')!;
	expect(spec.flags).toBeNull();
	const ctx = ctxOver({ ...fakeApi(), listProfiles: () => profiles });
	expect(parse(await spec.handler(ctx, {}))).toEqual({ ok: true, profiles });
});

describe('handleRead', () => {
	it('returns the screen text and activity', () => {
		const api = fakeApi([info({ agentActivity: 'blocked' })]);
		expect(parse(handleRead({ ...ctxOver(api), actionNeededCount: () => 3 }, { id: 'child', lines: '50' }))).toEqual({
			ok: true, sessionId: 'child', agentActivity: 'blocked', text: 'screen text', actionNeededCount: 3,
		});
		expect(api.mocks.readScreen).toHaveBeenCalledWith('child', { lines: 50 });
	});

	it('reports a tab that is not open', () => {
		const api = fakeApi([], { readScreen: vi.fn(() => null) });
		expect((parse(handleRead(ctxOver(api), { id: 'nope' })).error as { code: string }).code).toBe('not_found');
	});
});

describe('handleWait', () => {
	it.each(['claude-stop-hook', 'codex-transcript'] as const)('ignores key-driven unblock for %s', async mode => {
		const target = info({ agentActivity: 'blocked', agentKind: mode === 'codex-transcript' ? 'codex' : 'claude' });
		const api = fakeApi([target]);
		const ctx = ctxOver(api);
		ctx.replySource = () => mode;
		const blockedAt = ctx.now() - 1;
		ctx.agentSignalChangedAt = () => blockedAt;
		api.mocks.sendInput.mockImplementation((_id, key) => {
			if (key === '\r') {
				target.agentActivity = 'idle';
				target.agentActivityChangedAt = new Date(ctx.now()).toISOString();
			}
			return true;
		});
		const sent = parse(await handleSend(ctx, { id: 'child', caller: 'parent', key: 'down,enter' }));
		const since = sent.sentAt as string;
		expect(Date.parse(target.agentActivityChangedAt ?? '')).toBeGreaterThan(Date.parse(since));
		expect(parse(await handleWait(ctx, { id: 'child', since, timeout: '0' })).settled).toBe(false);
	});

	it('settles after five seconds of agent idle without Stop, even across wait calls', async () => {
		const target = info();
		const ctx = ctxOver(fakeApi([target]));
		const start = ctx.now();
		const params = { id: 'child', since: new Date(start).toISOString(), timeout: '0' };
		const idleAt = start + 100;
		ctx.agentSignalChangedAt = () => idleAt;
		ctx.clock.t = idleAt + STOP_GRACE_MS - 1;
		expect(parse(await handleWait(ctx, params)).settled).toBe(false);
		ctx.clock.t++;
		expect(parse(await handleWait(ctx, params)).settled).toBe(true);
		expect(parse(await handleReply(ctx, params))).toMatchObject({ error: { code: 'no_new_reply' } });
		ctx.agentSignalChangedAt = () => start;
		expect(parse(await handleWait(ctx, params)).settled).toBe(false);
	});

	it('does not credit a previous Stop read after Enter to the new request', async () => {
		const target = info();
		const api = fakeApi([target]);
		const ctx = ctxOver(api);
		const sentMs = ctx.now();
		const since = new Date(sentMs).toISOString();
		const advance = ctx.sleep;
		ctx.sleep = async ms => {
			await advance(ms);
			if (target.lastTurnEndedAt) return;
			const hook = parseHookLine(JSON.stringify({
				hook: 'Stop', tat_logged_at: sentMs - 100, last_assistant_message: 'previous answer',
			}));
			const stop = stopCompletion(hook?.lastAssistantMessage, hook?.loggedAtMs, ctx.now(), 'claude-stop-hook');
			target.lastTurnEndedAt = stop.endedAt.toISOString();
			ctx.api = fakeApi([target], { getLastReply: () => Promise.resolve(stop.reply) });
			expect(stopCompletion('legacy', undefined, ctx.now(), 'claude-stop-hook').endedAt.getTime()).toBe(ctx.now());
		};
		const sent = await handleSend(ctx, { caller: 'parent', id: 'child', text: 'new task' });
		expect(parse(sent)).toMatchObject({ error: { code: 'not_submitted' } });
		expect(parse(await handleWait(ctx, { id: 'child', since, timeout: '0' })).settled).toBe(false);
		expect(parse(await handleReply(ctx, { id: 'child', since }))).toMatchObject({ error: { code: 'no_new_reply' } });
		expect(parse(await handleReply(ctx, { id: 'child' }))).toMatchObject({
			text: 'previous answer', endedAt: new Date(sentMs - 100).toISOString(),
		});
	});

	it.each(['claude', 'grok'] as const)('waits through %s idle for Stop, or settles on a new question', async agentKind => {
		const target = info({ agentKind });
		const ctx = ctxOver(fakeApi([target]));
		const start = ctx.now();
		const params = { id: 'child', since: new Date(start).toISOString(), timeout: '0' };
		ctx.replySource = () => agentKind === 'grok' ? 'grok-stop-hook' : 'claude-stop-hook';
		ctx.agentSignalChangedAt = () => start + 1;
		target.agentActivityChangedAt = new Date(start + 1).toISOString();
		expect(parse(await handleWait(ctx, params)).settled).toBe(false);
		ctx.clock.t = start + 501;
		ctx.replySource = () => 'stop-disabled';
		expect(parse(await handleWait(ctx, params)).settled).toBe(true);
		ctx.replySource = () => agentKind === 'grok' ? 'grok-stop-hook' : 'claude-stop-hook';
		target.agentActivity = 'blocked';
		expect(parse(await handleWait(ctx, params)).settled).toBe(true);
		ctx.agentSignalChangedAt = () => start;
		expect(parse(await handleWait(ctx, params)).settled).toBe(false);
		target.agentActivity = 'idle';
		const advance = ctx.sleep;
		ctx.sleep = async ms => {
			await advance(ms);
			if (!target.lastTurnEndedAt && ctx.now() - start >= 1068) target.lastTurnEndedAt = new Date(ctx.now()).toISOString();
		};
		expect(parse(await handleWait(ctx, { ...params, timeout: '2000' }))).toMatchObject({ settled: true, waitedMs: agentKind === 'grok' ? 1250 : 1000 });
	});

	it('settles once the agent changes state after since', async () => {
		const target = info({ agentKind: 'codex', agentActivity: 'working', agentActivityChangedAt: '2026-11-26T01:00:01.000Z' });
		const api = fakeApi([target]);
		const ctx = ctxOver(api);
		ctx.replySource = () => 'codex-transcript';
		ctx.agentSignalChangedAt = () => Date.parse(target.agentActivityChangedAt ?? '');
		const advance = ctx.sleep;
		let polls = 0;
		ctx.sleep = (ms) => {
			polls++;
			if (polls === 3) {
				target.agentActivity = 'idle';
				target.agentActivityChangedAt = new Date(ctx.now() + ms).toISOString();
			}
			return advance(ms);
		};
		const out = parse(await handleWait(ctx, { id: 'child', since: '2026-11-26T01:00:00.000Z' }));
		expect(out).toEqual({ ok: true, sessionId: 'child', settled: true, agentActivity: 'idle', waitedMs: 4 * WAIT_POLL_MS });
	});

	it('returns settled:false at the timeout', async () => {
		const api = fakeApi([info({ agentActivity: 'working' })]);
		const out = parse(await handleWait(ctxOver(api), { id: 'child', timeout: '1000' }));
		expect(out.settled).toBe(false);
		expect(out.waitedMs).toBeGreaterThanOrEqual(1000);
	});

	it('uses the default timeout and refuses tabs without activity tracking', async () => {
		expect(WAIT_DEFAULT_TIMEOUT_MS).toBe(60000);
		const api = fakeApi([info({ agentActivity: 'unknown' })]);
		expect((parse(await handleWait(ctxOver(api), { id: 'child' })).error as { code: string }).code).toBe('activity_unknown');
	});

	it('rejects a malformed since', async () => {
		const spec = CLI_COMMANDS.find((c) => c.action === 'wait') as CliCommandSpec;
		const out = parse(await wrapCliHandler(ctxOver(fakeApi([info()])), spec)({ id: 'child', since: 'yesterday' }));
		expect((out.error as { code: string }).code).toBe('bad_flag');
	});
});

describe('handleClose', () => {
	it('closes a tab the caller opened', () => {
		const api = fakeApi([info()]);
		expect(parse(handleClose(ctxOver(api), { caller: 'parent', id: 'child' }))).toEqual({ ok: true, sessionId: 'child', closed: true });
		expect(api.mocks.closeSession).toHaveBeenCalledWith('child');
	});

	it('closes a working tab (only send waits for idle)', () => {
		const api = fakeApi([info({ agentActivity: 'working' })]);
		expect(parse(handleClose(ctxOver(api), { caller: 'parent', id: 'child' })).ok).toBe(true);
	});

	it('refuses the caller\'s own tab', () => {
		const api = fakeApi([info({ sessionId: 'me', openedBy: 'me' })]);
		expect((parse(handleClose(ctxOver(api), { caller: 'me', id: 'me', force: 'true' })).error as { code: string }).code).toBe('self_target');
		expect(api.mocks.closeSession).not.toHaveBeenCalled();
	});
});

describe('wrapCliHandler', () => {
	it('turns an unexpected error into a JSON error', async () => {
		const spec: CliCommandSpec = {
			action: 'boom',
			description: 'x',
			flags: null,
			handler: () => {
				throw new Error('kaput');
			},
		};
		const out = await wrapCliHandler(ctxOver(fakeApi()), spec)({});
		expect(parse(out)).toEqual({ ok: false, error: { code: 'failed', message: 'kaput' } });
	});
});

describe('registerCliCommands', () => {
	it('leaves all required flag validation to TAT so errors stay JSON', () => {
		for (const { action, flags } of CLI_COMMANDS) {
			for (const [name, flag] of Object.entries(flags ?? {})) {
				expect(flag.required, `${action} ${name}`).not.toBe(true);
			}
		}
	});

	it('returns missing_flag JSON for every omitted caller or id', async () => {
		for (const spec of CLI_COMMANDS) {
			const handler = wrapCliHandler(ctxOver(fakeApi()), spec);
			for (const name of ['caller', 'id']) {
				if (!spec.flags?.[name]) continue;
				expect(spec.flags[name].description).toContain('(required)');
				const params: Record<string, string> = name === 'caller' ? {} : { caller: 'parent' };
				expect(parse(await handler(params))).toEqual({
					ok: false, error: { code: 'missing_flag', message: `${name}=<value> is required` },
				});
			}
		}
	});

	it('registers nothing on Obsidian without registerCliHandler', () => {
		expect(registerCliCommands(undefined, ctxOver(fakeApi()))).toBe(0);
	});

	it('registers every command under the plugin id prefix', () => {
		const register = vi.fn();
		expect(registerCliCommands(register, ctxOver(fakeApi()))).toBe(CLI_COMMANDS.length);
		const ids = register.mock.calls.map((call) => call[0] as string);
		expect(ids).toEqual(['list', 'new', 'send', 'read', 'wait', 'close', 'profiles', 'reply'].map((a) => `${CLI_COMMAND_PREFIX}:${a}`));
	});
});

describe('startup and submission', () => {
	const send = { caller: 'parent', id: 'child', text: 'task' };

	it.each(['claude', 'codex', 'grok', 'agy'] as const)('gates a custom %s profile unless forced', async agentKind => {
		const api = fakeApi([info({ agentKind, cliId: 'custom', agentReadyAt: null })]);
		const ctx = ctxOver(api);
		expect(parse(await handleSend(ctx, send))).toMatchObject({ ok: false, error: { code: 'not_ready' } });
		expect(api.mocks.sendMessage).not.toHaveBeenCalled();
		expect(parse(await handleSend(ctx, { ...send, force: 'true', noenter: 'true' }))).toMatchObject({ ok: true, submitted: null });
	});

	it.each(['none', 'codex', 'claude', 'grok', 'agy'] as const)('holds %s startup and refuses even forced text', async agentKind => {
		const reason = 'Confirmation: folder trust';
		const target = info({ agentKind, startupScreen: reason, agentActivity: 'blocked', agentReadyAt: null });
		const api = fakeApi([target]);
		const ctx = ctxOver(api);
		const start = ctx.now();
		expect(parse(await handleNew(ctx, { caller: 'parent', ready: 'true', timeout: '500' })))
			.toMatchObject({ ready: false, reason });
		expect(ctx.now() - start).toBe(500);
		expect(parse(await handleWait(ctx, { id: 'child', until: 'ready', timeout: '50' })))
			.toMatchObject({ settled: false, reason, waitedMs: 50 });
		for (const params of [send, { ...send, force: 'true', noenter: 'true' }]) {
			expect(parse(await handleSend(ctx, params))).toMatchObject({ error: { code: 'confirmation_pending', message: reason } });
		}
		expect(api.mocks.sendMessage).not.toHaveBeenCalled();
		expect(api.mocks.sendInput).not.toHaveBeenCalled();
	});

	it('allows Esc for a blocked announcement and observes readiness after dismissal', async () => {
		const target = info({ startupScreen: 'Announcement: Your 2026 Codex Recap', agentActivity: 'blocked', agentReadyAt: null });
		const ctx = ctxOver(fakeApi([target]));
		expect(parse(await handleSend(ctx, { caller: 'parent', id: 'child', key: 'esc' }))).toMatchObject({ ok: true });
		const advance = ctx.sleep;
		ctx.sleep = async ms => {
			await advance(ms);
			delete target.startupScreen;
			target.agentActivity = 'idle';
			target.agentReadyAt = new Date(ctx.now()).toISOString();
		};
		expect(parse(await handleWait(ctx, { id: 'child', until: 'ready' }))).toMatchObject({ settled: true });
	});

	it('does not confirm equal timestamps or retry the text', async () => {
		const target = info({ agentKind: 'codex' });
		const api = fakeApi([target]);
		const ctx = ctxOver(api);
		const start = ctx.now();
		target.lastTurnEndedAt = target.agentActivityChangedAt = new Date(start).toISOString();
		expect(parse(await handleSend(ctx, send))).toMatchObject({
			ok: false, error: { code: 'not_submitted', message: expect.stringContaining('send key=enter') },
		});
		expect(ctx.now() - start).toBe(SUBMIT_CONFIRM_MS);
		expect(api.mocks.sendMessage).toHaveBeenCalledTimes(1);
	});

	it.each(['none'] as const)('skips readiness and confirmation for %s', async agentKind => {
		const ctx = ctxOver(fakeApi([info({ agentKind, agentReadyAt: null })]));
		const start = ctx.now();
		expect(parse(await handleSend(ctx, send))).toMatchObject({ ok: true, submitted: null });
		expect(parse(await handleWait(ctx, { id: 'child', until: 'ready' }))).toMatchObject({ ok: false, error: { code: 'ready_unknown' } });
		expect(parse(await handleNew(ctx, { caller: 'parent', ready: 'true' }))).toMatchObject({ ok: true, ready: false });
		expect(ctx.now()).toBe(start);
	});

	it.each(['new', 'wait'])('refreshes a starting tab for %s even while activity is unknown', async action => {
		const target = info({ agentActivity: 'unknown', agentReadyAt: null });
		const ctx = ctxOver(fakeApi([target]));
		const advance = ctx.sleep;
		ctx.sleep = async ms => {
			await advance(ms);
			target.agentActivity = target.agentReadyAt === null ? 'working' : 'idle';
			target.agentReadyAt ??= new Date(ctx.now()).toISOString();
		};
		if (action === 'new') {
			expect(parse(await handleNew(ctx, { caller: 'parent', ready: 'true' }))).toEqual({ ok: true, session: target, ready: true });
			expect(target.agentActivity).toBe('idle');
		} else {
			expect(parse(await handleWait(ctx, { id: 'child', until: 'ready' }))).toEqual({
				ok: true, sessionId: 'child', settled: true, agentActivity: 'idle', waitedMs: 2 * WAIT_POLL_MS,
			});
		}
	});

	it('does not mistake early idle for readiness and honors timeouts', async () => {
		const target = info({ agentKind: 'codex', agentReadyAt: null });
		const ctx = ctxOver(fakeApi([target]));
		const start = ctx.now();
		expect(parse(await handleNew(ctx, { caller: 'parent', ready: 'true' }))).toEqual({ ok: true, session: target, ready: false });
		expect(ctx.now() - start).toBe(30000);
		expect(parse(await handleWait(ctx, { id: 'child', until: 'ready', timeout: '50' }))).toMatchObject({ settled: false, waitedMs: 50 });
		expect(parse(await handleWait(ctx, { id: 'child', until: 'settled' }))).toMatchObject({ settled: true });
	});

	it.each(['true', ''])('returns JSON for missing values (%s) without host enforcement', async value => {
		const api = fakeApi();
		const ctx = ctxOver(api);
		const open = CLI_COMMANDS.find(c => c.action === 'new') as CliCommandSpec;
		const wait = CLI_COMMANDS.find(c => c.action === 'wait') as CliCommandSpec;
		for (const flag of [open.flags?.ready, open.flags?.timeout, wait.flags?.until]) {
			expect(flag).toBeDefined();
			expect(flag?.required).not.toBe(true);
		}
		expect(parse(await wrapCliHandler(ctx, open)({ caller: 'parent', ready: 'true', timeout: value })))
			.toEqual({ ok: false, error: { code: 'missing_flag', message: 'timeout=<value> is required' } });
		expect(api.mocks.createSession).not.toHaveBeenCalled();
		expect(parse(await wrapCliHandler(ctx, wait)({ id: 'child', until: value })))
			.toEqual({ ok: false, error: { code: 'missing_flag', message: 'until=<value> is required' } });
	});

	it('validates flags before opening or polling', async () => {
		const api = fakeApi();
		const ctx = ctxOver(api);
		await expect(handleNew(ctx, { caller: 'parent', ready: 'true', timeout: '85001' })).rejects.toMatchObject({ code: 'bad_flag' });
		expect(api.mocks.createSession).not.toHaveBeenCalled();
		await expect(handleWait(ctx, { id: 'child', until: 'idle' })).rejects.toMatchObject({ code: 'bad_flag' });
	});
});

describe('handleReply', () => {
	const id = 'child';
	const since = '2026-11-26T01:00:00.000Z';
	const reply = { text: 'first\nlast', endedAt: since, source: 'claude-stop-hook' };
	it('leaves validation to TAT so a missing id returns JSON', async () => {
		const spec = CLI_COMMANDS.find(command => command.action === 'reply');
		if (!spec?.flags) throw new Error('Missing reply flags');
		for (const flag of Object.values(spec.flags)) expect(flag.required).not.toBe(true);
		const result = await wrapCliHandler(ctxOver(fakeApi()), spec)({});
		expect(parse(result)).toEqual({ ok: false, error: { code: 'missing_flag', message: 'id=<value> is required' } });
	});
	it('reads any tab without caller and preserves multiline text', async () => {
		const ctx = ctxOver(fakeApi([info()], { getLastReply: () => Promise.resolve(reply) }));
		const result = await handleReply(ctx, { id });
		expect(result).not.toContain('\n');
		expect(parse(result)).toEqual({ ok: true, sessionId: id, agentActivity: 'idle', ...reply });
	});
	it('distinguishes missing tabs and missing replies', async () => {
		expect(await handleReply(ctxOver(fakeApi()), { id })).toContain('not_found');
		expect(await handleReply(ctxOver(fakeApi([info()])), { id })).toContain('no_reply');
	});
	it.each(['unsupported', 'stop-disabled'] as const)('suggests read for %s', async mode => {
		const ctx = ctxOver(fakeApi([info()]));
		ctx.replySource = () => mode;
		expect(await handleReply(ctx, { id })).toMatch(/reply_unavailable.*read/);
	});
	it('rejects invalid dates and excludes equal or older replies', async () => {
		const ctx = ctxOver(fakeApi([info()], { getLastReply: () => Promise.resolve(reply) }));
		await expect(handleReply(ctx, { id, since: 'bad' })).rejects.toMatchObject({ code: 'bad_flag' });
		for (const time of [since, '2026-11-27']) {
			expect(await handleReply(ctx, { id, since: time })).toContain('no_new_reply');
		}
	});
	it.each(['claude-stop-hook', 'codex-transcript', 'grok-stop-hook', 'agy-transcript'] as const)('retries idle %s until a newer completion arrives', async mode => {
		const fresh = { ...reply, source: mode, endedAt: '2026-11-26T01:00:00.001Z', truncated: true };
		const getLastReply = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(reply).mockResolvedValue(fresh);
		const ctx = ctxOver(fakeApi([info()], { getLastReply }));
		ctx.replySource = () => mode;
		expect(parse(await handleReply(ctx, { id, since }))).toMatchObject({ ok: true, ...fresh });
		expect(getLastReply).toHaveBeenCalledTimes(3);
	});
	it.each(['claude-stop-hook', 'codex-transcript'] as const)('bounds the first %s completion race and skips retries without since', async mode => {
		const ctx = ctxOver(fakeApi([info()]));
		ctx.replySource = () => mode;
		const start = ctx.now();
		expect(await handleReply(ctx, { id })).toContain('no_reply');
		expect(ctx.now()).toBe(start);
		expect(await handleReply(ctx, { id, since })).toContain('no_new_reply');
		expect(ctx.now() - start).toBe(2000);
	});
});

it.each(['grok', 'agy'] as const)('skips Stop grace and rejects reply for hooks-off %s', async agentKind => {
	const ctx = ctxOver(fakeApi([info({ agentKind, agentActivity: 'idle' })]));
	const caps = launchCapabilities(agentKind, { ...DEFAULT_SETTINGS, installManagedHooks: false });
	ctx.replySource = () => caps.reply;
	ctx.capabilities = () => caps;
	const idle = ctx.now();
	ctx.agentSignalChangedAt = () => idle;
	const params = { id: 'child', since: new Date(ctx.now() - 1).toISOString(), timeout: '0' };
	expect(parse(await handleWait(ctx, params)).settled).toBe(false);
	ctx.clock.t += agents[agentKind].settle!.settleMs;
	expect(parse(await handleWait(ctx, params))).toMatchObject({ settled: true, waitedMs: 0 });
	expect(parse(await handleReply(ctx, params))).toMatchObject({ error: { code: 'reply_unavailable' } });
});

it('confirms and settles a hooks-off agy turn entirely between samples', async () => {
	const monitor = new OutputMonitor();
	vi.useFakeTimers();
	try {
		const target = info({ agentKind: 'agy', agentActivityChangedAt: null });
		const caps = launchCapabilities('agy', DEFAULT_SETTINGS, false);
		const session = { agentKind: 'agy', status: 'running', capabilities: caps, agentActivity: 'unknown',
			settlement: new TurnSettlement({ settleMs: 250, maxSettleMs: 1500 }) } as import('../types').Session;
		monitor.onEvent((_id, event) => {
			const signal = screenActivity(session, event);
			if (signal) applyActivity(session, signal, {}, caps.reply, () => {
				target.agentActivity = session.agentActivity;
				target.agentActivityChangedAt = new Date().toISOString();
			});
		});
		const draw = (footer: string) => {
			const text = '────\n>\n────\n' + footer;
			monitor.feed('child', 'draw', { profile: 'agy', hooks: false, getVisibleText: () => text });
			monitor.sample('child', text);
		};
		draw('? for shortcuts');
		vi.advanceTimersByTime(250);
		const ctx = ctxOver(fakeApi([target]), Date.now());
		ctx.now = Date.now;
		ctx.settlement = () => session.settlement;
		ctx.sleep = ms => { vi.advanceTimersByTime(ms); return Promise.resolve(); };
		ctx.replySource = () => caps.reply;
		ctx.agentSignalChangedAt = () => session.agentSignalChangedAtMs;
		vi.advanceTimersByTime(10);
		schedule(() => draw('esc to cancel'), 20);
		schedule(() => draw('? for shortcuts'), 60);
		const send = parse(await handleSend(ctx, { id: 'child', caller: 'parent', text: 'quick' }));
		expect(send.submitted).toBe(true);
		expect(parse(await handleWait(ctx, { id: 'child', since: String(send.sentAt), timeout: '1000' })))
			.toMatchObject({ settled: true, agentActivity: 'idle' });
	} finally {
		monitor.destroy();
		vi.useRealTimers();
	}
});

it.each(['claude', 'grok', 'agy', 'codex'] as const)('uses the %s screen across zero-timeout wait probes', async agentKind => {
	vi.useFakeTimers();
	try {
		const end = Date.now();
		const target = info({ agentKind, lastTurnEndedAt: new Date(end).toISOString() });
		const ctx = ctxOver(fakeApi([target]), end);
		ctx.now = Date.now;
		const params = { id: 'child', timeout: '0', since: new Date(end - 1).toISOString() };
		const probe = async () => parse(await handleWait(ctx, params)).settled;
		const { settleMs, maxSettleMs } = agents[agentKind].settle!;
		expect(parse(await handleWait(ctx, { id: 'child', timeout: '0' })).settled).toBe(true);
		expect(await probe()).toBe(false);
		vi.advanceTimersByTime(settleMs - 1);
		ctx.settlement('child')!.render('answer');
		vi.advanceTimersByTime(settleMs - 1);
		expect(await probe()).toBe(false);
		target.title = 'New summary';
		ctx.settlement('child')!.render('answer');
		vi.advanceTimersByTime(1);
		expect(await probe()).toBe(true);
		vi.setSystemTime(end + maxSettleMs - 1);
		ctx.settlement('child')!.render('redraw');
		expect(await probe()).toBe(false);
		vi.advanceTimersByTime(1);
		expect(await probe()).toBe(true);
		target.agentActivity = 'working';
		expect(await probe()).toBe(false);
	} finally {
		vi.useRealTimers();
	}
});
