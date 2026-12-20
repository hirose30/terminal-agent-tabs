import * as fs from 'fs';
import * as path from 'path';
import type { ResolvedAgentKind } from './AgentProfile';
import { agyHookConfig } from './AgyAgent';
import { grokHome, grokHookConfig } from './GrokAgent';

type ManagedAgent = 'agy' | 'grok';

// Decide once per launch. Disabling installation also withholds the relay
// environment from hooks left on disk by a previous launch.
export function prepareManagedHooks(kind: ResolvedAgentKind, enabled: boolean, home: string, relay: string, log: string) {
	if (kind !== 'agy' && kind !== 'grok') return { kind, env: {} };
	if (!enabled) return { kind: 'none' as const, env: {} };
	installManagedHooks(kind, home);
	return { kind, env: relayEnv(kind, relay, log) };
}

// Keep the installed commands compatible and prevent nested CLIs of another
// kind from receiving a usable relay configuration.
export function relayEnv(kind: ManagedAgent, relay: string, log: string): NodeJS.ProcessEnv {
	return kind === 'agy'
		? { TAT_AGY_RELAY: relay, TAT_AGY_EVENTS: log }
		: { TAT_GROK_RELAY: relay, TAT_GROK_LOG: log };
}

export function installManagedHooks(kind: ManagedAgent, home: string): void {
	const file = kind === 'agy'
		? path.join(home, '.gemini', 'config', 'hooks.json')
		: path.join(grokHome(home), 'hooks', 'terminal-agent-tabs.json');
	const body = JSON.stringify(kind === 'agy' ? agyHookConfig : grokHookConfig, null, 2) + '\n';
	fs.mkdirSync(path.dirname(file), { recursive: true });
	if (!fs.existsSync(file)) {
		fs.writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
		return;
	}
	const stat = fs.lstatSync(file);
	if (!stat.isFile()) throw new Error('Unexpected hooks file type');
	const original = fs.readFileSync(file, 'utf8');
	if (original === body) return;
	const hooks = JSON.parse(original) as Record<string, unknown>;
	if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw new Error('Invalid hooks file');

	let updated = body;
	if (kind === 'grok') {
		if (hooks._managedBy !== grokHookConfig._managedBy) throw new Error('Unmanaged Grok hook file');
	} else {
		// agy shares one object with user hooks. Preserve their JSON verbatim.
		const name = 'terminal-agent-tabs';
		if (name in hooks) {
			const existing = hooks[name] as Record<string, unknown>;
			const spec = agyHookConfig[name];
			if (Object.keys(spec).every(event => JSON.stringify(existing?.[event]) === JSON.stringify(spec[event]))
				&& existing.enabled !== false) return;
			throw new Error('Existing hook name in use');
		}
		const entry = body.slice(1, body.lastIndexOf('}')).trimEnd();
		updated = original.replace('{', () => '{' + entry + (Object.keys(hooks).length ? ',' : ''));
	}

	// Avoid truncating a live configuration if the write fails.
	const temp = file + '.' + crypto.randomUUID();
	fs.writeFileSync(temp, updated, { mode: stat.mode, flag: 'wx' });
	try {
		if (fs.readFileSync(file, 'utf8') !== original) throw new Error('Concurrent hooks edit');
		fs.renameSync(temp, file);
	} finally {
		if (fs.existsSync(temp)) fs.unlinkSync(temp);
	}
}
