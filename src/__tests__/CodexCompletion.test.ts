import { appendFileSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
});
