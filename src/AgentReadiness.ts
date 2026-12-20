import type { AgentActivityEvent } from './AgentActivity';
import type { ResolvedAgentKind } from './AgentProfile';

export const READY_QUIET_MS = 1000;
export const READY_MAX_SETTLE_MS = 5000;

export function supportsReadiness(kind: ResolvedAgentKind): boolean {
	return kind === 'claude' || kind === 'codex' || kind === 'agy';
}

export interface Readiness {
	deadline: number;
	idleSince: number;
}

/** Track the first idle title independently of redraws. Once the deadline
 * passes, even output before the next snapshot cannot undo readiness. */
export function nextReadyTime(
	kind: ResolvedAgentKind,
	state: Readiness | undefined,
	event: AgentActivityEvent | 'output',
	now: number,
): Readiness | undefined {
	if (!supportsReadiness(kind)) return undefined;
	if (state && state.deadline <= now) return state;
	switch (event) {
		case 'hook-working':
		case 'osc-working':
			return undefined;
		case 'osc-blocked':
		case 'screen-blocked':
		case 'hook-blocked':
		case 'hook-stop':
			return { deadline: now, idleSince: now };
		case 'screen-ready':
		case 'osc-idle':
		case 'osc-codex-idle':
		case 'output': {
			if (!state && event === 'output') return undefined;
			const idleSince = state?.idleSince ?? now;
			return { idleSince, deadline: Math.min(now + READY_QUIET_MS, idleSince + READY_MAX_SETTLE_MS) };
		}
		default:
			return state;
	}
}

export function readyAt(kind: ResolvedAgentKind, state: Readiness | undefined, now: number): string | null {
	return supportsReadiness(kind) && state && state.deadline <= now ? new Date(state.deadline).toISOString() : null;
}
