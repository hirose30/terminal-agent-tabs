import { launchArgs, captureDefinition, canRestore } from '../agents/resume';
import type { CliProfile } from '../types';
import { describe, expect, it, vi } from 'vitest';
import { hookLaunch, launchCapabilities, routeHook } from '../agents/hooks';
import { DEFAULT_SETTINGS, type Session } from '../types';
import { parseHookLine } from '../HookEventMonitor';
import { isStopMode } from '../LastReply';
import { sessionEnv } from '../SpawnEnv';

describe('per-launch capabilities', () => {
	it.each(['agy','grok'] as const)('isolates %s with hooks off', kind => {
		const caps = launchCapabilities(kind, { ...DEFAULT_SETTINGS, installManagedHooks: false });
		expect(caps).toMatchObject({ readiness: true, submission: true, hooks: false, capture: undefined,
			reply: 'unsupported', completion: false, screenProfile: kind });
		expect(isStopMode(caps.reply)).toBe(false);
		expect(hookLaunch(kind, caps, '/relay', '/log', 'tab', 'id')).toEqual({ args: [], env: {} });
		const { env } = sessionEnv({ TAT_GROK_ID: 'old', TAT_AGY_RELAY: 'old' }, 'tab', 'vault');
		expect(env.TAT_GROK_ID).toBeUndefined();
		expect(env.TAT_AGY_RELAY).toBeUndefined();
	});
	it('preserves Stop toggles and relay isolation', () => {
		const settings = { ...DEFAULT_SETTINGS, hookLogStopEnabled: false };
		const grok = launchCapabilities('grok', settings);
		expect(grok.reply).toBe('stop-disabled');
		expect(hookLaunch('grok', grok, 'r', 'l', 't', 'id').env).toEqual({
			TAT_GROK_ID: 'id', TAT_GROK_STOP: '0', TAT_GROK_NOTIFY: '1'
		});
		const claude = launchCapabilities('claude', settings);
		expect(claude.screenProfile).toBe('none');
		const args = hookLaunch('claude', claude, 'r', 'l', 't').args;
		expect(args[0]).toBe('--settings');
		expect(args[1]).toContain('AskUserQuestion');
		expect(args[1]).not.toContain('Stop');
		expect(launchCapabilities('agy', settings).reply).toBe('agy-transcript');
	});
	it('rejects cross-tab and disabled managed records, including silent events', () => {
		const event = parseHookLine(JSON.stringify({ hook: 'grok', hook_event_name: 'StopCancelled', tat_session_id: 'tab' }));
		if (!event) throw new Error('expected hook');
		const update = vi.fn();
		const session = { sessionId: 'tab', agentKind: 'grok', capabilities: launchCapabilities('grok', DEFAULT_SETTINGS) } as Session;
		expect(routeHook(event, { ...session, sessionId: 'other' }, '/', update)).toBe(false);
		expect(routeHook(event, { ...session, capabilities: launchCapabilities('grok', DEFAULT_SETTINGS, false) }, '/', update)).toBe(false);
		expect(update).not.toHaveBeenCalled();
		expect(routeHook(event, session, '/', update)).toBe(false);
		expect(update).toHaveBeenCalledWith('hook-stop');
	});
});

describe('resume wiring', () => {
	const profile: CliProfile = {
		id: 'wrapper', executablePath: 'app', displayName: 'Wrapper', supportsResume: true,
		defaultArgs: ['base'], resumeArgs: ['legacy']
	};
	it.each([
		['claude', '--session-id', '--resume'], ['grok', '-s', '-r']
	] as const)('uses the assigned ID for %s', (agentKind, assign, resume) => {
		const cli = { ...profile, agentKind };
		expect(launchArgs(cli, [], 'new', [], 'id')).toEqual(['base', assign, 'id']);
		expect(launchArgs(cli, ['hooks'], 'continue', ['extra'], 'id')).toEqual(['hooks','base',resume,'id','extra']);
	});
	it('opens the Codex picker only on restore without a saved ID', () => {
		const cli = { ...profile, agentKind: 'codex' } as const;
		expect(launchArgs(cli, [], 'restore', [], 'key')).toEqual(['base', 'resume']);
		expect(launchArgs(cli, [], 'restore', [], 'key', 'chosen')).toEqual(['base', 'resume', 'chosen']);
		expect(launchArgs(cli, [], 'continue', [], 'key')).toEqual(['base', 'resume', '--last']);
		expect(launchArgs(cli, [], 'continue', [], 'key', 'chosen')).toEqual(['base', 'resume', 'chosen']);
	});
	it('keeps legacy flags and explicit strategy overrides independent of kind', () => {
		const cli = { ...profile, agentKind: 'claude', resumeStrategy: 'continue-latest' } as const;
		expect(captureDefinition(cli, false)?.kind).toBe('codex');
		expect(launchArgs(cli, [], 'continue', [], 'key')).toEqual(['base','resume','--last']);
		expect(launchArgs(cli, [], 'continue', [], 'key', 'saved')).toEqual(['base','resume','saved']);
		expect(launchArgs({ ...cli, resumeStrategy: 'none' }, [], 'continue', [])).toEqual(['base','legacy']);
		expect(captureDefinition({ ...cli, agentKind: 'grok' }, false)?.kind).toBe('codex');
	});
	it('restores only known agy IDs with or without hooks', () => {
		const cli = { ...profile, agentKind: 'agy' } as const;
		expect(canRestore('agy-conversation', '/work', undefined, () => true)).toBe(false);
		expect(canRestore('agy-conversation', '/work', 'saved', () => false)).toBe(true);
		expect(launchArgs(cli, [], 'continue', [], 'key', undefined, 'saved')).toEqual(['base','--conversation','saved']);
		expect(launchArgs(cli, [], 'continue', [])).toEqual(['base']);
	});
});

it.each(['claude','grok','agy'] as const)('captures rollout for hooks-off %s continue-latest', agentKind => {
	const caps = launchCapabilities(agentKind, DEFAULT_SETTINGS, false, {
		id: 'custom', agentKind, executablePath: 'app', displayName: 'App', resumeStrategy: 'continue-latest',
		defaultArgs: [], resumeArgs: [], supportsResume: true
	});
	expect(caps.captureAgent?.kind).toBe('codex');
	expect(caps.capture).toBe('rollout');
});
