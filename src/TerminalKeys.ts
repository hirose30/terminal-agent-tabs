import type { ClaudeCodeTabsSettings } from './types';

type TerminalKeyEvent = Pick<KeyboardEvent,
	'type' | 'key' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey' | 'isComposing'
> & {
	// IMEs can report 229 even when isComposing is false.
	keyCode: number;
};

type TerminalKeySettings = Pick<ClaudeCodeTabsSettings, 'shiftEnterNewline' | 'macLineNavigation'>;

/** Return user input for a mapped keydown, or null to leave the event to xterm. */
export function terminalKeyInput(
	event: TerminalKeyEvent,
	settings: TerminalKeySettings,
	isMacOS: boolean,
	xtermUsesNodePlatform = false
): string | null {
	if (event.type !== 'keydown' || event.isComposing || event.keyCode === 229) return null;
	if (event.ctrlKey) return null;

	if (settings.shiftEnterNewline && event.key === 'Enter' && event.shiftKey && !event.metaKey && !event.altKey) {
		return '\x1b\r';
	}
	if (!isMacOS || !settings.macLineNavigation || event.shiftKey) return null;
	if (event.metaKey && !event.altKey) {
		if (event.key === 'ArrowLeft') return '\x01';
		if (event.key === 'ArrowRight') return '\x05';
	}
	if (xtermUsesNodePlatform && event.altKey && !event.metaKey) {
		if (event.key === 'ArrowLeft') return '\x1bb';
		if (event.key === 'ArrowRight') return '\x1bf';
	}
	return null;
}
