import type { ReplyMode } from './LastReply';
import type { CliData, CliFlags, CliHandler } from 'obsidian';
import {
	MAX_OPENED_BY_LENGTH,
	MAX_READ_LINES,
	type PublicSessionInfo,
	type TerminalAgentTabsApi,
} from './PublicApi';

/**
 * Obsidian CLI commands for Terminal Agent Tabs (`obsidian terminal-agent-tabs:<action>`).
 *
 * The CLI is the shared entry point for agents outside Obsidian (herdr workers,
 * other apps) and agents inside TAT tabs. Each handler is a thin adapter over
 * the public API and always answers with one line of JSON, because the
 * Obsidian CLI exits 0 even when a handler fails: callers must read `ok`.
 *
 * Callers name themselves with `caller=` (inside a tab: its TAT_SESSION_ID).
 * send and close only touch tabs the same caller opened, never the caller's
 * own tab, unless `force` is given (own tab: never). The name is self-declared:
 * this prevents mistakes between cooperating agents, not impersonation.
 */

export const CLI_COMMAND_PREFIX = 'terminal-agent-tabs';

/** Default and maximum time `wait` blocks inside one CLI call. */
export const WAIT_DEFAULT_TIMEOUT_MS = 60_000;
export const WAIT_MAX_TIMEOUT_MS = 85_000;
export const WAIT_POLL_MS = 250;

export interface CliError {
	code: string;
	message: string;
}

export type CliResponse =
	| ({ ok: true } & Record<string, unknown>)
	| { ok: false; error: CliError };

export function cliOk(payload: Record<string, unknown>): string {
	return JSON.stringify({ ok: true, ...payload });
}

export function cliError(code: string, message: string): string {
	const response: CliResponse = { ok: false, error: { code, message } };
	return JSON.stringify(response);
}

/** A flag problem the handler reports as `{ ok: false }` instead of throwing upward. */
export class CliInputError extends Error {
	constructor(readonly code: string, message: string) {
		super(message);
	}
}

export interface CliContext {
	api: TerminalAgentTabsApi;
	replyMode: (id: string) => ReplyMode;
	now: () => number;
	sleep: (ms: number) => Promise<void>;
}

export interface CliCommandSpec {
	action: string;
	description: string;
	flags: CliFlags | null;
	handler: (ctx: CliContext, params: CliData) => string | Promise<string>;
}

// --- flag helpers ---------------------------------------------------------

export function stringFlag(params: CliData, name: string, required: true): string;
export function stringFlag(params: CliData, name: string, required?: false): string | undefined;
export function stringFlag(params: CliData, name: string, required = false): string | undefined {
	const raw = params[name];
	// A bare flag arrives as the string 'true'; for value flags that means "no value given".
	const value = raw === undefined || raw === 'true' ? undefined : raw.trim();
	if (value === undefined || value === '') {
		if (required) throw new CliInputError('missing_flag', `${name}=<value> is required`);
		return undefined;
	}
	return value;
}

export function boolFlag(params: CliData, name: string): boolean {
	const raw = params[name];
	return raw === 'true' || raw === '1' || raw === 'yes';
}

export function intFlag(params: CliData, name: string, min: number, max: number): number | undefined {
	const raw = stringFlag(params, name);
	if (raw === undefined) return undefined;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new CliInputError('bad_flag', `${name} must be an integer from ${min} to ${max}`);
	}
	return value;
}

export function callerFlag(params: CliData): string {
	const caller = stringFlag(params, 'caller', true);
	if (caller.length > MAX_OPENED_BY_LENGTH) {
		throw new CliInputError('bad_flag', `caller must be at most ${MAX_OPENED_BY_LENGTH} characters`);
	}
	return caller;
}

/** Same escapes the built-in commands accept in content values. */
export function unescapeText(text: string): string {
	return text.replace(/\\(n|t|\\)/g, (_, ch: string) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : '\\'));
}

// --- rules ------------------------------------------------------------------

export function findSession(api: TerminalAgentTabsApi, sessionId: string): PublicSessionInfo | undefined {
	return api.listSessions().find((s) => s.sessionId === sessionId);
}

/**
 * Whether `caller` may send to or close `target`. Returns the refusal, or null when allowed.
 */
export function checkControl(
	caller: string,
	target: PublicSessionInfo | undefined,
	options: { force: boolean; refuseWhileWorking: boolean },
): CliError | null {
	if (!target) {
		return { code: 'not_found', message: 'no open tab with that id (see terminal-agent-tabs:list)' };
	}
	if (target.sessionId === caller) {
		return { code: 'self_target', message: 'a tab cannot send to or close itself' };
	}
	if (!options.force && target.openedBy !== caller) {
		const owner = target.openedBy === null ? 'the user' : `"${target.openedBy}"`;
		return {
			code: 'not_opened_by_caller',
			message: `this tab was opened by ${owner}, not by "${caller}"; pass force to act anyway`,
		};
	}
	if (options.refuseWhileWorking && !options.force && target.agentActivity === 'working') {
		return { code: 'busy', message: 'the agent in this tab is working; wait for it first, or pass force' };
	}
	return null;
}

/**
 * Whether a wait is over: the agent is not working and, with `sinceMs`, either changed
 * state or finished a turn after it. The turn end matters for quick replies, where the
 * agent goes from idle back to idle without 'working' ever being observed.
 */
export function isWaitSettled(target: PublicSessionInfo, sinceMs: number | undefined): boolean {
	if (target.agentActivity === 'working') return false;
	if (sinceMs === undefined) return true;
	const after = (iso: string | null): boolean => iso !== null && Date.parse(iso) > sinceMs;
	return after(target.agentActivityChangedAt) || after(target.lastTurnEndedAt);
}

// --- handlers ---------------------------------------------------------------

export function handleList(api: TerminalAgentTabsApi): string {
	return cliOk({ apiVersion: api.version, sessions: api.listSessions() });
}

export async function handleNew(ctx: CliContext, params: CliData): Promise<string> {
	const caller = callerFlag(params);
	const session = await ctx.api.createSession({
		cliId: stringFlag(params, 'profile'),
		cwd: stringFlag(params, 'cwd'),
		background: !boolFlag(params, 'foreground'),
		openedBy: caller,
	});
	return cliOk({ session });
}

export async function handleSend(ctx: CliContext, params: CliData): Promise<string> {
	const caller = callerFlag(params);
	const id = stringFlag(params, 'id', true);
	const text = unescapeText(stringFlag(params, 'text', true));
	const refusal = checkControl(caller, findSession(ctx.api, id), {
		force: boolFlag(params, 'force'),
		refuseWhileWorking: true,
	});
	if (refusal) return cliError(refusal.code, refusal.message);
	const sent = boolFlag(params, 'noenter')
		? ctx.api.sendInput(id, text)
		: await ctx.api.sendMessage(id, text);
	const sentAt = new Date(ctx.now()).toISOString();
	if (!sent) return cliError('not_accepting_input', 'the tab is not accepting input (exited?)');
	return cliOk({ sessionId: id, sentAt });
}

export function handleRead(ctx: CliContext, params: CliData): string {
	const id = stringFlag(params, 'id', true);
	const lines = intFlag(params, 'lines', 1, MAX_READ_LINES);
	const text = ctx.api.readScreen(id, lines === undefined ? undefined : { lines });
	if (text === null) return cliError('not_found', 'no open tab with that id (see terminal-agent-tabs:list)');
	const session = findSession(ctx.api, id);
	return cliOk({ sessionId: id, agentActivity: session?.agentActivity ?? null, text });
}

function sinceFlag(params: CliData): number | undefined {
	const since = stringFlag(params, 'since');
	const sinceMs = since === undefined ? undefined : Date.parse(since);
	if (sinceMs !== undefined && Number.isNaN(sinceMs)) {
		throw new CliInputError('bad_flag', 'since must be an ISO 8601 time (use sentAt from send)');
	}
	return sinceMs;
}

export async function handleReply(ctx: CliContext, params: CliData): Promise<string> {
	const id = stringFlag(params, 'id', true);
	const sinceMs = sinceFlag(params);
	const deadline = ctx.now() + 2000;
	for (;;) {
		if (!findSession(ctx.api, id)) return cliError('not_found', 'no open tab with that id');
		const mode = ctx.replyMode(id);
		if (mode === 'unsupported') return cliError('reply_unavailable', 'only Claude Code and Codex report replies; try read');
		if (mode === 'stop-disabled') return cliError('reply_unavailable', 'Claude Code Stop logging is disabled for this tab; try read');
		const reply = await ctx.api.getLastReply(id);
		const target = findSession(ctx.api, id);
		if (!target) return cliError('not_found', 'no open tab with that id');
		if (reply && (sinceMs === undefined || Date.parse(reply.endedAt) > sinceMs)) {
			return cliOk({ sessionId: id, ...reply, agentActivity: target.agentActivity });
		}
		// Codex can report idle just before its first completion reaches disk.
		const remaining = deadline - ctx.now();
		if (sinceMs !== undefined && mode === 'codex-transcript' && target.agentActivity === 'idle') {
			if (remaining > 0) {
				await ctx.sleep(Math.min(remaining, WAIT_POLL_MS));
				continue;
			}
		} else if (!reply) {
			return cliError('no_reply', 'no completed reply is available yet');
		}
		return cliError('no_new_reply', 'no reply finished after since');
	}
}

export async function handleWait(ctx: CliContext, params: CliData): Promise<string> {
	const id = stringFlag(params, 'id', true);
	const sinceMs = sinceFlag(params);
	const timeout = intFlag(params, 'timeout', 0, WAIT_MAX_TIMEOUT_MS) ?? WAIT_DEFAULT_TIMEOUT_MS;
	const startedAt = ctx.now();
	for (;;) {
		const target = findSession(ctx.api, id);
		if (!target) return cliError('not_found', 'no open tab with that id (it may have exited)');
		if (target.agentActivity === 'unknown') {
			return cliError('activity_unknown', 'this tab does not report agent activity (plain shell, or an agent TAT cannot track yet)');
		}
		const waitedMs = ctx.now() - startedAt;
		if (isWaitSettled(target, sinceMs)) {
			return cliOk({ sessionId: id, settled: true, agentActivity: target.agentActivity, waitedMs });
		}
		if (waitedMs >= timeout) {
			return cliOk({ sessionId: id, settled: false, agentActivity: target.agentActivity, waitedMs });
		}
		await ctx.sleep(WAIT_POLL_MS);
	}
}

export function handleClose(ctx: CliContext, params: CliData): string {
	const caller = callerFlag(params);
	const id = stringFlag(params, 'id', true);
	const refusal = checkControl(caller, findSession(ctx.api, id), {
		force: boolFlag(params, 'force'),
		refuseWhileWorking: false,
	});
	if (refusal) return cliError(refusal.code, refusal.message);
	if (!ctx.api.closeSession(id)) return cliError('not_found', 'no open tab with that id');
	return cliOk({ sessionId: id, closed: true });
}

const CALLER_FLAG = {
	value: '<name>',
	description: 'Who is calling: your TAT_SESSION_ID inside a tab, otherwise a name such as grok',
	required: true,
};
const ID_FLAG = { value: '<sessionId>', description: 'Target tab (sessionId from list)', required: true };

export const CLI_COMMANDS: CliCommandSpec[] = [
	{
		action: 'list',
		description: 'List terminal agent tabs as JSON',
		flags: null,
		handler: (ctx) => handleList(ctx.api),
	},
	{
		action: 'new',
		description: 'Open a tab (in the background unless foreground) and return it as JSON',
		flags: {
			caller: CALLER_FLAG,
			profile: { value: '<profileId>', description: 'CLI profile id (default: the default profile)' },
			cwd: { value: '<absolute path>', description: 'Directory to start in (default: vault root)' },
			foreground: { description: 'Switch to the new tab instead of opening it behind the active one' },
		},
		handler: handleNew,
	},
	{
		action: 'send',
		description: 'Type text into a tab you opened, then press Enter',
		flags: {
			caller: CALLER_FLAG,
			id: ID_FLAG,
			text: { value: '<text>', description: 'Text to type (\\n for newline, \\t for tab)', required: true },
			noenter: { description: 'Type the text without pressing Enter' },
			force: { description: 'Allow a tab you did not open, or one that is working' },
		},
		handler: handleSend,
	},
	{
		action: 'read',
		description: 'Return the text on a tab\'s screen',
		flags: {
			id: ID_FLAG,
			lines: { value: '<n>', description: 'Last n lines including scrollback (default: visible screen)' },
		},
		handler: handleRead,
	},
	{
		action: 'wait',
		description: 'Wait until a tab\'s agent is not working (max 85 s per call)',
		flags: {
			id: ID_FLAG,
			since: { value: '<ISO time>', description: 'Only settle on a state change after this time (sentAt from send)' },
			timeout: { value: '<ms>', description: 'Give up after this many ms (default 60000, max 85000)' },
		},
		handler: handleWait,
	},
	{
		action: 'close',
		description: 'Close a tab you opened',
		flags: {
			caller: CALLER_FLAG,
			id: ID_FLAG,
			force: { description: 'Allow a tab you did not open' },
		},
		handler: handleClose,
	},
	{
		action: 'reply',
		description: 'Return the last completed agent reply',
		flags: {
			// Let TAT return JSON for missing flags before Obsidian can reject them.
			id: { value: ID_FLAG.value, description: ID_FLAG.description },
			since: { value: '<ISO time>', description: 'Only return a reply after this time (sentAt from send)' },
		},
		handler: handleReply,
	},
];

/** Wraps a handler so a thrown error becomes a JSON error instead of CLI noise. */
export function wrapCliHandler(ctx: CliContext, spec: CliCommandSpec): CliHandler {
	return async (params: CliData) => {
		try {
			return await spec.handler(ctx, params);
		} catch (error) {
			if (error instanceof CliInputError) return cliError(error.code, error.message);
			const message = error instanceof Error ? error.message : String(error);
			return cliError('failed', message);
		}
	};
}

export type CliRegistrar = (command: string, description: string, flags: CliFlags | null, handler: CliHandler) => void;

/**
 * Registers every TAT CLI command. `registerCliHandler` exists only on
 * Obsidian 1.12.2+, so older apps get no commands and nothing else changes.
 * Returns the number of commands registered.
 */
export function registerCliCommands(register: CliRegistrar | undefined, ctx: CliContext): number {
	if (typeof register !== 'function') {
		return 0;
	}
	for (const spec of CLI_COMMANDS) {
		register(`${CLI_COMMAND_PREFIX}:${spec.action}`, spec.description, spec.flags, wrapCliHandler(ctx, spec));
	}
	return CLI_COMMANDS.length;
}
