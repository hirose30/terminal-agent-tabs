import { promises as fs } from 'fs';
import { remember } from './RecentCompletions';
import { parseCodexResult } from './CodexMessage';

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
	private readonly seenTurns = new Set<string | number>();

	constructor(private replayThrough: number) {}

	title(working: boolean, now: number): void {
		if (working === this.working) return;
		this.working = working;
		if (working) {
			this.startedAt = now;
			this.idleAt = undefined;
		} else {
			this.idleAt = now;
		}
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
			const result = parseCodexResult(row);
			if (!result) continue;
			const { endedAt: ended, turnId, aborted, text } = result;
			const key = turnId || ended;
			if (ended <= this.replayThrough || this.seenTurns.has(key)) continue;
			remember(this.seenTurns, key);
			this.latestEnd = Math.max(this.latestEnd, ended);
			if (ended >= this.startedAt) {
				this.idleAt = undefined;
				this.working = false;
			}
			const message = aborted ? undefined : text?.slice(0, 200) ?? 'Codex finished its turn.';
			messages.push({ message, endedAt: ended });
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
