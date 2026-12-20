import * as path from 'path';
import type { CliProfile, ResumeStrategy } from './types';
import { agents, definitions } from './agents';

export type ResolvedAgentKind = keyof typeof agents;

function executableName(profile: CliProfile): string {
	return path.win32.basename(profile.executablePath).toLowerCase().replace(/\.exe$/, '');
}

/** Check every legacy exact name and ID before considering wrappers. */
export function resolveAgentKind(profile: CliProfile): ResolvedAgentKind {
	if (profile.agentKind && profile.agentKind !== 'auto') return profile.agentKind;
	const exe = profile.executablePath.toLowerCase().replace(/\\/g, '/');
	const exact = definitions.find(d => d.profileIds.includes(profile.id)
		|| d.executables.some(name => exe === name || exe.endsWith('/' + name)));
	if (exact) return exact.kind;
	const name = executableName(profile);
	return definitions.find(d => d.wrappers.some(prefix => name.startsWith(prefix)))?.kind ?? agents.none.kind;
}

export function supportsConfigDir(kind: ResolvedAgentKind): boolean {
	return !!agents[kind].config;
}

export function shouldShowResumeWarning(profile: CliProfile): boolean {
	return profile.supportsResume && !profile.resumeStrategy && resolveResumeStrategy(profile) === agents.none.resume;
}

export function shouldShowAgentNotice(profile: CliProfile, notifiedIds: ReadonlySet<string>): boolean {
	return !notifiedIds.has(profile.id) && profile.agentKind !== agents.none.kind
		&& resolveAgentKind(profile) === agents.none.kind && definitions.some(d => d.notice?.test(executableName(profile)));
}

export function resolveResumeStrategy(profile: CliProfile): ResumeStrategy {
	return profile.resumeStrategy ?? agents[resolveAgentKind(profile)].resume;
}

export function resolveConfigDir(profile: CliProfile, kind: ResolvedAgentKind, homeDir: string): string {
	const configured = profile.configDir?.trim();
	if (!configured) return path.join(homeDir, agents[kind].config?.directory ?? '');
	if (configured === '~') return homeDir;
	if (configured.startsWith('~/') || configured.startsWith('~\\')) return path.join(homeDir, configured.slice(2));
	return configured;
}

export function agentConfigEnv(profile: CliProfile, homeDir: string): Record<string, string> {
	const kind = resolveAgentKind(profile);
	const config = agents[kind].config;
	if (!config || !profile.configDir?.trim()) return {};
	const dir = resolveConfigDir(profile, kind, homeDir);
	if (!path.isAbsolute(dir) || path.resolve(dir) === path.resolve(homeDir, config.directory)) return {};
	return { [config.env]: dir };
}
