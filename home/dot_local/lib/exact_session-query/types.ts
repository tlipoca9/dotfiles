export type HarnessName = "antigravity" | "codex" | "cursor";

export type OutputFormat = "text" | "json";

export type SessionKind = "root" | "subagent" | "btw" | "schedule" | "om_worker" | "pi_bridge";

export type SessionKindShort = "root" | "sub" | "btw" | "schedule" | "om_worker" | "pi_bridge";

export interface SessionPaths {
	home: string;
	agBrainDir: string;
	paseoDir: string;
	paseoAgentsDir: string;
	paseoDbPath: string;
	codexDir: string;
	cursorProjectsDir: string;
	skillsDir: string;
}

export interface PaseoMetadataRecord {
	paseoId: string;
	paseoIds: string[];
	provider: string;
	sessionId: string;
	cwd: string;
	title: string;
	labels: Record<string, unknown>;
	archived: boolean;
	path: string;
}

export interface PaseoMetadataIndex {
	byAgSession: Map<string, PaseoMetadataRecord>;
	byProviderSession: Map<string, PaseoMetadataRecord>;
	byPaseoId: Map<string, PaseoMetadataRecord>;
	paseoToAgSession: Map<string, string>;
}

interface BaseEvent {
	line?: number | null;
	sourceLine?: number;
	source?: string;
	timestamp?: Date | null;
	truncatedFields?: string[];
	turn?: number;
	hydrated?: boolean;
	fullUnavailable?: boolean;
	toolCallIndex?: number;
}

export interface UserEvent extends BaseEvent {
	type: "user";
	speaker: string;
	isHuman: boolean;
	paseoKind?: string | null;
	body: string;
	rawContent?: string;
	historyOmitted?: number;
	btwOmitted?: number;
	omOmitted?: number;
}

export interface AgentEvent extends BaseEvent {
	type: "agent";
	text: string;
	phase?: string;
}

export interface ToolCallEvent extends BaseEvent {
	type: "tool_call";
	name: string;
	args: Record<string, unknown>;
	summaryLine: string;
}

export interface ToolResultEvent extends BaseEvent {
	type: "tool_result";
	status?: string;
	text: string;
}

export interface FailureEvent extends BaseEvent {
	type: "failure";
	failureKind: "tool_error" | "command_exit";
	exitCode?: number;
	text: string;
}

export interface InterruptEvent extends BaseEvent {
	type: "interrupt";
	text: string;
}

export interface SystemEvent extends BaseEvent {
	type: "system";
	text: string;
}

export interface SubagentStartedEvent extends BaseEvent {
	type: "subagent_started";
	childId?: string;
	agentPath?: string;
	agentThreadId?: string;
}

export interface CommandEvent extends BaseEvent {
	type: "command";
	command: string;
	exitCode: number;
	output: string;
}

export interface CommandFailureEvent extends BaseEvent {
	type: "command_failure";
	command: string;
	exitCode: number;
	output: string;
}

export interface FileChangeEvent extends BaseEvent {
	type: "file_change";
	changeType: string;
	path: string;
}

export interface McpCallEvent extends BaseEvent {
	type: "mcp_call";
	server: string;
	tool: string;
	failed: boolean;
	error: unknown;
	result: unknown;
}

export interface McpFailureEvent extends BaseEvent {
	type: "mcp_failure";
	server: string;
	tool: string;
	failed: boolean;
	error: unknown;
	result: unknown;
}

export interface ExtensionEvent extends BaseEvent {
	type: "extension";
	extKind: string;
	query: string;
}

export interface ContextCompactionEvent extends BaseEvent {
	type: "context_compaction";
}

export interface SkillInvokedEvent extends BaseEvent {
	type: "skill_invoked";
	name: string;
	path: string;
}

export interface SkillAttachedEvent extends BaseEvent {
	type: "skill_attached";
	name: string;
	path: string;
}

export interface SegmentBoundaryEvent extends BaseEvent {
	type: "segment_boundary";
	filename: string;
}

export type SessionEvent =
	| UserEvent
	| AgentEvent
	| ToolCallEvent
	| ToolResultEvent
	| FailureEvent
	| InterruptEvent
	| SystemEvent
	| SubagentStartedEvent
	| CommandEvent
	| CommandFailureEvent
	| FileChangeEvent
	| McpCallEvent
	| McpFailureEvent
	| ExtensionEvent
	| ContextCompactionEvent
	| SkillInvokedEvent
	| SkillAttachedEvent
	| SegmentBoundaryEvent;

export interface SessionRecord {
	harness: HarnessName;
	id: string;
	path: string;
	fullPath?: string;
	sources: string[];
	paseoId: string;
	paseoIds: string[];
	paseoArchived: boolean;
	paseoTitle: string;
	labels: Record<string, unknown>;
	cwd: string;
	project: string;
	parent: string;
	kind: SessionKind;
	kindShort: SessionKindShort;
	isBackground: boolean;
	first: Date | null;
	last: Date | null;
	events: SessionEvent[];
	skills: Set<string>;
	userMessages: number;
	interrupts: number;
	failures: number;
	firstUser: string;
	firstFallback: string;
	toolCounts: Record<string, number>;
	lineCount: number;
	// Antigravity optional fields
	isOmWorker?: boolean;
	isBtw?: boolean;
	isSchedule?: boolean;
	btwMainPaseo?: string;
	paseoParentAgent?: string;
	hasUserInput?: boolean;
	startsWithSystem?: boolean;
	spawnedSubagents?: string[];
	hasTruncatedFields?: boolean;
	// Codex optional fields
	agentPath?: string;
	forkedFrom?: string;
	forkedOrdinal?: number | null;
	metaSeen?: boolean;
	// Cursor optional fields
	dated?: boolean;
}

export interface HarnessError {
	harness: HarnessName;
	message: string;
}

export interface HarnessLoadOptions {
	paths: SessionPaths;
	since?: Date | null;
	until?: Date | null;
	includeBackground?: boolean;
	paseoMetadata?: PaseoMetadataIndex | null;
}

export interface HarnessLoadResult {
	sessions: SessionRecord[];
	skippedBackground: number;
	paseoMetadata?: PaseoMetadataIndex;
}

export interface WritableOutput {
	write(chunk: string): unknown;
}

export interface CommandContext {
	paths: SessionPaths;
	stdout: WritableOutput;
	stderr: WritableOutput;
}
