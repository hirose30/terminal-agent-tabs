import { promises as fs } from 'fs';
import { parseCodexResult } from './CodexMessage';

const CHUNK_BYTES = 512 * 1024;
const FALLBACK_MS = 2500;

/** One cursor per launch. Read only appended complete lines, including quick
 * turns whose working title was never seen. Never replay a resumed history. */
export class CodexCompletion {
	private file?: string;
	private offset = 0;
	private partial: Buffer[] = [];
	private latestEnd = -Infinity;
	private working = false;
	private startedAt = -Infinity;
	private idleAt?: number;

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
		const messages: { message?: string; endedAt: number }[] = [];
		const readable = file && await this.readAppended(file, row => {
			const result = parseCodexResult(row);
			if (!result) return;
			// Codex writes one task_complete or turn_aborted per turn ID.
			// The byte cursor handles appends and the cutoff handles rewinds.
			const { endedAt: ended, aborted, text } = result;
			if (ended <= this.replayThrough) return;
			this.latestEnd = Math.max(this.latestEnd, ended);
			if (ended >= this.startedAt) {
				this.idleAt = undefined;
				this.working = false;
			}
			const message = aborted ? undefined : text?.slice(0, 200) ?? 'Codex finished its turn.';
			messages.push({ message, endedAt: ended });
		}).catch(() => false);
		if (readable || messages.length || this.idleAt === undefined || now - this.idleAt < FALLBACK_MS) return messages;
		const endedAt = this.idleAt;
		this.idleAt = undefined;
		// Quick turns can finish between the idle title and this poll.
		this.replayThrough = Math.max(this.replayThrough, endedAt);
		return [{ message: 'Codex finished its turn.', endedAt }];
	}

	private async readAppended(file: string, consume: (row: string) => void): Promise<boolean> {
		const { size } = await fs.stat(file);
		if (file !== this.file || size < this.offset) {
			// Ordinary appends still accept out-of-order completions.
			this.replayThrough = Math.max(this.replayThrough, this.latestEnd);
			this.offset = 0;
			this.partial = [];
			this.file = file;
		}
		if (size === this.offset) return true;
		const handle = await fs.open(file, 'r');
		try {
			// Retain only an unfinished record across chunks and polls. Decode
			// after the newline so a UTF-8 character may straddle any read.
			while (this.offset < size) {
				const data = Buffer.alloc(Math.min(CHUNK_BYTES, size - this.offset));
				const { bytesRead } = await handle.read(data, 0, data.length, this.offset);
				if (!bytesRead) break;
				let start = 0;
				while (start < bytesRead) {
					const end = data.indexOf(10, start);
					if (end < 0) {
						this.partial.push(data.subarray(start, bytesRead));
						break;
					}
					const line = data.subarray(start, end);
					consume((this.partial.length ? Buffer.concat([...this.partial, line]) : line).toString('utf8'));
					this.partial = [];
					start = end + 1;
				}
				this.offset += bytesRead;
			}
			return true;
		} finally {
			await handle.close();
		}
	}
}
