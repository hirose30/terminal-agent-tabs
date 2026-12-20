import { schedule } from './Timer';
export interface SettleTiming {
	settleMs: number;
	maxSettleMs: number;
	footer?: RegExp;
}

interface Pending {
	cap: number;
	signal: number;
	idle?: () => void;
	stop?: () => void;
	notifications: Set<() => void>;
	waitForIdle?: boolean;
}

/** One launch owns one timer. A title, a polled Stop and a transcript
 * notification can arrive in any order. Only a different rendered buffer
 * extends the quiet interval. The first signal fixes the hard deadline. */
export class TurnSettlement {
	private timer?: () => void;
	private pending?: Pending;
	private deadline?: number;
	private text?: string;
	private changed = 0;
	private lastStop = -Infinity;
	private closed = false;

	constructor(private timing: SettleTiming) {}

	render(text: string): void {
		if (this.timing.footer) text = text.replace(this.timing.footer, '$1');
		if (this.closed || text === this.text) return;
		this.text = text;
		this.changed = Date.now();
		if (this.pending) this.schedule();
	}

	get hasStop(): boolean { return !!this.pending?.stop; }

	seen(at: number): boolean { return at <= this.lastStop; }

	idle(commit: () => void): void {
		if (this.closed || this.pending?.idle) return;
		const now = Date.now();
		const pending = this.begin(now);
		pending.signal = now;
		pending.idle = commit;
		this.schedule();
	}

	stop(at: number, commit: () => void): void {
		if (this.closed || this.seen(at)) return;
		if (this.hasStop) this.flush();
		this.lastStop = at;
		const pending = this.begin(at);
		pending.cap = Math.min(pending.cap, at + this.timing.maxSettleMs);
		pending.signal = Math.max(pending.signal, Math.min(at, Date.now()));
		pending.stop = commit;
		this.schedule();
	}

	notify(callback: () => void, waitForIdle = false): void {
		if (this.closed) return;
		const pending = this.begin(Date.now());
		// The rollout cursor and Stop watermark already filter replay by turn.
		pending.notifications.add(callback);
		pending.waitForIdle = waitForIdle;
		this.schedule();
	}

	flush(): void {
		const pending = this.pending;
		if (!pending) return;
		this.cancel();
		pending.stop?.();
		pending.idle?.();
		for (const notify of pending.notifications) notify();
	}

	cancel(): void {
		this.timer?.();
		this.timer = undefined;
		this.deadline = undefined;
		this.pending = undefined;
	}

	close(): void {
		this.cancel();
		this.closed = true;
		this.text = undefined;
	}

	private begin(at: number): Pending {
		const signal = Math.min(at, Date.now());
		return this.pending ??= { notifications: new Set(), signal, cap: signal + this.timing.maxSettleMs };
	}

	private schedule(): void {
		const pending = this.pending;
		if (!pending) return;
		const quiet = Math.max(this.changed, pending.signal) + this.timing.settleMs;
		const awaitingTitle = pending.waitForIdle && !pending.idle && !pending.stop;
		const deadline = awaitingTitle ? pending.cap : Math.min(quiet, pending.cap);
		if (deadline === this.deadline) return;
		this.deadline = deadline;
		this.timer?.();
		// Even a late poll commits on the next tick so its notification can join.
		this.timer = schedule(() => {
			if (this.pending !== pending) return;
			this.flush();
		}, Math.max(0, deadline - Date.now()));
	}
}
