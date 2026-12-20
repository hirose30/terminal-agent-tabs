import * as fs from 'fs';
import * as path from 'path';
import { setTimeout as sleep } from 'timers/promises';
import type { Session } from './types';
import type { HookEvent } from './HookEventMonitor';
import { makeReply } from './LastReply';
import type { PublicReply } from './PublicApi';

const hookName = 'terminal-agent-tabs';
const events = ['SessionStart', 'PreInvocation', 'Stop'] as const;

// Shared across vaults. Only agy tabs receive the two path variables.
const command = 'if [ -n "$TAT_SESSION_ID" ] && [ -n "$TAT_AGY_RELAY" ] && [ -n "$TAT_AGY_EVENTS" ]; then python3 "$TAT_AGY_RELAY" agy "$TAT_AGY_EVENTS" --tat-session "$TAT_SESSION_ID"; fi; echo "{}"';

export function ensureAgyHooks(home: string): void {
	const dir = path.join(home, '.gemini', 'config');
	const file = path.join(dir, 'hooks.json');
	const spec = Object.fromEntries(events.map(event => [event, [{ command }]]));
	fs.mkdirSync(dir, { recursive: true });
	if (!fs.existsSync(file)) {
		fs.writeFileSync(file, JSON.stringify({ [hookName]: spec }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
		return;
	}
	const stat = fs.lstatSync(file);
	if (!stat.isFile()) throw new Error('Unexpected hooks file');
	const original = fs.readFileSync(file, 'utf8');
	const hooks = JSON.parse(original) as Record<string, unknown>;
	if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw new Error('Invalid hooks file');
	if (hookName in hooks) {
		const existing = hooks[hookName] as Record<string, unknown>;
		if (events.every(event => JSON.stringify(existing?.[event]) === JSON.stringify(spec[event])) && existing.enabled !== false) return;
		throw new Error('Existing hook name in use');
	}
	// Preserve unrelated hooks. Never truncate a live config on a failed write.
	const temp = file + '.' + crypto.randomUUID();
	const entry = JSON.stringify({ [hookName]: spec }, null, 2).slice(1, -1).trimEnd();
	const merged = original.replace('{', () => '{' + entry + (Object.keys(hooks).length ? ',' : ''));
	fs.writeFileSync(temp, merged, { mode: stat.mode, flag: 'wx' });
	try {
		if (fs.readFileSync(file, 'utf8') !== original) throw new Error('Concurrent hooks edit');
		fs.renameSync(temp, file);
	} finally {
		if (fs.existsSync(temp)) fs.unlinkSync(temp);
	}
}

export function isAgyId(id: unknown): id is string {
	return typeof id === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id);
}

export interface AgyHook {
	event: typeof events[number];
	id: string;
	complete: boolean;
	file?: string;
	firstStep?: number;
}

export function parseAgyHook(data: Record<string, unknown>, tatSessionId?: string, loggedAtMs?: number): HookEvent | null {
	const event = events.find(name => name === data.hookEventName);
	const id = data.conversationId;
	if (!event || !tatSessionId || !isAgyId(id) || (data.rootConversationId && data.rootConversationId !== id)) return null;
	const complete = event === 'Stop' && data.terminationReason === 'NO_TOOL_CALL';
	return {
		tatSessionId, loggedAtMs, source: 'agy',
		notificationType: complete ? 'task_complete' : 'agent_event',
		notificationTitle: complete ? 'Task complete' : 'Agent event',
		message: complete ? 'Task complete' : event,
		soundKind: complete ? 'complete' : 'event',
		agy: {
			id, event, complete,
			file: typeof data.transcriptPath === 'string' ? data.transcriptPath : undefined,
			firstStep: typeof data.initialNumSteps === 'number' ? data.initialNumSteps : undefined
		}
	};
}

export function agyScreen(lines: string[]): 'approval' | 'ready' | 'interrupted' | null {
	const text = lines.map(line => line.trim()).join('\n');
	if (/^>\s*\d+\.\s+\S/m.test(text) && /↑\/↓ Navigate/.test(text)
		&& (/Run this command\?/.test(text) || /Requesting permission for:/.test(text))
		&& /esc to cancel/i.test(text)) return 'approval';
	if (!/^>(?:\s.*)?\n─{3,}\n\? for shortcuts\b/m.test(text)) return null;
	return /Interrupted · What should Antigravity CLI do instead\?\n─+\n>\n/.test(text) ? 'interrupted' : 'ready';
}

// Only the last step of the completed invocation can be the answer. Never
// backtrack to an earlier response while agy is flushing the transcript.
export async function readAgyReply(home: string, hook: AgyHook, endedAt: Date, firstStep = 0): Promise<PublicReply | null> {
	const file = path.join(home, '.gemini', 'antigravity-cli', 'brain', hook.id, '.system_generated', 'logs', 'transcript_full.jsonl');
	if (!hook.complete || !isAgyId(hook.id) || hook.file !== file) return null;
	for (const delay of [0, 100, 400, 800]) {
		if (delay) await sleep(delay);
		try {
			const handle = await fs.promises.open(file, 'r');
			try {
				const { size } = await handle.stat();
				const tail = Buffer.alloc(Math.min(size, 8 * 1024 * 1024));
				const { bytesRead } = await handle.read(tail, 0, tail.length, size - tail.length);
				const line = tail.toString('utf8', 0, bytesRead).trimEnd().split('\n').pop();
				if (!line) continue;
				const row = JSON.parse(line) as Record<string, unknown>;
				if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE' && row.status === 'DONE'
					&& typeof row.step_index === 'number' && row.step_index >= firstStep && typeof row.content === 'string') {
					return makeReply(row.content, endedAt, 'agy-transcript');
				}
			} finally {
				await handle.close();
			}
		} catch { /* Missing or partially written transcript. */ }
	}
	return null;
}

// Hook polling can trail the screen. A delayed invocation must not hide a
// newer approval. A delayed Stop can still supply the previous turn's reply.
export function handleAgyHook(
	session: Pick<Session, 'agy' | 'status' | 'createdAt' | 'agentActivityChangedAt' | 'lastTurnEndedAt'>,
	hook: AgyHook, loggedAtMs: number, home: string,
	update: (event: 'hook-working' | 'hook-stop') => void
): boolean {
	const state = session.agy;
	if (!state || session.status !== 'running' || loggedAtMs < session.createdAt.getTime()) return false;
	if (session.lastTurnEndedAt && loggedAtMs < session.lastTurnEndedAt.getTime()) return false;
	if (state.id !== hook.id) {
		state.id = hook.id;
		state.onCaptured(hook.id);
		state.firstStep = undefined;
		state.reply = undefined;
	}
	if (hook.event === 'PreInvocation') {
		state.firstStep = hook.firstStep;
		if (!session.agentActivityChangedAt || loggedAtMs >= session.agentActivityChangedAt.getTime()) update('hook-working');
	}
	if (hook.event !== 'Stop') return false;
	if (hook.complete) state.reply = readAgyReply(home, hook, new Date(loggedAtMs), state.firstStep);
	update('hook-stop');
	return hook.complete;
}
