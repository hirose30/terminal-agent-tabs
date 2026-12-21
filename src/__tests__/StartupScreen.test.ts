import { describe, it, expect } from 'vitest';
import { startupScreen } from '../StartupScreen';

describe('startup screens', () => {
	it.each([
		'Do you trust the contents of this directory?\n Yes, proceed       y\n No, quit       n',
		'Do you trust the contents of this project?\n> Yes, I trust this folder\n No, exit\n ↑/↓ Navigate · enter Confirm',
		'Do you trust the files in this folder?\n❯ 1. Yes, I trust this folder\n 2. No, exit',
		'Quick safety check: Is this a project you trust?\n 1. Yes, I trust this folder\n❯ 2. No, exit',
	])('requires a trust decision for %s', screen => {
		expect(startupScreen(screen)).toBe('Confirmation: folder trust');
	});

	it('recognizes Recap even with a visible input and wrapped footer', () => {
		const screen = 'Your 2026 Codex Recap\n› Watch now\n Don’t ask again for 2026\n↑↓ choose · enter select · esc\ndismiss · type to continue\n› Ask Codex to do anything';
		expect(startupScreen(screen, 'claude')).toBeUndefined();
		expect(startupScreen(screen, 'codex')).toBe('Announcement: Your 2026 Codex Recap');
		expect(startupScreen(screen.replace('esc\ndismiss', ''), 'codex')).toBeUndefined();
	});

	it('keeps sign-in and consent separate from announcements', () => {
		expect(startupScreen('› 1. Sign in with ChatGPT\n2. Use API key')).toBe('Confirmation: sign-in');
		expect(startupScreen('Do you consent to analytics? [y/n]')).toBe('Confirmation: consent');
	});

	it.each(['Do you trust the contents of this project?', 'Your 2026 Codex Recap', 'Sign in with Google\n› Ask Codex to do anything', '› Ask Codex to do anything'])('ignores %s', screen => {
		expect(startupScreen(screen)).toBeUndefined();
	});
});
