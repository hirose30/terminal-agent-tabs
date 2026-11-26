import { describe, expect, it, vi } from 'vitest';
import {
	CLI_COMMAND_PREFIX,
	CLI_COMMANDS,
	cliError,
	handleList,
	registerCliCommands,
	wrapCliHandler,
	type CliCommandSpec,
} from '../CliCommands';
import type { PublicSessionInfo, TerminalAgentTabsApi } from '../PublicApi';

function fakeApi(sessions: PublicSessionInfo[] = []): TerminalAgentTabsApi {
	return {
		version: 1,
		listSessions: () => sessions,
		createSession: vi.fn(),
		sendInput: vi.fn(),
	} as unknown as TerminalAgentTabsApi;
}

const SAMPLE = { sessionId: 's1', name: 'claude' } as unknown as PublicSessionInfo;

describe('handleList', () => {
	it('answers one line of JSON with ok, apiVersion and the sessions', () => {
		const out = handleList(fakeApi([SAMPLE]));
		expect(out).not.toContain('\n');
		expect(JSON.parse(out)).toEqual({ ok: true, apiVersion: 1, sessions: [SAMPLE] });
	});

	it('returns an empty list when no tabs are open', () => {
		expect(JSON.parse(handleList(fakeApi()))).toEqual({ ok: true, apiVersion: 1, sessions: [] });
	});
});

describe('cliError', () => {
	it('answers ok:false with a code and message', () => {
		expect(JSON.parse(cliError('bad_flag', 'nope'))).toEqual({
			ok: false,
			error: { code: 'bad_flag', message: 'nope' },
		});
	});
});

describe('wrapCliHandler', () => {
	it('turns a thrown error into a JSON error', async () => {
		const spec: CliCommandSpec = {
			action: 'boom',
			description: 'x',
			flags: null,
			handler: () => {
				throw new Error('kaput');
			},
		};
		const out = await wrapCliHandler(fakeApi(), spec)({});
		expect(JSON.parse(out)).toEqual({ ok: false, error: { code: 'internal_error', message: 'kaput' } });
	});

	it('passes the CLI params through', async () => {
		const handler = vi.fn(() => 'ok');
		const spec: CliCommandSpec = { action: 'x', description: 'x', flags: null, handler };
		await wrapCliHandler(fakeApi(), spec)({ caller: 'grok' });
		expect(handler).toHaveBeenCalledWith(expect.anything(), { caller: 'grok' });
	});
});

describe('registerCliCommands', () => {
	it('registers nothing on Obsidian without registerCliHandler', () => {
		expect(registerCliCommands(undefined, fakeApi())).toBe(0);
	});

	it('registers every command under the plugin id prefix', () => {
		const register = vi.fn();
		const count = registerCliCommands(register, fakeApi());
		expect(count).toBe(CLI_COMMANDS.length);
		const ids = register.mock.calls.map((call) => call[0] as string);
		expect(ids).toContain(`${CLI_COMMAND_PREFIX}:list`);
		for (const id of ids) {
			expect(id.startsWith('terminal-agent-tabs:')).toBe(true);
		}
	});
});
