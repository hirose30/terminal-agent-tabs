// Rule format modelled on herdr's agent detection manifests (https://github.com/herdrdev/herdr, Apache-2.0).
import type { AgentActivityState } from '../types';

type State = Exclude<AgentActivityState, 'unknown'>;
export type Outcome =
	| { type: 'title'; state: State; clean?: RegExp; clearsBlocked?: boolean }
	| { type: 'title'; state: null; clean: RegExp; clearsBlocked?: never }
	| { type: 'startup'; kind: 'Confirmation' | 'Announcement'; reason: string | RegExp }
	| { type: 'screen'; state: State; permission?: boolean; interrupt?: boolean; questionKeys?: readonly string[]; message?: string | RegExp }
	| { type: 'notify'; notification: 'action_needed' | 'task_complete' }
	| { type: 'skip' };

export interface Rule {
	id: string;
	priority: number;
	region: 'title' | 'flat' | 'lines' | 'recent' | 'recentActions' | 'footer';
	all: readonly RegExp[];
	lines?: RegExp | readonly RegExp[];
	withoutHooks?: boolean;
	/** A digit selects a menu item instead of editing text. */
	numbered?: boolean;
	outcome: Outcome;
}

export function regions(screen: string, recent = '') {
	const rows = screen.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
	const lines = rows.join('\n');
	const footer = rows.slice(-2).join(' ');
	return { title: '', lines, footer, flat: lines.replace(/\s+/g, ' ').replace(/’/g, "'"), recent, recentActions: recent };
}

// Declaration order breaks equal priorities. Rules use stateless expressions.
export function matchRule(rules: readonly Rule[], input: ReturnType<typeof regions>, hooks = false): Rule | undefined {
	let best: Rule | undefined;
	for (const rule of rules) {
		if ((hooks && rule.withoutHooks) || (best && best.priority >= rule.priority)) continue;
		if (rule.lines) {
			const lines = rule.lines instanceof RegExp ? [rule.lines] : rule.lines;
			if (!lines.every(pattern => pattern.test(input.lines))) continue;
		}
		if (rule.all.every(pattern => pattern.test(input[rule.region]))) best = rule;
	}
	return best;
}

export function titleResult(rules: readonly Rule[], title: string) {
	const result = matchRule(rules, { title, lines: '', flat: '', recent: '', recentActions: '', footer: '' })?.outcome;
	if (result?.type !== 'title') return { state: null, cleanTitle: title, clearsBlocked: false };
	return {
		state: result.state,
		cleanTitle: result.clean ? title.match(result.clean)?.[1] ?? '' : title,
		clearsBlocked: !!result.clearsBlocked
	};
}
