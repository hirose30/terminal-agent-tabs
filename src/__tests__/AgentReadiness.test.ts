import { describe, expect, it } from 'vitest';
import { nextReadyTime, readyAt, READY_MAX_SETTLE_MS, READY_QUIET_MS } from '../AgentReadiness';

describe('first agent readiness', () => {
	it.each([['claude', 'osc-idle'], ['codex', 'osc-clear-idle'], ['grok', 'osc-idle'], ['agy', 'screen-ready']] as const)('requires an idle signal and quiet output for %s', (kind, title) => {
		let time = nextReadyTime(kind, undefined, 'output', 0);
		expect(readyAt(kind, time, 5000)).toBeNull();
		time = nextReadyTime(kind, time, title, 5000);
		expect(readyAt(kind, time, 5000)).toBeNull();
		time = nextReadyTime(kind, time, 'output', 5800);
		const deadline = 5800 + READY_QUIET_MS;
		expect(readyAt(kind, time, deadline - 1)).toBeNull();
		expect(readyAt(kind, time, deadline)).toBe(new Date(deadline).toISOString());
		expect(nextReadyTime(kind, time, 'output', deadline)).toBe(time);
		expect(nextReadyTime(kind, time, 'osc-working', deadline + 1)).toBe(time);
	});

	it('interrupts startup quiet time for a spinner until the next idle title goes quiet', () => {
		expect(nextReadyTime('claude', undefined, 'osc-working', 1)).toBeUndefined();
		let time = nextReadyTime('codex', undefined, 'osc-clear-idle', 0);
		time = nextReadyTime('codex', time, 'osc-working', 500);
		expect(readyAt('codex', time, 3000)).toBeNull();
		time = nextReadyTime('codex', time, 'osc-clear-idle', 3100);
		expect(time?.deadline).toBe(3100 + READY_QUIET_MS);
	});

	it.each(['osc-blocked', 'screen-blocked', 'hook-blocked', 'hook-stop'] as const)('accepts %s immediately', event => {
		expect(nextReadyTime('claude', undefined, event, 12)?.deadline).toBe(12);
		expect(nextReadyTime('codex', { deadline: 999, idleSince: 0 }, event, 12)?.deadline).toBe(12);
		expect(nextReadyTime('none', undefined, event, 12)).toBeUndefined();
	});

	it('caps redraws and repeated idle titles at five seconds of uninterrupted idle', () => {
		let state = nextReadyTime('codex', undefined, 'osc-clear-idle', 100);
		for (let elapsed = 400; elapsed < READY_MAX_SETTLE_MS; elapsed += 400) {
			state = nextReadyTime('codex', state, elapsed % 800 ? 'output' : 'osc-clear-idle', 100 + elapsed);
		}
		expect(readyAt('codex', state, 5099)).toBeNull();
		expect(readyAt('codex', state, 5100)).toBe(new Date(5100).toISOString());
		expect(nextReadyTime('codex', state, 'osc-working', 5099)).toBeUndefined();
	});

	it('ignores input and unsupported profiles', () => {
		expect(nextReadyTime('claude', undefined, 'user-input', 1)).toBeUndefined();
		for (const kind of ['none'] as const) {
			expect(nextReadyTime(kind, undefined, 'osc-idle', 1)).toBeUndefined();
			expect(readyAt(kind, { deadline: 1, idleSince: 0 }, 5000)).toBeNull();
		}
	});
});
