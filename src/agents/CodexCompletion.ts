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
	private idleAt?: number;
	private interrupted = false;

	private readonly seenTurns = new Set<string>();
	private through: number;

	constructor(private replayThrough: number) {
		this.through = replayThrough;
	}

	title(working: boolean, now: number): void {
		if (working === this.working) return;
		this.working = working;
		if (working) {
			this.idleAt = undefined;
			this.interrupted = false;
		} else if (!this.interrupted) {
			this.idleAt = now;
		}
	}

	input(data: string): void {
		if (data === '\x1b' && this.working) {
			this.interrupted = true;
		} else if (data.includes('\r') && !this.working) {
			// A new submission may complete without a spinner.
			this.interrupted = false;
		}
	}

	async poll(file: string | undefined, now: number): Promise<{ message: string; endedAt: number }[]> {
		const rows = file ? await this.appended(file).catch(() => null) : null;
		if (rows === null) {
			if (this.idleAt === undefined || now - this.idleAt < FALLBACK_MS) return [];
			const endedAt = this.idleAt;
			this.idleAt = undefined;
			this.replayThrough = this.through = now;
			return [{ message: 'Codex finished its turn.', endedAt }];
		}
		const messages = [];
		for (const row of rows) {
			if (!row.includes('task_complete')) continue;
			const completion = parseCodexCompletion(row);
			if (!completion) continue;
			const { reply, turnId } = completion;
			const ended = Date.parse(reply.endedAt);
			// Older rollouts lack a turn ID. Keep their timestamp watermark.
			if (ended <= this.replayThrough || (turnId ? this.seenTurns.has(turnId) : ended <= this.through)) continue;
			if (turnId) this.seenTurns.add(turnId);
			this.through = Math.max(this.through, ended);
			this.idleAt = undefined;
			this.working = false;
			if (!this.interrupted) messages.push({ message: reply.text.slice(0, 200), endedAt: ended });
			this.interrupted = false;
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
