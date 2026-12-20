import { promises as fs } from 'fs';
import { parseCodexReply } from './CodexMessage';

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

	constructor(private through: number) {}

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

	async poll(file: string | undefined, now: number): Promise<string[]> {
		const rows = file ? await this.appended(file).catch(() => null) : null;
		if (rows === null) {
			if (this.idleAt === undefined || now - this.idleAt < FALLBACK_MS) return [];
			this.idleAt = undefined;
			this.through = now;
			return ['Codex finished its turn.'];
		}
		const messages: string[] = [];
		for (const row of rows) {
			if (!row.includes('task_complete')) continue;
			const reply = parseCodexReply(row);
			if (!reply) continue;
			const ended = Date.parse(reply.endedAt);
			if (ended <= this.through) continue;
			this.through = ended;
			this.idleAt = undefined;
			this.working = false;
			if (!this.interrupted) messages.push(reply.text.slice(0, 200));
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
