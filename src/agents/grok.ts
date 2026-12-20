import * as path from 'path';
import { grokHookConfig, grokHookEvent, grokSessionExists } from './GrokAgent';
import { readiness, type Definition } from './definition';

const homeConfig = { env: 'GROK_HOME', directory: '.grok' };
function grokHome(home: string) {
	const configured = process.env[homeConfig.env];
	return configured && path.isAbsolute(configured) ? configured : path.join(home, homeConfig.directory);
}

const suffix = /(?:^| - )grok$/;
const spinner = /^[\u2800-\u28ff]\s+(.*)$/;
export const grok: Definition = {
	settle: { settleMs: 450, maxSettleMs: 1800 },
	reply: 'grok-stop-hook', stopLogging: true,
	hooks: {
		parse: grokHookEvent, reportsSubmission: true,
		managed: {
			file: home => path.join(grokHome(home), 'hooks', 'terminal-agent-tabs.json'),
			config: grokHookConfig, ownership: { owner: grokHookConfig._managedBy, conflict: 'Unmanaged Grok hook file' },
			relay: 'TAT_GROK_RELAY', log: 'TAT_GROK_LOG',
			extraEnv: (flags, key) => ({
				...(key ? { TAT_GROK_ID: key } : {}),
				TAT_GROK_STOP: flags.stop ? '1' : '0',
				TAT_GROK_NOTIFY: flags.notification ? '1' : '0'
			})
		}
	},
	kind: 'grok', label: 'Grok', priority: 20, executables: ['grok'], wrappers: ['grok-'], profileIds: ['grok'],
	exists: (home, cwd, id) => grokSessionExists(grokHome(home), cwd, id),
	resume: 'assign-id', args: { assign: '-s', resume: '-r' }, readiness,
	titles: [
		{ id: 'permission', priority: 40, region: 'title', all: [suffix, /^⚠️? Action required - /], outcome: { type: 'title', state: 'blocked' } },
		{ id: 'spinner', priority: 30, region: 'title', all: [suffix, spinner], outcome: { type: 'title', state: 'working', clean: spinner } },
		{ id: 'busy', priority: 20, region: 'title', all: [suffix, /^- /], outcome: { type: 'title', state: 'working' } },
		{ id: 'idle', priority: 10, region: 'title', all: [suffix], outcome: { type: 'title', state: 'idle', clearsBlocked: true } }
	],
	screens: [
		{
			id: 'question', priority: 40, region: 'footer',
			all: [/\b(?:esc|tab):scrollback\b/i, /\bshift\+x:dismiss\b/i],
			// Esc opens scrollback and a digit can select without submitting.
			outcome: { type: 'screen', state: 'blocked', message: 'Question asked', questionKeys: ['\r', '\x03', 'X', ...'0123456789'] }
		},
		{
			id: 'permission', numbered: true, priority: 30, region: 'flat', withoutHooks: true,
			all: [/\d+ \([●○]\) Yes, proceed/, /\d+ \([●○]\) No, reject/, /Tab:(?:next option|permission)/],
			outcome: { type: 'screen', state: 'blocked', message: 'Tool permission requested' }
		},
		{
			id: 'progress', priority: 20, region: 'lines', withoutHooks: true,
			all: [/^\S+ .*?\[stop\]$/m, /Ctrl\+c:cancel/],
			outcome: { type: 'screen', state: 'working' }
		},
		{
			id: 'composer', priority: 10, region: 'lines', withoutHooks: true,
			all: [/^│ ❯.*│$/m, /^Shift\+Tab:mode\s+│\s+Ctrl\+x:shortcuts/m],
			outcome: { type: 'screen', state: 'idle' }
		}
	]
};
