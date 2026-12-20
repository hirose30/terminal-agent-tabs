// Use the renderer's timer pair in Obsidian and the host clock in headless tests.
export function schedule(callback: () => void, delay: number): () => void {
	if (typeof window !== 'undefined') {
		const timer = window.setTimeout(callback, delay);
		return () => window.clearTimeout(timer);
	}
	const timer = setTimeout(callback, delay);
	return () => clearTimeout(timer);
}
