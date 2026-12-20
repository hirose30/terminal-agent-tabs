import * as path from 'path';
import type { CliProfile, ResumeStrategy } from './types';

export type ResolvedAgentKind = 'claude' | 'codex' | 'none' | 'grok' | 'agy';

function executableName(profile: CliProfile): string {
	return path.win32.basename(profile.executablePath).toLowerCase().replace(/\.exe$/, '');
}

/** Explicit kind wins; automatic detection unifies the legacy CLI checks. */
export function resolveAgentKind(profile: CliProfile): ResolvedAgentKind {
	if (profile.agentKind && profile.agentKind !== 'auto') return profile.agentKind;
	const exe = profile.executablePath.toLowerCase().replace(/\\/g, '/');
	if (exe === 'claude' || exe.endsWith('/claude') || profile.id === 'claude') return 'claude';
	if (exe === 'codex' || exe === 'codex.exe' || exe.endsWith('/codex') || exe.endsWith('/codex.exe') || profile.id === 'codex') return 'codex';
	if (exe === 'grok' || exe.endsWith('/grok') || profile.id === 'grok') return 'grok';
	if (exe === 'agy' || exe.endsWith('/agy') || profile.id === 'agy') return 'agy';
	// Check wrappers such as claude-priv and codex-priv after the legacy name and ID rules.
	const name = executableName(profile);
	if (name.startsWith('claude-')) return 'claude';
	if (name.startsWith('codex-')) return 'codex';
	if (name.startsWith('grok-')) return 'grok';
	if (name.startsWith('agy-')) return 'agy';
	return 'none';
}

export function supportsConfigDir(kind: ResolvedAgentKind): kind is 'claude' | 'codex' {
	return kind === 'claude' || kind === 'codex';
}

export function shouldShowResumeWarning(profile: CliProfile): boolean {
	return profile.supportsResume && !profile.resumeStrategy && resolveResumeStrategy(profile) === 'none';
}

export function shouldShowAgentNotice(profile: CliProfile, notifiedIds: ReadonlySet<string>): boolean {
	return !notifiedIds.has(profile.id) && profile.agentKind !== 'none'
		&& resolveAgentKind(profile) === 'none' && /claude|codex/.test(executableName(profile));
}

export function resolveResumeStrategy(profile: CliProfile): ResumeStrategy {
	if (profile.resumeStrategy) return profile.resumeStrategy;
	const kind = resolveAgentKind(profile);
	if (kind === 'claude' || kind === 'grok') return 'assign-id';
	if (kind === 'codex') return 'continue-latest';
	return kind === 'agy' ? 'agy-conversation' : 'none';
}

/** The caller supplies the transcript format, including legacy strategy overrides. */
export function resolveConfigDir(profile: CliProfile, kind: 'claude' | 'codex', homeDir: string): string {
	const configured = profile.configDir?.trim();
	if (!configured) return path.join(homeDir, kind === 'claude' ? '.claude' : '.codex');
	if (configured === '~') return homeDir;
	if (configured.startsWith('~/') || configured.startsWith('~\\')) return path.join(homeDir, configured.slice(2));
	return configured;
}

function claudeProjectsRoot(profile: CliProfile, homeDir: string): string {
	return path.join(resolveConfigDir(profile, 'claude', homeDir), 'projects');
}

export function conversationSearchDir(profile: CliProfile, homeDir: string): string | undefined {
	const strategy = resolveResumeStrategy(profile);
	if (strategy === 'assign-id' && resolveAgentKind(profile) === 'grok') return undefined;
	if (strategy === 'assign-id') return claudeProjectsRoot(profile, homeDir);
	if (strategy === 'continue-latest') return codexSessionsRoot(profile, homeDir);
	return undefined;
}

export function claudeTranscriptPath(profile: CliProfile, realCwd: string, sessionId: string, homeDir: string): string {
	return path.join(claudeProjectsRoot(profile, homeDir), realCwd.replace(/[/.]/g, '-'), `${sessionId}.jsonl`);
}

export function codexSessionsRoot(profile: CliProfile, homeDir: string): string {
	return path.join(resolveConfigDir(profile, 'codex', homeDir), 'sessions');
}

/** Override the launch account only for an explicit, absolute, non-default directory. */
export function agentConfigEnv(profile: CliProfile, homeDir: string): Record<string, string> {
	const kind = resolveAgentKind(profile);
	if (!supportsConfigDir(kind) || !profile.configDir?.trim()) return {};
	const configDir = resolveConfigDir(profile, kind, homeDir);
	if (!path.isAbsolute(configDir)) return {};
	const defaultDir = path.join(homeDir, kind === 'claude' ? '.claude' : '.codex');
	if (path.resolve(configDir) === path.resolve(defaultDir)) return {};
	return { [kind === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME']: configDir };
}
