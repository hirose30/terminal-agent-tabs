import { describe, expect, it } from 'vitest';
import { nextReadyTime, readyAt, READY_QUIET_MS } from '../AgentReadiness';

describe('first agent readiness', () => {
	it.each([['claude', 'osc-idle'], ['codex', 'osc-codex-idle']] as const)('requires an idle title and quiet output for %s', (kind, title) => {
		let time = nextReadyTime(kind, undefined, 'output', 0);
		expect(readyAt(kind, time, 5000)).toBeNull();
		time = nextReadyTime(kind, time, title, 5000);
		expect(readyAt(kind, time, 5000)).toBeNull();
		time = nextReadyTime(kind, time, 'output', 5800);
		const deadline = 5800 + READY_QUIET_MS;
		expect(readyAt(kind, time, deadline - 1)).toBeNull();
		expect(readyAt(kind, time, deadline)).toBe(new Date(deadline).toISOString());
		expect(nextReadyTime(kind, time, 'output', deadline)).toBe(deadline);
		expect(nextReadyTime(kind, time, 'osc-working', deadline + 1)).toBe(deadline);
	});

	it('interrupts startup quiet time for a spinner until the next idle title goes quiet', () => {
		expect(nextReadyTime('claude', undefined, 'osc-working', 1)).toBeUndefined();
		let time = nextReadyTime('codex', undefined, 'osc-codex-idle', 0);
		time = nextReadyTime('codex', time, 'osc-working', 500);
		expect(readyAt('codex', time, 3000)).toBeNull();
		time = nextReadyTime('codex', time, 'osc-codex-idle', 3100);
		expect(time).toBe(3100 + READY_QUIET_MS);
	});

	it.each(['osc-blocked', 'screen-blocked', 'hook-blocked', 'hook-stop'] as const)('accepts %s immediately', event => {
		expect(nextReadyTime('claude', undefined, event, 12)).toBe(12);
		expect(nextReadyTime('codex', 999, event, 12)).toBe(12);
		expect(nextReadyTime('none', undefined, event, 12)).toBeUndefined();
	});

	it('ignores input and unsupported profiles', () => {
		expect(nextReadyTime('claude', undefined, 'user-input', 1)).toBeUndefined();
		expect(nextReadyTime('none', undefined, 'osc-idle', 1)).toBeUndefined();
		expect(readyAt('none', 1, 5000)).toBeNull();
	});
});
