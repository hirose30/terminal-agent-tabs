import type { CliData, CliFlags, CliHandler } from 'obsidian';
import type { TerminalAgentTabsApi } from './PublicApi';

/**
 * Obsidian CLI commands for Terminal Agent Tabs (`obsidian terminal-agent-tabs:<action>`).
 *
 * The CLI is the shared entry point for agents outside Obsidian (herdr workers,
 * other apps) and agents inside TAT tabs. Each handler is a thin adapter over
 * the public API and always answers with one line of JSON, because the
 * Obsidian CLI exits 0 even when a handler fails: callers must read `ok`.
 */

export const CLI_COMMAND_PREFIX = 'terminal-agent-tabs';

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

export interface CliCommandSpec {
	action: string;
	description: string;
	flags: CliFlags | null;
	handler: (api: TerminalAgentTabsApi, params: CliData) => string | Promise<string>;
}

export function handleList(api: TerminalAgentTabsApi): string {
	return cliOk({ apiVersion: api.version, sessions: api.listSessions() });
}

export const CLI_COMMANDS: CliCommandSpec[] = [
	{
		action: 'list',
		description: 'List terminal agent tabs as JSON',
		flags: null,
		handler: (api) => handleList(api),
	},
];

/** Wraps a handler so an exception becomes a JSON error instead of CLI noise. */
export function wrapCliHandler(api: TerminalAgentTabsApi, spec: CliCommandSpec): CliHandler {
	return async (params: CliData) => {
		try {
			return await spec.handler(api, params);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return cliError('internal_error', message);
		}
	};
}

export type CliRegistrar =(command: string, description: string, flags: CliFlags | null, handler: CliHandler) => void;

/**
 * Registers every TAT CLI command. `registerCliHandler` exists only on
 * Obsidian 1.12.2+, so older apps get no commands and nothing else changes.
 * Returns the number of commands registered.
 */
export function registerCliCommands(
	register: CliRegistrar | undefined,
	api: TerminalAgentTabsApi,
): number {
	if (typeof register !== 'function') {
		return 0;
	}
	for (const spec of CLI_COMMANDS) {
		register(`${CLI_COMMAND_PREFIX}:${spec.action}`, spec.description, spec.flags, wrapCliHandler(api, spec));
	}
	return CLI_COMMANDS.length;
}
