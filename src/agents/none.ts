import { prefixTitles } from './prefixes';
import type { Definition } from './definition';
import type { Rule } from './rules';

function recent(patterns: RegExp[], notification: 'action_needed' | 'task_complete', priority: number): Rule[] {
	return patterns.map((pattern, index) => ({
		id: notification + index, priority: priority - index,
		region: notification === 'action_needed' ? 'recentActions' : 'recent', all: [pattern],
		outcome: { type: 'notify', notification }
	}));
}

export const actions = recent([
	/needs? your permission/i, /allow\s+.*\?/i, /do you want to/i,
	/waiting for your input/i, /waiting for input/i, /\[y\/n\]/i,
	/\(yes\/no\)/i, /press enter to continue/i, /approve|reject|deny/i
], 'action_needed', 500);

export const none: Definition = {
	kind: 'none', label: 'None', priority: 0, executables: [], wrappers: [], profileIds: [],
	launchNotice: name => `Could not detect the agent for ${name}. If this command runs Claude Code or Codex, choose that agent kind in the profile settings.`,
	warning: 'Resume only passes the resume args, so it cannot return to a specific conversation. If this command runs Claude Code or Codex, choose that agent kind.',
	resume: 'none', titles: prefixTitles, screenDelayMs: 3000,
	screens: [...actions, ...recent([/task completed?/i, /all done/i, /session completed?/i], 'task_complete', 300)]
};
