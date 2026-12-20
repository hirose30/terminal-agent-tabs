import { agy } from './agy';
import { claude } from './claude';
import { codex } from './codex';
import { grok } from './grok';
import { none } from './none';
import type { Definition } from './definition';
import type { ResolvedAgentKind } from '../AgentProfile';

export const agents = { claude, codex, none, grok, agy };
export const definitions = Object.values(agents).sort((a, b) => b.priority - a.priority);
export const agentLabels = Object.fromEntries(Object.entries(agents).map(([id, agent]) => [id, agent.label]));

export function definition(kind: ResolvedAgentKind | 'generic' = 'generic'): Definition {
	return kind === 'generic' ? none : agents[kind];
}
