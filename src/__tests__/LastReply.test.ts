import { describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import * as path from 'path';
import { parseCodexReply } from '../agents/CodexMessage';
import { makeReply } from '../LastReply';
import { findRollout, readCodexReply } from '../agents/CodexReply';
import { parseHookLine } from '../HookEventMonitor';

const timestamp = '2026-12-01T00:00:00.123Z';
const seconds = Date.parse(timestamp) / 1000;
function completion(text: unknown, completedAt: unknown = String(seconds)) {
	return JSON.stringify({ timestamp, type: 'event_msg',
		payload: { type: 'task_complete', last_agent_message: text, completed_at: completedAt } });
}

describe('Stop replies', () => {
	it('preserves the exact text on Stop only', () => {
		const text = '  hello\n世界\n';
		const line = (hook: string, message: unknown) => JSON.stringify({ hook, tat_session_id: 'a', last_assistant_message: message });
		expect(parseHookLine(line('Stop', text))).toMatchObject({ tatSessionId: 'a', lastAssistantMessage: text });
		expect(parseHookLine(line('Stop', ''))?.lastAssistantMessage).toBe('');
		expect(parseHookLine(line('Stop', null))?.lastAssistantMessage).toBeUndefined();
		expect(parseHookLine(line('Notification', text))?.lastAssistantMessage).toBeUndefined();
	});
	it('truncates only above 1 MiB at a UTF-8 boundary', () => {
		const text = 'a'.repeat(1024 * 1024 - 1);
		const date = new Date(timestamp);
		expect(makeReply(text + 'b', date, 'claude-stop-hook').truncated).toBeUndefined();
		expect(makeReply(text + '😀', date, 'claude-stop-hook')).toEqual({
			text, endedAt: timestamp, source: 'claude-stop-hook', truncated: true
		});
	});
});

describe('Codex transcripts', () => {
	it('selects the last string completion in file order despite partial and unrelated lines', () => {
		const text = 'one\ntwo\n';
		const lines = [completion('older'), completion(text), completion(null), completion(1),
			completion('wrong').replace('event_msg', 'response_item'),
			completion('wrong').replace('task_complete', 'agent_message'), '{"type":"task_complete"'];
		expect(parseCodexReply(lines.join('\n'))).toEqual({ text, endedAt: timestamp, source: 'codex-transcript' });
		expect(parseCodexReply(lines.slice(2).join('\n'))).toBeNull();
	});
	it('uses epoch seconds, with the record timestamp for missing or coarse completion times', () => {
		expect(parseCodexReply(completion('', '100'))?.endedAt).toBe('1970-01-01T00:01:40.000Z');
		expect(parseCodexReply(completion('x', Math.floor(seconds)))?.endedAt).toBe(timestamp);
		expect(parseCodexReply(completion('x', null))?.endedAt).toBe(timestamp);
		expect(parseCodexReply(completion('x', null).replace(timestamp, 'invalid'))).toBeNull();
	});
	it('finds a resumed rollout under the requested root and grows past split lines', async () => {
		const root = await fs.mkdtemp(path.resolve('.reply-test-'));
		try {
			const dir = path.join(root, '2025', '01', '02');
			await fs.mkdir(dir, { recursive: true });
			const file = path.join(dir, 'rollout-2025-01-02T12-00-00-abc.jsonl');
			const text = '夜'.repeat(50000);
			await fs.writeFile(file, completion('old') + '\n' + completion(text) + '\n' + 'x'.repeat(70000));
			expect(await findRollout(root, 'abc')).toBe(file);
			expect(await findRollout(root, '00-abc')).toBeNull();
			expect(await readCodexReply(file)).toEqual({ text, endedAt: timestamp, source: 'codex-transcript' });
			await fs.appendFile(file, '\n' + completion('y'.repeat(1024 * 1024 + 1)));
			expect((await readCodexReply(file))?.truncated).toBe(true);
			await fs.truncate(file, 10 * 1024 * 1024);
			expect(await readCodexReply(file)).toBeNull();
			expect(await readCodexReply(file + '.missing')).toBeNull();
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
