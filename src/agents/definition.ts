import type { HookEvent } from '../HookEventMonitor';
import type { AgentActivityEvent } from '../AgentActivity';
import type { ReplyMode } from '../LastReply';
import type { Session, ResumeStrategy } from '../types';
import type { PublicReply } from '../PublicApi';
import type { Rule } from './rules';
import type { ResolvedAgentKind } from '../AgentProfile';

export interface HookEventTypeFlags {
	notification: boolean;
	stop: boolean;
	preToolUse: boolean;
}

export interface ManagedHooks {
	file: (home: string) => string;
	config: object;
	ownership: { owner: string; conflict: string } | { shared: Record<string, unknown> };
	relay: string;
	log: string;
	extraEnv?: (flags: HookEventTypeFlags, key?: string) => NodeJS.ProcessEnv;
}

export interface HookStrategy {
	managed?: ManagedHooks;
	args?: (flags: HookEventTypeFlags, relay: string, log: string, id: string) => string[];
	parse: (payload: Record<string, unknown>, common: Partial<HookEvent>, type: string, message: string, source: string) => HookEvent | null;
	preTool?: (name?: string) => AgentActivityEvent | null;
	apply?: (session: Session, event: HookEvent, home: string, update: (activity: AgentActivityEvent) => void) => boolean;
	reportsSubmission?: boolean;
}

export interface RuntimeHost {
	sessions: Map<string, Session>;
	debug: (message: string, error?: unknown) => void;
	save: () => void;
	changed: () => void;
	complete: (session: Session, message: string | undefined, endedAt: number) => void;
}

export interface AgentRuntime {
	prepare(root: string, cwd: string, resume?: 'picker' | 'latest'): (session: Session, onCaptured?: (id: string) => void) => void;
	pendingPicker?(session: Session): boolean;
	startup?(session: Session): string | undefined;
	drop(id: string): void;
	retained(id: string): string | undefined;
	input(session: Session, data: string): void;
	title(session: Session, working: boolean): void;
	working(session: Session): void;
	read(session: Session): Promise<PublicReply | null>;
}

export interface Definition {
	runtime?: new (host: RuntimeHost) => AgentRuntime;
	readReply?: (session: Session) => Promise<PublicReply | null> | null;
	hooks?: HookStrategy;
	reply?: ReplyMode;
	stopLogging?: boolean;
	genericWithoutStop?: boolean;
	capture?: 'hook' | 'rollout';
	kind: ResolvedAgentKind;
	label: string;
	executables: string[];
	wrappers: string[];
	profileIds: string[];
	priority: number;
	resume: ResumeStrategy;
	args?: { assign?: string; resume: string; latest?: string };
	exists?: (home: string, cwd: string, id: string, root: string | undefined) => boolean;
	warning?: string;
	launchNotice?: (name: string) => string;
	settle?: import('../TurnSettlement').SettleTiming;
	readiness?: { quietMs: number; maxMs: number };
	titles: Rule[];
	screens: Rule[];
	startup?: (Rule & { requiresPicker?: boolean })[];
	screenDelayMs?: number;
	promptRegion?: (screen: string) => string;
	visiblePrompt?: RegExp;
	idleComposer?: RegExp;
	config?: { directory: string; env: string; transcripts: string };
	notice?: RegExp;
}

export const readiness = { quietMs: 1000, maxMs: 5000 };
