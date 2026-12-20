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
	stop?: { record: () => void; idle: () => void };
	notifications: Set<() => void>;
	waitForIdle?: boolean;
	timer?: () => void;
	deadline?: number;
}

interface Turn {
	startedAt: number;
	idleAt?: number;
	stopAt?: number;
	spinnerAt?: number;
	pending?: Pending;
}

/** Each accepted start creates a new generation. Only the current generation
 * can own a screen deadline. Retired turns have no more frames to wait for. */
export class TurnSettlement {
	private current: Turn = { startedAt: -Infinity };
	private text?: string;
	private changed = 0;
	private retiredThrough = -Infinity;
	private closed = false;

	constructor(private timing: SettleTiming) {}

	render(text: string): void {
		if (this.timing.footer) text = text.replace(this.timing.footer, '$1');
		if (this.closed || text === this.text) return;
		this.text = text;
		this.changed = Date.now();
		if (this.current.pending) this.schedule(this.current.pending);
	}

	seen(at: number): boolean {
		// A newer Stop awaiting publication must not suppress a late record
		// from an earlier generation.
		return at <= this.retiredThrough ||
			(at >= this.current.startedAt && at <= (this.current.stopAt ?? -Infinity));
	}

	// Compare a polled working signal with the observed end, even while
	// publication of that end is waiting for the screen to settle.
	acceptsWorking(at: number): boolean {
		return at >= this.current.startedAt && at > (this.current.idleAt ?? -Infinity);
	}

	// A repeated spinner after Enter can still belong to the running turn.
	// Only a frame after its Stop confirms uninterrupted queued work. The
	// hook poll and that frame can arrive in either order.
	queuedWork(enteredAt: number, stopAt?: number): boolean {
		const turn = this.current;
		if (stopAt === undefined) {
			turn.spinnerAt = Date.now();
			stopAt = turn.stopAt;
		}
		if (stopAt === undefined || stopAt < turn.startedAt || turn.spinnerAt === undefined ||
			turn.spinnerAt < enteredAt || turn.spinnerAt <= stopAt) return false;
		const start = Math.max(enteredAt, stopAt + 1);
		// A late poll may even trail the new turn's idle. Keep that deadline.
		if (turn.pending?.idle) turn.startedAt = start;
		else this.start(start);
		return true;
	}

	start(startedAt: number): void {
		// A prompt queued before a visible idle starts on renewed work.
		if (this.current.idleAt !== undefined && startedAt < this.current.idleAt) startedAt = Date.now();
		this.retire();
		this.retiredThrough = this.current.stopAt ?? this.retiredThrough;
		this.current = { startedAt };
	}

	idle(commit?: () => void): void {
		if (this.closed) return;
		const now = Date.now();
		this.current.idleAt = now;
		if (!commit || this.current.pending?.idle) return;
		const pending = this.begin(now);
		pending.signal = now;
		pending.idle = commit;
		this.schedule(pending);
	}

	stop(at: number, record: () => void, idle: () => void, notify?: () => void): void {
		if (this.closed || this.seen(at)) return;
		if (at < this.current.startedAt) {
			this.retiredThrough = at;
			record();
			notify?.();
			return;
		}
		if (this.current.pending?.stop) this.retire();
		this.current.stopAt = at;
		this.current.idleAt = Math.max(this.current.idleAt ?? -Infinity, at);
		const pending = this.begin(at);
		pending.cap = Math.min(pending.cap, at + this.timing.maxSettleMs);
		pending.signal = Math.max(pending.signal, Math.min(at, Date.now()));
		pending.stop = { record, idle };
		if (notify) pending.notifications.add(notify);
		this.schedule(pending);
	}

	notify(callback: () => void, waitForIdle = false, endedAt = Date.now()): void {
		if (this.closed) return;
		if (endedAt < this.current.startedAt) {
			callback();
			return;
		}
		const pending = this.begin(Date.now());
		pending.notifications.add(callback);
		pending.waitForIdle = waitForIdle;
		this.schedule(pending);
	}

	/** A new turn supersedes prospective idle, never the old completion. */
	retire(): void {
		const pending = this.current.pending;
		this.cancel();
		if (pending) this.publish(pending);
	}

	cancel(): void {
		this.current.pending?.timer?.();
		this.current.pending = undefined;
	}

	close(): void {
		this.cancel();
		this.closed = true;
		this.text = undefined;
	}

	private publish(pending: Pending, turn?: Turn): void {
		pending.stop?.record();
		if (turn === this.current) {
			pending.stop?.idle();
			pending.idle?.();
		}
		for (const notify of pending.notifications) notify();
	}

	private begin(at: number): Pending {
		const signal = Math.min(at, Date.now());
		return this.current.pending ??= { notifications: new Set(), signal, cap: signal + this.timing.maxSettleMs };
	}

	private schedule(pending: Pending): void {
		const turn = this.current;
		const quiet = Math.max(this.changed, pending.signal) + this.timing.settleMs;
		const deadline = pending.waitForIdle && !pending.idle && !pending.stop ? pending.cap : Math.min(quiet, pending.cap);
		if (deadline === pending.deadline) return;
		pending.deadline = deadline;
		pending.timer?.();
		pending.timer = schedule(() => {
			if (this.current !== turn || turn.pending !== pending) return;
			turn.pending = undefined;
			this.publish(pending, turn);
		}, Math.max(0, deadline - Date.now()));
	}
}
