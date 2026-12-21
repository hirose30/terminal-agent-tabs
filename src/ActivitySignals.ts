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
		// The user can answer before the trailing sample sees the dialog.
		if ((hooks || event.questionKeys) && (session.lastInputAt ?? 0) > (session.settlement?.changedAt ?? Infinity)) return;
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
	if (event.screen === 'idle' && agents[session.agentKind].idleComposer) return 'screen-idle';
	if (event.screen === 'idle') pollHooks?.();
	if (session.agentActivity === 'blocked') return 'hook-working';
	if (event.screen === 'idle') return 'screen-ready';
}

// A delayed permission notification can still consume this answer once.
// A subsequent PreToolUse picker must never inherit it.
export function retireVisiblePrompt(session: Session): void {
	if ((session.lastInputAt ?? -Infinity) > (session.pendingPrompt ?? Infinity)) session.answeredPermission = true;
	session.pendingPrompt = undefined;
}

export interface ActivityOptions {
	source?: 'observed' | 'default';
	reply?: string;
	loggedAtMs?: number;
	hook?: boolean;
	permission?: boolean;
	question?: boolean;
	onBlocked?: () => void;
}

export function applyActivity(session: Session, event: AgentActivityEvent,
	{ source, reply, loggedAtMs, hook, permission, question, onBlocked }: ActivityOptions, mode: ReplyMode, changed: () => void): void {
	// The trailing composer sample may run after a new prompt has been sent.
	const composer = event === 'screen-idle' && session.capabilities?.hooks;
	const sampled = !hook && (composer || event === 'screen-ready' || event === 'hook-stop');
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
	// An approval can remain visible while Claude continues retitling the tab.
	if (session.screenPermission && session.screenPermission !== 'answered' && event.startsWith('osc-')) return;
	// Spinners, busy titles and navigation can continue behind a question.
	if (session.questionKeys && event !== 'screen-blocked' && event !== 'hook-stop') return;
	if (event === 'screen-ready' && session.agentActivity === 'working') return;
	if (session.capabilities?.hooks && event === 'screen-working') return;
	if (composer && (session.blockedByHookAt === undefined || session.lastInputAt === undefined
		|| session.lastInputAt <= session.blockedByHookAt || at < session.lastInputAt)) return;

	// A poll can deliver older evidence. Keep the completion above, but
	// never let it override newer work (including uninterrupted spinners).
	const previous = session.observedAt ?? -Infinity;
	// The prompt can be visible before the relay process starts. Consume
	// that observation once, so an answer cannot mask the next prompt.
	if ((event === 'osc-blocked' || event === 'screen-blocked') && !session.startupScreen
		&& !session.questionKeys && session.capabilities?.hooks && session.blockedByHookAt === undefined) {
		session.pendingPrompt ??= at;
	} else if (event === 'osc-working' && agents[session.agentKind].visiblePrompt) {
		retireVisiblePrompt(session);
	}
	if (event === 'hook-blocked') {
		if (at <= (session.lastTurnEndedAt?.getTime() ?? -Infinity)
			|| at < Math.max(session.lastSubmissionAt ?? -Infinity, session.blockedByHookAt ?? -Infinity)) return;
		const answered = session.answeredPermission;
		session.answeredPermission = false;
		if (permission && answered) return;
		const shown = Math.min(at, session.pendingPrompt ?? at);
		session.pendingPrompt = undefined;
		if ((session.lastInputAt ?? -Infinity) > shown) return;
		onBlocked?.();
	} else if (hook || event === 'hook-stop') {
		// An accepted picker can follow a buffered spinner. A Stop for
		// that picker still applies while it owns the blocked state.
		const since = event === 'hook-stop' ? session.blockedByHookAt ?? previous : previous;
		if (at < since) return;
		if (event === 'osc-working' || event === 'hook-working') session.lastSubmissionAt = at;
		session.answeredPermission = false;
		if (at >= (session.pendingPrompt ?? Infinity)) session.pendingPrompt = undefined;
	}
	if (!hook && event.startsWith('osc-') && session.blockedByHookAt !== undefined
		&& (event === 'osc-idle' || (session.lastInputAt ?? -Infinity) <= session.blockedByHookAt)) return;
	if (event === 'hook-stop') {
		session.questionKeys = undefined;
		if (session.screenPermission !== 'answered') session.screenPermission = undefined;
	}
	session.blockedByHookAt = event === 'hook-blocked' ? at : undefined;
	session.blockedByQuestionHook = event === 'hook-blocked' && question;
	if (observed && !hook && (event === 'osc-working' || event === 'osc-clear-idle')) {
		session.runtime?.title(session, event === 'osc-working');
	}
	if (observed) {
		session.readiness = nextReadyTime(session.agentKind, session.readiness, event, at);
		// A star title may accompany a permission prompt. When submissions
		// are logged, their relay time orders hooks even if a spinner buffered.
		const spinner = event === 'osc-working' && !agents[session.agentKind].hooks?.reportsSubmission;
		if (hook || spinner || event === 'osc-clear-idle' || event === 'screen-working'
			|| event.endsWith('-blocked') || event === 'hook-stop') session.observedAt = Math.max(previous, at);
	}
	const next = nextAgentActivity(session.agentActivity, event);
	if (session.agentActivity === next) return;
	session.agentActivity = next;
	session.agentActivityChangedAt = new Date(at);
	session.agentSignalChangedAtMs = isAgentSignal(event, source) ? at : undefined;
	if (next === 'working') session.runtime?.working(session);
	changed();
}
