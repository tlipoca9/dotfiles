import fs from "node:fs";
import path from "node:path";

import type { PaseoMetadataRecord, SessionPaths, SessionRecord } from "./types.ts";

export const USER_LIMIT = 4000;
export const AGENT_LIMIT = 400;
export const CMD_LIMIT = 200;
export const OUTPUT_LIMIT = 400;
export const DEFAULT_MAX_BYTES = 4096;

const RELATIVE_TIME_RE = /^(\d+)([dh])$/;
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
	/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/;

const PASEO_WHOLE_RE = /^\s*<paseo-system\b([^>]*)>([\s\S]*)<\/paseo-system>\s*$/;
const PASEO_INLINE_RE = /<paseo-system\b[^>]*>[\s\S]*?<\/paseo-system>/g;
const PASEO_MESSAGE_TRAILING_RE = /\s*<paseo-message\b([^>]*)\/>\s*$/;
const PASEO_KIND_RE = /\bkind="([^"]+)"/;
const HISTORY_OPEN_RE = /<chat-history-summary\b[^>]*>/;
const HISTORY_TAG_RE = /<(\/?)chat-history-summary\b[^>]*>/g;
const TRUNCATED_MARKER_RE = /<truncated \d+ bytes>\s*/;
const STRAY_HISTORY_CLOSE_RE = /^\s*<\/chat-history-summary>\s*/;
const META_BLOCK_RE =
	/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)\b[^>]*>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/g;
const OM_BLOCK_RE = /<observational-memory\b[^>]*>[\s\S]*?<\/observational-memory>/g;
const BTW_CONTEXT_RE =
	/<(?:main_session_context|main_session_updates|main_agent_currently_running)\b[^>]*>[\s\S]*?<\/(?:main_session_context|main_session_updates|main_agent_currently_running)>/g;
const TRUNCATED_WRAPPER_RE =
	/<(?:observational-memory|main_session_context|main_session_updates|main_agent_currently_running|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|paseo-system)\b[^>]*>[\s\S]*?<truncated \d+ bytes>\s*/g;
const SIDE_QUESTION_TAG_RE = /<\/?side_question>/g;
const USER_REQ_TAG_RE = /<\/?USER_REQUEST>/g;
const SYSTEM_MSG_TAG_RE = /<\/?SYSTEM_MESSAGE>/g;
const TIMESTAMP_BLOCK_RE = /<timestamp>[\s\S]*?<\/timestamp>/g;
const CURSOR_USER_QUERY_RE = /<user_query>([\s\S]*?)<\/user_query>/;

export interface SessionQueryErrorOptions {
	exitCode?: number;
	details?: unknown;
}

export class SessionQueryError extends Error {
	readonly code: string;
	readonly exitCode: number;
	readonly details: unknown;

	constructor(code: string, message: string, { exitCode = 1, details = null }: SessionQueryErrorOptions = {}) {
		super(message);
		this.name = "SessionQueryError";
		this.code = code;
		this.exitCode = exitCode;
		this.details = details;
	}
}

function escapeRegExp(text: unknown): string {
	return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateCalendarDate(
	year: number,
	month: number,
	day: number,
	hours = 0,
	minutes = 0,
	seconds = 0,
	ms = 0,
): Date | null {
	if (month < 1 || month > 12 || day < 1 || day > 31) {
		return null;
	}
	if (hours > 23 || minutes > 59 || seconds > 59) {
		return null;
	}
	const d = new Date(year, month - 1, day, hours, minutes, seconds, ms);
	if (
		Number.isNaN(d.getTime()) ||
		d.getFullYear() !== year ||
		d.getMonth() !== month - 1 ||
		d.getDate() !== day
	) {
		return null;
	}
	return d;
}

/**
 * Parse a relative time ("now", "<n>d", "<n>h"), ISO date ("YYYY-MM-DD", local midnight),
 * or ISO datetime (local if naive, or explicit Z / ±HH:MM offset).
 */
export function parseTime(value: unknown, now: Date = new Date()): Date {
	if (typeof value !== "string" || value.trim() === "") {
		throw new SessionQueryError("INVALID_TIME", `Invalid time value: ${String(value)}`, {
			exitCode: 2,
		});
	}
	const trimmed = value.trim();
	if (trimmed === "now") {
		return new Date(now.getTime());
	}
	const rel = RELATIVE_TIME_RE.exec(trimmed);
	if (rel) {
		const n = Number.parseInt(rel[1], 10);
		const unitMs = rel[2] === "d" ? 86_400_000 : 3_600_000;
		return new Date(now.getTime() - n * unitMs);
	}
	const dateOnly = ISO_DATE_ONLY_RE.exec(trimmed);
	if (dateOnly) {
		const d = validateCalendarDate(
			Number.parseInt(dateOnly[1], 10),
			Number.parseInt(dateOnly[2], 10),
			Number.parseInt(dateOnly[3], 10),
		);
		if (!d) {
			throw new SessionQueryError("INVALID_TIME", `Invalid time value: ${value}`, {
				exitCode: 2,
			});
		}
		return d;
	}
	const dt = ISO_DATETIME_RE.exec(trimmed);
	if (dt) {
		const year = Number.parseInt(dt[1], 10);
		const month = Number.parseInt(dt[2], 10);
		const day = Number.parseInt(dt[3], 10);
		const hours = Number.parseInt(dt[4], 10);
		const minutes = Number.parseInt(dt[5], 10);
		const seconds = dt[6] ? Number.parseInt(dt[6], 10) : 0;
		const frac = dt[7] ? Number.parseInt(dt[7].slice(0, 3).padEnd(3, "0"), 10) : 0;
		const tz = dt[8];
		if (!validateCalendarDate(year, month, day, hours, minutes, seconds, frac)) {
			throw new SessionQueryError("INVALID_TIME", `Invalid time value: ${value}`, {
				exitCode: 2,
			});
		}
		if (!tz) {
			return new Date(year, month - 1, day, hours, minutes, seconds, frac);
		}
		const normalizedTz =
			tz === "Z" ? "Z" : tz.includes(":") ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`;
		const iso = `${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}:${dt[5]}:${String(seconds).padStart(2, "0")}.${String(frac).padStart(3, "0")}${normalizedTz}`;
		const parsed = new Date(iso);
		if (Number.isNaN(parsed.getTime())) {
			throw new SessionQueryError("INVALID_TIME", `Invalid time value: ${value}`, {
				exitCode: 2,
			});
		}
		return parsed;
	}
	throw new SessionQueryError("INVALID_TIME", `Invalid time value: ${value}`, {
		exitCode: 2,
	});
}

export function parseIsoTimestamp(ts: unknown): Date | null {
	if (typeof ts !== "string" || !ts.trim()) {
		return null;
	}
	try {
		return parseTime(ts);
	} catch {
		const fallback = new Date(ts);
		return Number.isNaN(fallback.getTime()) ? null : fallback;
	}
}

/**
 * Return whether [first, last] overlaps the requested [since, until] time window.
 */
export function inTimeWindow(
	first: Date | null,
	last: Date | null,
	since: Date | null,
	until: Date | null,
): boolean {
	if (!since && !until) {
		return true;
	}
	if (!first || !last) {
		return false;
	}
	if (since && last.getTime() < since.getTime()) {
		return false;
	}
	if (until && first.getTime() > until.getTime()) {
		return false;
	}
	return true;
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

export function formatDateTime(date: Date | null | undefined): string {
	if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
		return "?";
	}
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatShortTime(date: Date | null | undefined): string {
	if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
		return "";
	}
	return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function clip(text: unknown, limit: number): string {
	const trimmed = String(text ?? "").trim();
	if (trimmed.length <= limit) {
		return trimmed;
	}
	return `${trimmed.slice(0, limit)} …[+${trimmed.length - limit} chars]`;
}

export function collapseWs(str: unknown): string {
	return String(str ?? "").replace(/\s+/g, " ").trim();
}

export function isTruthyLabel(value: unknown): boolean {
	if (value === undefined || value === null || value === false) {
		return false;
	}
	if (typeof value === "string") {
		const trimmed = value.trim().toLowerCase();
		return trimmed !== "" && trimmed !== "false" && trimmed !== "0";
	}
	return Boolean(value);
}

/**
 * Attach aggregated Paseo metadata to a Codex or Cursor session and classify
 * observational-memory workers as background sessions.
 */
export function attachPaseoMetadata(
	session: SessionRecord,
	paseoMeta: PaseoMetadataRecord | null | undefined,
): void {
	if (!paseoMeta) {
		return;
	}
	session.paseoId = paseoMeta.paseoId || "";
	session.paseoIds = Array.isArray(paseoMeta.paseoIds)
		? [...paseoMeta.paseoIds]
		: paseoMeta.paseoId
			? [paseoMeta.paseoId]
			: [];
	session.paseoArchived = Boolean(paseoMeta.archived);
	session.paseoTitle = paseoMeta.title || "";
	session.labels = paseoMeta.labels ?? {};
	if (!session.cwd && paseoMeta.cwd) {
		session.cwd = paseoMeta.cwd;
	}
	if (isTruthyLabel(session.labels["observational-memory.worker"])) {
		session.kind = "om_worker";
		session.kindShort = "om_worker";
		session.isBackground = true;
	}
}

/**
 * Strip all <chat-history-summary> blocks (including nested and truncated ones).
 *
 * When a block is unbalanced, check for a `<truncated N bytes>` marker BEFORE
 * falling back to `lastIndexOf("</chat-history-summary>")`, so an outer truncated
 * block wrapping a closed inner block never leaks outer history text.
 */
function stripHistoryBlocks(input: unknown): { omitted: number; text: string } {
	let text = String(input ?? "");
	let omitted = 0;
	let guard = 0;

	while (guard < 32) {
		guard += 1;
		const openMatch = HISTORY_OPEN_RE.exec(text);
		if (!openMatch) {
			break;
		}
		const startIdx = openMatch.index;
		const tail = text.slice(startIdx);
		let depth = 0;
		let endPos = -1;
		HISTORY_TAG_RE.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = HISTORY_TAG_RE.exec(tail)) !== null) {
			if (match[1] === "") {
				depth += 1;
			} else {
				depth -= 1;
				if (depth === 0) {
					endPos = match.index + match[0].length;
					break;
				}
			}
		}
		if (endPos !== -1) {
			omitted += endPos;
			text = `${text.slice(0, startIdx)}${tail.slice(endPos)}`;
			continue;
		}

		const truncMatch = TRUNCATED_MARKER_RE.exec(tail);
		if (truncMatch) {
			let stripEnd = truncMatch.index + truncMatch[0].length;
			const strayClose = STRAY_HISTORY_CLOSE_RE.exec(tail.slice(stripEnd));
			if (strayClose) {
				stripEnd += strayClose[0].length;
			}
			omitted += stripEnd;
			text = `${text.slice(0, startIdx)}${tail.slice(stripEnd)}`;
			continue;
		}

		const lastClose = tail.lastIndexOf("</chat-history-summary>");
		if (lastClose !== -1) {
			const stripEnd = lastClose + "</chat-history-summary>".length;
			omitted += stripEnd;
			text = `${text.slice(0, startIdx)}${tail.slice(stripEnd)}`;
			continue;
		}

		// Completely unclosed history block with no truncation marker: stop cleanly.
		break;
	}

	return { omitted, text: text.trim() };
}

/**
 * Unwrap a single outer <paseo-system kind="..."> wrapper when it encloses the
 * entire text; otherwise strip inline <paseo-system> blocks alongside user text.
 */
function stripOrUnwrapPaseo(input: unknown): { kind: string | null; body: string } {
	const text = String(input ?? "");
	const whole = PASEO_WHOLE_RE.exec(text);
	if (whole) {
		const firstClose = text.indexOf("</paseo-system>");
		const lastClose = text.lastIndexOf("</paseo-system>");
		if (firstClose !== -1 && firstClose === lastClose) {
			const km = PASEO_KIND_RE.exec(whole[1]);
			return {
				kind: km ? km[1] : "unknown",
				body: whole[2].trim(),
			};
		}
	}
	const trailingMsg = PASEO_MESSAGE_TRAILING_RE.exec(text);
	if (trailingMsg) {
		const km = PASEO_KIND_RE.exec(trailingMsg[1]);
		return {
			kind: km ? km[1] : "message",
			body: text.slice(0, trailingMsg.index).replace(PASEO_INLINE_RE, "").trim(),
		};
	}
	return {
		kind: null,
		body: text.replace(PASEO_INLINE_RE, "").trim(),
	};
}

export interface CleanedUserText {
	historyOmitted: number;
	btwOmitted: number;
	omOmitted: number;
	paseoKind: string | null;
	body: string;
}

/**
 * Canonical wrapper/history stripper for user turns across all commands.
 * Strips client metadata, observational-memory, btw context, nested/truncated
 * <chat-history-summary>, inline <paseo-system>, and unwraps whole-prompt
 * <paseo-system kind="..."> wrappers.
 */
export function cleanUserText(raw: unknown): CleanedUserText {
	let text = String(raw ?? "");

	text = text.replace(META_BLOCK_RE, "");

	let omOmitted = 0;
	text = text.replace(OM_BLOCK_RE, (match) => {
		omOmitted += match.length;
		return "";
	});

	text = text.replace(USER_REQ_TAG_RE, "").trim();

	let btwOmitted = 0;
	text = text.replace(BTW_CONTEXT_RE, (match) => {
		btwOmitted += match.length;
		return "";
	});
	text = text.replace(SIDE_QUESTION_TAG_RE, "").trim();

	const histBefore = stripHistoryBlocks(text);
	let historyOmitted = histBefore.omitted;
	text = histBefore.text;

	const unwrapped = stripOrUnwrapPaseo(text);
	const paseoKind = unwrapped.kind;
	text = unwrapped.body;

	text = text.replace(OM_BLOCK_RE, (match) => {
		omOmitted += match.length;
		return "";
	});
	text = text.replace(TRUNCATED_WRAPPER_RE, "");

	const histAfter = stripHistoryBlocks(text);
	historyOmitted += histAfter.omitted;
	text = histAfter.text;

	return {
		historyOmitted,
		btwOmitted,
		omOmitted,
		paseoKind,
		body: text.trim(),
	};
}

export interface CleanDisplayTextOptions {
	stripTimestamp?: boolean;
	extractCursorQuery?: boolean;
}

/**
 * Human-readable display cleaning built directly on cleanUserText, with optional
 * Cursor <user_query> extraction and <timestamp> / <SYSTEM_MESSAGE> stripping.
 */
export function cleanDisplayText(
	raw: unknown,
	{ stripTimestamp = false, extractCursorQuery = false }: CleanDisplayTextOptions = {},
): string {
	let text = String(raw ?? "");
	if (extractCursorQuery) {
		const qm = CURSOR_USER_QUERY_RE.exec(text);
		if (qm) {
			text = qm[1];
		}
	}
	if (stripTimestamp) {
		text = text.replace(TIMESTAMP_BLOCK_RE, "");
	}
	text = text.replace(SYSTEM_MSG_TAG_RE, "");
	return cleanUserText(text).body;
}

function isDirSync(dirPath: string): boolean {
	try {
		return fs.statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Collect user-level skills and sub-skills referenced in text, validating
 * against paths.skillsDir.
 */
export function collectSkillRefs(
	text: string | null | undefined,
	intoSet: Set<string>,
	paths: Pick<SessionPaths, "home" | "skillsDir"> | null | undefined,
): void {
	if (!text) {
		return;
	}
	const home = paths?.home ?? "";
	const skillsDir = paths?.skillsDir ?? "";
	const defaultSkillsDir = path.join(home, ".agents", "skills");

	const prefixes = ["~\\/\\.agents\\/skills"];
	if (home) {
		prefixes.push(`${escapeRegExp(home)}\\/\\.agents\\/skills`);
	}
	if (skillsDir && skillsDir !== defaultSkillsDir) {
		prefixes.push(escapeRegExp(skillsDir));
	}

	const pattern = new RegExp(
		`(?:${prefixes.join("|")})\\/([A-Za-z0-9_.-]+)(?:\\/references\\/([A-Za-z0-9_.-]+))?`,
		"g",
	);

	let match: RegExpExecArray | null;
	while ((match = pattern.exec(text)) !== null) {
		const skillName = match[1].replace(/[.]+$/, "");
		const subSkill = match[2] ? match[2].replace(/[.]+$/, "") : "";
		if (!skillName) {
			continue;
		}
		const skillPath = path.join(skillsDir, skillName);
		if (!isDirSync(skillPath)) {
			intoSet.add(`${skillName} (not installed)`);
		} else if (subSkill && isDirSync(path.join(skillPath, "references", subSkill))) {
			intoSet.add(`${skillName}/${subSkill}`);
		} else {
			intoSet.add(skillName);
		}
	}
}

export function byteLength(str: unknown): number {
	return Buffer.byteLength(String(str ?? ""), "utf8");
}

export function truncateUtf8(str: unknown, maxBytes: number): string {
	const input = String(str ?? "");
	if (maxBytes <= 0) {
		return "";
	}
	if (byteLength(input) <= maxBytes) {
		return input;
	}
	let used = 0;
	let end = 0;
	for (const ch of input) {
		const chBytes = Buffer.byteLength(ch, "utf8");
		if (used + chBytes > maxBytes) {
			break;
		}
		used += chBytes;
		end += ch.length;
	}
	return input.slice(0, end);
}

export interface BudgetFooterContext {
	shown: number;
	total: number;
	omitted: number;
	truncated: boolean;
}

export interface BudgetPackResult {
	text: string;
	shown: number;
	truncated: boolean;
}

export interface FormatTextBudgetOptions {
	extraOmitted?: number;
	reverseOrder?: boolean;
	emptyPlaceholder?: string | null;
	clipOversizedFirst?: boolean;
}

/**
 * Unified UTF-8 byte-budget text packer supporting normal order, newest-first
 * reverse display (db), empty placeholders, and oversized first-block clipping (turns).
 */
export function formatTextWithinBudget(
	headerLines: string[],
	itemLines: string[],
	maxBytes: number,
	makeFooter?: ((ctx: BudgetFooterContext) => string) | null,
	{
		extraOmitted = 0,
		reverseOrder = false,
		emptyPlaceholder = null,
		clipOversizedFirst = false,
	}: FormatTextBudgetOptions = {},
): BudgetPackResult {
	const headerText = headerLines.join("\n");
	const total = itemLines.length;

	const buildText = (
		keptItems: string[],
		shownCount: number,
		forcedTruncated = false,
	): BudgetPackResult => {
		const omitted = total - shownCount + extraOmitted;
		const truncated = forcedTruncated || omitted > 0;
		const footer = makeFooter
			? makeFooter({ shown: shownCount, total, omitted, truncated })
			: "";
		const ordered = reverseOrder ? keptItems.slice().reverse() : keptItems;
		const parts = [headerText, ...ordered];
		if (footer) {
			parts.push(footer);
		}
		return { text: `${parts.join("\n")}\n`, shown: shownCount, truncated };
	};

	if (total === 0) {
		const body = emptyPlaceholder ? [emptyPlaceholder] : [];
		const result = buildText(body, 0);
		if (byteLength(result.text) > maxBytes) {
			result.text = `${truncateUtf8(result.text, Math.max(0, maxBytes - 1))}\n`;
		}
		return result;
	}

	const full = buildText(itemLines, total);
	if (byteLength(full.text) <= maxBytes) {
		return full;
	}

	const kept: string[] = [];
	for (let i = 0; i < total; i += 1) {
		const candidate = [...kept, itemLines[i]];
		const rendered = buildText(candidate, candidate.length);
		if (byteLength(rendered.text) <= maxBytes) {
			kept.push(itemLines[i]);
		} else {
			break;
		}
	}

	if (kept.length > 0) {
		const result = buildText(kept, kept.length);
		if (byteLength(result.text) <= maxBytes) {
			return result;
		}
	}

	if (clipOversizedFirst && total > 0) {
		const omitted = total - 1 + extraOmitted;
		const footer = makeFooter
			? makeFooter({ shown: 1, total, omitted, truncated: true })
			: "";
		const overhead =
			byteLength(headerText) +
			(footer ? byteLength(footer) + 1 : 0) +
			byteLength("\n …\n") +
			2;
		const avail = maxBytes - overhead;
		if (avail > 0) {
			const clippedFirst = `${truncateUtf8(itemLines[0], avail)} …`;
			const parts = [headerText, clippedFirst];
			if (footer) {
				parts.push(footer);
			}
			const rendered = `${parts.join("\n")}\n`;
			if (byteLength(rendered) <= maxBytes) {
				return { text: rendered, shown: 1, truncated: true };
			}
		}
	}

	const fallback = buildText([], 0);
	if (byteLength(fallback.text) > maxBytes) {
		fallback.text = `${truncateUtf8(fallback.text, Math.max(0, maxBytes - 1))}\n`;
	}
	return fallback;
}

export interface FormatJsonBudgetOptions<TItem> {
	items?: TItem[];
	extraOmitted?: number;
	reverseOrder?: boolean;
	buildPayload?:
		| ((
				baseObj: Record<string, unknown>,
				ordered: TItem[],
				truncated: boolean,
		  ) => Record<string, unknown>)
		| null;
	fitOversizedFirst?:
		| ((
				item: TItem,
				tryFit: (candidateItem: TItem) => BudgetPackResult | null,
		  ) => BudgetPackResult | null)
		| null;
	fallbackPayloads?: Record<string, unknown>[] | null;
}

/**
 * Unified UTF-8 byte-budget JSON packer using binary search, with optional
 * reverse display, custom payload builder (cursors), oversized first-item fitting,
 * and progressive envelope fallbacks. Always emits valid JSON.
 */
export function formatJsonWithinBudget<TItem = unknown>(
	payload: Record<string, unknown>,
	itemsKey: string,
	maxBytes: number,
	{
		items = Array.isArray(payload[itemsKey]) ? (payload[itemsKey] as TItem[]) : [],
		extraOmitted = 0,
		reverseOrder = false,
		buildPayload = null,
		fitOversizedFirst = null,
		fallbackPayloads = null,
	}: FormatJsonBudgetOptions<TItem> = {},
): BudgetPackResult {
	const baseTruncated = Boolean(payload.truncated);

	const renderSlice = (
		baseObj: Record<string, unknown>,
		slice: TItem[],
		truncated: boolean,
	): BudgetPackResult => {
		const ordered = reverseOrder ? slice.slice().reverse() : slice;
		const obj = buildPayload
			? buildPayload(baseObj, ordered, truncated)
			: {
					...baseObj,
					shown: ordered.length,
					truncated,
					[itemsKey]: ordered,
				};
		return { text: `${JSON.stringify(obj)}\n`, shown: ordered.length, truncated };
	};

	const searchPrefix = (baseObj: Record<string, unknown>): BudgetPackResult | null => {
		const fullTruncated = baseTruncated || extraOmitted > 0;
		const full = renderSlice(baseObj, items, fullTruncated);
		if (byteLength(full.text) <= maxBytes) {
			return full;
		}
		let lo = 0;
		let hi = items.length;
		let best: BudgetPackResult | null = null;
		while (lo <= hi) {
			const mid = Math.floor((lo + hi) / 2);
			const isTruncated = baseTruncated || extraOmitted > 0 || mid < items.length;
			const candidate = renderSlice(baseObj, items.slice(0, mid), isTruncated);
			if (byteLength(candidate.text) <= maxBytes) {
				best = candidate;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		return best;
	};

	const best = searchPrefix(payload);
	if (best && (best.shown > 0 || items.length === 0 || !fitOversizedFirst)) {
		return best;
	}

	if (fitOversizedFirst && items.length > 0) {
		const fitted = fitOversizedFirst(items[0], (candidateItem) => {
			const candidate = renderSlice(payload, [candidateItem], true);
			return byteLength(candidate.text) <= maxBytes ? candidate : null;
		});
		if (fitted) {
			return fitted;
		}
	}

	if (best) {
		return best;
	}

	if (Array.isArray(fallbackPayloads)) {
		for (const altBase of fallbackPayloads) {
			const altBest = searchPrefix(altBase);
			if (altBest) {
				return altBest;
			}
		}
	}

	const minimal = `${JSON.stringify({ truncated: true, shown: 0, [itemsKey]: [] })}\n`;
	return { text: minimal, shown: 0, truncated: true };
}
