import { agents, definitions } from './index';
import type { HookEvent } from '../HookEventMonitor';
import type { Session, ClaudeCodeTabsSettings, CliProfile } from '../types';
import type { ResolvedAgentKind } from '../AgentProfile';
import type { ReplyMode } from '../LastReply';
import type { AgentActivityEvent } from '../AgentActivity';
import { hookActivityEvent } from '../AgentActivity';
import { captureDefinition } from './resume';
import type { AgyHook } from './AgyAgent';

export interface HookDetails {
	agy?: AgyHook;
}

type Settings = Pick<ClaudeCodeTabsSettings, 'installManagedHooks' | 'hookLogStopEnabled' | 'hookLogNotificationEnabled' | 'hookLogPreToolUseEnabled'>;

export function launchCapabilities(kind: ResolvedAgentKind, settings: Settings, relayAvailable = true, profile?: CliProfile) {
	const agent = agents[kind];
	const flags = { notification: settings.hookLogNotificationEnabled, stop: settings.hookLogStopEnabled, preToolUse: settings.hookLogPreToolUseEnabled };
	const managed = agent.hooks?.managed;
	const hooks = !!agent.hooks && (managed ? settings.installManagedHooks : Object.values(flags).some(Boolean)) && relayAvailable;
	const captureAgent = profile ? captureDefinition(profile, hooks) : agent.runtime ? agent : undefined;
	const disabled = managed && !hooks;
	const stopDisabled = agent.stopLogging && (!flags.stop || !hooks);
	const reply: ReplyMode = disabled ? 'unsupported' : stopDisabled ? 'stop-disabled' : agent.reply ?? 'unsupported';
	return {
		hooks, flags, readiness: !!agent.readiness, submission: !!agent.readiness,
		reply, completion: reply !== 'unsupported' && reply !== 'stop-disabled',
		capture: captureAgent?.capture ?? (disabled ? undefined : agent.capture),
		captureAgent,
		screenProfile: stopDisabled && agent.genericWithoutStop ? agents.none.kind : kind
	};
}

export function hookLaunch(kind: ResolvedAgentKind, capabilities: Capabilities, relay: string, log: string, id: string, key?: string) {
	const strategy = agents[kind].hooks;
	const managed = strategy?.managed;
	const { hooks, flags } = capabilities;
	return {
		args: hooks ? strategy?.args?.(flags, relay, log, id) ?? [] : [],
		env: hooks ? managed?.extraEnv?.(flags, key) ?? {} : {}
	};
}

export type Capabilities = ReturnType<typeof launchCapabilities>;

export function parseAgentHook(payload: Record<string, unknown>, common: Partial<HookEvent>, type: string, message: string, source: string) {
	const strategy = definitions.find(d => d.hooks?.managed && d.kind === type)?.hooks ?? agents.claude.hooks;
	return strategy?.parse(payload, common, type, message, source) ?? null;
}

function notificationOnly(session?: Session): boolean {
	return !!session && !!agents[session.agentKind].hooks?.managed && !session.capabilities?.hooks;
}

// Managed relays require an exact live owner. Legacy records retain heuristic routing.
export function routeHook(event: HookEvent, session: Session | undefined, home: string,
	update: (event: AgentActivityEvent, reply?: string) => void): boolean {
	const managed = definitions.find(d => d.hooks?.managed && d.kind === event.source);
	if (managed && (!session || session.agentKind !== managed.kind || session.sessionId !== event.tatSessionId)) return false;
	if (notificationOnly(session)) return !managed && !event.silentActivity && event.notificationType !== 'agent_event';
	const strategy = managed?.hooks ?? agents.claude.hooks;
	if (strategy?.apply) return !!session && strategy.apply(session, event, home, update);
	if (event.silentActivity) {
		update(event.silentActivity);
		return false;
	}
	const preTool = strategy?.preTool?.(event.toolName);
	if (preTool) update(preTool);
	if (event.notificationType === 'agent_event') return false;
	const activity = hookActivityEvent(event.notificationType, event.rawNotificationType);
	if (activity) update(activity, session?.sessionId === event.tatSessionId ? event.lastAssistantMessage : undefined);
	return true;
}

export function dispatchHook(event: HookEvent, session: Session | undefined, home: string, notify: () => void,
	update: (event: AgentActivityEvent, reply?: string, completion?: () => void) => void): void {
	const completion = event.notificationType === 'task_complete' && !notificationOnly(session);
	const at = event.loggedAtMs;
	if (completion && at !== undefined && session?.settlement?.seen(at)) return;
	if (session?.startupScreen && completion) return;
	// Deliver the alert with the Stop it belongs to, even for a retired turn.
	if (completion && session?.settlement) {
		routeHook(event, session, home, (activity, reply) => update(activity, reply, notify));
	} else if (routeHook(event, session, home, update)) notify();
}
