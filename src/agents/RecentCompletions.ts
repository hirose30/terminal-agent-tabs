// File cursors normally deliver each row once. Keep a bounded overlap for
// repeated records, without rejecting unseen out-of-order completions.
export const REPLAY_LIMIT = 256;

export function remember<T>(recent: Set<T>, key: T): void {
	recent.add(key);
	if (recent.size > REPLAY_LIMIT) {
		const oldest = recent.values().next();
		if (!oldest.done) recent.delete(oldest.value);
	}
}
