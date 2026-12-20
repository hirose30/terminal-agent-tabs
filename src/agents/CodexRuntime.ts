import type { Session } from '../types';
import type { PublicReply } from '../PublicApi';
import { CodexCompletion } from './CodexCompletion';
import { findRollout, readCodexReply } from './CodexReply';
import { CodexSessionCapture, type CodexLaunch } from './CodexSessionCapture';
import type { RuntimeHost, AgentRuntime } from './definition';

const CODEX_CAPTURE_WINDOW_MS = 15_000;
const DROPPED_SESSION_METADATA_TTL_MS = 5 * 60 * 1000;

export class CodexRuntime implements AgentRuntime {
	constructor(private host: RuntimeHost) {}

	private readonly pendingCaptures = new WeakMap<Session, {
		capture: CodexSessionCapture;
		launch: CodexLaunch;
		onCaptured?: (id: string) => void;
		pollUntil: number;
	}>();
	private codexCompletions = new WeakMap<Session, CodexCompletion>();
	private codexSessionClaims: Map<string, string> = new Map();
	private droppedSessionMetadata: Map<string, { agentSessionId: string; expiresAt: number }> = new Map();

	private get sessions() { return this.host.sessions; }

	prepare(root: string, cwd: string) {
		const capture = new CodexSessionCapture({ sessionsDir: root, debug: this.host.debug });
		const launch = capture.prepareLaunch(cwd);
		return (session: Session, onCaptured?: (id: string) => void) => {
			if (launch) {
				this.pendingCaptures.set(session, { capture, launch, onCaptured, pollUntil: 0 });
				void this.captureCodexSessionId(session);
			}
			if (session.capabilities?.completion && session.capabilities.reply === 'codex-transcript') {
				session.transcriptRoot = root;
				void this.monitorCodex(session);
			}
		};
	}

	input(session: Session, data: string): void {
		if (!session.startupScreen) this.codexCompletions.get(session)?.input(data);
		const pending = this.pendingCaptures.get(session);
		if (pending && data.includes('\r')) pending.launch.enterMs ??= Date.now();
	}

	title(session: Session, working: boolean): void {
		this.codexCompletions.get(session)?.title(working, Date.now());
	}

	working(session: Session): void {
		const pending = this.pendingCaptures.get(session);
		if (pending && session.capabilities?.capture === 'rollout' && !session.agentSessionId) {
			pending.launch.workingMs = session.agentActivityChangedAt?.getTime() ?? Date.now();
			void this.captureCodexSessionId(session);
		}
	}

	drop(sessionId: string): void {
		const session = this.sessions.get(sessionId);
		if (session?.agentSessionId) {
			this.droppedSessionMetadata.set(sessionId, {
				agentSessionId: session.agentSessionId,
				expiresAt: Date.now() + DROPPED_SESSION_METADATA_TTL_MS
			});
		}
		for (const [agentSessionId, ownerSessionId] of this.codexSessionClaims) {
			if (ownerSessionId === sessionId) this.codexSessionClaims.delete(agentSessionId);
		}
	}

	retained(sessionId: string): string | undefined {
		this.pruneDroppedSessionMetadata();
		return this.droppedSessionMetadata.get(sessionId)?.agentSessionId;
	}

	async read(session: Session): Promise<PublicReply | null> {
		const sessionId = session.sessionId;
		if (!session.agentSessionId) this.tryCaptureCodexSessionId(session);
		const { agentSessionId: id, transcriptRoot: root } = session;
		if (!id || !root) return null;
		const file = session.transcriptPath ?? await findRollout(root, id);
		if (!file || session.agentSessionId !== id) return null;
		session.transcriptPath = file;
		const reply = await readCodexReply(file);
		return this.sessions.get(sessionId) === session && session.agentSessionId === id ? reply : null;
	}

	/**
	 * Tier1 (Codex) B3 fix. Codex picks its own session id, so after launching a codex tab we
	 * watch the profile’s sessions directory for the rollout this spawn created (cwd match, created at/after
	 * the spawn time) and record its id on the session. getState() then persists it so restore
	 * can `codex resume <id>` instead of `--last`. Best-effort: any failure leaves the prior id
	 * intact and restore falls back to `--last` (no regression). Re-runs on resume too, so a
	 * fork-on-resume id is picked up; an append-on-resume keeps the existing id.
	 */
	private tryCaptureCodexSessionId(session: Session): void {
		const pending = this.pendingCaptures.get(session);
		if (!pending || this.sessions.get(session.sessionId) !== session) return;
		const peers: CodexLaunch[] = [];
		for (const other of this.sessions.values()) {
			const peer = this.pendingCaptures.get(other);
			if (other !== session && peer && other.status === 'running') peers.push(peer.launch);
		}
		const result = pending.capture.findForLaunch(pending.launch, this.getClaimedCodexSessionIds(session.sessionId), peers);
		if (!result) return;
		this.pendingCaptures.delete(session);
		const { id, file } = result;
		session.transcriptPath = file;
		if (id === session.agentSessionId) return;
		if (session.agentSessionId) this.codexSessionClaims.delete(session.agentSessionId);
		session.agentSessionId = id;
		this.codexSessionClaims.set(id, session.sessionId);
		pending.onCaptured?.(id);
		try { this.host.save(); } catch { /* ignore */ }
		this.host.changed();
	}

	/** Extend a running poll or restart it when a late turn begins. */
	private async captureCodexSessionId(session: Session): Promise<void> {
		const pending = this.pendingCaptures.get(session);
		if (!pending) return;
		const polling = pending.pollUntil !== 0;
		pending.pollUntil = Date.now() + CODEX_CAPTURE_WINDOW_MS;
		if (polling) return;
		try {
			while (Date.now() < pending.pollUntil && this.sessions.get(session.sessionId) === session) {
				this.tryCaptureCodexSessionId(session);
				if (!this.pendingCaptures.has(session)) return;
				await new Promise((resolve) => window.setTimeout(resolve, 1000));
			}
		} catch (error) {
			this.host.debug('[TerminalAgentTabs] Codex session id capture failed:', error);
		} finally {
			pending.pollUntil = 0;
			// A resumed tab with an existing ID needs only the initial fork check.
			if (session.agentSessionId) this.pendingCaptures.delete(session);
		}
	}

	private async monitorCodex(session: Session): Promise<void> {
		const monitor = new CodexCompletion(session.createdAt.getTime());
		this.codexCompletions.set(session, monitor);
		const running = () => this.sessions.get(session.sessionId) === session && session.status === 'running';
		let retryLookup = 0;
		while (running()) {
			await new Promise(resolve => window.setTimeout(resolve, 750));
			if (!running()) break;
			// Restores already know the conversation ID. Fresh launches get
			// their path directly from capture, including after late input.
			const { agentSessionId: id, transcriptRoot: root } = session;
			if (!session.transcriptPath && id && root && Date.now() >= retryLookup) {
				retryLookup = Date.now() + 15000;
				const file = await findRollout(root, id);
				if (file && session.agentSessionId === id) session.transcriptPath = file;
			}
			const path = session.transcriptPath;
			const messages = await monitor.poll(path, Date.now());
			if (!running() || path !== session.transcriptPath) continue;
			for (const { message, endedAt } of messages) this.host.complete(session, message, endedAt);
		}
	}

	private getClaimedCodexSessionIds(currentSessionId: string): Set<string> {
		this.pruneDroppedSessionMetadata();
		const ids = new Set<string>();
		for (const session of this.sessions.values()) {
			if (session.sessionId !== currentSessionId && session.agentSessionId) {
				ids.add(session.agentSessionId);
			}
		}
		for (const [agentSessionId, ownerSessionId] of this.codexSessionClaims) {
			if (ownerSessionId !== currentSessionId) ids.add(agentSessionId);
		}
		for (const [sessionId, metadata] of this.droppedSessionMetadata) {
			if (sessionId !== currentSessionId) ids.add(metadata.agentSessionId);
		}
		return ids;
	}

	private pruneDroppedSessionMetadata(): void {
		const now = Date.now();
		for (const [sessionId, metadata] of this.droppedSessionMetadata) {
			if (metadata.expiresAt <= now) this.droppedSessionMetadata.delete(sessionId);
		}
	}
}
