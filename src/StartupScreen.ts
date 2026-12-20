import { definitions } from './agents';
import { matchRule, regions } from './agents/rules';
import { guards } from './agents/guards';

const startup = [...guards, ...definitions.flatMap(d => d.startup ?? [])];

export function startupScreen(screen: string): string | undefined {
	const input = regions(screen);
	const result = matchRule(startup, input)?.outcome;
	if (result?.type !== 'startup') return;
	const reason = typeof result.reason === 'string' ? result.reason : input.flat.match(result.reason)?.[0];
	return result.kind + ': ' + reason;
}
