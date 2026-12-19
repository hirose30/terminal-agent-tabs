import { describe, expect, it, vi } from 'vitest';
import {
	CLI_COMMAND_PREFIX,
	CLI_COMMANDS,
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
import type { PublicSessionInfo, TerminalAgentTabsApi } from '../PublicApi';

function info(overrides: Partial<PublicSessionInfo> = {}): PublicSessionInfo {
	return {
		sessionId: 'child',
		cliId: 'claude',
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
	return {
		api,
		clock,
		replyMode: () => 'claude-stop-hook',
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
	it('is not settled while working', () => {
		expect(isWaitSettled(info({ agentActivity: 'working' }), undefined)).toBe(false);
	});

	it('without since, settles on any non-working state', () => {
		expect(isWaitSettled(info({ agentActivity: 'idle' }), undefined)).toBe(true);
		expect(isWaitSettled(info({ agentActivity: 'blocked' }), undefined)).toBe(true);
	});

	it('with since, needs a state change after that time', () => {
		const since = Date.parse('2026-11-26T00:00:10.000Z');
		expect(isWaitSettled(info({ agentActivityChangedAt: '2026-11-26T00:00:05.000Z' }), since)).toBe(false);
		expect(isWaitSettled(info({ agentActivityChangedAt: '2026-11-26T00:00:20.000Z' }), since)).toBe(true);
		expect(isWaitSettled(info({ agentActivityChangedAt: null }), since)).toBe(false);
	});

	it('with since, also settles on a turn that ended after it without a state change', () => {
		const since = Date.parse('2026-11-26T00:00:10.000Z');
		const quickReply = info({ agentActivityChangedAt: '2026-11-26T00:00:05.000Z', lastTurnEndedAt: '2026-11-26T00:00:12.000Z' });
		expect(isWaitSettled(quickReply, since)).toBe(true);
		const olderTurn = info({ agentActivityChangedAt: '2026-11-26T00:00:05.000Z', lastTurnEndedAt: '2026-11-26T00:00:06.000Z' });
		expect(isWaitSettled(olderTurn, since)).toBe(false);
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
		// The mocks stand in for the write that clears the blocked state.
		const sent = parse(await handleSend(ctx, {
			caller: 'parent', id: 'child', text: 'y', noenter: String(noenter),
		}));
		expect(sent).toEqual({ ok: true, sessionId: 'child', sentAt: target.agentActivityChangedAt });
		const since = sent.sentAt as string;
		expect(parse(await handleWait(ctx, { id: 'child', since, timeout: '0' })).settled).toBe(false);

		const advance = ctx.sleep;
		let polls = 0;
		ctx.sleep = async (ms) => {
			await advance(ms);
			polls++;
			target.agentActivity = polls === 1 ? 'working' : 'idle';
			target.agentActivityChangedAt = new Date(ctx.clock.t).toISOString();
		};
		expect(parse(await handleWait(ctx, { id: 'child', since, timeout: '1000' }))).toEqual({
			ok: true, sessionId: 'child', settled: true, agentActivity: 'idle', waitedMs: 2 * WAIT_POLL_MS,
		});
		expect(polls).toBe(2);
	});

	it('sends the unescaped text with Enter and returns sentAt', async () => {
		const api = fakeApi([info()]);
		const ctx = ctxOver(api);
		const out = parse(await handleSend(ctx, { caller: 'parent', id: 'child', text: 'hi\\nthere' }));
		expect(api.mocks.sendMessage).toHaveBeenCalledWith('child', 'hi\nthere');
		expect(out).toEqual({ ok: true, sessionId: 'child', sentAt: new Date(ctx.clock.t).toISOString() });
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

describe('handleRead', () => {
	it('returns the screen text and activity', () => {
		const api = fakeApi([info({ agentActivity: 'blocked' })]);
		expect(parse(handleRead(ctxOver(api), { id: 'child', lines: '50' }))).toEqual({
			ok: true, sessionId: 'child', agentActivity: 'blocked', text: 'screen text',
		});
		expect(api.mocks.readScreen).toHaveBeenCalledWith('child', { lines: 50 });
	});

	it('reports a tab that is not open', () => {
		const api = fakeApi([], { readScreen: vi.fn(() => null) });
		expect((parse(handleRead(ctxOver(api), { id: 'nope' })).error as { code: string }).code).toBe('not_found');
	});
});

describe('handleWait', () => {
	it('settles once the agent changes state after since', async () => {
		const target = info({ agentActivity: 'working', agentActivityChangedAt: '2026-11-26T01:00:01.000Z' });
		const api = fakeApi([target]);
		const ctx = ctxOver(api);
		const advance = ctx.sleep;
		let polls = 0;
		ctx.sleep = (ms) => {
			polls++;
			if (polls === 3) {
				target.agentActivity = 'idle';
				target.agentActivityChangedAt = '2026-11-26T01:00:05.000Z';
			}
			return advance(ms);
		};
		const out = parse(await handleWait(ctx, { id: 'child', since: '2026-11-26T01:00:00.000Z' }));
		expect(out).toEqual({ ok: true, sessionId: 'child', settled: true, agentActivity: 'idle', waitedMs: 3 * WAIT_POLL_MS });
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
	it('registers nothing on Obsidian without registerCliHandler', () => {
		expect(registerCliCommands(undefined, ctxOver(fakeApi()))).toBe(0);
	});

	it('registers every command under the plugin id prefix', () => {
		const register = vi.fn();
		expect(registerCliCommands(register, ctxOver(fakeApi()))).toBe(CLI_COMMANDS.length);
		const ids = register.mock.calls.map((call) => call[0] as string);
		expect(ids).toEqual(['list', 'new', 'send', 'read', 'wait', 'close', 'reply'].map((a) => `${CLI_COMMAND_PREFIX}:${a}`));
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
		ctx.replyMode = () => mode;
		expect(await handleReply(ctx, { id })).toMatch(/reply_unavailable.*read/);
	});
	it('rejects invalid dates and excludes equal or older replies', async () => {
		const ctx = ctxOver(fakeApi([info()], { getLastReply: () => Promise.resolve(reply) }));
		await expect(handleReply(ctx, { id, since: 'bad' })).rejects.toMatchObject({ code: 'bad_flag' });
		for (const time of [since, '2026-11-27']) {
			expect(await handleReply(ctx, { id, since: time })).toContain('no_new_reply');
		}
	});
	it('retries idle Codex until a newer completion arrives', async () => {
		const fresh = { ...reply, source: 'codex-transcript', endedAt: '2026-11-26T01:00:00.001Z', truncated: true };
		const getLastReply = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(reply).mockResolvedValue(fresh);
		const ctx = ctxOver(fakeApi([info()], { getLastReply }));
		ctx.replyMode = () => 'codex-transcript';
		expect(parse(await handleReply(ctx, { id, since }))).toMatchObject({ ok: true, ...fresh });
		expect(getLastReply).toHaveBeenCalledTimes(3);
	});
	it('bounds the first Codex completion race and skips retries without since', async () => {
		const ctx = ctxOver(fakeApi([info()]));
		ctx.replyMode = () => 'codex-transcript';
		const start = ctx.now();
		expect(await handleReply(ctx, { id })).toContain('no_reply');
		expect(ctx.now()).toBe(start);
		expect(await handleReply(ctx, { id, since })).toContain('no_new_reply');
		expect(ctx.now() - start).toBe(2000);
	});
});
