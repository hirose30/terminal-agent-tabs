import * as fs from 'fs';
import * as path from 'path';
import type { ResolvedAgentKind } from './AgentProfile';
import { agents } from './agents';

// Decide once per launch. Disabling installation also withholds the relay
// environment from hooks left on disk by a previous launch.
export function prepareManagedHooks(kind: ResolvedAgentKind, enabled: boolean, home: string, relay: string, log: string) {
	if (!agents[kind].hooks?.managed || !enabled) return { kind, env: {} };
	installManagedHooks(kind, home);
	return { kind, env: relayEnv(kind, relay, log) };
}

// Keep the installed commands compatible and prevent nested CLIs of another
// kind from receiving a usable relay configuration.
export function relayEnv(kind: ResolvedAgentKind, relay: string, log: string): NodeJS.ProcessEnv {
	const spec = agents[kind].hooks?.managed;
	return spec ? { [spec.relay]: relay, [spec.log]: log } : {};
}

export function installManagedHooks(kind: ResolvedAgentKind, home: string): void {
	const spec = agents[kind].hooks?.managed;
	if (!spec) return;
	const file = spec.file(home);
	const body = JSON.stringify(spec.config, null, 2) + '\n';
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
	if ('owner' in spec.ownership) {
		if (hooks._managedBy !== spec.ownership.owner) throw new Error(spec.ownership.conflict);
	} else {
		// agy shares one object with user hooks. Preserve their JSON verbatim.
		const name = 'terminal-agent-tabs';
		if (name in hooks) {
			const existing = hooks[name] as Record<string, unknown>;
			const entries = spec.ownership.shared;
			if (Object.keys(entries).every(event => JSON.stringify(existing?.[event]) === JSON.stringify(entries[event]))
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
