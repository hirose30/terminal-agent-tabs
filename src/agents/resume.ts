import * as path from 'path';
import type { CliProfile, ResumeStrategy, StartMode } from '../types';
import { resolveAgentKind, resolveConfigDir, resolveResumeStrategy } from '../AgentProfile';
import { agents, definitions } from './index';
import { transcript } from './claude';
import type { Definition } from './definition';

// An explicit strategy can select a different transcript format from the UI.
export function resumeDefinition(profile: CliProfile): Definition {
	const agent = agents[resolveAgentKind(profile)];
	const strategy = resolveResumeStrategy(profile);
	if (strategy === agent.resume) return agent;
	return definitions.find(d => d.resume === strategy) ?? agents.none;
}

export function captureDefinition(profile: CliProfile, hooks: boolean): Definition | undefined {
	const agent = agents[resolveAgentKind(profile)];
	const capture = agent.runtime ? agent : resumeDefinition(profile);
	if (capture.capture === 'hook' && !hooks) return;
	return capture.runtime ? capture : undefined;
}

export function transcriptRoot(agent: Definition, profile: CliProfile, home: string): string | undefined {
	if (agent.config) return path.join(resolveConfigDir(profile, agent.kind, home), agent.config.transcripts);
}

export function conversationSearchDir(profile: CliProfile, home: string) {
	return transcriptRoot(resumeDefinition(profile), profile, home);
}

export function claudeTranscriptPath(profile: CliProfile, cwd: string, id: string, home: string): string {
	return transcript(transcriptRoot(agents.claude, profile, home) ?? '', cwd, id);
}

export function codexSessionsRoot(profile: CliProfile, home: string): string {
	return transcriptRoot(agents.codex, profile, home) ?? '';
}

export function needsAssignedId(strategy: ResumeStrategy) {
	return strategy === 'assign-id';
}

export function supportsResume(profile: CliProfile) {
	return !!resumeDefinition(profile).args || (profile.supportsResume && profile.resumeArgs.length > 0);
}

export function canRestore(strategy: ResumeStrategy, cwd: string | undefined, conversationId: string | undefined, hasAssignedId: () => boolean) {
	switch (strategy) {
		case 'assign-id': return hasAssignedId();
		case 'agy-conversation': return !!conversationId;
		case 'continue-latest': return !!cwd;
		default: return false;
	}
}

export type LaunchMode = StartMode | 'restore';

export function implicitResume(profile: CliProfile, mode: LaunchMode, agentId?: string) {
	if (mode === 'new' || agentId || !resumeDefinition(profile).args?.latest) return;
	return mode === 'restore' ? 'picker' : 'latest';
}

export function launchArgs(profile: CliProfile, hooks: string[], mode: LaunchMode, extra: string[],
	key?: string, agentId?: string, conversationId?: string) {
	const args = [...hooks, ...profile.defaultArgs];
	const spec = resumeDefinition(profile).args;
	if (spec?.assign && key) {
		args.push(mode !== 'new' ? spec.resume : spec.assign, key);
	} else if (mode !== 'new') {
		if (spec?.latest) {
			args.push(spec.resume);
			if (agentId) args.push(agentId);
			else if (implicitResume(profile, mode) === 'latest') args.push(spec.latest);
		} else if (spec && !spec.assign) {
			if (conversationId) args.push(spec.resume, conversationId);
		} else if (profile.supportsResume) args.push(...profile.resumeArgs);
	}
	return [...args, ...extra];
}
