import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareManagedHooks, relayEnv } from '../ManagedHooks';
import { supportsReadiness } from '../AgentReadiness';
import { DEFAULT_SETTINGS } from '../types';

describe('managed hook launch setting', () => {
	let home: string;
	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'tat-hooks-'));
		vi.stubEnv('GROK_HOME', path.join(home, '.grok'));
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		fs.rmSync(home, { recursive: true, force: true });
	});

	it.each(['grok', 'agy'] as const)('skips all writes and relay variables for %s when off', kind => {
		const launch = (enabled: boolean) => prepareManagedHooks(kind, enabled, home, '/relay', '/log');
		const disabled = launch(false);
		expect(disabled).toEqual({ kind: 'none', env: {} });
		expect(supportsReadiness(disabled.kind)).toBe(false);
		expect(fs.readdirSync(home)).toEqual([]);

		const file = kind === 'agy'
			? path.join(home, '.gemini', 'config', 'hooks.json')
			: path.join(home, '.grok', 'hooks', 'terminal-agent-tabs.json');
		expect(launch(DEFAULT_SETTINGS.installManagedHooks)).toEqual({ kind, env: relayEnv(kind, '/relay', '/log') });
		const contents = fs.readFileSync(file, 'utf8');
		fs.utimesSync(file, 100, 100);
		expect(launch(false)).toEqual(disabled);
		expect(fs.statSync(file).mtimeMs).toBe(100000);
		expect(fs.readFileSync(file, 'utf8')).toBe(contents);

		// An existing custom configuration must not even need to parse.
		fs.writeFileSync(file, 'unrelated');
		expect(launch(false)).toEqual(disabled);
		expect(fs.readFileSync(file, 'utf8')).toBe('unrelated');
	});

	it.each(['claude', 'codex', 'none'] as const)('leaves %s unchanged', kind => {
		for (const enabled of [true, false]) {
			expect(prepareManagedHooks(kind, enabled, home, '/relay', '/log')).toEqual({ kind, env: {} });
		}
		expect(fs.readdirSync(home)).toEqual([]);
	});
});
