import type { PublicReply } from '../PublicApi';
import { makeReply } from '../LastReply';

/** Search in file order, skipping unfinished writes and non-message completions. */
export function parseCodexReply(lines: string): PublicReply | null {
	const rows = lines.split('\n');
	for (let i = rows.length - 1; i >= 0; i--) {
		if (!rows[i].includes('task_complete')) continue;
		const result = parseCodexResult(rows[i]);
		if (result?.text !== undefined) return makeReply(result.text, new Date(result.endedAt), 'codex-transcript');
	}
	return null;
}

export function parseCodexResult(line: string) {
	if (!line.includes('task_complete') && !line.includes('turn_aborted')) return;
	try {
		const row = JSON.parse(line) as {
			type?: unknown;
			timestamp?: unknown;
			payload?: { type?: unknown; last_agent_message?: unknown; completed_at?: unknown; turn_id?: unknown };
		};
		const p = row?.payload;
		if (row?.type !== 'event_msg' || (p?.type !== 'task_complete' && p?.type !== 'turn_aborted')) return;
		const seconds = p.completed_at;
		const ms = typeof seconds === 'number' || (typeof seconds === 'string' && seconds.trim())
			? Number(seconds) * 1000 : NaN;
		const timestamp = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
		// Preserve subsecond precision for quick turns when completed_at is whole seconds.
		const useTimestamp = !Number.isFinite(new Date(ms).getTime()) || Math.floor(timestamp / 1000) === ms / 1000;
		const endedAt = new Date(useTimestamp ? timestamp : ms);
		if (Number.isFinite(endedAt.getTime())) return {
			endedAt: endedAt.getTime(),
			turnId: typeof p.turn_id === 'string' ? p.turn_id : undefined,
			aborted: p.type === 'turn_aborted',
			text: p.type === 'task_complete' && typeof p.last_agent_message === 'string' ? p.last_agent_message : undefined
		};
	} catch {
		// A concurrent append can leave the last line incomplete.
	}
}
