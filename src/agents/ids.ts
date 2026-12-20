import { isAgyId } from './AgyAgent';
import type { CreateSessionContext, CreateSessionProfileInfo } from '../PublicApi';

export interface StoredIds {
	resumeKey?: string;
	codexSessionId?: string;
	agyConversationId?: string;
}

export function capturedIds(ids: StoredIds) {
	return { agentId: ids.codexSessionId, conversationId: ids.agyConversationId };
}

export function storedIds(agentId?: string, conversationId?: string): StoredIds {
	const ids: StoredIds = {};
	const trimmed = agentId?.trim();
	if (isSafeCliSessionId(trimmed)) ids.codexSessionId = trimmed;
	if (isAgyId(conversationId)) ids.agyConversationId = conversationId;
	return ids;
}

export function readIds(obj: { codexSessionId?: unknown; agyConversationId?: unknown }): StoredIds {
	return storedIds(typeof obj.codexSessionId === 'string' ? obj.codexSessionId : undefined,
		typeof obj.agyConversationId === 'string' ? obj.agyConversationId : undefined);
}

/**
 * A resumeKey is used both as a CLI session id and as a scrollback filename, so it must be a
 * strict filename-safe token (our generated values are UUIDs). Rejects path-traversal / unsafe text.
 */
export function isSafeResumeKey(value: unknown): value is string {
	return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

/** Codex session ids are passed as CLI arguments, not used as filenames. */
export function isSafeCliSessionId(value: unknown): value is string {
	return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,256}$/.test(value);
}

export function explicitResume(profile: CreateSessionProfileInfo, resumeId: string | undefined, cwd: string, cliId: string, ctx: CreateSessionContext): StoredIds {
	const resolved: StoredIds = {};
	if (profile.resumeStrategy === 'assign-id') {
		if (resumeId === undefined) {
			throw new Error(`createSession: resuming "${cliId}" requires resumeId (the conversation's session id)`);
		}
		if (!isSafeResumeKey(resumeId)) {
			throw new Error('createSession: resumeId contains unsupported characters');
		}
		if (!ctx.conversationExists(cwd, resumeId, cliId)) {
			throw new Error(`createSession: no conversation ${resumeId} found for cwd ${cwd}`);
		}
		resolved.resumeKey = resumeId;
	} else if (profile.resumeStrategy === 'agy-conversation') {
		if (!isAgyId(resumeId)) throw new Error('createSession: agy requires a conversation UUID as resumeId');
		resolved.agyConversationId = resumeId;
	} else if (profile.resumeStrategy === 'continue-latest') {
		if (resumeId !== undefined) {
			if (!isSafeCliSessionId(resumeId)) {
				throw new Error('createSession: resumeId contains unsupported characters');
			}
			resolved.codexSessionId = resumeId;
		}
	} else {
		if (!profile.supportsResume) {
			throw new Error(`createSession: "${cliId}" does not support resume`);
		}
		if (resumeId !== undefined) {
			throw new Error(`createSession: "${cliId}" cannot resume a specific conversation; omit resumeId`);
		}
	}
	return resolved;
}
