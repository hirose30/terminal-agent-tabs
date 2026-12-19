import type { AgentActivityEvent } from './AgentActivity';
import type { ResolvedAgentKind } from './AgentProfile';

export const READY_QUIET_MS = 1000;

/**
 * The first idle title starts a quiet period. Store its deadline so snapshots
 * need no timers. Once reached, even output before the next poll cannot undo it.
 */
export function nextReadyTime(
	kind: ResolvedAgentKind,
	deadline: number | undefined,
	event: AgentActivityEvent | 'output',
	now: number,
): number | undefined {
	if (kind === 'none') return undefined;
	if (deadline !== undefined && deadline <= now) return deadline;
	switch (event) {
		case 'osc-working':
			// Startup spinners interrupt a pending quiet period. The next idle title restarts it.
			return undefined;
		case 'osc-blocked':
		case 'screen-blocked':
		case 'hook-blocked':
		case 'hook-stop':
			return now;
		case 'osc-idle':
		case 'osc-codex-idle':
			return now + READY_QUIET_MS;
		case 'output':
			return deadline === undefined ? undefined : now + READY_QUIET_MS;
		default:
			return deadline;
	}
}

export function readyAt(kind: ResolvedAgentKind, deadline: number | undefined, now: number): string | null {
	return kind !== 'none' && deadline !== undefined && deadline <= now
		? new Date(deadline).toISOString() : null;
}
