import { truncateChars } from "./budget.mjs";

export const OUTPUT_FORMATS = new Set(["table", "json", "jsonl"]);

export function escapeMarkdownCell(text) {
	return String(text)
		.replace(/\r\n|\r|\n/g, "\\n")
		.replaceAll("|", "\\|");
}

export function formatTableCell(val, maxCellChars) {
	if (val === undefined) {
		return "";
	}
	if (val === null) {
		return "null";
	}
	if (typeof val === "string") {
		const clipped = maxCellChars !== undefined ? truncateChars(val, maxCellChars) : val;
		return escapeMarkdownCell(clipped);
	}
	if (typeof val === "number" || typeof val === "boolean") {
		return String(val);
	}
	const serialized = JSON.stringify(val) ?? String(val);
	const clipped = maxCellChars !== undefined ? truncateChars(serialized, maxCellChars) : serialized;
	return escapeMarkdownCell(clipped);
}

export function renderMarkdownTableHeader(columns) {
	return `| ${columns.map(escapeMarkdownCell).join(" | ")} |\n| ${columns.map(() => "---").join(" | ")} |\n`;
}

export function renderMarkdownTableRow(cells) {
	return `| ${cells.join(" | ")} |\n`;
}
