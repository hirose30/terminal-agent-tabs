import { claudeTranscriptPath, codexSessionsRoot, conversationSearchDir } from '../agents/resume';
import { describe, expect, it } from 'vitest';
import {
	agentConfigEnv,
	resolveAgentKind, resolveConfigDir, resolveResumeStrategy, shouldShowAgentNotice, shouldShowResumeWarning
} from '../AgentProfile';
import type { CliProfile, ResumeStrategy } from '../types';

function profile(overrides: Partial<CliProfile> = {}): CliProfile {
	return { id: 'custom', displayName: 'Custom', executablePath: 'wrapper', defaultArgs: [], supportsResume: false, resumeArgs: [], ...overrides };
}

describe('agent profile resolution', () => {
	it.each([
		['claude', 'custom', 'claude'], ['/path/claude', 'custom', 'claude'], ['wrapper', 'claude', 'claude'],
		['codex', 'custom', 'codex'], ['/path/codex', 'custom', 'codex'], ['codex.exe', 'custom', 'codex'],
		['/path/codex.exe', 'custom', 'codex'], ['C:\\bin\\codex.exe', 'custom', 'codex'],
		['C:\\bin\\codex', 'custom', 'codex'], ['C:\\bin\\claude', 'custom', 'claude'],
		['wrapper', 'codex', 'codex'], ['claude-priv', 'custom', 'claude'], ['codex-priv', 'custom', 'codex'],
		['claude-sg', 'custom', 'claude'], ['/usr/local/bin/claude-sg', 'custom', 'claude'],
		['CLAUDE-SG.EXE', 'custom', 'claude'], ['C:\\bin\\CODEX-PRIV.EXE', 'custom', 'codex'],
		['claude-sg', 'codex', 'codex'], ['codex-priv', 'claude', 'claude'],
		['grok', 'custom', 'grok'], ['/bin/grok', 'custom', 'grok'], ['wrapper', 'grok', 'grok'],
		['agy', 'custom', 'agy'], ['/bin/agy', 'custom', 'agy'], ['wrapper', 'agy', 'agy'],
		['/bin/grok-priv', 'custom', 'grok'], ['agy-priv', 'custom', 'agy'],
		['groking', 'custom', 'none'], ['agytool', 'custom', 'none'],
		['cursor-agent', 'custom', 'none'], ['herdr', 'custom', 'none'],
		['other', 'custom', 'none'], ['/bin/CODEX', 'custom', 'codex'],
		['codex', 'claude', 'claude'], ['claude', 'codex', 'claude']
	])('detects %s with id %s as %s', (executablePath, id, expected) => {
		expect(resolveAgentKind(profile({ executablePath, id }))).toBe(expected);
		expect(resolveAgentKind(profile({ executablePath, id, agentKind: 'auto' }))).toBe(expected);
	});

	it.each(['claude', 'codex', 'none', 'grok', 'agy'] as const)('prioritizes explicit kind %s', (agentKind) => {
		expect(resolveAgentKind(profile({ agentKind, executablePath: `${agentKind}-priv` }))).toBe(agentKind);
		expect(resolveAgentKind(profile({ agentKind, executablePath: 'claude', id: 'codex' }))).toBe(agentKind);
	});

	it.each([
		['claude', 'assign-id'], ['codex', 'continue-latest'], ['none', 'none'], ['grok', 'assign-id'], ['agy', 'agy-conversation']
	] as const)('derives resume strategy for %s', (agentKind, expected) => {
		expect(resolveResumeStrategy(profile({ agentKind }))).toBe(expected);
		for (const resumeStrategy of ['assign-id', 'continue-latest', 'none'] as ResumeStrategy[]) {
			expect(resolveResumeStrategy(profile({ agentKind, resumeStrategy }))).toBe(resumeStrategy);
		}
	});
});

describe('profile guidance', () => {
	it.each([
		['agy', false], ['grok', false], ['/claude-bin/other', false],
		['my-claude', true], ['C:\\bin\\My-CODEX.exe', true]
	] as const)('distinguishes resume guidance from launch notices for %s', (executablePath, notice) => {
		const cli = profile({ executablePath, supportsResume: true, resumeArgs: ['--continue'] });
		expect(shouldShowResumeWarning(cli)).toBe(executablePath !== 'grok' && executablePath !== 'agy');
		expect(shouldShowAgentNotice(cli, new Set())).toBe(notice);
	});

	it.each(['claude-squad', 'my-claude'])('respects explicit None for %s', (executablePath) => {
		const cli = profile({ executablePath, agentKind: 'none', supportsResume: true });
		expect(resolveAgentKind(cli)).toBe('none');
		expect(shouldShowResumeWarning(cli)).toBe(true);
		expect(shouldShowAgentNotice(cli, new Set())).toBe(false);
	});

	it('deduplicates by profile ID independently of resume support', () => {
		const cli = profile({ executablePath: 'my-claude', agentKind: 'auto' });
		expect(shouldShowResumeWarning(cli)).toBe(false);
		expect(shouldShowAgentNotice(cli, new Set(['other']))).toBe(true);
		expect(shouldShowAgentNotice(cli, new Set([cli.id]))).toBe(false);
	});

	it.each(['assign-id', 'continue-latest', 'none'] as const)('suppresses resume guidance for explicit %s', (resumeStrategy) => {
		expect(shouldShowResumeWarning(profile({ supportsResume: true, resumeStrategy }))).toBe(false);
	});

	it.each(['claude-sg', 'codex-priv'])('needs no guidance for %s', (executablePath) => {
		const cli = profile({ executablePath, supportsResume: true });
		expect(shouldShowResumeWarning(cli)).toBe(false);
		expect(shouldShowAgentNotice(cli, new Set())).toBe(false);
	});
});

describe('conversation paths', () => {
	it.each([
		['claude-sg', undefined, '/home/user/.claude/projects'],
		['claude-sg', '~/.claude-sg', '/home/user/.claude-sg/projects'],
		['codex-priv', undefined, '/home/user/.codex/sessions'],
		['codex-priv', '/data/private', '/data/private/sessions']
	])('shows the search directory for %s with configDir %s', (executablePath, configDir, expected) => {
		expect(conversationSearchDir(profile({ executablePath, configDir }), '/home/user')).toBe(expected);
	});

	it('follows saved resume strategy overrides for lookup', () => {
		const cli = profile({ agentKind: 'claude' });
		expect(conversationSearchDir({ ...cli, resumeStrategy: 'continue-latest' }, '/home/user')).toBe('/home/user/.codex/sessions');
		expect(conversationSearchDir({ ...cli, resumeStrategy: 'none' }, '/home/user')).toBeUndefined();
	});

	it('defaults to each agent home independent of inherited environment', () => {
		expect(resolveConfigDir(profile(), 'claude', '/home/user')).toBe('/home/user/.claude');
		expect(codexSessionsRoot(profile(), '/home/user')).toBe('/home/user/.codex/sessions');
		expect(resolveConfigDir(profile({ configDir: '  ' }), 'codex', '/home/user')).toBe('/home/user/.codex');
	});

	it.each([
		['~', '/home/user'], ['~/.claude-private', '/home/user/.claude-private'],
		['  ~/custom  ', '/home/user/custom'], ['/data/config', '/data/config'],
		['~someone/config', '~someone/config']
	])('resolves configuration directory %s', (configDir, expected) => {
		expect(resolveConfigDir(profile({ configDir }), 'claude', '/home/user')).toBe(expected);
	});

	it('uses the profile configuration for both transcript formats', () => {
		expect(claudeTranscriptPath(profile({ configDir: '~/.claude-sg' }), '/work/my.project', 'conversation', '/home/user'))
			.toBe('/home/user/.claude-sg/projects/-work-my-project/conversation.jsonl');
		expect(codexSessionsRoot(profile({ configDir: '~/.codex-private' }), '/home/user'))
			.toBe('/home/user/.codex-private/sessions');
	});
});


describe('agent configuration launch environment', () => {
	it.each([undefined, '', '  '])('does not override an empty field: %s', (configDir) => {
		for (const agentKind of ['claude', 'codex'] as const) {
			expect(agentConfigEnv(profile({ agentKind, configDir }), '/home/user')).toEqual({});
		}
	});

	it.each([
		['claude', 'CLAUDE_CONFIG_DIR'], ['codex', 'CODEX_HOME']
	] as const)('sets the expanded directory for %s', (agentKind, key) => {
		expect(agentConfigEnv(profile({ agentKind, configDir: `~/.${agentKind}-private` }), '/home/user'))
			.toEqual({ [key]: `/home/user/.${agentKind}-private` });
		// Automatic detection uses the same kind resolution.
		expect(agentConfigEnv(profile({ executablePath: agentKind, configDir: '/accounts/private' }), '/home/user'))
			.toEqual({ [key]: '/accounts/private' });
	});

	it.each(['~/.claude', '/home/user/.claude', '/home/user/.claude/', '/home/user/other/../.claude',
		'~/.codex', '/home/user/.codex', '/home/user/.codex/'])(
		'does not override a default directory: %s', (configDir) => {
			const agentKind = configDir.includes('.codex') ? 'codex' : 'claude';
			expect(agentConfigEnv(profile({ agentKind, configDir }), '/home/user')).toEqual({});
		});

	it.each(['none', 'grok', 'agy'] as const)('does not set variables for %s', agentKind => {
		expect(agentConfigEnv(profile({ agentKind, executablePath: 'claude', configDir: '/private/config' }), '/home/user')).toEqual({});
		expect(agentConfigEnv(profile({ configDir: '/private/config' }), '/home/user')).toEqual({});
	});

	it('uses explicit kind for wrappers and conflicting executable names', () => {
		for (const executablePath of ['codex-priv', 'claude']) {
			expect(agentConfigEnv(profile({ agentKind: 'codex', executablePath, configDir: '~/.codex-private' }), '/home/user'))
				.toEqual({ CODEX_HOME: '/home/user/.codex-private' });
		}
	});

	it.each(['relative/config', './config', '~someone/config'])('ignores a relative directory: %s', (configDir) => {
		expect(agentConfigEnv(profile({ agentKind: 'claude', configDir }), '/home/user')).toEqual({});
	});

	it.each(['assign-id', 'continue-latest', 'none'] as const)('ignores resumeStrategy %s', (resumeStrategy) => {
		expect(agentConfigEnv(profile({ agentKind: 'claude', configDir: '~/.claude-private', resumeStrategy }), '/home/user'))
			.toEqual({ CLAUDE_CONFIG_DIR: '/home/user/.claude-private' });
		expect(agentConfigEnv(profile({ agentKind: 'codex', configDir: '~/.codex-private', resumeStrategy }), '/home/user'))
			.toEqual({ CODEX_HOME: '/home/user/.codex-private' });
	});
});
