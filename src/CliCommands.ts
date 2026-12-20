import type { TurnSettlement } from './TurnSettlement';
import { supportsReadiness } from './AgentReadiness';
import { isStopMode, type ReplyMode } from './LastReply';
import type { CliData, CliFlags, CliHandler } from 'obsidian';
import {
	MAX_OPENED_BY_LENGTH,
	MAX_READ_LINES,
	type PublicSessionInfo,
	type TerminalAgentTabsApi,
} from './PublicApi';

/**
 * Obsidian CLI commands for Terminal Agent Tabs (`obsidian-cli terminal-agent-tabs:<action>`).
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
export const STOP_GRACE_MS = 5000;
export const NEW_READY_TIMEOUT_MS = 30_000;
export const SUBMIT_CONFIRM_MS = 5000;
export const SUBMIT_POLL_MS = 200;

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
	settlement: (id: string) => TurnSettlement | undefined;
	agentSignalChangedAt: (id: string) => number | undefined;
	actionNeededCount?: (id: string) => number;
	capabilities?: (id: string) => import('./agents/hooks').Capabilities | undefined;
	replySource: (id: string) => ReplyMode;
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
	// Text is literal payload. Other value flags treat a bare flag ('true') as missing.
	const value = name === 'text' ? raw : raw === undefined || raw === 'true' ? undefined : raw.trim();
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

function supports(ctx: CliContext, session: PublicSessionInfo, feature: 'readiness' | 'submission' = 'readiness') {
	return ctx.capabilities?.(session.sessionId)?.[feature] ?? supportsReadiness(session.agentKind);
}

export function isWaitSettled(
	target: PublicSessionInfo,
	sinceMs: number | undefined,
	mode: ReplyMode,
	agentChangedMs: number | undefined,
	now: number,
	screen?: TurnSettlement,
): boolean {
	if (target.agentActivity === 'working') return false;
	if (sinceMs === undefined) return true;
	const stop = target.lastTurnEndedAt ? Date.parse(target.lastTurnEndedAt) : -Infinity;
	const end = Math.max(stop, agentChangedMs ?? -Infinity);
	if (end <= sinceMs) return false;
	if (target.agentActivity === 'blocked') return true;
	// Interrupted turns and some slash commands go idle without a Stop.
	if (isStopMode(mode) && stop <= sinceMs && now - end < STOP_GRACE_MS) return false;
	return screen?.settled(end, now) ?? true;
}

function hasActivityAfter(target: PublicSessionInfo, sinceMs: number): boolean {
	const after = (iso: string | null): boolean => iso !== null && Date.parse(iso) > sinceMs;
	return after(target.agentActivityChangedAt) || after(target.lastTurnEndedAt);
}

async function waitForReady(ctx: CliContext, id: string, timeout: number) {
	const start = ctx.now();
	for (;;) {
		const session = findSession(ctx.api, id);
		if (!session) return null;
		const waitedMs = ctx.now() - start;
		const ready = !session.startupScreen && session.agentReadyAt !== null && session.agentActivity !== 'working';
		if (ready || (!session.startupScreen && !supports(ctx, session)) || waitedMs >= timeout) return { session, ready, waitedMs };
		await ctx.sleep(Math.min(WAIT_POLL_MS, timeout - waitedMs));
	}
}

async function confirmSubmission(ctx: CliContext, id: string, sentMs: number): Promise<boolean> {
	const deadline = sentMs + SUBMIT_CONFIRM_MS;
	for (;;) {
		const session = findSession(ctx.api, id);
		if (!session) return false;
		if (hasActivityAfter(session, sentMs)) return true;
		const remaining = deadline - ctx.now();
		if (remaining <= 0) return false;
		await ctx.sleep(Math.min(SUBMIT_POLL_MS, remaining));
	}
}

// --- handlers ---------------------------------------------------------------

export function handleList(api: TerminalAgentTabsApi): string {
	return cliOk({ apiVersion: api.version, sessions: api.listSessions() });
}

export async function handleNew(ctx: CliContext, params: CliData): Promise<string> {
	const caller = callerFlag(params);
	const ready = boolFlag(params, 'ready');
	const timeout = ready ? intFlag(params, 'timeout', 0, WAIT_MAX_TIMEOUT_MS) : undefined;
	if (ready && params.timeout !== undefined && timeout === undefined) {
		throw new CliInputError('missing_flag', 'timeout=<value> is required');
	}
	const session = await ctx.api.createSession({
		cliId: stringFlag(params, 'profile'),
		cwd: stringFlag(params, 'cwd'),
		background: !boolFlag(params, 'foreground'),
		openedBy: caller,
	});
	if (!ready) return cliOk({ session });
	const result = await waitForReady(ctx, session.sessionId, timeout ?? NEW_READY_TIMEOUT_MS);
	if (!result) return cliError('not_found', 'the new tab exited before it was ready');
	return cliOk({ session: result.session, ready: result.ready, reason: result.session.startupScreen });
}

const KEY_INPUT = new Map<string, string>([
	['enter', '\r'], ['esc', '\x1b'], ['tab', '\t'], ['shift-tab', '\x1b[Z'],
	['backspace', '\x7f'], ['space', ' '], ['up', '\x1b[A'], ['down', '\x1b[B'],
	['left', '\x1b[D'], ['right', '\x1b[C'], ['ctrl-c', '\x03'],
]);
for (const digit of '0123456789') KEY_INPUT.set(digit, digit);

function parseKeys(raw: string) {
	const names = raw.split(',');
	if (names.length > 32) throw new CliInputError('bad_flag', 'send accepts at most 32 keys');
	return names.map((part) => {
		const lower = part.trim().toLowerCase();
		const name = lower === 'escape' ? 'esc' : lower;
		const input = KEY_INPUT.get(name);
		if (!input) {
			throw new CliInputError('bad_flag', 'unknown key, use one of ' + [...KEY_INPUT.keys(), 'escape'].join(', '));
		}
		return { name, input };
	});
}

async function sendKeys(ctx: CliContext, id: string, keys: ReturnType<typeof parseKeys>): Promise<string> {
	const sentAt = new Date(ctx.now()).toISOString();
	for (const [index, key] of keys.entries()) {
		if (index > 0) await ctx.sleep(80);
		if (!ctx.api.sendInput(id, key.input)) {
			return cliError('not_accepting_input', 'the tab is not accepting input (exited?)');
		}
	}
	return cliOk({ sessionId: id, sentAt, submitted: null, keys: keys.map((key) => key.name) });
}

function sendPayload(params: CliData) {
	if (params.text !== undefined && params.key !== undefined) {
		throw new CliInputError('bad_flag', 'use text or key, not both');
	}
	if (params.key !== undefined) return { keys: parseKeys(params.key) };
	const text = stringFlag(params, 'text');
	if (!text) throw new CliInputError('missing_flag', 'text or key is required');
	return { text: unescapeText(text) };
}

export async function handleSend(ctx: CliContext, params: CliData): Promise<string> {
	const caller = callerFlag(params);
	const id = stringFlag(params, 'id', true);
	const { keys, text } = sendPayload(params);
	const target = findSession(ctx.api, id);
	const force = boolFlag(params, 'force');
	const refusal = checkControl(caller, target, { force, refuseWhileWorking: true });
	if (refusal) return cliError(refusal.code, refusal.message);
	if (target?.startupScreen) {
		if (keys) return sendKeys(ctx, id, keys);
		return cliError('confirmation_pending', target.startupScreen);
	}
	if (!force && target && supports(ctx, target) && target.agentReadyAt === null) {
		return cliError('not_ready', 'the agent is still starting; wait until=ready first');
	}
	if (keys) return sendKeys(ctx, id, keys);
	const noenter = boolFlag(params, 'noenter');
	const sent = noenter
		? ctx.api.sendInput(id, text)
		: await ctx.api.sendMessage(id, text);
	const sentMs = ctx.now();
	const sentAt = new Date(sentMs).toISOString();
	if (!sent) {
		const screen = findSession(ctx.api, id)?.startupScreen;
		if (screen) return cliError('confirmation_pending', screen);
		return cliError('not_accepting_input', 'the tab is not accepting input (exited?)');
	}
	const submitted = noenter || !target || !supports(ctx, target, 'submission') ? null : await confirmSubmission(ctx, id, sentMs);
	if (submitted === false) {
		return cliError('not_submitted', 'the text may still be in the input box; read the screen and, if needed, press Enter with send key=enter instead of sending the text again');
	}
	return cliOk({ sessionId: id, sentAt, submitted });
}

export function handleRead(ctx: CliContext, params: CliData): string {
	const id = stringFlag(params, 'id', true);
	const lines = intFlag(params, 'lines', 1, MAX_READ_LINES);
	const text = ctx.api.readScreen(id, lines === undefined ? undefined : { lines });
	if (text === null) return cliError('not_found', 'no open tab with that id (see terminal-agent-tabs:list)');
	const session = findSession(ctx.api, id);
	return cliOk({ sessionId: id, agentActivity: session?.agentActivity ?? null, text, actionNeededCount: ctx.actionNeededCount?.(id) });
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
		const mode = ctx.replySource(id);
		if (mode === 'unsupported') return cliError('reply_unavailable', 'this tab does not report replies. Try read');
		if (mode === 'stop-disabled') return cliError('reply_unavailable', 'Stop logging is disabled for this tab; try read');
		const reply = await ctx.api.getLastReply(id);
		const target = findSession(ctx.api, id);
		if (!target) return cliError('not_found', 'no open tab with that id');
		if (reply && (sinceMs === undefined || Date.parse(reply.endedAt) > sinceMs)) {
			return cliOk({ sessionId: id, ...reply, agentActivity: target.agentActivity });
		}
		// Idle can precede delivery of a Stop hook or a transcript write.
		const remaining = deadline - ctx.now();
		if (sinceMs !== undefined && target.agentActivity === 'idle') {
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
	const until = params.until === undefined ? 'settled' : stringFlag(params, 'until', true);
	if (until !== 'settled' && until !== 'ready') throw new CliInputError('bad_flag', 'until must be settled or ready');
	const sinceMs = sinceFlag(params);
	const timeout = intFlag(params, 'timeout', 0, WAIT_MAX_TIMEOUT_MS) ?? WAIT_DEFAULT_TIMEOUT_MS;
	if (until === 'ready') {
		const result = await waitForReady(ctx, id, timeout);
		if (!result) return cliError('not_found', 'no open tab with that id (it may have exited)');
		const { session, ready, waitedMs } = result;
		if (!session.startupScreen && !supports(ctx, session)) return cliError('ready_unknown', 'this tab does not report agent readiness');
		return cliOk({ sessionId: id, settled: ready, reason: session.startupScreen, agentActivity: session.agentActivity, waitedMs });
	}
	const startedAt = ctx.now();
	for (;;) {
		const target = findSession(ctx.api, id);
		if (!target) return cliError('not_found', 'no open tab with that id (it may have exited)');
		if (target.agentActivity === 'unknown') {
			return cliError('activity_unknown', 'this tab does not report agent activity (plain shell, or an agent TAT cannot track yet)');
		}
		const waitedMs = ctx.now() - startedAt;
		if (isWaitSettled(target, sinceMs, ctx.replySource(id), ctx.agentSignalChangedAt(id), ctx.now(), ctx.settlement(id))) {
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

// Validate required flags in TAT so Obsidian cannot replace JSON errors with usage text.
const CALLER_FLAG = {
	value: '<name>',
	description: 'Caller (required): your TAT_SESSION_ID inside a tab, otherwise a name such as grok',
};
const ID_FLAG = { value: '<sessionId>', description: 'Target tab (required), using the sessionId from list' };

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
			ready: { description: 'Wait for agent readiness after opening' },
			timeout: { value: '<ms>', description: 'Readiness timeout in ms (default 30000, max 85000)' },
			foreground: { description: 'Switch to the new tab instead of opening it behind the active one' },
		},
		handler: handleNew,
	},
	{
		action: 'send',
		description: 'Send input to a tab you opened (exactly one of text or key is required)',
		flags: {
			caller: CALLER_FLAG,
			id: ID_FLAG,
			text: { value: '<text>', description: 'Type text including whitespace, then press Enter (\\n for newline, \\t for tab)' },
			key: { value: '<names>', description: 'Send up to 32 comma-separated keys without extra Enter (e.g. down,enter)' },
			noenter: { description: 'Type the text without pressing Enter' },
			force: { description: 'Allow a tab you did not open, or one that is starting or working' },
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
		description: 'Wait until a tab\'s agent settles or is ready (max 85 s per call)',
		flags: {
			id: ID_FLAG,
			until: { value: '<settled|ready>', description: 'Wait for a turn to settle (default) or for startup' },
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
		action: 'profiles',
		description: 'List available profiles for new tabs',
		flags: null,
		handler: (ctx) => cliOk({ profiles: ctx.api.listProfiles() }),
	},
	{
		action: 'reply',
		description: 'Return the last completed agent reply',
		flags: {
			id: ID_FLAG,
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
