import type { Session } from './types';
import { agents } from './agents';
import { matchRule, regions } from './agents/rules';
import { guards } from './agents/guards';

export function startupScreen(screen: string, kind: Session['agentKind'] = 'none', pendingPicker = false): string | undefined {
	const input = regions(screen);
	const rules = agents[kind].startup?.filter(rule => !rule.requiresPicker || pendingPicker);
	const startup = rules ? [...guards, ...rules] : guards;
	const result = matchRule(startup, input)?.outcome;
	if (result?.type !== 'startup') return;
	const reason = typeof result.reason === 'string' ? result.reason : input.flat.match(result.reason)?.[0];
	return result.kind + ': ' + reason;
}
