import * as fs from 'fs';
import * as path from 'path';
import type { TitleActivity } from './OscParser';
import type { HookEvent } from './HookEventMonitor';

export function grokTitle(title: string): TitleActivity {
	if (title !== 'grok' && !title.endsWith(' - grok')) return { state: null, cleanTitle: title };
	if (/^⚠️? Action required - /.test(title)) return { state: 'blocked', cleanTitle: title };
	const spinner = title.match(/^[\u2800-\u28ff]\s+(.*)$/);
	return { state: spinner || title.startsWith('- ') ? 'working' : 'idle', cleanTitle: spinner?.[1] ?? title };
}

export function grokHome(home: string): string {
	const configured = process.env.GROK_HOME;
	return configured && path.isAbsolute(configured) ? configured : path.join(home, '.grok');
}

export function grokSessionExists(root: string, cwd: string, id: string): boolean {
	if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) return false;
	// The unified TUI indexes by UUID, so verify the workspace separately.
	const dir = path.join(root, 'agent-host', 'sessions', id);
	if (fs.existsSync(path.join(dir, 'session.sqlite'))) {
		try {
			const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as {
				sessionId: string; workspacePaths: string[];
			};
			return meta.sessionId === id && meta.workspacePaths[0] === cwd;
		} catch { return false; }
	}
	const sessions = path.join(root, 'sessions');
	let group = encodeURIComponent(cwd);
	if (group.length > 255) {
		try {
			group = fs.readdirSync(sessions).find(name => {
				try { return fs.readFileSync(path.join(sessions, name, '.cwd'), 'utf8').trimEnd() === cwd; }
				catch { return false; }
			}) ?? '';
		} catch { return false; }
	}
	return !!group && fs.existsSync(path.join(sessions, group, id, 'updates.jsonl'));
}

// Grok expands shell variables when loading hooks. Read paths directly from
// the child environment so even quotes in vault names cannot become shell code.
const command = 'printenv TAT_SESSION_ID >/dev/null && printenv TAT_GROK_RELAY >/dev/null || exit 0; '
	+ `exec python3 -I -c 'import os,sys; e=os.environ; t=e.get("TAT_SESSION_ID"); r=e.get("TAT_GROK_RELAY"); f=e.get("TAT_GROK_LOG"); t and r and f and os.execv(sys.executable,[sys.executable,"-I",r,"grok",f,"--tat-session",t])'`;
const events = ['SessionStart', 'UserPromptSubmit', 'Stop', 'StopCancelled', 'StopFailure', 'Notification'];
const managedBy = 'Terminal Agent Tabs';
export const grokHookConfig = {
	_managedBy: managedBy,
	hooks: Object.fromEntries(events.map(name => [name, [{ hooks: [{ type: 'command', command, timeout: 10 }] }]]))
};

export function installGrokHooks(root: string): void {
	const dir = path.join(root, 'hooks');
	const file = path.join(dir, 'terminal-agent-tabs.json');
	const body = JSON.stringify(grokHookConfig, null, 2) + '\n';
	fs.mkdirSync(dir, { recursive: true });
	if (!fs.existsSync(file)) {
		fs.writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
		return;
	}
	if (!fs.lstatSync(file).isFile()) throw new Error('Unexpected Grok hook file type');
	const current = fs.readFileSync(file, 'utf8');
	if (current === body) return;
	if ((JSON.parse(current) as { _managedBy?: string })._managedBy !== managedBy) {
		throw new Error('Grok hook file is not managed by Terminal Agent Tabs');
	}
	fs.writeFileSync(file, body);
}

export function grokHookEvent(payload: Record<string, unknown>, common: Partial<HookEvent>): HookEvent | null {
	const event = payload.hook_event_name;
	if (!common.tatSessionId || payload.subagentType || payload.agent_type) return null;
	const base: HookEvent = {
		...common, source: 'grok', notificationType: 'agent_event', notificationTitle: 'Agent event',
		soundKind: 'event', message: String(event)
	};
	switch (event) {
		case 'SessionStart': return { ...base, silentActivity: 'osc-idle' };
		case 'UserPromptSubmit': return { ...base, silentActivity: 'osc-working' };
		case 'StopFailure':
		case 'StopCancelled': return { ...base, silentActivity: 'hook-stop' };
		case 'Stop': {
			if (payload.reason && payload.reason !== 'end_turn') return null;
			const text = payload.lastAssistantMessage ?? payload.last_assistant_message;
			return {
				...base, notificationType: 'task_complete', notificationTitle: 'Task complete',
				soundKind: 'complete', message: 'Grok finished the turn.',
				lastAssistantMessage: typeof text === 'string' ? text : undefined
			};
		}
		case 'Notification':
			if ((payload.notificationType ?? payload.notification_type) !== 'permission_prompt') return null;
			return {
				...base, notificationType: 'action_needed', rawNotificationType: 'permission_prompt',
				notificationTitle: 'Permission', soundKind: 'action', message: 'Tool permission requested'
			};
		default: return null;
	}
}
