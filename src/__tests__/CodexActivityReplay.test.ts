import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { OscParser, parseTitleActivity } from '../OscParser';
import { nextAgentActivity } from '../AgentActivity';
import type { AgentActivityState } from '../types';

interface ReplayFixture {
	sequences: { rawEnd: number; sequence: string }[];
	checkpoints: { label: string; rawOffset: number; state: AgentActivityState; title: string }[];
}

describe('recorded Codex title replay', () => {
	for (const run of ['run4', 'run6']) {
		for (const split of [false, true]) {
			it(`${run}: manifest states with ${split ? 'split' : 'whole'} sequences`, () => {
				const fixture = JSON.parse(readFileSync(
					new URL(`./fixtures/codex-${run}-titles.json`, import.meta.url), 'utf8'
				)) as ReplayFixture;
				const parser = new OscParser();
				let state: AgentActivityState = 'unknown';
				let index = 0;
				const transitions: AgentActivityState[] = [];
				const blockedHeaders = new Set<string>();
				for (const point of fixture.checkpoints) {
					while (index < fixture.sequences.length && fixture.sequences[index].rawEnd <= point.rawOffset) {
						const { sequence } = fixture.sequences[index++];
						// Boundaries inside the OSC payload and just before the original BEL.
						const chunks = split
							? [sequence.slice(0, 5), sequence.slice(5, -1), sequence.slice(-1)]
							: [sequence];
						for (const [chunkIndex, chunk] of chunks.entries()) {
							const { title } = parser.parse(chunk);
							if (chunkIndex < chunks.length - 1) expect(title).toBeNull();
							if (title === null) continue;
							const activity = parseTitleActivity(title, 'codex');
							if (activity.state === null) continue;
							state = nextAgentActivity(state,
								activity.state === 'working' ? 'osc-working'
									: activity.state === 'blocked' ? 'osc-blocked' : 'osc-codex-idle');
							if (transitions[transitions.length - 1] !== state) transitions.push(state);
							if (state === 'blocked') blockedHeaders.add(activity.cleanTitle);
						}
					}
					expect(state, point.label).toBe(point.state);
					expect(parser.getCurrentTitle(), point.label).toBe(point.title);
				}
				expect(index).toBe(fixture.sequences.length);
				expect(transitions).toEqual(run === 'run4'
					? ['idle', 'working', 'idle', 'working', 'idle']
					: ['idle', 'working', 'blocked', 'idle']);
				if (run === 'run6') expect([...blockedHeaders]).toEqual(['Create outside.txt file | work']);
			});
		}
	}
});
