import { agy } from '../agents/agy';
import { matchRule, regions } from '../agents/rules';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleAgyHook, readAgyReply } from '../agents/AgyAgent';
import { installManagedHooks, relayEnv } from '../ManagedHooks';
import { nextAgentActivity } from '../AgentActivity';
import { nextReadyTime, readyAt } from '../AgentReadiness';
import { parseHookLine } from '../HookEventMonitor';
import { detectTitle } from '../OscParser';
import { OutputMonitor } from '../OutputMonitor';
import { buildPersistedSessionState, parsePersistedSessionState } from '../PersistedSessionState';

const id = '11111111-2222-3333-4444-555555555555';
const payload = { hook: 'agy', conversationId: id, tat_session_id: 'tab', tat_logged_at: 123 };
const homes: string[] = [];
function tempHome() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy test '));
	homes.push(home);
	return home;
}

afterEach(() => {
	vi.useRealTimers();
	for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true });
});

describe('agy titles', () => {
	it.each([
		['Antigravity CLI · Run Shell Command Touch', 'Run Shell Command Touch'],
		['Antigravity CLI · Multiple Choice Color Preference', 'Multiple Choice Color Preference'],
		['⚑ 1 needs you · Antigravity CLI · Run Shell Command Touch', 'Run Shell Command Touch'],
		['⚑ 1 needs you · Antigravity CLI · Interactive Color Preference Prompt', 'Interactive Color Preference Prompt'],
		['Antigravity CLI', ''],
		['⚑ 1 needs you · Antigravity CLI', ''],
		['⚑ 12 needs you · Antigravity CLI · Part One · Details', 'Part One · Details']
	])('extracts the conversation without signaling activity for %s', (title, cleanTitle) => {
		expect(detectTitle(title, 'agy')).toEqual({ state: null, cleanTitle, clearsBlocked: false });
	});

	it('retains the shared spinner and star signals', () => {
		expect(detectTitle('⠂ Task', 'agy')).toEqual({ state: 'working', cleanTitle: 'Task', clearsBlocked: false });
		expect(detectTitle('✳ Task', 'agy')).toEqual({ state: 'idle', cleanTitle: 'Task', clearsBlocked: false });
	});
});

describe('agy hooks', () => {
	it('preserves other hooks, is idempotent and routes through the real relay only inside the tab', () => {
		const home = tempHome();
		const file = path.join(home, '.gemini', 'config', 'hooks.json');
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, '{"other":{"enabled":false}}');
		installManagedHooks('agy', home);
		const first = fs.readFileSync(file, 'utf8');
		installManagedHooks('agy', home);
		expect(fs.readFileSync(file, 'utf8')).toBe(first);
		const hooks = JSON.parse(first) as Record<string, Record<string, { command: string }[]>>;
		expect(hooks.other).toEqual({ enabled: false });
		const spec = hooks['terminal-agent-tabs'];
		expect(Object.keys(spec)).toEqual(['SessionStart', 'PreInvocation', 'Stop']);
		const log = path.join(home, 'events.jsonl');
		const run = (tab: string) => execFileSync('sh', ['-c', spec.PreInvocation[0].command], {
			env: { PATH: process.env.PATH, ...relayEnv('agy', path.resolve('resources/hook-relay.py'), log), TAT_SESSION_ID: tab },
			input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: id, initialNumSteps: 1, lastUserInput: 'private' })
		});
		expect(run('').toString().trim()).toBe('{}');
		expect(fs.existsSync(log)).toBe(false);
		run('tab');
		const line = fs.readFileSync(log, 'utf8');
		expect(line).not.toContain('private');
		expect(parseHookLine(line)).toMatchObject({ tatSessionId: 'tab', agy: { id, event: 'PreInvocation', firstStep: 1 } });
	});

	it('creates a new file and refuses damaged files and name conflicts', () => {
		const home = tempHome();
		installManagedHooks('agy', home);
		const file = path.join(home, '.gemini', 'config', 'hooks.json');
		expect(fs.readFileSync(file, 'utf8')).toContain('terminal-agent-tabs');
		for (const original of ['{', '[]', '{"terminal-agent-tabs":{"enabled":false}}']) {
			fs.writeFileSync(file, original);
			expect(() => installManagedHooks('agy', home)).toThrow();
			expect(fs.readFileSync(file, 'utf8')).toBe(original);
		}
	});

	it.each(['ERROR', 'USER_CANCELED', 'MAX_INVOCATIONS', undefined, 'NO_TOOL_CALL'])('classifies Stop %s', terminationReason => {
		const event = parseHookLine(JSON.stringify({ ...payload, hookEventName: 'Stop', terminationReason }));
		const complete = terminationReason === 'NO_TOOL_CALL';
		expect(event).toMatchObject({ loggedAtMs: 123, notificationType: complete ? 'task_complete' : 'agent_event', agy: { complete, event: 'Stop' } });
	});

	it('rejects unbound and nested hooks', () => {
		const start = { ...payload, hookEventName: 'SessionStart' };
		expect(parseHookLine(JSON.stringify(start))?.agy?.id).toBe(id);
		for (const extra of [{ tat_session_id: '' }, { rootConversationId: 'other' }, { conversationId: '../' }]) {
			expect(parseHookLine(JSON.stringify({ ...start, ...extra }))).toBeNull();
		}
	});

	it('captures the id once, ignores stale work and clears cancellations silently', () => {
		const onCaptured = vi.fn();
		const session = { conversation: { onCaptured }, createdAt: new Date(10), observedAt: 30, status: 'running' as const };
		const update = vi.fn();
		const hook = { id, event: 'PreInvocation' as const, complete: false };
		handleAgyHook(session, hook, 5, '/unused', update);
		expect(onCaptured).not.toHaveBeenCalled();
		handleAgyHook(session, { ...hook, event: 'SessionStart' }, 15, '/unused', update);
		handleAgyHook(session, hook, 25, '/unused', update);
		expect(onCaptured).toHaveBeenCalledWith(id);
		expect(update).not.toHaveBeenCalled();
		handleAgyHook(session, hook, 35, '/unused', update);
		expect(update).toHaveBeenCalledWith('hook-working');
		expect(handleAgyHook(session, { ...hook, event: 'Stop' }, 40, '/unused', update)).toBe(false);
		expect(update).toHaveBeenLastCalledWith('hook-stop');
		expect(onCaptured).toHaveBeenCalledTimes(1);
	});

	it('keeps two conversations separate in the same folder', () => {
		const config = { cliId: 'agy', additionalArgs: [] };
		for (const uuid of [id, id.replace('1', '2')]) {
			const state = buildPersistedSessionState(config, '/work', 'key', undefined, uuid);
			expect(parsePersistedSessionState(state)?.agyConversationId).toBe(uuid);
			expect(parsePersistedSessionState({ ...state, agyConversationId: '--continue' })?.agyConversationId).toBeUndefined();
		}
	});

	it('reads all 300 lines from the final model step and refuses unrelated paths', async () => {
		const home = tempHome();
		const file = path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl');
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const content = Array.from({ length: 300 }, (_, i) => 'line ' + (i + 1)).join('\n');
		const row = { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 3, content };
		fs.writeFileSync(file, JSON.stringify({ ...row, content: 'previous' }) + '\n' + JSON.stringify(row) + '\n');
		const stop = { id, file, event: 'Stop' as const, complete: true };
		const end = new Date(123);
		expect(await readAgyReply(home, stop, end, 3)).toEqual({ text: content, endedAt: end.toISOString(), source: 'agy-transcript' });
		expect(await readAgyReply(home, { ...stop, file: '/other' }, end)).toBeNull();
		expect(await readAgyReply(home, { ...stop, complete: false }, end)).toBeNull();
	});
});

function agyScreen(lines: string[]) {
	return matchRule(agy.screens, regions(lines.join('\n')), true)?.id ?? null;
}

describe('agy screen and activity', () => {
	const ready = '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n──────\n? for shortcuts    auto · Gemini Neon · medium';
	const approval = 'Requesting permission for:\n pwd\nRun this command?\n> 1. Yes, run command\n  2. No, cancel\n↑/↓ Navigate · tab Amend\nesc to cancel';
	it('waits for the actual input footer and does not end a working turn on redraw', () => {
		expect(agyScreen(ready.split('\n'))).toBe('ready');
		expect(agyScreen(['> Yes, I trust this folder', '↑/↓ Navigate · enter Confirm'])).toBeNull();
		expect(agyScreen(['Run this command?', 'esc to cancel'])).toBeNull();
		const state = nextReadyTime('agy', undefined, 'screen-ready', 10);
		expect(readyAt('agy', state, 1009)).toBeNull();
		expect(readyAt('agy', state, 1010)).toBeTruthy();
		expect(nextAgentActivity('unknown', 'screen-ready')).toBe('idle');
		expect(nextAgentActivity('idle', 'hook-working')).toBe('working');
		expect(nextAgentActivity('working', 'screen-ready')).toBe('working');
		expect(nextAgentActivity('working', 'hook-stop')).toBe('idle');
	});

	it('detects a rendered approval once despite redraws, then sees Esc interruption', () => {
		vi.useFakeTimers();
		const monitor = new OutputMonitor();
		const callback = vi.fn();
		monitor.onEvent(callback);
		const feed = (screen: string) => monitor.feed('tab', 'all done', { profile: 'agy', getVisibleText: () => screen });
		for (let i = 0; i < 12; i++) {
			feed(approval);
			vi.advanceTimersByTime(100);
		}
		expect(callback).toHaveBeenCalledTimes(1);
		expect(callback).toHaveBeenCalledWith('tab', expect.objectContaining({ agentActivity: 'blocked' }));
		feed('⎿  Interrupted · What should Antigravity CLI do instead?\n────\n>\n────\n? for shortcuts');
		vi.advanceTimersByTime(300);
		expect(callback).toHaveBeenLastCalledWith('tab', { kind: 'screen', screen: 'interrupted' });
		monitor.destroy();
	});
});
