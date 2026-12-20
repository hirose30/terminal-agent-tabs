import { appendFileSync, writeFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexRuntime } from '../agents/CodexRuntime';
import type { Session } from '../types';
import { parseCodexReply } from '../agents/CodexMessage';
import { CodexCompletion } from '../agents/CodexCompletion';

function line(ms: number, turnId?: string) {
	return JSON.stringify({
		timestamp: new Date(ms).toISOString(), type: 'event_msg',
		payload: { type: 'task_complete', turn_id: turnId, last_agent_message: 'reply ' + ms },
	}) + '\n';
}

function aborted(ms: number, turnId: string) {
	return JSON.stringify({ timestamp: new Date(ms).toISOString(), type: 'event_msg',
		payload: { type: 'turn_aborted', reason: 'interrupted', turn_id: turnId } }) + '\n';
}

describe('Codex completion notifications', () => {
	let dir: string;
	let file: string;
	let monitor: CodexCompletion;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'tat-completion-'));
		file = join(dir, 'rollout.jsonl');
		monitor = new CodexCompletion(1000);
	});
	afterEach(() => rmSync(dir, { recursive: true }));

	it('skips history and partial lines, then emits each quick turn once', async () => {
		appendFileSync(file, line(999) + line(1200).slice(0, 25));
		expect(await monitor.poll(file, 1300)).toEqual([]);
		appendFileSync(file, line(1200).slice(25) + line(1500));
		expect(await monitor.poll(file, 1600)).toEqual([
			{ message: 'reply 1200', endedAt: 1200 }, { message: 'reply 1500', endedAt: 1500 }
		]);
		expect(await monitor.poll(file, 1700)).toEqual([]);
	});

	it('alerts on a message-less completion and retains the latest reply through an abort', async () => {
		const rows = line(1100, 'A') + aborted(1200, 'B') + line(1300, 'C').replace('"reply 1300"', 'null');
		appendFileSync(file, rows);
		expect(await monitor.poll(file, 1400)).toEqual([
			{ message: 'reply 1100', endedAt: 1100 }, { endedAt: 1200 },
			{ message: 'Codex finished its turn.', endedAt: 1300 }
		]);
		expect(parseCodexReply(rows)?.text).toBe('reply 1100');
	});

	it('delivers separate turns with identical timestamps and reply text', async () => {
		appendFileSync(file, line(1200, 'a') + line(1200, 'b'));
		expect((await monitor.poll(file, 1600)).map(row => row.message)).toEqual(['reply 1200', 'reply 1200']);
		expect(await monitor.poll(file, 1700)).toEqual([]);
	});

	it('waits for a readable rollout even after the title goes idle', async () => {
		appendFileSync(file, line(999));
		monitor.title(true, 1100);
		monitor.title(false, 1200);
		expect(await monitor.poll(file, 6000)).toEqual([]);
		appendFileSync(file, line(6100));
		expect(await monitor.poll(file, 6200)).toEqual([{ message: 'reply 6100', endedAt: 6100 }]);
		expect(await monitor.poll(undefined, 9000)).toEqual([]);
	});

	it('falls back once for missing files and ignores late duplicates', async () => {
		monitor.title(false, 1100);
		expect(await monitor.poll(undefined, 5000)).toEqual([]);
		monitor.title(true, 5100);
		monitor.title(false, 5300);
		expect(await monitor.poll(file, 5400)).toEqual([]);
		expect(await monitor.poll(file, 8000)).toHaveLength(1);
		monitor.title(false, 8200);
		expect(await monitor.poll(file, 12000)).toEqual([]);
		appendFileSync(file, line(5300));
		expect(await monitor.poll(file, 12100)).toEqual([]);
	});

	it('keeps quick turns after the fallback title ends but before rollout discovery', async () => {
		monitor.title(true, 1100);
		monitor.title(false, 1300);
		expect(await monitor.poll(undefined, 4000)).toEqual([{ message: 'Codex finished its turn.', endedAt: 1300 }]);
		appendFileSync(file, line(1250, 'A') + line(1600, 'B') + aborted(1800, 'C'));
		expect(await monitor.poll(file, 4100)).toEqual([{ message: 'reply 1600', endedAt: 1600 }, { endedAt: 1800 }]);
		expect(await monitor.poll(file, 4200)).toEqual([]);
	});

	it('ends silently on abort and cancels the missing-file fallback', async () => {
		monitor.title(true, 1100);
		monitor.title(false, 1300);
		appendFileSync(file, aborted(1250, 'B'));
		expect(await monitor.poll(file, 1400)).toEqual([{ endedAt: 1250 }]);
		expect(await monitor.poll(undefined, 5000)).toEqual([]);
	});

	it('alerts for late A but not interrupted B in the same poll', async () => {
		monitor.title(true, 1100);
		monitor.title(false, 1300);
		monitor.title(true, 1500);
		monitor.title(false, 1800);
		appendFileSync(file, line(1200, 'A') + aborted(1750, 'B'));
		expect(await monitor.poll(file, 2000)).toEqual([{ message: 'reply 1200', endedAt: 1200 }, { endedAt: 1750 }]);
	});

	it('keeps an interruption local when C starts before the rollout is read', async () => {
		monitor.title(true, 1500);
		monitor.title(false, 1800);
		monitor.title(true, 2000);
		appendFileSync(file, aborted(1750, 'B') + line(1200) + line(2200));
		expect(await monitor.poll(file, 2300)).toEqual([
			{ endedAt: 1750 }, { message: 'reply 1200', endedAt: 1200 }, { message: 'reply 2200', endedAt: 2200 }
		]);
	});

	it('alerts for both distinct turns in a single rollout poll', async () => {
		appendFileSync(file, line(1200) + line(1500));
		expect((await monitor.poll(file, 1600)).map(row => row.message)).toEqual(['reply 1200', 'reply 1500']);
	});

	it.each(['before', 'after'])('records B abort without a spinner when A is polled %s B', async order => {
		monitor.title(true, 1100);
		appendFileSync(file, line(1300, 'A'));
		const rows = order === 'before' ? await monitor.poll(file, 1350) : [];
		appendFileSync(file, aborted(1700, 'B'));
		rows.push(...await monitor.poll(file, 1800));
		expect(rows).toEqual([{ message: 'reply 1300', endedAt: 1300 }, { endedAt: 1700 }]);
	});

	it.each(['queued B', 'an approval'])('uses the rollout after Esc on %s', async scenario => {
		const session = {} as Session;
		const runtime = new CodexRuntime({ sessions: new Map(), complete: vi.fn(), changed: vi.fn(), save: vi.fn(), debug: vi.fn() });
		runtime['codexCompletions'].set(session, monitor);
		vi.useFakeTimers();
		try {
			vi.setSystemTime(1100);
			runtime.title(session, true);
			vi.setSystemTime(1400);
			if (scenario === 'queued B') runtime.input(session, 'B\r');
			vi.setSystemTime(1800);
			runtime.input(session, '\x1b');
			if (scenario === 'queued B') {
				appendFileSync(file, line(1600, 'A') + aborted(1810, 'B'));
				expect(await monitor.poll(file, 2000)).toEqual([{ message: 'reply 1600', endedAt: 1600 }, { endedAt: 1810 }]);
			} else {
				// Declining a request resumes the same turn, with no intervening idle.
				vi.setSystemTime(1820);
				runtime.title(session, true);
				appendFileSync(file, line(1900, 'A'));
				expect(await monitor.poll(file, 2000)).toEqual([{ message: 'reply 1900', endedAt: 1900 }]);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([true, false])('reads every result across a large append, first discovery %s', async first => {
		if (!first) {
			appendFileSync(file, line(1050));
			expect(await monitor.poll(file, 1100)).toHaveLength(1);
		}
		const chunk = JSON.stringify({ type: 'response_item', text: 'x'.repeat(32768) }) + '\n';
		appendFileSync(file, line(1200, 'A') + chunk.repeat(260) + aborted(1400, 'B') + line(1500, 'C'));
		expect(await monitor.poll(file, 1600)).toEqual([
			{ message: 'reply 1200', endedAt: 1200 }, { endedAt: 1400 }, { message: 'reply 1500', endedAt: 1500 }
		]);
		expect(await monitor.poll(file, 1700)).toEqual([]);
	});

	it('preserves an incomplete multibyte result across reads and polls', async () => {
		const data = Buffer.from(line(1300).replace('reply 1300', '返事' + 'x'.repeat(1024 * 1024)));
		const split = data.indexOf('返') + 1;
		appendFileSync(file, data.subarray(0, split));
		expect(await monitor.poll(file, 1400)).toEqual([]);
		appendFileSync(file, data.subarray(split));
		expect(await monitor.poll(file, 1500)).toEqual([{ message: '返事' + 'x'.repeat(198), endedAt: 1300 }]);
	});

	it('uses only the cursor for repeated polls after 1000 turns', async () => {
		for (let i = 0; i < 1000; i++) {
			appendFileSync(file, line(1100 + i, String(i)));
			if (i % 50 === 49) expect(await monitor.poll(file, 2200)).toHaveLength(50);
		}
		expect(await monitor.poll(file, 2300)).toEqual([]);
		expect(monitor).not.toHaveProperty('seenTurns');
	});

	it('does not replay old rows when a long rollout is truncated', async () => {
		const rows = Array.from({ length: 400 }, (_, i) => line(1100 + i, String(i)));
		appendFileSync(file, rows.join(''));
		expect(await monitor.poll(file, 1600)).toHaveLength(400);
		writeFileSync(file, rows.slice(0, 300).join('') + line(1700, 'new'));
		expect(await monitor.poll(file, 1800)).toEqual([{ message: 'reply 1700', endedAt: 1700 }]);
	});

	it('alerts for the next completion after abort without a spinner', async () => {
		appendFileSync(file, aborted(1600, 'B') + line(1800, 'next'));
		expect(await monitor.poll(file, 1900)).toEqual([{ endedAt: 1600 }, { message: 'reply 1800', endedAt: 1800 }]);
	});
});
