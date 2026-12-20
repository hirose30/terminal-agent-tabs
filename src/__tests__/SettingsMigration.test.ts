import { describe, it, expect } from 'vitest';
import { migrateCliProfiles, migrateHookInstallation } from '../SettingsMigration';

describe('migrateCliProfiles — resumeStrategy preservation', () => {
	it('preserves an explicit resumeStrategy from an array profile', () => {
		const profiles = migrateCliProfiles({
			cliProfiles: [
				{ id: 'claude', displayName: 'Claude', executablePath: 'claude', defaultArgs: [], supportsResume: true, resumeArgs: ['--resume'], resumeStrategy: 'assign-id' }
			]
		});
		const claude = profiles.find((p) => p.id === 'claude');
		expect(claude?.resumeStrategy).toBe('assign-id');
	});

	it('preserves an explicit "none" strategy (opt-out for a claude-looking exe)', () => {
		const profiles = migrateCliProfiles({
			cliProfiles: [
				{ id: 'claude', displayName: 'Claude', executablePath: 'claude', defaultArgs: [], supportsResume: true, resumeArgs: [], resumeStrategy: 'none' }
			]
		});
		expect(profiles.find((p) => p.id === 'claude')?.resumeStrategy).toBe('none');
	});

	it('leaves resumeStrategy undefined when absent (inferred later)', () => {
		const profiles = migrateCliProfiles({
			cliProfiles: [
				{ id: 'codex', displayName: 'codex', executablePath: 'codex', defaultArgs: [], supportsResume: true, resumeArgs: [] }
			]
		});
		expect(profiles.find((p) => p.id === 'codex')?.resumeStrategy).toBeUndefined();
	});

	it('ignores an invalid resumeStrategy value', () => {
		const profiles = migrateCliProfiles({
			cliProfiles: [
				{ id: 'codex', displayName: 'codex', executablePath: 'codex', defaultArgs: [], supportsResume: true, resumeArgs: [], resumeStrategy: 'bogus' }
			]
		});
		expect(profiles.find((p) => p.id === 'codex')?.resumeStrategy).toBeUndefined();
	});
});


describe('migrateCliProfiles — agent metadata', () => {
	for (const format of ['array', 'object']) {
		const migrate = (fields: Record<string, unknown>) => migrateCliProfiles({
			cliProfiles: format === 'array' ? [{ id: 'custom', ...fields }] : { custom: fields }
		}).find((p) => p.id === 'custom');

		it.each(['auto', 'claude', 'codex', 'none', 'grok', 'agy'])(`preserves valid fields in ${format}: %s`, (agentKind) => {
			expect(migrate({ agentKind, configDir: ' ~/.custom ', resumeStrategy: 'none' }))
				.toMatchObject({ agentKind, configDir: '~/.custom', resumeStrategy: 'none' });
		});

		it.each([undefined, null, 123, {}, 'bogus'])(`discards invalid kind in ${format}: %s`, (agentKind) => {
			expect(migrate({ agentKind })?.agentKind).toBeUndefined();
		});

		it.each([undefined, null, 123, {}, '', '  '])(`discards invalid directory in ${format}: %s`, (configDir) => {
			expect(migrate({ configDir })?.configDir).toBeUndefined();
		});
	}
});

describe('managed hook installation', () => {
	it('defaults to on for missing or malformed settings', () => {
		expect(migrateHookInstallation({})).toBe(true);
		expect(migrateHookInstallation({ installManagedHooks: 'false' })).toBe(true);
	});

	it.each([true, false])('preserves a saved choice of %s', installManagedHooks => {
		expect(migrateHookInstallation({ installManagedHooks })).toBe(installManagedHooks);
	});
});
