import { describe, it, expect } from 'vitest';
import { createPublicApi, toPublicSessionInfo, PUBLIC_API_VERSION, SESSION_ID_ENV_VAR } from '../PublicApi';
import type { Session } from '../types';

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		sessionId: 'sess-1',
		process: null,
		winsizePipe: null,
		terminal: null,
		fitAddon: null,
		fontSize: 14,
		headerText: 'My task',
		status: 'running',
		agentActivity: 'idle',
		agentActivityChangedAt: new Date('2026-10-12T08:00:05.000Z'),
		exitCode: null,
		createdAt: new Date('2026-10-12T08:00:00.000Z'),
		cliId: 'claude',
		supportsResume: true,
		launchCwd: '/Users/me/project',
		resumeKey: 'resume-key',
		codexSessionId: 'codex-id',
		tabLaunchConfig: { cliId: 'claude', additionalArgs: [] },
		lastOutputLine: 'last line',
		debugLogPath: '/tmp/debug.log',
		...overrides
	};
}

describe('toPublicSessionInfo', () => {
	it('maps session fields to the public shape', () => {
		expect(toPublicSessionInfo(makeSession())).toEqual({
			sessionId: 'sess-1',
			cliId: 'claude',
			status: 'running',
			agentActivity: 'idle',
			agentActivityChangedAt: '2026-10-12T08:00:05.000Z',
			cwd: '/Users/me/project',
			title: 'My task',
			createdAt: '2026-10-12T08:00:00.000Z',
			exitCode: null
		});
	});

	it('exposes exactly the documented keys and no internal references', () => {
		const info = toPublicSessionInfo(makeSession({
			// Stand-ins for live handles: must never leak into the public object.
			process: {} as Session['process'],
			terminal: {} as Session['terminal']
		}));
		expect(Object.keys(info).sort()).toEqual([
			'agentActivity',
			'agentActivityChangedAt',
			'cliId',
			'createdAt',
			'cwd',
			'exitCode',
			'sessionId',
			'status',
			'title'
		]);
	});

	it('maps a never-changed activity time to null', () => {
		expect(toPublicSessionInfo(makeSession({ agentActivityChangedAt: null })).agentActivityChangedAt).toBeNull();
	});

	it('carries exit status and code for exited sessions', () => {
		const info = toPublicSessionInfo(makeSession({ status: 'exited', exitCode: 130, agentActivity: 'unknown' }));
		expect(info.status).toBe('exited');
		expect(info.exitCode).toBe(130);
		expect(info.agentActivity).toBe('unknown');
	});

	it('round-trips through JSON unchanged', () => {
		const info = toPublicSessionInfo(makeSession());
		expect(JSON.parse(JSON.stringify(info))).toEqual(info);
	});
});

describe('createPublicApi', () => {
	it('reports version 1', () => {
		expect(PUBLIC_API_VERSION).toBe(1);
		expect(createPublicApi(() => []).version).toBe(1);
	});

	it('returns an empty array when there are no sessions', () => {
		expect(createPublicApi(() => []).listSessions()).toEqual([]);
	});

	it('lists every session in source order', () => {
		const sessions = [
			makeSession({ sessionId: 'a', cliId: 'claude' }),
			makeSession({ sessionId: 'b', cliId: '__default_shell__', agentActivity: 'unknown' })
		];
		const list = createPublicApi(() => sessions).listSessions();
		expect(list.map((s) => s.sessionId)).toEqual(['a', 'b']);
		expect(list[1].cliId).toBe('__default_shell__');
	});

	it('reads live state on every call', () => {
		const sessions = [makeSession({ agentActivity: 'working' })];
		const api = createPublicApi(() => sessions);
		expect(api.listSessions()[0].agentActivity).toBe('working');
		sessions[0].agentActivity = 'blocked';
		sessions.push(makeSession({ sessionId: 'sess-2' }));
		const list = api.listSessions();
		expect(list[0].agentActivity).toBe('blocked');
		expect(list).toHaveLength(2);
	});

	it('returns copies that callers cannot use to mutate session state', () => {
		const session = makeSession();
		const api = createPublicApi(() => [session]);
		const first = api.listSessions();
		first[0].title = 'Tampered';
		first.push(toPublicSessionInfo(makeSession({ sessionId: 'injected' })));
		expect(session.headerText).toBe('My task');
		const second = api.listSessions();
		expect(second).toHaveLength(1);
		expect(second[0].title).toBe('My task');
	});

	it('accepts any iterable source (e.g. Map values)', () => {
		const map = new Map([['sess-1', makeSession()]]);
		expect(createPublicApi(() => map.values()).listSessions()).toHaveLength(1);
	});

	it('is frozen so callers cannot replace its members', () => {
		const api = createPublicApi(() => []);
		expect(Object.isFrozen(api)).toBe(true);
	});
});

describe('SESSION_ID_ENV_VAR', () => {
	it('is the documented variable name (public contract)', () => {
		expect(SESSION_ID_ENV_VAR).toBe('TAT_SESSION_ID');
	});
});
