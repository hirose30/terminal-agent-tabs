import type { PublicReply } from './PublicApi';

export type ReplyMode = PublicReply['source'] | 'stop-disabled' | 'unsupported';

const MAX_REPLY_BYTES = 1024 * 1024;

export function isStopMode(mode: ReplyMode): mode is 'claude-stop-hook' | 'grok-stop-hook' {
	return mode === 'claude-stop-hook' || mode === 'grok-stop-hook';
}

export function stopCompletion(text: string | undefined, loggedAtMs: number | undefined, readAtMs: number) {
	const endedAt = new Date(loggedAtMs ?? readAtMs);
	return { endedAt, reply: text === undefined ? undefined : makeReply(text, endedAt, 'claude-stop-hook') };
}

export function makeReply(text: string, endedAt: Date, source: PublicReply['source']): PublicReply {
	const iso = endedAt.toISOString();
	if (Buffer.byteLength(text) <= MAX_REPLY_BYTES) return { text, endedAt: iso, source };
	const bytes = Buffer.from(text);
	let end = MAX_REPLY_BYTES;
	// Move back to the beginning of a split UTF-8 character.
	while ((bytes[end] & 0xc0) === 0x80) end--;
	return { text: bytes.toString('utf8', 0, end), endedAt: iso, source, truncated: true };
}

/** Search in file order, skipping unfinished writes and non-message completions. */
export function parseCodexReply(lines: string): PublicReply | null {
	const rows = lines.split('\n');
	for (let i = rows.length - 1; i >= 0; i--) {
		if (!rows[i].includes('task_complete')) continue;
		try {
			const row = JSON.parse(rows[i]) as {
				type?: unknown;
				timestamp?: unknown;
				payload?: { type?: unknown; last_agent_message?: unknown; completed_at?: unknown };
			};
			const p = row?.payload;
			if (row?.type !== 'event_msg' || p?.type !== 'task_complete' || typeof p.last_agent_message !== 'string') continue;
			const seconds = p.completed_at;
			const ms = typeof seconds === 'number' || (typeof seconds === 'string' && seconds.trim())
				? Number(seconds) * 1000 : NaN;
			const timestamp = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
			// Preserve subsecond precision for quick turns when completed_at is whole seconds.
			const useTimestamp = !Number.isFinite(new Date(ms).getTime()) || Math.floor(timestamp / 1000) === ms / 1000;
			const endedAt = new Date(useTimestamp ? timestamp : ms);
			if (Number.isFinite(endedAt.getTime())) return makeReply(p.last_agent_message, endedAt, 'codex-transcript');
		} catch {
			// A concurrent append can leave the last line incomplete.
		}
	}
	return null;
}
