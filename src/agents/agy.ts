import * as path from 'path';
import { agyHookConfig, handleAgyHook, parseAgyHook } from './AgyAgent';
import { readiness, type Definition } from './definition';
import { prefixTitles } from './prefixes';

const conversationTitle = /^(?:⚑\s+\d+ needs you\s+·\s+)?Antigravity CLI(?:\s+·\s+(.*))?$/;
const ready = /^>(?:\s.*)?\n─{3,}\n\? for shortcuts\b/m;
export const agy: Definition = {
	settle: { settleMs: 250, maxSettleMs: 1500 },
	readReply: session => session.conversation?.reply ?? null,
	reply: 'agy-transcript', capture: 'hook',
	hooks: {
		managed: {
			file: home => path.join(home, '.gemini', 'config', 'hooks.json'),
			config: agyHookConfig, ownership: { shared: agyHookConfig['terminal-agent-tabs'] },
			relay: 'TAT_AGY_RELAY', log: 'TAT_AGY_EVENTS'
		},
		parse: (payload, common) => parseAgyHook(payload, common.tatSessionId, common.loggedAtMs),
		apply: (session, event, home, update) => !!event.agy &&
			handleAgyHook(session, event.agy, event.loggedAtMs ?? Date.now(), home, update)
	},
	kind: 'agy', label: 'agy', priority: 10, executables: ['agy'], wrappers: ['agy-'], profileIds: ['agy'],
	resume: 'agy-conversation', args: { resume: '--conversation' }, readiness,
	titles: [
		...prefixTitles,
		{
			id: 'conversation', priority: 10, region: 'title', all: [conversationTitle],
			outcome: { type: 'title', state: null, clean: conversationTitle }
		}
	],
	screens: [
		{
			id: 'question', priority: 50, region: 'footer',
			all: [/\bnavigate\b/i, /\besc\s+skip\b/i],
			outcome: { type: 'screen', state: 'blocked', message: 'Question asked', questionKeys: ['\r', '\x1b', '\x03', ...'0123456789'] }
		},
		{
			id: 'approval', numbered: true, priority: 40, region: 'lines',
			all: [/^>\s*\d+\.\s+\S/m, /↑\/↓ Navigate/, /Run this command\?|Requesting permission for:/, /esc to cancel/i],
			outcome: { type: 'screen', state: 'blocked', message: 'Command approval requested.' }
		},
		{
			id: 'interrupted', priority: 30, region: 'lines',
			all: [ready, /Interrupted · What should Antigravity CLI do instead\?\n─+\n>\n/],
			outcome: { type: 'screen', state: 'idle', interrupt: true }
		},
		{
			id: 'working', priority: 20, region: 'lines', withoutHooks: true,
			all: [/^─{3,}\n>(?: .*)?\n─{3,}\nesc to cancel\b/im],
			outcome: { type: 'screen', state: 'working' }
		},
		{ id: 'ready', priority: 10, region: 'lines', all: [ready], outcome: { type: 'screen', state: 'idle' } }
	]
};
