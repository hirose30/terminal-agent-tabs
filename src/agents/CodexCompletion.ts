import { promises as fs } from 'fs';
import { parseCodexCompletion } from './CodexMessage';

const MAX_BYTES = 8 * 1024 * 1024;
const FALLBACK_MS = 2500;

/** One cursor per launch. Read only appended complete lines, including quick
 * turns whose working title was never seen. Never replay a resumed history. */
export class CodexCompletion {
	private file?: string;
	private offset = 0;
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
		} else if (!this.interrupted(this.startedAt)) {
			this.idleAt = now;
		}
	}

	input(data: string): void {
		if (data === '\x1b' && this.working && !this.interrupted(this.startedAt)) {
			this.interruptions.push({ start: this.startedAt, end: Infinity });
		} else if (data.includes('\r') && !this.working) {
			this.endInterruption(Date.now());
		}
	}

	// A rollout poll may span several turns. Escape belongs only to the
	// working interval in which it was pressed, even after another start.
	private endInterruption(now: number): void {
		const last = this.interruptions[this.interruptions.length - 1];
		if (last?.end === Infinity) last.end = now;
	}

	private interrupted(at: number): boolean {
		return this.interruptions.some(({ start, end }) => start <= at && at < end);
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
			this.seenTurns.add(key);
			if (ended >= this.startedAt) {
				this.idleAt = undefined;
				this.working = false;
			}
			messages.push({ message: this.interrupted(ended) ? undefined : reply.text.slice(0, 200), endedAt: ended });
		}
		return messages;
	}

	private async appended(file: string): Promise<string[]> {
		const { size } = await fs.stat(file);
		if (file !== this.file || size < this.offset) {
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
