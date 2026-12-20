import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodexRuntime } from '../agents/CodexRuntime';
import type { Session } from '../types';
import { readCodexReply } from '../agents/CodexReply';
import { CodexSessionCapture } from '../agents/CodexSessionCapture';

const tmpHomes: string[] = [];

afterEach(() => {
	for (const home of tmpHomes.splice(0)) {
		fs.rmSync(home, { recursive: true, force: true });
	}
});

function makeHome(): string {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tat-codex-capture-'));
	tmpHomes.push(home);
	return home;
}

function dayDir(home: string, timestampMs: number): string {
	const date = new Date(timestampMs);
	return path.join(
		home,
		'.codex',
		'sessions',
		String(date.getFullYear()),
		String(date.getMonth() + 1).padStart(2, '0'),
		String(date.getDate()).padStart(2, '0')
	);
}

function writeRollout(home: string, id: string, cwd: string, timestampMs: number, padding: string = '', writtenMs = timestampMs): void {
	const dir = dayDir(home, timestampMs);
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `rollout-${id}.jsonl`);
	const timestamp = new Date(timestampMs).toISOString();
	const line = JSON.stringify({
		type: 'session_meta',
		timestamp: new Date(writtenMs).toISOString(),
		payload: { id, cwd, timestamp, padding }
	});
	fs.writeFileSync(file, `${line}\n{"type":"event"}\n`);
	const date = new Date(writtenMs);
	fs.utimesSync(file, date, date);
}

describe('CodexSessionCapture', () => {
	it('recovers a launch-dated transcript written 27 seconds later with fresh claims', async () => {
		const home = makeHome();
		const launch = new Date(2026, 11, 20, 6, 24, 39).getTime();
		let now = launch;
		writeRollout(home, 'existing', home, launch);
		const capture = new CodexSessionCapture({ homeDir: home, now: () => now });
		const first = capture.prepareLaunch(home);
		const second = capture.prepareLaunch(home);
		const claims = new Set<string>();
		now += 15000;
		expect(capture.findForLaunch(first, claims)).toBeNull();
		now += 12000;
		first.workingMs = second.workingMs = now;
		writeRollout(home, 'late', home, launch + 2000, '', now);
		const file = path.join(dayDir(home, launch), 'rollout-late.jsonl');
		fs.appendFileSync(file, JSON.stringify({
			type: 'event_msg', timestamp: new Date(now).toISOString(),
			payload: { type: 'task_complete', last_agent_message: 'done' }
		}) + '\n');
		fs.utimesSync(file, new Date(now), new Date(now));
		const match = capture.findForLaunch(first, claims);
		expect(match).toMatchObject({ id: 'late', file });
		claims.add('late');
		expect(capture.findForLaunch(second, claims)).toBeNull();
		writeRollout(home, 'other', home, launch + 3000, '', now);
		expect(capture.findForLaunch(second, claims)?.id).toBe('other');
		expect(await readCodexReply(file)).toMatchObject({ text: 'done' });
	});

	it('rejects an external process started a minute later on both polling and lazy scans', () => {
		const home = makeHome();
		const start = Date.now();
		let now = start;
		const capture = new CodexSessionCapture({ homeDir: home, now: () => now });
		const tab = capture.prepareLaunch(home);
		now += 120000;
		writeRollout(home, 'external', home, start + 60000, '', now);
		expect(capture.findForLaunch(tab, new Set())).toBeNull();
		tab.workingMs = now;
		expect(capture.findForLaunch(tab, new Set())).toBeNull();
		writeRollout(home, 'own', home, start + 1300, '', now);
		expect(capture.findForLaunch(tab, new Set())?.id).toBe('own');
	});

	it('uses Enter for lazy capture after a startup spinner without a turn spinner', () => {
		const home = makeHome();
		const start = Date.now();
		const capture = new CodexSessionCapture({ homeDir: home, now: () => start });
		const tab = capture.prepareLaunch(home);
		tab.workingMs = start + 1300;
		const peer = { ...tab, spawnMs: start + 1000 };
		writeRollout(home, 'quick', home, start + 1300, '', start + 27000);
		expect(capture.findForLaunch(tab, new Set())).toBeNull();
		tab.enterMs = start + 27000;
		expect(capture.findForLaunch(tab, new Set(), [peer])?.id).toBe('quick');
	});

	it('keeps an unsent tab with a startup spinner from claiming its neighbor’s prompt', () => {
		const home = makeHome();
		const start = Date.now();
		const capture = new CodexSessionCapture({ homeDir: home, now: () => start });
		const tab = capture.prepareLaunch(home);
		tab.workingMs = start + 1300;
		const peer = { ...tab, spawnMs: start + 1000, enterMs: start + 4000 };
		writeRollout(home, 'peer', home, start + 2300, '', peer.enterMs);
		expect(capture.findForLaunch(tab, new Set(), [peer])).toBeNull();
		expect(capture.findForLaunch(peer, new Set(), [tab])?.id).toBe('peer');
	});

	it('checks both time windows inclusively and ranks by absolute start offset', () => {
		const home = makeHome();
		const start = Date.now();
		const capture = new CodexSessionCapture({ homeDir: home, now: () => start });
		const tab = capture.prepareLaunch(home);
		const turn = start + 60000;
		tab.workingMs = turn;
		const claims = new Set<string>();
		writeRollout(home, 'early-write', home, start, '', turn - 5001);
		writeRollout(home, 'late-write', home, start, '', turn + 20001);
		writeRollout(home, 'early-start', home, start - 2001, '', turn);
		writeRollout(home, 'late-start', home, start + 20001, '', turn);
		expect(capture.findForLaunch(tab, claims)).toBeNull();
		writeRollout(home, 'early', home, start - 2000, '', turn - 5000);
		writeRollout(home, 'late', home, start + 20000, '', turn + 20000);
		writeRollout(home, 'closest', home, start + 100, '', turn);
		for (const id of ['closest', 'early', 'late']) {
			expect(capture.findForLaunch(tab, claims)?.id).toBe(id);
			claims.add(id);
		}
	});

	it.each([0, 1])('matches two tabs by process start when tab %i prompts first', first => {
		const home = makeHome();
		let now = Date.now();
		const capture = new CodexSessionCapture({ homeDir: home, now: () => now });
		const a = capture.prepareLaunch(home);
		now += 1000;
		const b = capture.prepareLaunch(home);
		const tabs = [a, b];
		const claims = new Set<string>();
		now += 60000;
		tabs[first].workingMs = now;
		tabs[1 - first].workingMs = now + 100;
		writeRollout(home, String(first), home, tabs[first].spawnMs + 1300, '', now);
		expect(capture.findForLaunch(tabs[1 - first], claims, tabs)).toBeNull();
		writeRollout(home, String(1 - first), home, tabs[1 - first].spawnMs + 1300, '', now + 100);
		expect(capture.findForLaunch(b, claims, tabs)?.id).toBe('1');
		expect(capture.findForLaunch(a, claims, tabs)?.id).toBe('0');
		claims.add('1');
		expect(capture.findForLaunch(a, claims)?.id).toBe('0');
	});

	it('declines equal start distances for competing tabs and for competing files', () => {
		const home = makeHome();
		const start = Date.now();
		const capture = new CodexSessionCapture({ homeDir: home, now: () => start });
		const a = capture.prepareLaunch(home);
		const b = { ...a, spawnMs: start + 1000 };
		a.workingMs = b.workingMs = start + 6000;
		writeRollout(home, 'middle', home, start + 500, '', a.workingMs);
		expect(capture.findForLaunch(a, new Set(), [b])).toBeNull();
		expect(capture.findForLaunch(b, new Set(), [a])).toBeNull();
		writeRollout(home, 'other', home, start - 500, '', a.workingMs);
		expect(capture.findForLaunch(a, new Set())).toBeNull();
	});

	it('isolates baseline and capture in the specified sessions directory', () => {
		const home = makeHome();
		const privateHome = makeHome();
		const sinceMs = new Date(2026, 0, 2, 10, 0, 0).getTime();
		writeRollout(home, 'default-only', home, sinceMs + 100);
		writeRollout(privateHome, 'private-existing', home, sinceMs + 100);
		const capture = new CodexSessionCapture({
			homeDir: home,
			sessionsDir: path.join(privateHome, '.codex', 'sessions'),
			now: () => sinceMs + 300
		});
		const cwd = capture.resolveRealCwd(home);
		const baseline = capture.snapshotRolloutIds(cwd, sinceMs);
		expect([...baseline]).toEqual(['private-existing']);
		writeRollout(privateHome, 'private-new', home, sinceMs + 200);
		expect(capture.findNewRolloutId(cwd, sinceMs, baseline, new Set())).toBe('private-new');
		expect(capture.capturedFile('private-new')).toBe(path.join(dayDir(privateHome, sinceMs), 'rollout-private-new.jsonl'));
		expect(capture.capturedFile('default-only')).toBeUndefined();
	});

	it('ignores rollout ids present in the pre-spawn baseline', () => {
		const home = makeHome();
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tat-cwd-'));
		const sinceMs = new Date(2026, 0, 2, 10, 0, 0).getTime();
		writeRollout(home, 'existing', cwd, sinceMs + 100);
		const capture = new CodexSessionCapture({ homeDir: home, now: () => sinceMs + 300 });

		const baseline = capture.snapshotRolloutIds(capture.resolveRealCwd(cwd), sinceMs);
		writeRollout(home, 'created-by-spawn', cwd, sinceMs + 200);

		expect(capture.findNewRolloutId(capture.resolveRealCwd(cwd), sinceMs, baseline, new Set())).toBe('created-by-spawn');
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it('skips rollout ids already claimed by another live session', () => {
		const home = makeHome();
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tat-cwd-'));
		const sinceMs = new Date(2026, 0, 2, 10, 0, 0).getTime();
		writeRollout(home, 'first', cwd, sinceMs + 100);
		writeRollout(home, 'second', cwd, sinceMs + 200);
		const capture = new CodexSessionCapture({ homeDir: home, now: () => sinceMs + 300 });

		expect(capture.findNewRolloutId(
			capture.resolveRealCwd(cwd),
			sinceMs,
			new Set(),
			new Set(['first'])
		)).toBe('second');
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it('searches day directories derived from sinceMs through now across month boundaries', () => {
		const home = makeHome();
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tat-cwd-'));
		const sinceMs = new Date(2026, 0, 31, 23, 59, 59).getTime();
		const laterMs = sinceMs + 2000;
		writeRollout(home, 'next-month', cwd, laterMs);
		const capture = new CodexSessionCapture({ homeDir: home, now: () => laterMs });

		expect(capture.findNewRolloutId(capture.resolveRealCwd(cwd), sinceMs, new Set(), new Set())).toBe('next-month');
		fs.rmSync(cwd, { recursive: true, force: true });
	});

	it('reads a session_meta line beyond the old 256KB boundary', () => {
		const home = makeHome();
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'tat-cwd-'));
		const sinceMs = new Date(2026, 0, 2, 10, 0, 0).getTime();
		writeRollout(home, 'large-meta', cwd, sinceMs + 100, 'x'.repeat(300_000));
		const capture = new CodexSessionCapture({ homeDir: home, now: () => sinceMs + 200 });

		expect(capture.findNewRolloutId(capture.resolveRealCwd(cwd), sinceMs, new Set(), new Set())).toBe('large-meta');
		fs.rmSync(cwd, { recursive: true, force: true });
	});
});

describe('ID-less Codex resume', () => {
	const start = new Date(2026, 11, 20, 12).getTime();
	const old = start - 90 * 86400000;
	function append(home: string, id: string, at: number) {
		const file = path.join(dayDir(home, old), 'rollout-' + id + '.jsonl');
		fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', timestamp: new Date(at).toISOString(),
			payload: { type: 'task_started' } }) + '\n');
		fs.utimesSync(file, new Date(at), new Date(at));
		return file;
	}

	it('detects an old rollout appended on --last, ignoring touches, other cwds and claims', async () => {
		const home = makeHome();
		for (const id of ['chosen', 'busy', 'touch', 'other']) writeRollout(home, id, id === 'other' ? '/' : home, old);
		const capture = new CodexSessionCapture({ homeDir: home, now: () => start });
		const launch = capture.prepareLaunch(home, 'latest');
		const touch = path.join(dayDir(home, old), 'rollout-touch.jsonl');
		fs.utimesSync(touch, new Date(start + 10), new Date(start + 10));
		append(home, 'busy', start + 20);
		append(home, 'other', start + 30);
		const file = append(home, 'chosen', start + 40);
		const files = await capture.resumeCandidates(launch);
		expect(capture.findForLaunch(launch, new Set(['busy']), [], files)).toMatchObject({ id: 'chosen', file });
		expect(capture.findForLaunch(launch, new Set(['busy', 'chosen']), [], files)).toBeNull();
		expect(capture.findForLaunch(capture.prepareLaunch(home), new Set())).toBeNull();
	});

	it('pairs simultaneous pickers by selection time, even when the second polls first', async () => {
		const home = makeHome();
		for (const id of ['a', 'b']) writeRollout(home, id, home, old);
		const capture = new CodexSessionCapture({ homeDir: home, now: () => start });
		const a = capture.prepareLaunch(home, 'picker');
		const b = capture.prepareLaunch(home, 'picker');
		a.selectionMs = start + 60000;
		append(home, 'a', a.selectionMs + 100);
		expect(capture.findForLaunch(b, new Set(), [a], await capture.resumeCandidates(b))).toBeNull();
		b.selectionMs = start + 65000;
		append(home, 'b', b.selectionMs + 100);
		const files = await capture.resumeCandidates(b);
		expect(capture.findForLaunch(b, new Set(), [a], files)?.id).toBe('b');
		expect(capture.findForLaunch(a, new Set(['b']), [], await capture.resumeCandidates(a))?.id).toBe('a');
	});

	it.each(['Enter', 'working'])('retains A’s pre-write %s when B polls first after later input', async evidence => {
		const home = makeHome();
		writeRollout(home, 'a', home, old);
		const sessions = ['a', 'b'].map(sessionId => ({ sessionId, status: 'running',
			capabilities: { capture: 'rollout' } } as Session));
		const [a, b] = sessions;
		const runtime = new CodexRuntime({ sessions: new Map(sessions.map(s => [s.sessionId, s])),
			debug: vi.fn(), save: vi.fn(), changed: vi.fn(), complete: vi.fn() });
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			// Drive polls explicitly via read() so B always scans first.
			for (const session of sessions) {
				runtime.prepare(path.join(home, '.codex', 'sessions'), home, 'picker')(session);
				runtime['pendingCaptures'].get(session)!.pollUntil = start + 15000;
			}
			now.mockReturnValue(start + 100);
			runtime.input(a, '\r');
			now.mockReturnValue(start + 200);
			runtime.input(b, '\r');
			const signal = () => evidence === 'Enter' ? runtime.input(a, '\r') : runtime.working(a);
			now.mockReturnValue(start + 400);
			signal();
			append(home, 'a', start + 410);
			now.mockReturnValue(start + 500);
			signal();
			await runtime.read(b);
			expect(b.agentSessionId).toBeUndefined();
			await runtime.read(a);
			expect(a.agentSessionId).toBe('a');
			expect(runtime.pendingPicker(a)).toBe(false);
		} finally {
			now.mockRestore();
		}
	});

	it('captures the first append even when one record exceeds 64 KiB', async () => {
		const home = makeHome();
		writeRollout(home, 'old', home, old);
		const capture = new CodexSessionCapture({ homeDir: home, now: () => start });
		const launch = capture.prepareLaunch(home, 'latest');
		const file = path.join(dayDir(home, old), 'rollout-old.jsonl');
		fs.appendFileSync(file, JSON.stringify({ type: 'turn_context', timestamp: new Date(start + 500).toISOString(),
			payload: { padding: 'x'.repeat(70000) } }) + '\n');
		fs.utimesSync(file, new Date(start + 500), new Date(start + 500));
		expect(await capture.resumeCandidates(launch)).toMatchObject([{ id: 'old' }]);
	});

	it('persists a late picker choice once and delivers only the new reply and completion', async () => {
		const home = makeHome();
		const root = path.join(home, '.codex', 'sessions');
		writeRollout(home, 'chosen', home, old);
		const file = path.join(dayDir(home, old), 'rollout-chosen.jsonl');
		const finish = (at: number, text: string) => {
			fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', timestamp: new Date(at).toISOString(),
				payload: { type: 'task_complete', last_agent_message: text } }) + '\n');
			fs.utimesSync(file, new Date(at), new Date(at));
		};
		finish(old + 5000, 'history');
		const session = { sessionId: 'tab', createdAt: new Date(start), status: 'running',
			capabilities: { completion: true, reply: 'codex-transcript' } } as Session;
		const host = { sessions: new Map([['tab', session]]), debug: vi.fn(), save: vi.fn(), changed: vi.fn(), complete: vi.fn() };
		const runtime = new CodexRuntime(host);
		const chosen = vi.fn();
		vi.useFakeTimers();
		vi.stubGlobal('window', { setTimeout });
		try {
			vi.setSystemTime(start);
			runtime.prepare(root, home, 'picker')(session, chosen);
			expect(runtime.startup(session)).toBe('Confirmation: Codex session picker');
			session.startupScreen = 'Announcement: Your 2026 Codex Recap';
			runtime.input(session, '\x1b');
			session.startupScreen = undefined;
			expect(runtime.startup(session)).toBe('Confirmation: Codex session picker');
			runtime.title(session, true);
			runtime.title(session, false);
			await vi.advanceTimersByTimeAsync(60000);
			expect(host.complete).not.toHaveBeenCalled();
			expect(host.save).not.toHaveBeenCalled();
			runtime.input(session, '\r');
			expect(runtime.startup(session)).toBeUndefined();
			await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(1));
			// Expire the capture window before waking its next poll. Advancing
			// through every tick races the real filesystem against fake timers.
			vi.setSystemTime(start + 80000);
			await vi.advanceTimersByTimeAsync(1000);
			await vi.waitFor(() => expect(runtime['pendingCaptures'].get(session)?.pollUntil).toBe(0));
			runtime.input(session, 'quick\r');
			finish(Date.now() + 10, 'fresh');
			await vi.waitFor(() => expect(chosen).toHaveBeenCalledWith('chosen'));
			expect(session).toMatchObject({ agentSessionId: 'chosen', transcriptPath: file });
			expect(host.save).toHaveBeenCalledOnce();
			expect(await runtime.read(session)).toMatchObject({ text: 'fresh' });
			await vi.advanceTimersByTimeAsync(1500);
			await vi.waitFor(() => expect(host.complete).toHaveBeenCalledOnce());
			expect(host.complete).toHaveBeenCalledWith(session, 'fresh', expect.any(Number));
			expect(host.debug).not.toHaveBeenCalled();
		} finally {
			host.sessions.clear();
			vi.unstubAllGlobals();
			vi.useRealTimers();
		}
	});

	it('captures a fresh conversation after leaving a long-lived picker', async () => {
		const home = makeHome();
		let now = start;
		const capture = new CodexSessionCapture({ homeDir: home, now: () => now });
		const launch = capture.prepareLaunch(home, 'picker');
		launch.selectionMs = now += 60000;
		writeRollout(home, 'new', home, now + 10);
		expect(capture.findForLaunch(launch, new Set(), [], await capture.resumeCandidates(launch))?.id).toBe('new');
	});
});
