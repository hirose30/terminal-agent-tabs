import type { Rule } from './rules';

const spinner = /^[\u2800-\u28FF\u25D0-\u25D3]\s+(.*)$/;
const star = /^\u2733\uFE0F?\s+(.*)$/;
export const spinnerRule: Rule = {
	id: 'spinner', priority: 30, region: 'title', all: [spinner],
	outcome: { type: 'title', state: 'working', clean: spinner }
};
export const prefixTitles: Rule[] = [
	spinnerRule,
	{ id: 'star', priority: 20, region: 'title', all: [star], outcome: { type: 'title', state: 'idle', clean: star } }
];
