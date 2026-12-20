import { isAgentSignal, nextAgentActivity, type AgentActivityEvent } from './AgentActivity';
import { nextReadyTime } from './AgentReadiness';
import { agents } from './agents';
import { isStopMode, stopCompletion, type ReplyMode } from './LastReply';
import type { OutputEvent } from './OutputMonitor';
import type { Session } from './types';

// A visible approval can supplement hooks that only report working and Stop.
// A composer alone cannot finish a hook-owned turn.
export function screenActivity(session: Session, event: OutputEvent, pollHooks?: () => void): AgentActivityEvent | undefined {
	if (session.startupScreen) return;
	const hooks = session.capabilities?.hooks;
	if (event.kind === 'action_needed' && event.agentActivity === 'blocked') {
		// Managed forced asks are sampled from the rendered prompt.
		if (hooks && (session.lastInputAt ?? 0) > (session.settlement?.changedAt ?? Infinity)) return;
		return 'screen-blocked';
	}
	if (event.kind === 'activity_update') {
		if (session.agentActivity !== 'blocked' || session.titleState === 'blocked') return;
		return hooks ? 'hook-working' : 'screen-unblocked';
	}
	if (event.kind !== 'screen') return;
	if (!hooks) {
		const state = event.screen === 'working' ? 'working' : 'idle';
		if (session.titleState && session.titleState !== state) return;
		return state === 'working' ? 'screen-working' : 'screen-idle';
	}
	if (event.screen === 'interrupted') return 'hook-stop';
	if (event.screen === 'idle') pollHooks?.();
	if (session.agentActivity === 'blocked') return 'hook-working';
	if (event.screen === 'idle') return 'screen-ready';
}

export interface ActivityOptions {
	source?: 'observed' | 'default';
	reply?: string;
	loggedAtMs?: number;
	hook?: boolean;
}

export function applyActivity(session: Session, event: AgentActivityEvent,
	{ source, reply, loggedAtMs, hook }: ActivityOptions, mode: ReplyMode, changed: () => void): void {
	// The trailing composer sample may run after a new prompt has been sent.
	const sampled = !hook && (event === 'screen-ready' || event === 'hook-stop');
	const at = loggedAtMs ?? (sampled ? session.settlement?.changedAt : undefined) ?? Date.now();
	const observed = source !== 'default';
	const titleIdle = event === 'osc-idle' || event === 'osc-clear-idle';
	if (observed && !hook && event.startsWith('osc-')) {
		session.titleState = titleIdle ? 'idle' : event === 'osc-working' ? 'working' : 'blocked';
	}
	if (session.status !== 'running') return;
	if (event === 'hook-stop') {
		if (!session.lastTurnEndedAt || at > session.lastTurnEndedAt.getTime()) session.lastTurnEndedAt = new Date(at);
		if (isStopMode(mode) && reply !== undefined && (!session.lastReply || at > Date.parse(session.lastReply.endedAt))) {
			session.lastReply = stopCompletion(reply, loggedAtMs, at, mode).reply;
		}
	}
	if (session.startupScreen && event !== 'screen-blocked') return;
	if (event === 'screen-ready' && session.agentActivity === 'working') return;
	if (session.capabilities?.hooks && (event === 'screen-idle' || event === 'screen-working')) return;

	// A poll can deliver older evidence. Keep the completion above, but
	// never let it override newer work (including uninterrupted spinners).
	const previous = session.observedAt ?? -Infinity;
	// Only later input can answer a blocking hook. Buffered titles can arrive on either side of the poll.
	if (event === 'hook-blocked') {
		if ((session.lastInputAt ?? -Infinity) > at) return;
	} else if (at < previous && (hook || event === 'hook-stop')) return;
	if (!hook && event.startsWith('osc-') && session.blockedByHookAt !== undefined
		&& (session.lastInputAt ?? -Infinity) <= session.blockedByHookAt) return;
	session.blockedByHookAt = event === 'hook-blocked' ? at : undefined;
	if (observed && !hook && (event === 'osc-working' || event === 'osc-clear-idle')) {
		session.runtime?.title(session, event === 'osc-working');
	}
	if (observed) {
		session.readiness = nextReadyTime(session.agentKind, session.readiness, event, at);
		// A star title may accompany a permission prompt. When submissions
		// are logged, their relay time orders hooks even if a spinner buffered.
		const spinner = event === 'osc-working' && !agents[session.agentKind].hooks?.reportsSubmission;
		if (hook || spinner || event === 'osc-clear-idle' || event === 'screen-working'
			|| event.endsWith('-blocked') || event === 'hook-stop') session.observedAt = at;
	}
	const next = nextAgentActivity(session.agentActivity, event);
	if (session.agentActivity === next) return;
	session.agentActivity = next;
	session.agentActivityChangedAt = new Date(at);
	session.agentSignalChangedAtMs = isAgentSignal(event, source) ? at : undefined;
	if (next === 'working') session.runtime?.working(session);
	changed();
}
