export interface SettleTiming {
	settleMs: number;
	maxSettleMs: number;
	footer?: RegExp;
}

/** Remember rendered changes between CLI calls, including timeout=0 probes. */
export class TurnSettlement {
	private text?: string;
	changedAt?: number;

	constructor(private timing: SettleTiming) {}

	render(text: string): void {
		if (this.timing.footer) text = text.replace(this.timing.footer, '$1');
		if (text === this.text) return;
		this.text = text;
		this.changedAt = Date.now();
	}

	settled(end: number, now: number): boolean {
		return now >= Math.max(end, this.changedAt ?? end) + this.timing.settleMs ||
			now >= end + this.timing.maxSettleMs;
	}
}
