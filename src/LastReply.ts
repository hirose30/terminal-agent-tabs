import type { PublicReply } from './PublicApi';

export type ReplyMode = PublicReply['source'] | 'stop-disabled' | 'unsupported';

const MAX_REPLY_BYTES = 1024 * 1024;

export function isStopMode(mode: ReplyMode): mode is Extract<ReplyMode, `${string}-stop-hook`> {
	return mode.endsWith('-stop-hook');
}

export function stopCompletion(text: string | undefined, loggedAtMs: number | undefined, readAtMs: number, source: PublicReply['source']) {
	const endedAt = new Date(loggedAtMs ?? readAtMs);
	return { endedAt, reply: text === undefined ? undefined : makeReply(text, endedAt, source) };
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
