import * as fs from 'fs';
import * as path from 'path';
import { hookArgs, parseClaude, preToolUseActivityEvent } from './ClaudeHooks';
import { prefixTitles } from './prefixes';
import { actions } from './none';
import { readiness, type Definition } from './definition';

const approval = /^Do you want to [^\n]+\?(?=\n❯\s*1\. Yes$)/im;

export const claude: Definition = {
	visiblePrompt: /^\s*❯\s*\d+\.\s+\S[\s\S]*\besc to cancel\b/im,
	idleComposer: /(?:^|\n)─{3,}\n❯\n─{3,}(?:\n[^\n]*){0,2}$/,
	settle: {
		settleMs: 250, maxSettleMs: 1500,
		// Ignore the status rows only below a complete, empty Claude composer.
		footer: /(\n─{3,}\n *❯ *\n─{3,})(?:\n[^\n]*)?\n *⏵⏵ [^\n]*\s*$/
	},
	hooks: { args: hookArgs, parse: parseClaude, preTool: preToolUseActivityEvent },
	reply: 'claude-stop-hook', stopLogging: true, genericWithoutStop: true,
	kind: 'claude', label: 'Claude', priority: 40, executables: ['claude'], wrappers: ['claude-'], profileIds: ['claude'],
	config: { directory: '.claude', env: 'CLAUDE_CONFIG_DIR', transcripts: 'projects' }, notice: /claude/,
	exists: (_home, cwd, id, root) => !!root && fs.existsSync(transcript(root, cwd, id)),
	resume: 'assign-id', args: { assign: '--session-id', resume: '--resume' }, readiness, titles: prefixTitles,
	screenDelayMs: 3000,
	screens: [
		{
			id: 'approval', priority: 600, region: 'footer', lines: approval, numbered: true,
			all: [/^(?!.*enter to select).*\besc to cancel$/i],
			outcome: { type: 'screen', state: 'blocked', permission: true, message: approval }
		},
		...actions
	]
};

export function transcript(root: string, cwd: string, id: string): string {
	return path.join(root, cwd.replace(/[/.]/g, '-'), id + '.jsonl');
}
