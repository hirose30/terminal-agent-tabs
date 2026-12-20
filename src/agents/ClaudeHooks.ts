import type { HookEventTypeFlags } from './definition';
import type { NotificationType } from '../types';
import type { AgentActivityEvent } from '../AgentActivity';
import type { HookEvent } from '../HookEventMonitor';

export function hookArgs(flags: HookEventTypeFlags, relay: string, log: string, id: string): string[] {
	const payload = buildHookSettingsPayload(flags, type =>
		`python3 "${relay}" ${type} "${log}" --tat-session "${id}"`);
	return payload ? ['--settings', JSON.stringify(payload)] : [];
}

/**
 * Assemble the Claude Code `--settings` hooks payload from the enabled event-type
 * flags, omitting any type the user has turned off. Returns null when every type
 * is disabled (nothing to inject).
 *
 * Exception: with notifications enabled, a PreToolUse entry scoped to the
 * AskUserQuestion tool is always injected even while full PreToolUse logging
 * is off. The question picker fires no Notification hook, so that PreToolUse
 * line is the only signal that drives the blocked dot — and the tool-name
 * matcher keeps every other (high-frequency) tool out of the log.
 */
export function buildHookSettingsPayload(
	flags: HookEventTypeFlags,
	commandFor: (hookType: string) => string
): { hooks: Record<string, unknown> } | null {
	const hooks: Record<string, unknown> = {};

	if (flags.notification) {
		hooks.Notification = [{
			matcher: '',
			hooks: [{ type: 'command', command: commandFor('notification'), timeout: 10 }]
		}];
	}
	if (flags.stop) {
		hooks.Stop = [{
			matcher: '',
			hooks: [{ type: 'command', command: commandFor('stop'), timeout: 10 }]
		}];
	}
	if (flags.preToolUse) {
		hooks.PreToolUse = [{
			matcher: '',
			hooks: [{ type: 'command', command: commandFor('pre-tool-use'), timeout: 5 }]
		}];
	} else if (flags.notification) {
		// The '' matcher above already covers AskUserQuestion, so this
		// tool-scoped entry only exists when full PreToolUse logging is off.
		hooks.PreToolUse = [{
			matcher: 'AskUserQuestion',
			hooks: [{ type: 'command', command: commandFor('pre-tool-use'), timeout: 5 }]
		}];
	}

	if (Object.keys(hooks).length === 0) return null;
	return { hooks };
}

/**
 * Classify a hook event using substring matching (cmux-style).
 */
export function classifyHookEvent(eventType: string, message: string): {
	notificationType: NotificationType;
	notificationTitle: string;
	soundKind: 'action' | 'complete' | 'event';
} {
	const lower = `${eventType} ${message}`.toLowerCase();

	if (eventType.toLowerCase() === 'notification') {
		return { notificationType: 'needs_input', notificationTitle: 'Needs Input', soundKind: 'action' };
	}

	if (eventType.toLowerCase() === 'stop') {
		return { notificationType: 'task_complete', notificationTitle: 'Turn Complete', soundKind: 'complete' };
	}

	if (lower.includes('permission') || lower.includes('approve') || lower.includes('approval')) {
		return { notificationType: 'action_needed', notificationTitle: 'Permission', soundKind: 'action' };
	}

	if (lower.includes('error') || lower.includes('failed') || lower.includes('exception')) {
		return { notificationType: 'action_needed', notificationTitle: 'Error', soundKind: 'action' };
	}

	if (lower.includes('complet') || lower.includes('finish') || lower.includes('done') || lower.includes('success')) {
		return { notificationType: 'task_complete', notificationTitle: 'Complete', soundKind: 'complete' };
	}

	if (lower.includes('idle') || lower.includes('wait') || lower.includes('input') || lower.includes('hitl') || lower.includes('humanloop')) {
		return { notificationType: 'action_needed', notificationTitle: 'Waiting', soundKind: 'action' };
	}

	return { notificationType: 'agent_event', notificationTitle: 'Agent Event', soundKind: 'event' };
}

/**
 * Map a PreToolUse hook (by tool_name) to an activity event, or null when
 * the tool must not move the state.
 *
 * AskUserQuestion renders its picker UI without firing any Notification hook
 * (no 'permission_prompt'), so its PreToolUse line is the only signal that
 * the agent is now waiting on the user. Every other tool (Bash, Edit, ...)
 * is just the agent working — no transition.
 *
 * Browsing the picker (arrow keys) does not clear 'blocked' — only a
 * submitted answer does (Enter / lone Esc via isBlockedClearingInput, or
 * the restarted turn's braille title).
 */
export function preToolUseActivityEvent(
	toolName: string | undefined
): AgentActivityEvent | null {
	return toolName === 'AskUserQuestion' ? 'hook-blocked' : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function questionTexts(input: unknown): string[][] {
	if (!isRecord(input) || !Array.isArray(input.questions)) return [];
	const groups: string[][] = [];
	for (const item of input.questions) {
		if (!isRecord(item)) continue;
		const values: unknown[] = [item.question, item.header];
		if (Array.isArray(item.options)) {
			for (const option of item.options) {
				if (isRecord(option)) values.push(option.label, option.description);
			}
		}
		const texts = values.filter((value): value is string => typeof value === 'string')
			.map(value => value.trim()).filter(Boolean);
		if (texts.length) groups.push(texts);
	}
	return groups;
}

export function parseClaude(payload: Record<string, unknown>, common: Partial<HookEvent>, rawEventType: string, message: string, source: string): HookEvent {
	const { tatSessionId, loggedAtMs, agentSessionId } = common;
	const rawNotificationType =
		(typeof payload.notification_type === 'string' && payload.notification_type.trim()) || undefined;
	const toolName =
		(typeof payload.tool_name === 'string' && payload.tool_name.trim()) || undefined;

	const { notificationType, notificationTitle, soundKind } =
		classifyHookEvent(rawEventType, message);

	return {
		notificationType,
		notificationTitle,
		soundKind,
		message,
		source,
		tatSessionId,
		loggedAtMs,
		agentSessionId,
		rawNotificationType,
		toolName,
		...(toolName === 'AskUserQuestion' && { questionTexts: questionTexts(payload.tool_input) }),
		lastAssistantMessage: rawEventType.toLowerCase() === 'stop' && typeof payload.last_assistant_message === 'string'
			? payload.last_assistant_message : undefined
	};
}
