import { appendFileSync, writeFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexCompletion } from '../agents/CodexCompletion';

function line(ms: number, turnId?: string) {
	return JSON.stringify({
		timestamp: new Date(ms).toISOString(), type: 'event_msg',
		payload: { type: 'task_complete', turn_id: turnId, last_agent_message: 'reply ' + ms },
	}) + '\n';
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

	it('uses turn IDs when timestamps or reply text collide', async () => {
		appendFileSync(file, line(1200, 'a') + line(1200, 'b') + line(1300, 'a'));
		expect((await monitor.poll(file, 1600)).map(row => row.message)).toEqual(['reply 1200', 'reply 1200']);
		appendFileSync(file, line(1400, 'b'));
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

	it('ignores Esc interruptions with or without a file and resets next turn', async () => {
		monitor.title(true, 1100);
		monitor.input('\x1b');
		monitor.title(false, 1300);
		expect(await monitor.poll(undefined, 5000)).toEqual([]);
		appendFileSync(file, line(1300));
		expect(await monitor.poll(file, 5100)).toEqual([{ endedAt: 1300 }]);
		monitor.title(true, 5200);
		appendFileSync(file, line(5500));
		expect(await monitor.poll(file, 5600)).toEqual([{ message: 'reply 5500', endedAt: 5500 }]);
	});

	it('alerts for late A but not interrupted B in the same poll', async () => {
		monitor.title(true, 1100);
		monitor.title(false, 1300);
		monitor.title(true, 1500);
		monitor.input('\x1b');
		monitor.title(false, 1800);
		appendFileSync(file, line(1200, 'A') + line(1750, 'B'));
		expect(await monitor.poll(file, 2000)).toEqual([{ message: 'reply 1200', endedAt: 1200 }, { endedAt: 1750 }]);
	});

	it('keeps an interruption local when C starts before the rollout is read', async () => {
		monitor.title(true, 1500);
		monitor.input('\x1b');
		monitor.title(false, 1800);
		monitor.title(true, 2000);
		appendFileSync(file, line(1750) + line(1200) + line(2200));
		expect(await monitor.poll(file, 2300)).toEqual([
			{ endedAt: 1750 }, { message: 'reply 1200', endedAt: 1200 }, { message: 'reply 2200', endedAt: 2200 }
		]);
	});

	it('alerts for both distinct turns in a single rollout poll', async () => {
		appendFileSync(file, line(1200) + line(1200) + line(1500));
		expect((await monitor.poll(file, 1600)).map(row => row.message)).toEqual(['reply 1200', 'reply 1500']);
	});

	it.each(['before', 'after'])('ties Escape to submission B when A is polled %s Escape without idle', async order => {
		vi.useFakeTimers();
		try {
			monitor.title(true, 1100);
			appendFileSync(file, line(1300, 'A'));
			vi.setSystemTime(1400);
			monitor.input('\r');
			monitor.title(true, 1500);
			const rows = order === 'before' ? await monitor.poll(file, 1550) : [];
			vi.setSystemTime(1600);
			monitor.input('\x1b');
			appendFileSync(file, line(1700, 'B'));
			rows.push(...await monitor.poll(file, 1800));
			expect(rows).toEqual([{ message: 'reply 1300', endedAt: 1300 }, { endedAt: 1700 }]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('bounds rollout and interruption history while retaining recent duplicate protection', async () => {
		for (let i = 0; i < 1000; i++) {
			const start = 1100 + i * 10;
			monitor.title(true, start);
			monitor.input('\x1b');
			monitor.title(false, start + 5);
			appendFileSync(file, line(start + 4, String(i)));
			if (i % 50 === 49) expect(await monitor.poll(file, start + 8)).toHaveLength(50);
		}
		appendFileSync(file, line(12000, '999'));
		expect(await monitor.poll(file, 13000)).toEqual([]);
		expect(monitor['seenTurns'].size).toBeLessThanOrEqual(256);
		expect(monitor['interruptions'].length).toBeLessThanOrEqual(256);
	});

	it('does not replay evicted rows when a long rollout is truncated', async () => {
		const rows = Array.from({ length: 400 }, (_, i) => line(1100 + i, String(i)));
		appendFileSync(file, rows.join(''));
		expect(await monitor.poll(file, 1600)).toHaveLength(400);
		writeFileSync(file, rows.slice(0, 300).join('') + line(1700, 'new'));
		expect(await monitor.poll(file, 1800)).toEqual([{ message: 'reply 1700', endedAt: 1700 }]);
	});

	it('closes Escape on Enter before idle even if the next turn has no spinner', async () => {
		vi.useFakeTimers();
		try {
			monitor.title(true, 1500);
			monitor.input('\x1b');
			vi.setSystemTime(1700);
			monitor.input('\r');
			appendFileSync(file, line(1800, 'next'));
			expect(await monitor.poll(file, 1900)).toEqual([{ message: 'reply 1800', endedAt: 1800 }]);
		} finally {
			vi.useRealTimers();
		}
	});
});
