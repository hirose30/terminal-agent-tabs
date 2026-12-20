import { promises as fs } from 'fs';
import * as path from 'path';
import { parseCodexReply } from './CodexMessage';
import type { PublicReply } from '../PublicApi';

const MAX_TAIL_BYTES = 8 * 1024 * 1024;

/** Resumed tabs can refer to any creation day. Only descend through YYYY/MM/DD. */
export async function findRollout(root: string, id: string, depth = 0): Promise<string | null> {
	const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => null);
	if (!entries) return null;
	if (depth === 3) {
		const prefix = /^rollout-(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-)?/;
		const file = entries.find(e => e.isFile() && prefix.test(e.name) && e.name.replace(prefix, '') === id + '.jsonl');
		return file ? path.join(root, file.name) : null;
	}
	const pattern = depth === 0 ? /^\d{4}$/ : /^\d{2}$/;
	const dirs = entries.filter(e => e.isDirectory() && pattern.test(e.name)).map(e => e.name);
	for (const dir of dirs.sort().reverse()) {
		const file = await findRollout(path.join(root, dir), id, depth + 1);
		if (file) return file;
	}
	return null;
}

export async function readCodexReply(file: string): Promise<PublicReply | null> {
	const handle = await fs.open(file, 'r').catch(() => null);
	if (!handle) return null;
	try {
		const { size } = await handle.stat();
		const limit = Math.min(size, MAX_TAIL_BYTES);
		let tail = Buffer.alloc(0);
		while (tail.length < limit) {
			const length = Math.min(limit, Math.max(65536, tail.length * 2));
			const start = size - length;
			const chunk = Buffer.alloc(length - tail.length);
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, start);
			if (bytesRead !== chunk.length) return null;
			tail = Buffer.concat([chunk, tail]);
			const newline = start === 0 ? -1 : tail.indexOf(10);
			if (start > 0 && newline < 0) continue;
			const reply = parseCodexReply(tail.toString('utf8', newline + 1));
			if (reply) return reply;
		}
		return null;
	} catch {
		return null;
	} finally {
		await handle.close();
	}
}
