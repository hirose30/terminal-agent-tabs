import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { readRolloutTail, rolloutFiles } from './CodexReply';

export interface CodexSessionMeta {
	id: string;
	cwd: string;
	startedMs: number;
	writtenMs: number;
	file: string;
	mtimeMs: number;
	size: number;
}

interface CachedMeta {
	mtimeMs: number;
	size: number;
	meta: CodexSessionMeta | null;
}

interface CodexSessionCaptureOptions {
	homeDir?: string;
	sessionsDir?: string;
	now?: () => number;
	candidateLimit?: number;
	maxMetaBytes?: number;
	debug?: (message: string, error?: unknown) => void;
}

const DEFAULT_CANDIDATE_LIMIT = 100;
const DEFAULT_MAX_META_BYTES = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const STAT_SKEW_MS = 2000;

const START_WINDOW_MS = { before: 2000, after: 20_000 };
const FIRST_WRITE_WINDOW_MS = { before: 5000, after: 20_000 };

export interface CodexLaunch {
	root: string;
	realCwd: string;
	spawnMs: number;
	workingMs?: number;
	selectionMs?: number;
	enterMs?: number;
	baseline: ReadonlySet<string>;
	resume?: 'picker' | 'latest';
}

function qualifies(meta: CodexSessionMeta, launch: CodexLaunch): boolean {
	const offset = meta.startedMs - launch.spawnMs;
	if (launch.baseline.has(meta.id) || offset < -START_WINDOW_MS.before || offset > START_WINDOW_MS.after) return false;
	// Enter covers a fast first prompt with no observable spinner. Before
	// any input or activity only a file written near launch is eligible.
	const reference = Math.max(launch.workingMs ?? launch.spawnMs, launch.enterMs ?? launch.spawnMs);
	const delay = meta.writtenMs - reference;
	return delay >= -FIRST_WRITE_WINDOW_MS.before && delay <= FIRST_WRITE_WINDOW_MS.after;
}

/** Resolve competing tabs before making a claim, independent of poll order. */
function selectRollout(launch: CodexLaunch, files: CodexSessionMeta[], peers: CodexLaunch[]) {
	const distance = (meta: CodexSessionMeta) => Math.abs(meta.startedMs - launch.spawnMs);
	const candidates = files.filter(meta => qualifies(meta, launch)).sort((a, b) => distance(a) - distance(b));
	const best = candidates[0];
	if (!best || (candidates[1] && distance(best) === distance(candidates[1]))) return null;
	const rivals = peers.filter(other => other !== launch && other.root === launch.root &&
		other.realCwd === launch.realCwd && !other.resume && qualifies(best, other));
	if (!rivals.length) return best;

	// A launch-only poll must not take a neighbor's first prompt before its
	// spinner callback runs. Wait for an observed turn when windows overlap.
	if (rivals.some(other => Math.abs(best.startedMs - other.spawnMs) === distance(best))) return null;
	// A startup spinner alone is weaker evidence than an actual prompt.
	const prompted = rivals.filter(other => other.enterMs !== undefined);
	if (launch.enterMs === undefined && (prompted.length || launch.workingMs === undefined)) return null;
	const active = launch.enterMs !== undefined ? prompted : rivals.filter(other => other.workingMs !== undefined);
	if (!active.length) return best;

	// Startup latency may exceed the gap between spawns, so both tabs might
	// prefer the same file. With a complete set, pairing in start order
	// minimizes total squared start-time error without double-assigning a file.
	const launches = [launch, ...active].sort((a, b) => a.spawnMs - b.spawnMs);
	if (candidates.length !== launches.length) return null;
	candidates.sort((a, b) => a.startedMs - b.startedMs);
	for (let i = 0; i < launches.length; i++) {
		if (!qualifies(candidates[i], launches[i])) return null;
		if (i && (launches[i].spawnMs === launches[i - 1].spawnMs ||
			candidates[i].startedMs === candidates[i - 1].startedMs)) return null;
	}
	return candidates[launches.indexOf(launch)];
}

// A picker can't own writes made before the choice. A later prompt can
// supply stronger evidence than the choice when persistence is deferred.
function resumeTime(launch: CodexLaunch, written: number): number | undefined {
	if (!launch.resume) return;
	const start = launch.resume === 'picker' ? launch.selectionMs : launch.spawnMs;
	if (start === undefined || written < start) return;
	return Math.max(start, ...[launch.enterMs, launch.workingMs].filter((t): t is number => t !== undefined && t <= written));
}

// The header retains the original start date. Check an actual timestamped
// JSONL record as well as mtime so touching an old file isn't a resume.
async function recentWrite(file: string, since: number): Promise<number | undefined> {
	const stat = await fs.promises.stat(file);
	if (stat.mtimeMs < since - STAT_SKEW_MS || !stat.size) return;
	const stamp = await readRolloutTail(file, text => {
		const rows = text.split('\n');
		let latest: number | null = null;
		for (let i = 0; i < rows.length - 1; i++) {
			if (!rows[i].includes('"timestamp"')) continue;
			try {
				const row = JSON.parse(rows[i]) as { timestamp?: string };
				const at = Date.parse(row.timestamp ?? '');
				if (at >= since) return at;
				if (Number.isFinite(at)) latest = at;
			} catch { /* ignore malformed records */ }
		}
		return latest;
	});
	return stamp !== null && stamp >= since ? stamp : undefined;
}

export class CodexSessionCapture {
	private readonly sessionsDir: string;
	private readonly now: () => number;
	private readonly candidateLimit: number;
	private readonly maxMetaBytes: number;
	private readonly debug?: (message: string, error?: unknown) => void;
	private readonly metaCache: Map<string, CachedMeta> = new Map();

	constructor(options: CodexSessionCaptureOptions = {}) {
		this.sessionsDir = options.sessionsDir ?? path.join(options.homeDir ?? os.homedir(), '.codex', 'sessions');
		this.now = options.now ?? (() => Date.now());
		this.candidateLimit = options.candidateLimit ?? DEFAULT_CANDIDATE_LIMIT;
		this.maxMetaBytes = options.maxMetaBytes ?? DEFAULT_MAX_META_BYTES;
		this.debug = options.debug;
	}

	resolveRealCwd(cwd: string): string {
		try { return fs.realpathSync(cwd); } catch { return cwd; }
	}

	/** Snapshot once before spawning. A late first prompt must reuse the original
	 * metadata time and baseline, but check the current owners on every scan. */
	prepareLaunch(cwd: string, resume?: CodexLaunch['resume']): CodexLaunch {
		const realCwd = this.resolveRealCwd(cwd);
		const baseline = resume ? new Set<string>() : this.snapshotRolloutIds(realCwd, this.now() - START_WINDOW_MS.before);
		return { root: this.sessionsDir, realCwd, spawnMs: this.now(), baseline, resume };
	}

	/** Scan older creation days asynchronously, only for an ID-less resume. */
	async resumeCandidates(launch: CodexLaunch): Promise<CodexSessionMeta[]> {
		const since = launch.resume === 'picker' ? launch.selectionMs : launch.spawnMs;
		if (!launch.resume || since === undefined) return [];
		const candidates: CodexSessionMeta[] = [];
		const check = async (file: string) => {
			const writtenMs = await recentWrite(file, since).catch(() => undefined);
			if (writtenMs === undefined) return;
			const meta = this.readCodexSessionMeta(file);
			if (meta && this.resolveRealCwd(meta.cwd) === launch.realCwd) candidates.push({ ...meta, writtenMs });
		};
		const batch: Promise<void>[] = [];
		for await (const file of rolloutFiles(launch.root)) {
			batch.push(check(file));
			if (batch.length === 32) await Promise.all(batch.splice(0));
		}
		await Promise.all(batch);
		return candidates.sort((a, b) => a.writtenMs - b.writtenMs);
	}

	findForLaunch(launch: CodexLaunch, claimed: ReadonlySet<string>, peers: CodexLaunch[] = [], resumed: CodexSessionMeta[] = []) {
		if (launch.resume) {
			for (const meta of resumed) {
				if (claimed.has(meta.id)) continue;
				const at = resumeTime(launch, meta.writtenMs);
				if (at === undefined) continue;
				const rival = peers.some(other => {
					if (other === launch || other.root !== launch.root || other.realCwd !== launch.realCwd) return false;
					if (!other.resume) return qualifies(meta, other);
					return (resumeTime(other, meta.writtenMs) ?? -Infinity) >= at;
				});
				if (!rival) return meta;
			}
			return null;
		}
		const files = this.findCandidateRollouts(launch.realCwd, launch.spawnMs - START_WINDOW_MS.before)
			.filter(meta => !claimed.has(meta.id));
		return selectRollout(launch, files, peers);
	}

	snapshotRolloutIds(realCwd: string, sinceMs: number): Set<string> {
		return new Set(
			this.findCandidateRollouts(realCwd, sinceMs)
				.map((meta) => meta.id)
		);
	}

	findNewRolloutId(
		realCwd: string,
		sinceMs: number,
		baselineIds: ReadonlySet<string>,
		claimedIds: ReadonlySet<string>
	): string | null {
		return this.findForLaunch({
			root: this.sessionsDir, realCwd, spawnMs: sinceMs, baseline: baselineIds
		}, claimedIds)?.id ?? null;
	}

	/** Reuse the exact file whose metadata identified a newly captured session. */
	capturedFile(id: string): string | undefined {
		for (const { meta } of this.metaCache.values()) {
			if (meta?.id === id) return meta.file;
		}
		return undefined;
	}

	private sessionsRoot(): string {
		return this.sessionsDir;
	}

	private findCandidateRollouts(realCwd: string, sinceMs: number): CodexSessionMeta[] {
		const files = this.findRecentRolloutFiles(sinceMs);
		const result: CodexSessionMeta[] = [];
		for (const file of files) {
			const meta = this.readCodexSessionMeta(file);
			if (!meta?.id || !meta.cwd) continue;
			if (this.resolveRealCwd(meta.cwd) !== realCwd) continue;
			if (meta.startedMs < sinceMs) continue;
			result.push(meta);
		}
		return result;
	}

	private findRecentRolloutFiles(sinceMs: number): string[] {
		const files: Array<{ file: string; mtimeMs: number }> = [];
		for (const dir of this.codexDayDirsForRange(sinceMs, this.now())) {
			let entries: string[];
			try { entries = fs.readdirSync(dir); } catch { continue; }
			for (const name of entries) {
				if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
				const file = path.join(dir, name);
				try {
					const stat = fs.statSync(file);
					if (!stat.isFile() || stat.mtimeMs < sinceMs - STAT_SKEW_MS) continue;
					files.push({ file, mtimeMs: stat.mtimeMs });
				} catch {
					// Ignore disappearing files.
				}
			}
		}
		return files
			.sort((a, b) => b.mtimeMs - a.mtimeMs)
			.slice(0, this.candidateLimit)
			.map((item) => item.file);
	}

	private codexDayDirsForRange(sinceMs: number, nowMs: number): string[] {
		const root = this.sessionsRoot();
		const start = this.startOfLocalDay(Math.min(sinceMs, nowMs));
		const end = this.startOfLocalDay(Math.max(sinceMs, nowMs));
		const result: string[] = [];
		for (let t = start; t <= end; t += DAY_MS) {
			const date = new Date(t);
			const year = String(date.getFullYear());
			const month = String(date.getMonth() + 1).padStart(2, '0');
			const day = String(date.getDate()).padStart(2, '0');
			result.push(path.join(root, year, month, day));
		}
		return result;
	}

	private startOfLocalDay(ms: number): number {
		const date = new Date(ms);
		return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	}

	private readCodexSessionMeta(file: string): CodexSessionMeta | null {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(file);
		} catch {
			return null;
		}

		const cached = this.metaCache.get(file);
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
			return cached.meta;
		}

		const meta = this.readCodexSessionMetaUncached(file, stat);
		this.metaCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
		return meta;
	}

	private readCodexSessionMetaUncached(file: string, stat: fs.Stats): CodexSessionMeta | null {
		let fd: number | null = null;
		try {
			fd = fs.openSync(file, 'r');
			const limit = Math.min(Math.max(this.maxMetaBytes, 1), Math.max(stat.size, 1));
			const chunks: Buffer[] = [];
			let total = 0;
			while (total < limit) {
				const size = Math.min(65536, limit - total);
				const buf = Buffer.alloc(size);
				const bytes = fs.readSync(fd, buf, 0, size, total);
				if (bytes <= 0) break;
				chunks.push(buf.subarray(0, bytes));
				total += bytes;
				if (buf.subarray(0, bytes).includes(10)) break;
			}
			const text = Buffer.concat(chunks).toString('utf8');
			const nl = text.indexOf('\n');
			if (nl < 0 && total >= this.maxMetaBytes) {
				this.debug?.('[TerminalAgentTabs] Codex rollout meta line exceeded read limit:', file);
				return null;
			}
			const firstLine = nl >= 0 ? text.slice(0, nl) : text;
			const obj = JSON.parse(firstLine) as { type?: string; timestamp?: string; payload?: Record<string, unknown> };
			if (obj?.type !== 'session_meta' || !obj.payload) return null;
			const p = obj.payload;
			const id = typeof p.id === 'string' ? p.id : '';
			const cwd = typeof p.cwd === 'string' ? p.cwd : '';
			const startedMs = typeof p.timestamp === 'string' ? Date.parse(p.timestamp) : NaN;
			const writtenMs = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
			if (!id || !cwd || !Number.isFinite(startedMs) || !Number.isFinite(writtenMs)) return null;
			return {
				id,
				cwd,
				startedMs,
				writtenMs,
				file,
				mtimeMs: stat.mtimeMs,
				size: stat.size
			};
		} catch (error) {
			this.debug?.('[TerminalAgentTabs] Failed to parse Codex rollout meta:', error);
			return null;
		} finally {
			if (fd !== null) {
				try { fs.closeSync(fd); } catch { /* ignore */ }
			}
		}
	}
}
