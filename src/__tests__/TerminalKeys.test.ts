import { describe, expect, it } from 'vitest';
import { terminalKeyInput } from '../TerminalKeys';
import { DEFAULT_SETTINGS } from '../types';

const enter = {
	type: 'keydown', key: 'Enter', keyCode: 13, isComposing: false,
	shiftKey: false, altKey: false, ctrlKey: false, metaKey: false
};
const shiftEnter = { ...enter, shiftKey: true };
const cmdLeft = { ...enter, key: 'ArrowLeft', keyCode: 37, metaKey: true };
const cmdRight = { ...cmdLeft, key: 'ArrowRight', keyCode: 39 };

describe('terminalKeyInput', () => {
	it.each([
		[shiftEnter, '\x1b\r'],
		[cmdLeft, '\x01'],
		[cmdRight, '\x05']
	] as const)('maps $0.key with default settings on macOS', (event, bytes) => {
		expect(terminalKeyInput(event, DEFAULT_SETTINGS, true)).toBe(bytes);
	});

	it('limits only line navigation to macOS', () => {
		expect(terminalKeyInput(shiftEnter, DEFAULT_SETTINGS, false)).toBe('\x1b\r');
		expect(terminalKeyInput(cmdLeft, DEFAULT_SETTINGS, false)).toBeNull();
		expect(terminalKeyInput(cmdRight, DEFAULT_SETTINGS, false)).toBeNull();
	});

	it('reads each toggle independently on every keydown', () => {
		const settings = { shiftEnterNewline: false, macLineNavigation: true };
		expect(terminalKeyInput(shiftEnter, settings, true)).toBeNull();
		expect(terminalKeyInput(cmdLeft, settings, true)).toBe('\x01');
		settings.shiftEnterNewline = true;
		settings.macLineNavigation = false;
		expect(terminalKeyInput(shiftEnter, settings, true)).toBe('\x1b\r');
		expect(terminalKeyInput(cmdLeft, settings, true)).toBeNull();
		expect(terminalKeyInput(cmdRight, settings, true)).toBeNull();
	});

	it.each([
		enter, { ...enter, altKey: true }, { ...enter, ctrlKey: true }, { ...enter, metaKey: true },
		{ ...shiftEnter, ctrlKey: true }, { ...shiftEnter, altKey: true }, { ...shiftEnter, metaKey: true },
		{ ...cmdLeft, shiftKey: true }, { ...cmdLeft, altKey: true }, { ...cmdLeft, ctrlKey: true },
		{ ...cmdLeft, key: 'ArrowUp', keyCode: 38 }, { ...cmdLeft, key: 'ArrowDown', keyCode: 40 },
		{ ...cmdLeft, metaKey: false, altKey: true }, { ...cmdRight, metaKey: false, altKey: true },
		{ ...cmdLeft, key: 'c', keyCode: 67 }, { ...cmdLeft, key: 'v', keyCode: 86 },
		{ ...enter, key: 'Escape', keyCode: 27 }
	])('leaves other keys and modifiers alone (%j)', (event) => {
		expect(terminalKeyInput(event, DEFAULT_SETTINGS, true)).toBeNull();
	});

	it.each([
		[{ ...cmdLeft, metaKey: false, altKey: true }, '\x1bb'],
		[{ ...cmdRight, metaKey: false, altKey: true }, '\x1bf']
	] as const)('repairs Option+$0.key only when xterm detects Node on macOS', (event, bytes) => {
		expect(terminalKeyInput(event, DEFAULT_SETTINGS, true, true)).toBe(bytes);
		expect(terminalKeyInput(event, DEFAULT_SETTINGS, false, true)).toBeNull();
		const disabled = { ...DEFAULT_SETTINGS, macLineNavigation: false };
		expect(terminalKeyInput(event, disabled, true, true)).toBeNull();
		for (const extra of [
			{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }, { isComposing: true },
			{ keyCode: 229 }, { type: 'keypress' }, { type: 'keyup' }
		]) {
			expect(terminalKeyInput({ ...event, ...extra }, DEFAULT_SETTINGS, true, true)).toBeNull();
		}
	});

	describe.each([shiftEnter, cmdLeft, cmdRight])('$key', (event) => {
		it.each([{ isComposing: true }, { keyCode: 229 }])('defers to the IME for %j', (ime) => {
			expect(terminalKeyInput({ ...event, ...ime }, DEFAULT_SETTINGS, true)).toBeNull();
		});

		// The view prevents default on keydown to suppress browser keypress.
		// Neither later phase should inject input through the custom handler.
		it.each(['keypress', 'keyup'])('sends no additional bytes on %s', (type) => {
			expect(terminalKeyInput({ ...event, type }, DEFAULT_SETTINGS, true)).toBeNull();
		});
	});
});
