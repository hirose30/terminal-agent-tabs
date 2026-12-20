import { promises as fs } from 'fs';
import { remember, REPLAY_LIMIT } from './RecentCompletions';
import { parseCodexCompletion } from './CodexMessage';

const MAX_BYTES = 8 * 1024 * 1024;
const FALLBACK_MS = 2500;

/** One cursor per launch. Read only appended complete lines, including quick
 * turns whose working title was never seen. Never replay a resumed history. */
export class CodexCompletion {
	private file?: string;
	private offset = 0;
	private latestEnd = -Infinity;
	private working = false;
	private startedAt = -Infinity;
	private idleAt?: number;
	private interruptions: { start: number; end: number }[] = [];

	private readonly seenTurns = new Set<string | number>();

	constructor(private replayThrough: number) {}

	title(working: boolean, now: number): void {
		if (working === this.working) return;
		this.working = working;
		if (working) {
			this.endInterruption(now);
			this.startedAt = now;
			this.idleAt = undefined;
		} else if (this.interruptionIndex(this.startedAt) < 0) {
			this.idleAt = now;
		}
	}

	input(data: string): void {
		if (data === '\x1b' && this.working && this.interruptionIndex(this.startedAt) < 0) {
			this.interruptions.push({ start: this.startedAt, end: Infinity });
			if (this.interruptions.length > REPLAY_LIMIT) this.interruptions.shift();
		} else if (data.includes('\r') && data !== '\x1b\r') {
			// A second submission can share the first one's continuous spinner.
			// An earlier rollout row must neither consume Esc nor clear working.
			const now = Date.now();
			this.endInterruption(now);
			if (this.working) this.startedAt = now;
		}
	}

	private endInterruption(now: number): void {
		const last = this.interruptions[this.interruptions.length - 1];
		if (last?.end === Infinity) last.end = now;
	}

	private interruptionIndex(at: number): number {
		return this.interruptions.findIndex(({ start, end }) => start <= at && at < end);
	}

	async poll(file: string | undefined, now: number): Promise<{ message?: string; endedAt: number }[]> {
		const rows = file ? await this.appended(file).catch(() => null) : null;
		if (rows === null) {
			if (this.idleAt === undefined || now - this.idleAt < FALLBACK_MS) return [];
			const endedAt = this.idleAt;
			this.idleAt = undefined;
			this.replayThrough = now;
			return [{ message: 'Codex finished its turn.', endedAt }];
		}
		const messages = [];
		for (const row of rows) {
			if (!row.includes('task_complete')) continue;
			const completion = parseCodexCompletion(row);
			if (!completion) continue;
			const { reply, turnId } = completion;
			const ended = Date.parse(reply.endedAt);
			const key = turnId || ended;
			if (ended <= this.replayThrough || this.seenTurns.has(key)) continue;
			remember(this.seenTurns, key);
			this.latestEnd = Math.max(this.latestEnd, ended);
			if (ended >= this.startedAt) {
				this.idleAt = undefined;
				this.working = false;
			}
			const interrupted = this.interruptionIndex(ended);
			if (interrupted >= 0) this.interruptions.splice(interrupted, 1);
			messages.push({ message: interrupted >= 0 ? undefined : reply.text.slice(0, 200), endedAt: ended });
		}
		return messages;
	}

	private async appended(file: string): Promise<string[]> {
		const { size } = await fs.stat(file);
		if (file !== this.file || size < this.offset) {
			// A rewind can replay more than the bounded identity cache holds.
			// Ordinary appends still accept out-of-order completions.
			this.replayThrough = Math.max(this.replayThrough, this.latestEnd);
			this.offset = 0;
			this.file = file;
		}
		if (size === this.offset) return [];
		const start = Math.max(this.offset, size - MAX_BYTES);
		const handle = await fs.open(file, 'r');
		try {
			const data = Buffer.alloc(size - start);
			const { bytesRead } = await handle.read(data, 0, data.length, start);
			const end = data.lastIndexOf(10, bytesRead - 1);
			if (end < 0) return [];
			const first = start === this.offset ? 0 : data.indexOf(10) + 1;
			this.offset = start + end + 1;
			return data.toString('utf8', first, end).split('\n');
		} finally {
			await handle.close();
		}
	}
}
