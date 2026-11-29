import { describe, expect, it } from 'vitest';
import { claudeTranscriptPath, codexSessionsRoot, resolveAgentKind, resolveConfigDir, resolveResumeStrategy } from '../AgentProfile';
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
		['wrapper', 'codex', 'codex'], ['claude-priv', 'custom', 'none'], ['codex-priv', 'custom', 'none'],
		['other', 'custom', 'none'], ['/bin/CODEX', 'custom', 'codex'],
		['codex', 'claude', 'claude'], ['claude', 'codex', 'claude']
	])('detects %s with id %s as %s', (executablePath, id, expected) => {
		expect(resolveAgentKind(profile({ executablePath, id }))).toBe(expected);
		expect(resolveAgentKind(profile({ executablePath, id, agentKind: 'auto' }))).toBe(expected);
	});

	it.each(['claude', 'codex', 'none'] as const)('prioritizes explicit kind %s', (agentKind) => {
		expect(resolveAgentKind(profile({ agentKind, executablePath: `${agentKind}-priv` }))).toBe(agentKind);
		expect(resolveAgentKind(profile({ agentKind, executablePath: 'claude', id: 'codex' }))).toBe(agentKind);
	});

	it.each([
		['claude', 'assign-id'], ['codex', 'continue-latest'], ['none', 'none']
	] as const)('derives resume strategy for %s', (agentKind, expected) => {
		expect(resolveResumeStrategy(profile({ agentKind }))).toBe(expected);
		for (const resumeStrategy of ['assign-id', 'continue-latest', 'none'] as ResumeStrategy[]) {
			expect(resolveResumeStrategy(profile({ agentKind, resumeStrategy }))).toBe(resumeStrategy);
		}
	});
});

describe('conversation paths', () => {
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
