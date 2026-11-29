import * as path from 'path';
import type { CliProfile, ResumeStrategy } from './types';

type ResolvedAgentKind = 'claude' | 'codex' | 'none';

/** Explicit kind wins; automatic detection unifies the legacy CLI checks. */
export function resolveAgentKind(profile: CliProfile): ResolvedAgentKind {
	if (profile.agentKind && profile.agentKind !== 'auto') return profile.agentKind;
	const exe = profile.executablePath.toLowerCase().replace(/\\/g, '/');
	if (exe === 'claude' || exe.endsWith('/claude') || profile.id === 'claude') return 'claude';
	if (exe === 'codex' || exe === 'codex.exe' || exe.endsWith('/codex') || exe.endsWith('/codex.exe') || profile.id === 'codex') return 'codex';
	return 'none';
}

export function resolveResumeStrategy(profile: CliProfile): ResumeStrategy {
	if (profile.resumeStrategy) return profile.resumeStrategy;
	const kind = resolveAgentKind(profile);
	return kind === 'claude' ? 'assign-id' : kind === 'codex' ? 'continue-latest' : 'none';
}

/** The caller supplies the transcript format, including legacy strategy overrides. */
export function resolveConfigDir(profile: CliProfile, kind: 'claude' | 'codex', homeDir: string): string {
	const configured = profile.configDir?.trim();
	if (!configured) return path.join(homeDir, kind === 'claude' ? '.claude' : '.codex');
	if (configured === '~') return homeDir;
	if (configured.startsWith('~/') || configured.startsWith('~\\')) return path.join(homeDir, configured.slice(2));
	return configured;
}

export function claudeTranscriptPath(profile: CliProfile, realCwd: string, sessionId: string, homeDir: string): string {
	return path.join(resolveConfigDir(profile, 'claude', homeDir), 'projects', realCwd.replace(/[/.]/g, '-'), `${sessionId}.jsonl`);
}

export function codexSessionsRoot(profile: CliProfile, homeDir: string): string {
	return path.join(resolveConfigDir(profile, 'codex', homeDir), 'sessions');
}

/** Override the launch account only for an explicit, absolute, non-default directory. */
export function agentConfigEnv(profile: CliProfile, homeDir: string): Record<string, string> {
	const kind = resolveAgentKind(profile);
	if (kind === 'none' || !profile.configDir?.trim()) return {};
	const configDir = resolveConfigDir(profile, kind, homeDir);
	if (!path.isAbsolute(configDir)) return {};
	const defaultDir = path.join(homeDir, kind === 'claude' ? '.claude' : '.codex');
	if (path.resolve(configDir) === path.resolve(defaultDir)) return {};
	return { [kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME']: configDir };
}
