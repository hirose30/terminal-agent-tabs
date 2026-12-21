import { CodexRuntime } from './CodexRuntime';
import { spinnerRule } from './prefixes';
import type { Rule } from './rules';
import { readiness, type Definition } from './definition';

const required = /^\[ *[.!] *\] Action Required(?: \| (.*))?$/;
const recap = /Your \d{4} Codex Recap/;
const approval = /Would you like to (?:run the following command|make the following edits|grant these permissions)\?|Do you want to approve network access to ".+?"\?|needs your approval\./i;
const selected = /^[›>]\s*\d+\.\s+\S/m;

function prompt(id: string, priority: number, lines: Rule['lines'], message: RegExp | string, ...all: RegExp[]): Rule {
	const numbered = lines === selected || (Array.isArray(lines) && lines.includes(selected));
	return { id, priority, lines, numbered, region: 'flat', all, outcome: { type: 'screen', state: 'blocked', message } };
}

// A completed prompt can remain above the active one. Keep the last
// footer and its prompt, including instructions wrapped across rows.
function promptRegion(screen: string): string {
	const footer = /\besc\s+to\s+(?:cancel|interrupt|go\s+back)\b/gi;
	let start = 0, end = 0;
	while (footer.test(screen)) {
		start = end;
		end = footer.lastIndex;
	}
	return screen.slice(start);
}

export const codex: Definition = {
	promptRegion,
	settle: { settleMs: 200, maxSettleMs: 1500 },
	runtime: CodexRuntime, readReply: session => session.runtime?.read(session) ?? null,
	reply: 'codex-transcript', capture: 'rollout',
	kind: 'codex', label: 'Codex', priority: 30, executables: ['codex', 'codex.exe'], wrappers: ['codex-'], profileIds: ['codex'],
	config: { directory: '.codex', env: 'CODEX_HOME', transcripts: 'sessions' }, notice: /codex/,
	resume: 'continue-latest', args: { resume: 'resume', latest: '--last' }, readiness,
	titles: [
		spinnerRule,
		{ id: 'required', priority: 20, region: 'title', all: [required], outcome: { type: 'title', state: 'blocked', clean: required } },
		{ id: 'plain', priority: 10, region: 'title', all: [/[\s\S]/], outcome: { type: 'title', state: 'idle', clearsBlocked: true } }
	],
	startup: [{
		id: 'resume-picker', requiresPicker: true, priority: 20, region: 'flat',
		all: [/\bresume (?:a |an )?(?:previous |existing )?(?:session|conversation|thread)\b/i,
			/\benter (?:to )?(?:resume|select|confirm)\b|\besc (?:to )?(?:start |new |cancel|quit)/i],
		outcome: { type: 'startup', kind: 'Confirmation', reason: 'Codex session picker' }
	}, {
		id: 'recap', priority: 10, region: 'flat',
		all: [recap, /[›>]\s*(?:Watch now|Don't ask again)/i, /Watch now\s+[›>]?\s*Don't ask again/i, /\besc dismiss\b/i],
		outcome: { type: 'startup', kind: 'Announcement', reason: recap }
	}],
	screens: [
		prompt('approval', 1200, selected, approval, approval, /\bPress enter to confirm or esc to cancel\b/i),
		prompt('question', 1190, /^Question \d+\/\d+(?: \(\d+ unanswered\))?$/im, /^Question \d+\/\d+.*$/im,
			/\benter to submit answer\b/i, /\besc to interrupt\b/i),
		prompt('field', 1180, /^Field \d+\/\d+$/im, /^Field \d+\/\d+$/im, /\benter to submit\b/i, /\besc to cancel\b/i),
		prompt('plan', 1170, [selected, /^Implement this plan\?$/im], 'Implement this plan?', /\bPress enter to confirm or esc to go back\b/i),
		{ id: 'menu', priority: 1000, region: 'flat', all: [/\benter to select\b|\besc to close\b/i], outcome: { type: 'skip' } }
	],
	screenDelayMs: 3000
};
