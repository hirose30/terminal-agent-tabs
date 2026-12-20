import * as fs from 'fs';
import * as path from 'path';
import { hookArgs, parseClaude, preToolUseActivityEvent } from './ClaudeHooks';
import { prefixTitles } from './prefixes';
import { actions } from './none';
import { readiness, type Definition } from './definition';

export const claude: Definition = {
	settle: { settleMs: 1800, maxSettleMs: 4200 },
	hooks: { args: hookArgs, parse: parseClaude, preTool: preToolUseActivityEvent },
	reply: 'claude-stop-hook', stopLogging: true, genericWithoutStop: true,
	kind: 'claude', label: 'Claude', priority: 40, executables: ['claude'], wrappers: ['claude-'], profileIds: ['claude'],
	config: { directory: '.claude', env: 'CLAUDE_CONFIG_DIR', transcripts: 'projects' }, notice: /claude/,
	exists: (_home, cwd, id, root) => !!root && fs.existsSync(transcript(root, cwd, id)),
	resume: 'assign-id', args: { assign: '--session-id', resume: '--resume' }, readiness, titles: prefixTitles, screens: actions, screenDelayMs: 3000
};

export function transcript(root: string, cwd: string, id: string): string {
	return path.join(root, cwd.replace(/[/.]/g, '-'), id + '.jsonl');
}
