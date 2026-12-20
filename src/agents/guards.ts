import type { Rule } from './rules';

// Shared guards run for all tabs, including shells and explicit kind overrides.
const picker = /^[│┃]?\s*[›❯>]\s*(?:\d+\.|sign in|log in|accept|agree|yes|I agree|continue with)/im;
const consent = /\b(?:do you consent|accept (?:the )?terms|I agree to|consent to)\b/i;
export const guards: Rule[] = [
	{
		id: 'trust', priority: 100, region: 'flat',
		all: [
			/Quick safety check:|Do you trust (?:the contents of this (?:directory|project)|the files in this (?:folder|directory)|this (?:folder|directory|workspace))\?/i,
			/\bYes, (?:proceed|continue|I trust (?:this|the) (?:folder|directory|workspace|files))/i,
			/\bNo, (?:quit|exit|I don't trust)|enter (?:to )?confirm/i
		],
		outcome: { type: 'startup', kind: 'Confirmation', reason: 'folder trust' }
	},
	{
		id: 'login', priority: 90, region: 'flat', lines: picker,
		all: [/\b(?:sign in with|log in with|choose (?:a |your )?login method|select an account)\b/i],
		outcome: { type: 'startup', kind: 'Confirmation', reason: 'sign-in' }
	},
	{
		id: 'consent-picker', priority: 80, region: 'flat', lines: picker, all: [consent],
		outcome: { type: 'startup', kind: 'Confirmation', reason: 'consent' }
	},
	{
		id: 'consent-yn', priority: 80, region: 'flat', all: [consent, /\[y\/n\]/i],
		outcome: { type: 'startup', kind: 'Confirmation', reason: 'consent' }
	}
];
