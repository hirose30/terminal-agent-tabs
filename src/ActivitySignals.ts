import { isAgentSignal, nextAgentActivity, type AgentActivityEvent } from './AgentActivity';
import { nextReadyTime } from './AgentReadiness';
import { agents } from './agents';
import { isStopMode, stopCompletion, type ReplyMode } from './LastReply';
import type { OutputEvent } from './OutputMonitor';
import type { Session } from './types';

function titleOverridesScreen(session: Session, state: 'working' | 'idle'): boolean {
	// A composer title left unchanged across Enter predates the working frame.
	if (state === 'working' && session.titleState === 'idle' && session.pendingEnterAt !== undefined) return false;
	return !!session.titleState && session.titleState !== state;
}

// A visible approval can supplement hooks that only report working and Stop.
// A composer alone cannot finish a hook-owned turn.
export function screenActivity(session: Session, event: OutputEvent): AgentActivityEvent | undefined {
	if (session.startupScreen) return;
	const hooks = session.capabilities?.hooks;
	if (event.kind === 'action_needed' && event.agentActivity === 'blocked') return 'screen-blocked';
	if (event.kind === 'activity_update') {
		if (session.agentActivity !== 'blocked' || session.titleState === 'blocked') return;
		return hooks ? 'hook-working' : 'screen-unblocked';
	}
	if (event.kind !== 'screen') return;
	if (!hooks) {
		const state = event.screen === 'working' ? 'working' : 'idle';
		if (titleOverridesScreen(session, state)) return;
		return state === 'working' ? 'screen-working' : 'screen-idle';
	}
	if (event.screen === 'interrupted') return 'hook-stop';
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
	const settle = session.settlement;
	const observed = source !== 'default';
	const titleIdle = event === 'osc-idle' || event === 'osc-clear-idle';
	const priorTitle = session.titleState;
	if (observed && !hook && event.startsWith('osc-')) {
		session.titleState = titleIdle ? 'idle' : event === 'osc-working' ? 'working' : 'blocked';
	}
	if (session.startupScreen && event !== 'screen-blocked') return;
	if (session.status !== 'running') return;
	const previous = session.agentActivityChangedAt?.getTime() ?? -Infinity;
	const stale = loggedAtMs !== undefined && loggedAtMs < previous;
	if (event !== 'hook-stop' && stale && agents[session.agentKind].hooks?.rejectStale) return;
	if (observed && (event === 'osc-working' || event === 'osc-clear-idle')) {
		session.runtime?.title(session, event === 'osc-working');
	}

	const commit = () => {
		if (session.status !== 'running' || (session.startupScreen && event !== 'screen-blocked')) return;
		if (!session.startupScreen && observed) {
			session.readiness = nextReadyTime(session.agentKind, session.readiness, event, Date.now());
		}
		const next = nextAgentActivity(session.agentActivity, event);
		if (session.agentActivity === next) return;
		session.agentActivity = next;
		session.agentActivityChangedAt = new Date(loggedAtMs ?? Date.now());
		session.agentSignalChangedAtMs = isAgentSignal(event, source)
			? session.agentActivityChangedAt.getTime() : undefined;
		if (next === 'working') session.runtime?.working(session);
		changed();
	};

	if (event === 'hook-stop') {
		const stop = isStopMode(mode) ? stopCompletion(reply, loggedAtMs, Date.now(), mode)
			: { endedAt: new Date(loggedAtMs ?? Date.now()), reply: undefined };
		const at = stop.endedAt.getTime();
		if (settle?.seen(at) || (session.lastTurnEndedAt && stop.endedAt <= session.lastTurnEndedAt)) return;
		// Keep the original relay timestamp even when the screen finishes later.
		if (stop.reply) session.lastReply = stop.reply;
		const finish = () => {
			session.lastTurnEndedAt = stop.endedAt;
			// Polling can trail a new submission, even when both turns looked
			// continuously working. Only the state transition can be stale.
			if (at < (session.turnStartedAt ?? -Infinity) ||
				at < (session.agentActivityChangedAt?.getTime() ?? -Infinity)) return;
			commit();
		};
		if (settle) settle.stop(at, finish);
		else finish();
		return;
	}

	if (observed && settle) {
		const next = nextAgentActivity(session.agentActivity, event);
		if (event === 'screen-ready' && session.agentActivity === 'working') return;
		if (event === 'screen-working' || event === 'screen-idle') {
			if (session.capabilities?.hooks) return;
			// A live title takes precedence over a slower sample of the prior frame.
			if (titleOverridesScreen(session, event === 'screen-working' ? 'working' : 'idle')) return;
		}
		// Spinner animation is not a new submission. It can outlive the reply.
		if (event === 'osc-working' && !hook && priorTitle === 'working' &&
			session.agentActivity === 'working' && session.pendingEnterAt === undefined) return;
		if (event.endsWith('-blocked')) {
			if (session.startupScreen) settle.flush();
			else settle.cancel();
		} else if (event === 'osc-working' || event === 'hook-working' || event === 'screen-working') {
			settle.flush();
			session.turnStartedAt = loggedAtMs ?? session.pendingEnterAt ?? Date.now();
			session.pendingEnterAt = undefined;
		} else if (session.agentActivity === 'working' && next === 'idle') {
			settle.idle(commit);
			return;
		}
	}
	commit();
}
