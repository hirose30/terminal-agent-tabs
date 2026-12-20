import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { grokHookConfig, grokSessionExists } from '../agents/GrokAgent';
import { installManagedHooks, relayEnv } from '../ManagedHooks';
import { parseTitleActivity } from '../OscParser';
import { parseHookLine } from '../HookEventMonitor';
import { hookActivityEvent } from '../AgentActivity';

const id = 'bf1e79ae-8f4b-4436-96ac-b90f72880e61';
const dirs: string[] = [];
function temp() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tat grok-'));
	dirs.push(root);
	return root;
}
afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Grok unified TUI', () => {
	it.each([
		['grok', 'idle'], ['Create x.txt - grok', 'idle'], ['⠹ - Thinking - grok', 'working'],
		['- Waiting for response… - grok', 'working'], ['⚠ Action required - ⠋ - Create x… - grok', 'blocked'],
		['Grok Session', null], ['shell', null],
	])('reads %s', (title, state) => {
		expect(parseTitleActivity(title, 'grok').state).toBe(state);
	});
	it('checks the UUID and workspace before restoring unified sessions', () => {
		const root = temp();
		const dir = path.join(root, 'agent-host', 'sessions', id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId: id, workspacePaths: ['/repo'] }));
		expect(grokSessionExists(root, '/repo', id)).toBe(false);
		fs.writeFileSync(path.join(dir, 'session.sqlite'), '');
		expect(grokSessionExists(root, '/repo', id)).toBe(true);
		expect(grokSessionExists(root, '/other', id)).toBe(false);
		expect(grokSessionExists(root, '/repo', '../' + id)).toBe(false);
	});
	it('can restore native sessions in encoded folders', () => {
		const root = temp();
		const dir = path.join(root, 'sessions', '%2Frepo%20a', id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'updates.jsonl'), '');
		expect(grokSessionExists(root, '/repo a', id)).toBe(true);
	});
	it('installs one managed file and refuses unrelated contents', () => {
		const root = temp();
		vi.stubEnv('GROK_HOME', root);
		const file = path.join(root, 'hooks', 'terminal-agent-tabs.json');
		installManagedHooks('grok', root);
		installManagedHooks('grok', root);
		expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(grokHookConfig);
		fs.writeFileSync(file, JSON.stringify({ _managedBy: grokHookConfig._managedBy, hooks: {} }));
		installManagedHooks('grok', root);
		expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(grokHookConfig);
		fs.writeFileSync(file, '{}');
		expect(() => installManagedHooks('grok', root)).toThrow();
		expect(fs.readFileSync(file, 'utf8')).toBe('{}');
	});
});

function relay(event: string, extra = {}, env = {}) {
	const log = path.join(temp(), "vault ' $(false).jsonl");
	const command = grokHookConfig.hooks[event][0].hooks[0].command;
	execFileSync('/bin/sh', ['-c', command], {
		input: JSON.stringify({ sessionId: id, hook_event_name: event, ...extra }),
		env: {
			PATH: process.env.PATH, TAT_SESSION_ID: 'tab', TAT_GROK_ID: id,
			...relayEnv('grok', path.resolve('resources/hook-relay.py'), log), ...env
		}
	});
	return fs.existsSync(log) ? parseHookLine(fs.readFileSync(log, 'utf8')) : null;
}

describe('Grok managed command through the bundled relay', () => {
	it('routes submissions and startup to the launching tab', () => {
		expect(relay('SessionStart')).toMatchObject({ silentActivity: 'osc-idle', tatSessionId: 'tab' });
		expect(relay('UserPromptSubmit')).toMatchObject({ silentActivity: 'osc-working', agentSessionId: id });
	});
	it('blocks for a permission request only', () => {
		const event = relay('Notification', { notificationType: 'permission_prompt' })!;
		expect(hookActivityEvent(event.notificationType, event.rawNotificationType)).toBe('hook-blocked');
		for (const notification_type of ['idle_prompt', 'task_complete']) {
			expect(relay('Notification', { notification_type })).toBeNull();
		}
	});
	it.each(['StopCancelled', 'StopFailure'])('ends silently on %s', event => {
		expect(relay(event, { lastAssistantMessage: 'partial' })).toMatchObject({
			silentActivity: 'hook-stop', notificationType: 'agent_event'
		});
	});
	it('keeps all 300 lines and the receipt time', () => {
		const text = Array.from({ length: 300 }, (_, i) => 'line ' + (i + 1)).join('\n');
		expect(relay('Stop', { reason: 'end_turn', lastAssistantMessage: text })).toMatchObject({
			notificationType: 'task_complete', lastAssistantMessage: text, loggedAtMs: expect.any(Number)
		});
	});
	it('recovers a clipped response from the current transcript', () => {
		const transcriptPath = path.join(temp(), id + '.jsonl');
		const text = 'あ'.repeat(34000);
		fs.writeFileSync(transcriptPath, JSON.stringify({ role: 'assistant', message: { content: [{ type: 'text', text }] } }));
		expect(relay('Stop', { lastAssistantMessage: 'あ… [+33999 chars]', transcriptPath })?.lastAssistantMessage).toBe(text);
	});
	it('ignores shutdown, subagents, nested sessions, disabled logging and non-TAT launches', () => {
		expect(relay('Stop', { reason: 'shutdown' })).toBeNull();
		expect(relay('Stop', { subagentType: 'child' })).toBeNull();
		expect(relay('Stop', { sessionId: 'nested' })).toBeNull();
		expect(relay('Stop', {}, { TAT_GROK_STOP: '0' })).toBeNull();
		expect(relay('Stop', {}, { TAT_SESSION_ID: undefined })).toBeNull();
	});
});
