import { describe, it, expect } from 'vitest';
import {
	canAcceptInput,
	createPublicApi,
	resolveCreateSessionOptions,
	resolveReadLines,
	toPublicSessionInfo,
	MAX_OPENED_BY_LENGTH,
	MAX_READ_LINES,
	PUBLIC_API_VERSION,
	SUBMIT_DELAY_MS,
	SESSION_ID_ENV_VAR,
	type CreateSessionContext,
	type PublicApiDeps
} from '../PublicApi';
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
		agentKind: 'claude',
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

function makeContext(overrides: Partial<CreateSessionContext> = {}): CreateSessionContext {
	return {
		defaultCliId: 'claude',
		defaultCwd: '/vault',
		profiles: [
			{ id: 'claude', name: 'Claude', agentKind: 'claude', resumeStrategy: 'assign-id', supportsResume: true },
			{ id: 'codex', name: 'Codex', agentKind: 'codex', resumeStrategy: 'continue-latest', supportsResume: true },
			{ id: 'legacy', name: 'Legacy', agentKind: 'none', resumeStrategy: 'none', supportsResume: true },
			{ id: '__default_shell__', name: 'Default Shell', agentKind: 'none', resumeStrategy: 'none', supportsResume: false }
		],
		isAbsolutePath: (p) => p.startsWith('/'),
		directoryExists: (p) => ['/vault', '/work/repo'].includes(p),
		claudeTranscriptExists: (_cwd, id) => id === 'known-conversation',
		...overrides
	};
}

function apiOver(getSessions: () => Iterable<Session>, overrides: Partial<PublicApiDeps> = {}) {
	return createPublicApi({
		getSessions,
		getCreateSessionContext: () => makeContext(),
		openSession: () => Promise.reject(new Error('openSession not stubbed')),
		getSession: () => undefined,
		writeToSession: () => undefined,
		markUserInput: () => undefined,
		getOpenedBy: () => null,
		readScreen: () => null,
		getLastReply: () => Promise.resolve(null),
		closeSession: () => false,
		delay: () => Promise.resolve(),
		...overrides
	});
}

describe('toPublicSessionInfo', () => {
	it('masks even a settled deadline behind a startup screen', () => {
		const startupScreen = 'Announcement: Your 2026 Codex Recap';
		const session = makeSession({ startupScreen, readiness: { deadline: 1, idleSince: 0 } });
		expect(toPublicSessionInfo(session)).toMatchObject({ startupScreen, agentReadyAt: null });
	});

	it('maps session fields to the public shape', () => {
		expect(toPublicSessionInfo(makeSession())).toEqual({
			sessionId: 'sess-1',
			cliId: 'claude',
			status: 'running',
			agentKind: 'claude',
			agentReadyAt: null,
			agentActivity: 'idle',
			agentActivityChangedAt: '2026-10-12T08:00:05.000Z',
			lastTurnEndedAt: null,
			cwd: '/Users/me/project',
			title: 'My task',
			createdAt: '2026-10-12T08:00:00.000Z',
			exitCode: null,
			openedBy: null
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
			'agentKind',
			'agentReadyAt',
			'cliId',
			'createdAt',
			'cwd',
			'exitCode',
			'lastTurnEndedAt',
			'openedBy',
			'sessionId',
			'status',
			'title'
		]);
	});

	it.each(['codex', 'grok', 'agy'] as const)('exposes the first ready time for a custom %s profile', agentKind => {
		const deadline = Date.parse('2026-10-12T08:00:06.000Z');
		const session = makeSession({ cliId: 'custom', agentKind, readiness: { deadline, idleSince: deadline } });
		expect(toPublicSessionInfo(session)).toMatchObject({ agentKind, agentReadyAt: '2026-10-12T08:00:06.000Z' });
	});

	it.each(['none'] as const)('reports %s without readiness', agentKind => {
		const session = makeSession({ agentKind, readiness: { deadline: 1, idleSince: 0 } });
		expect(toPublicSessionInfo(session)).toMatchObject({ agentKind, agentReadyAt: null });
	});

	it('maps the last turn end time', () => {
		const at = new Date('2026-10-12T08:01:00.000Z');
		expect(toPublicSessionInfo(makeSession({ lastTurnEndedAt: at })).lastTurnEndedAt).toBe('2026-10-12T08:01:00.000Z');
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
		expect(apiOver(() => []).version).toBe(1);
	});

	it('returns an empty array when there are no sessions', () => {
		expect(apiOver(() => []).listSessions()).toEqual([]);
	});

	it('lists every session in source order', () => {
		const sessions = [
			makeSession({ sessionId: 'a', cliId: 'claude' }),
			makeSession({ sessionId: 'b', cliId: '__default_shell__', agentActivity: 'unknown' })
		];
		const list = apiOver(() => sessions).listSessions();
		expect(list.map((s) => s.sessionId)).toEqual(['a', 'b']);
		expect(list[1].cliId).toBe('__default_shell__');
	});

	it('reads live state on every call', () => {
		const sessions = [makeSession({ agentActivity: 'working' })];
		const api = apiOver(() => sessions);
		expect(api.listSessions()[0].agentActivity).toBe('working');
		sessions[0].agentActivity = 'blocked';
		sessions.push(makeSession({ sessionId: 'sess-2' }));
		const list = api.listSessions();
		expect(list[0].agentActivity).toBe('blocked');
		expect(list).toHaveLength(2);
	});

	it('returns copies that callers cannot use to mutate session state', () => {
		const session = makeSession();
		const api = apiOver(() => [session]);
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
		expect(apiOver(() => map.values()).listSessions()).toHaveLength(1);
	});

	it('is frozen so callers cannot replace its members', () => {
		const api = apiOver(() => []);
		expect(Object.isFrozen(api)).toBe(true);
	});
});

describe('listProfiles', () => {
	it('returns fresh public fields and marks the default used by createSession', () => {
		const ctx = makeContext({ defaultCliId: '__default_shell__' });
		const api = apiOver(() => [], { getCreateSessionContext: () => ctx });
		const first = api.listProfiles();
		expect(first.map((p) => p.id)).toEqual(ctx.profiles.map((p) => p.id));
		expect(first.filter((p) => p.isDefault)).toEqual([{
			id: resolveCreateSessionOptions({}, ctx).cliId, name: 'Default Shell',
			agentKind: 'none', supportsResume: false, isDefault: true
		}]);
		first[0].name = 'edited';
		first.pop();
		expect(api.listProfiles()[0]).toEqual({
			id: 'claude', name: 'Claude', agentKind: 'claude', supportsResume: true, isDefault: false
		});
		expect(api.listProfiles()).toHaveLength(4);
	});
});

describe('SESSION_ID_ENV_VAR', () => {
	it('is the documented variable name (public contract)', () => {
		expect(SESSION_ID_ENV_VAR).toBe('TAT_SESSION_ID');
	});
});

describe('resolveCreateSessionOptions', () => {
	const ctx = makeContext();

	it('defaults to a new session of the default CLI in the vault', () => {
		expect(resolveCreateSessionOptions(undefined, ctx)).toEqual({
			cliId: 'claude',
			cwd: '/vault',
			additionalArgs: [],
			startMode: 'new',
			background: false,
			openedBy: null
		});
	});

	it('passes through cliId, cwd and additionalArgs (trimmed strings, copied args)', () => {
		const args = ['--model', 'x'];
		const resolved = resolveCreateSessionOptions({ cliId: ' codex ', cwd: '/work/repo ', additionalArgs: args }, ctx);
		expect(resolved).toEqual({ cliId: 'codex', cwd: '/work/repo', additionalArgs: ['--model', 'x'], startMode: 'new', background: false, openedBy: null });
		expect(resolved.additionalArgs).not.toBe(args);
	});

	it('starts Codex fresh by default even with a cwd (no implicit resume)', () => {
		const resolved = resolveCreateSessionOptions({ cliId: 'codex', cwd: '/work/repo' }, ctx);
		expect(resolved.startMode).toBe('new');
		expect(resolved.codexSessionId).toBeUndefined();
	});

	it('rejects non-object options', () => {
		expect(() => resolveCreateSessionOptions('claude', ctx)).toThrow(/options must be an object/);
		expect(() => resolveCreateSessionOptions(['claude'], ctx)).toThrow(/options must be an object/);
	});

	it('rejects an unknown cliId instead of falling back to another profile', () => {
		expect(() => resolveCreateSessionOptions({ cliId: 'gemini' }, ctx)).toThrow(/unknown cliId "gemini".*claude, codex/);
	});

	it('rejects relative or missing directories instead of falling back to the vault', () => {
		expect(() => resolveCreateSessionOptions({ cwd: 'repo' }, ctx)).toThrow(/absolute path/);
		expect(() => resolveCreateSessionOptions({ cwd: '/does/not/exist' }, ctx)).toThrow(/not an existing directory/);
	});

	it('rejects malformed field types', () => {
		expect(() => resolveCreateSessionOptions({ cliId: 3 }, ctx)).toThrow(/"cliId" must be a non-empty string/);
		expect(() => resolveCreateSessionOptions({ cwd: '  ' }, ctx)).toThrow(/"cwd" must be a non-empty string/);
		expect(() => resolveCreateSessionOptions({ additionalArgs: '--x' }, ctx)).toThrow(/additionalArgs/);
		expect(() => resolveCreateSessionOptions({ additionalArgs: ['--x', 1] }, ctx)).toThrow(/additionalArgs/);
		expect(() => resolveCreateSessionOptions({ startMode: 'continue' }, ctx)).toThrow(/startMode/);
	});

	it('rejects resumeId without startMode "resume"', () => {
		expect(() => resolveCreateSessionOptions({ resumeId: 'known-conversation' }, ctx)).toThrow(/only valid with startMode "resume"/);
	});

	describe('resume', () => {
		it('Claude: requires a resumeId', () => {
			expect(() => resolveCreateSessionOptions({ startMode: 'resume' }, ctx)).toThrow(/requires resumeId/);
		});

		it('Claude: rejects unsafe ids and unknown conversations', () => {
			expect(() => resolveCreateSessionOptions({ startMode: 'resume', resumeId: '../etc' }, ctx)).toThrow(/resumeId contains unsupported characters/);
			expect(() => resolveCreateSessionOptions({ startMode: 'resume', resumeId: 'nope' }, ctx)).toThrow(/no conversation nope/);
		});

		it('Claude: resumes a known conversation by id', () => {
			expect(resolveCreateSessionOptions({ startMode: 'resume', resumeId: 'known-conversation' }, ctx)).toEqual({
				cliId: 'claude',
				cwd: '/vault',
				additionalArgs: [],
				startMode: 'resume',
				resumeKey: 'known-conversation',
				background: false,
				openedBy: null
			});
		});

		it('Codex: resumes the latest in cwd without an id, or a given session id', () => {
			const latest = resolveCreateSessionOptions({ cliId: 'codex', startMode: 'resume' }, ctx);
			expect(latest.startMode).toBe('resume');
			expect(latest.codexSessionId).toBeUndefined();
			const byId = resolveCreateSessionOptions({ cliId: 'codex', startMode: 'resume', resumeId: 'rollout-1.2' }, ctx);
			expect(byId.codexSessionId).toBe('rollout-1.2');
			expect(() => resolveCreateSessionOptions({ cliId: 'codex', startMode: 'resume', resumeId: 'a b' }, ctx)).toThrow(/resumeId contains unsupported characters/);
		});

		it('legacy resume profiles: allowed without an id, rejected with one', () => {
			expect(resolveCreateSessionOptions({ cliId: 'legacy', startMode: 'resume' }, ctx).startMode).toBe('resume');
			expect(() => resolveCreateSessionOptions({ cliId: 'legacy', startMode: 'resume', resumeId: 'x' }, ctx)).toThrow(/omit resumeId/);
		});

		it('profiles without resume support: rejected', () => {
			expect(() => resolveCreateSessionOptions({ cliId: '__default_shell__', startMode: 'resume' }, ctx)).toThrow(/does not support resume/);
		});
	});
});

describe('createPublicApi().createSession', () => {
	it('validates, opens the session and resolves with its public snapshot', async () => {
		const requests: unknown[] = [];
		const api = apiOver(() => [], {
			openSession: (request) => {
				requests.push(request);
				return Promise.resolve(makeSession({ sessionId: 'new-id', cliId: request.cliId, launchCwd: request.cwd }));
			}
		});
		const info = await api.createSession({ cliId: 'codex', cwd: '/work/repo' });
		expect(requests).toEqual([{ cliId: 'codex', cwd: '/work/repo', additionalArgs: [], startMode: 'new', background: false, openedBy: null }]);
		expect(info.sessionId).toBe('new-id');
		expect(info.cwd).toBe('/work/repo');
		expect(Object.keys(info)).not.toContain('process');
	});

	it('rejects (does not throw synchronously) on invalid options, without opening a tab', async () => {
		let opened = false;
		const api = apiOver(() => [], {
			openSession: () => {
				opened = true;
				return Promise.resolve(makeSession());
			}
		});
		const pending = api.createSession({ cliId: 'gemini' });
		await expect(pending).rejects.toThrow(/unknown cliId/);
		expect(opened).toBe(false);
	});

	it('propagates open failures as rejections', async () => {
		const api = apiOver(() => [], { openSession: () => Promise.reject(new Error('timed out')) });
		await expect(api.createSession()).rejects.toThrow('timed out');
	});
});

/** A stand-in process whose stdin writability can be controlled. */
function fakeProcess(writable: boolean): Session['process'] {
	return { stdin: { writable } } as unknown as Session['process'];
}

describe('canAcceptInput', () => {
	it('requires a running session with a writable stdin', () => {
		expect(canAcceptInput(makeSession({ process: fakeProcess(true) }))).toBe(true);
		expect(canAcceptInput(makeSession({ process: fakeProcess(false) }))).toBe(false);
		expect(canAcceptInput(makeSession({ process: null }))).toBe(false);
		expect(canAcceptInput(makeSession({ process: fakeProcess(true), status: 'exited' }))).toBe(false);
		expect(canAcceptInput(makeSession({ process: fakeProcess(true), status: 'error' }))).toBe(false);
	});
});

describe('createPublicApi().sendInput', () => {
	function setup(session: Session | undefined) {
		const writes: Array<[string, string]> = [];
		const marked: string[] = [];
		const api = apiOver(() => [], {
			getSession: (id) => (session && session.sessionId === id ? session : undefined),
			writeToSession: (id, text) => { writes.push([id, text]); },
			markUserInput: (id) => { marked.push(id); }
		});
		return { api, writes, marked };
	}

	it('writes raw text to a running session and returns true', () => {
		const { api, writes, marked } = setup(makeSession({ process: fakeProcess(true) }));
		expect(api.sendInput('sess-1', 'echo hi')).toBe(true);
		expect(writes).toEqual([['sess-1', 'echo hi']]);
		expect(marked).toEqual([]);
	});

	it('marks user input for Enter or a lone Esc, like typing in the tab', () => {
		const { api, marked } = setup(makeSession({ process: fakeProcess(true) }));
		api.sendInput('sess-1', 'yes\r');
		api.sendInput('sess-1', '\x1b');
		api.sendInput('sess-1', '\x1b[A');
		expect(marked).toEqual(['sess-1', 'sess-1']);
	});

	it('returns false and writes nothing for unknown or finished sessions', () => {
		const exited = setup(makeSession({ process: fakeProcess(true), status: 'exited' }));
		expect(exited.api.sendInput('sess-1', 'x\r')).toBe(false);
		expect(exited.writes).toEqual([]);
		expect(exited.marked).toEqual([]);
		const missing = setup(undefined);
		expect(missing.api.sendInput('nope', 'x')).toBe(false);
		expect(missing.writes).toEqual([]);
	});

	it('throws on non-string arguments', () => {
		const { api } = setup(makeSession({ process: fakeProcess(true) }));
		expect(() => api.sendInput(1 as unknown as string, 'x')).toThrow(/must be strings/);
		expect(() => api.sendInput('sess-1', undefined as unknown as string)).toThrow(/must be strings/);
	});
});

describe('resolveCreateSessionOptions: background and openedBy', () => {
	const ctx = makeContext();

	it('passes background and a trimmed openedBy through', () => {
		const resolved = resolveCreateSessionOptions({ background: true, openedBy: ' grok ' }, ctx);
		expect(resolved.background).toBe(true);
		expect(resolved.openedBy).toBe('grok');
	});

	it('rejects a non-boolean background and an over-long openedBy', () => {
		expect(() => resolveCreateSessionOptions({ background: 'yes' }, ctx)).toThrow(/background must be a boolean/);
		expect(() => resolveCreateSessionOptions({ openedBy: 'x'.repeat(MAX_OPENED_BY_LENGTH + 1) }, ctx)).toThrow(/openedBy must be at most/);
	});
});

describe('createPublicApi(): openedBy', () => {
	it('reports who opened each session', () => {
		const api = apiOver(() => [makeSession({ sessionId: 'a' }), makeSession({ sessionId: 'b' })], {
			getOpenedBy: (id) => (id === 'b' ? 'grok' : null)
		});
		expect(api.listSessions().map((s) => s.openedBy)).toEqual([null, 'grok']);
	});
});

describe('createPublicApi().sendMessage', () => {
	function setup(session: Session | undefined) {
		const events: string[] = [];
		const api = apiOver(() => [], {
			getSession: (id) => (session && session.sessionId === id ? session : undefined),
			writeToSession: (_id, text) => { events.push(`write:${JSON.stringify(text)}`); },
			delay: (ms) => {
				events.push(`delay:${ms}`);
				return Promise.resolve();
			}
		});
		return { api, events };
	}

	it('withholds the delayed Enter if a startup screen appears during paste', async () => {
		const session = makeSession({ process: fakeProcess(true) });
		const { api, events } = setup(session);
		const pending = api.sendMessage('sess-1', 'task');
		session.startupScreen = 'Confirmation: folder trust';
		await expect(pending).resolves.toBe(false);
		await expect(api.sendMessage('sess-1', 'task')).resolves.toBe(false);
		expect(events).toEqual(['write:"task"', `delay:${SUBMIT_DELAY_MS}`]);
	});

	it('types the text, waits, then presses Enter as a separate write', async () => {
		const { api, events } = setup(makeSession({ process: fakeProcess(true) }));
		await expect(api.sendMessage('sess-1', 'line 1\nline 2')).resolves.toBe(true);
		expect(events).toEqual(['write:"line 1\\nline 2"', `delay:${SUBMIT_DELAY_MS}`, 'write:"\\r"']);
	});

	it('resolves false and writes nothing for a session that cannot take input', async () => {
		const { api, events } = setup(makeSession({ process: fakeProcess(true), status: 'exited' }));
		await expect(api.sendMessage('sess-1', 'hi')).resolves.toBe(false);
		expect(events).toEqual([]);
	});

	it('rejects empty or non-string text', async () => {
		const { api } = setup(makeSession({ process: fakeProcess(true) }));
		await expect(api.sendMessage('sess-1', '')).rejects.toThrow(/must not be empty/);
		await expect(api.sendMessage('sess-1', 3 as unknown as string)).rejects.toThrow(/text must be a string/);
	});
});

describe('createPublicApi().readScreen', () => {
	it('passes the validated line count to the plugin and returns its text', () => {
		const calls: Array<[string, number | undefined]> = [];
		const api = apiOver(() => [], {
			readScreen: (id, lines) => {
				calls.push([id, lines]);
				return 'screen';
			}
		});
		expect(api.readScreen('sess-1')).toBe('screen');
		expect(api.readScreen('sess-1', { lines: 200 })).toBe('screen');
		expect(calls).toEqual([['sess-1', undefined], ['sess-1', 200]]);
	});

	it('returns null for a session without a tab', () => {
		expect(apiOver(() => []).readScreen('nope')).toBeNull();
	});

	it('rejects bad line counts', () => {
		const api = apiOver(() => []);
		expect(() => api.readScreen('sess-1', { lines: 0 })).toThrow(/lines must be an integer/);
		expect(() => api.readScreen('sess-1', { lines: 1.5 })).toThrow(/lines must be an integer/);
		expect(() => api.readScreen('sess-1', { lines: MAX_READ_LINES + 1 })).toThrow(/lines must be an integer/);
		expect(() => resolveReadLines('x')).toThrow(/options must be an object/);
	});
});

describe('createPublicApi().closeSession', () => {
	it('returns what the plugin reports', () => {
		const closed: string[] = [];
		const api = apiOver(() => [], {
			closeSession: (id) => {
				closed.push(id);
				return id === 'sess-1';
			}
		});
		expect(api.closeSession('sess-1')).toBe(true);
		expect(api.closeSession('nope')).toBe(false);
		expect(closed).toEqual(['sess-1', 'nope']);
		expect(() => api.closeSession(1 as unknown as string)).toThrow(/sessionId must be a string/);
	});
});

describe('profile-specific resume validation', () => {
	it('checks the requested alias profile when validating a Claude conversation', () => {
		const ctx = makeContext({
			profiles: [
				{ id: 'claude-priv', name: 'Private', agentKind: 'claude', resumeStrategy: 'assign-id', supportsResume: true },
				{ id: 'claude-sg', name: 'SG', agentKind: 'claude', resumeStrategy: 'assign-id', supportsResume: true }
			],
			claudeTranscriptExists: (cwd, id, cliId) => cwd === '/vault' && id === 'private-id' && cliId === 'claude-priv'
		});
		expect(resolveCreateSessionOptions({ cliId: 'claude-priv', startMode: 'resume', resumeId: 'private-id' }, ctx).resumeKey)
			.toBe('private-id');
		expect(() => resolveCreateSessionOptions({ cliId: 'claude-sg', startMode: 'resume', resumeId: 'private-id' }, ctx))
			.toThrow('no conversation');
	});
});

describe('getLastReply', () => {
	it('returns a copy and resolves null for unknown tabs', async () => {
		const reply = { text: 'hello', source: 'claude-stop-hook' as const, endedAt: new Date().toISOString() };
		const api = apiOver(() => [], { getLastReply: id => Promise.resolve(id === 'child' ? reply : null) });
		const copy = await api.getLastReply('child');
		expect(copy).toEqual(reply);
		expect(copy).not.toBe(reply);
		expect(await api.getLastReply('missing')).toBeNull();
	});
});

it('requires an exact conversation UUID for explicit agy resume', () => {
	const ctx = makeContext({ profiles: [
		{ id: 'agy', name: 'agy', agentKind: 'agy', resumeStrategy: 'agy-conversation', supportsResume: true }
	] });
	const opts = { cliId: 'agy', startMode: 'resume' } as const;
	const resumeId = '11111111-2222-3333-4444-555555555555';
	expect(resolveCreateSessionOptions({ ...opts, resumeId }, ctx).agyConversationId).toBe(resumeId);
	expect(() => resolveCreateSessionOptions(opts, ctx)).toThrow(/resumeId/);
	expect(() => resolveCreateSessionOptions({ ...opts, resumeId: '--continue' }, ctx)).toThrow(/resumeId/);
});

it('validates Grok resume against the selected workspace and forwards the assigned key', () => {
	const resumeId = '11111111-2222-3333-4444-555555555555';
	const ctx = makeContext({
		profiles: [{ id: 'grok', name: 'Grok', agentKind: 'grok', resumeStrategy: 'assign-id', supportsResume: true }],
		claudeTranscriptExists: (cwd, id, cliId) => cwd === '/work/repo' && id === resumeId && cliId === 'grok'
	});
	const opts = { cliId: 'grok', startMode: 'resume', cwd: '/work/repo' } as const;
	expect(resolveCreateSessionOptions({ ...opts, resumeId }, ctx).resumeKey).toBe(resumeId);
	expect(() => resolveCreateSessionOptions(opts, ctx)).toThrow(/resumeId/);
	expect(() => resolveCreateSessionOptions({ ...opts, resumeId, cwd: '/vault' }, ctx)).toThrow(/no conversation/);
});
