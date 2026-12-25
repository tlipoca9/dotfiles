import { readFile } from "node:fs/promises";
import path from "node:path";
import { expandHomePath } from "./search.ts";

export interface OutlineEntry {
	line: number;
	kind: string;
	label: string;
}

const TS_JS_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]);

function extractTsJsOutline(lines: readonly string[]): OutlineEntry[] {
	const entries: OutlineEntry[] = [];
	const patterns: ReadonlyArray<{ kind: string; re: RegExp }> = [
		{
			kind: "function",
			re: /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[<(]/,
		},
		{
			kind: "class",
			re: /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
		},
		{ kind: "interface", re: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/ },
		{ kind: "type", re: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<|=)/ },
		{ kind: "enum", re: /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/ },
		{
			kind: "const",
			re: /^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function|define|create)/,
		},
	];

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		for (const { kind, re } of patterns) {
			const m = re.exec(line);
			if (m?.[1]) {
				entries.push({ line: i + 1, kind, label: m[1] });
				break;
			}
		}
	}
	return entries;
}

function extractGoOutline(lines: readonly string[]): OutlineEntry[] {
	const entries: OutlineEntry[] = [];
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		const fn = /^func\s+(?:\(([^)]+)\)\s+)?([A-Za-z_]\w*)\s*[(\[]/.exec(line);
		if (fn?.[2]) {
			const recv = fn[1]?.trim().split(/\s+/).pop();
			entries.push({
				line: i + 1,
				kind: recv ? "method" : "func",
				label: recv ? `${recv}.${fn[2]}` : fn[2],
			});
			continue;
		}
		const ty = /^type\s+([A-Za-z_]\w*)\s+(struct|interface|\S+)/.exec(line);
		if (ty?.[1]) {
			entries.push({
				line: i + 1,
				kind: ty[2] === "struct" || ty[2] === "interface" ? ty[2] : "type",
				label: ty[1],
			});
		}
	}
	return entries;
}

function extractPythonOutline(lines: readonly string[]): OutlineEntry[] {
	const entries: OutlineEntry[] = [];
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		const cls = /^(\s*)class\s+([A-Za-z_]\w*)/.exec(line);
		if (cls?.[2]) {
			entries.push({ line: i + 1, kind: "class", label: cls[2] });
			continue;
		}
		const fn = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
		if (fn?.[2]) {
			entries.push({ line: i + 1, kind: fn[1].length > 0 ? "method" : "def", label: fn[2] });
		}
	}
	return entries;
}

function extractRustOutline(lines: readonly string[]): OutlineEntry[] {
	const entries: OutlineEntry[] = [];
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		const m =
			/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|impl|mod)\s+([A-Za-z_][\w:<>]*)/.exec(
				line,
			);
		if (m?.[1] && m[2]) {
			entries.push({ line: i + 1, kind: m[1], label: m[2] });
		}
	}
	return entries;
}

function extractMarkdownOutline(lines: readonly string[]): OutlineEntry[] {
	const entries: OutlineEntry[] = [];
	let inFence = false;
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const h = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
		if (h?.[1] && h[2]) {
			entries.push({ line: i + 1, kind: `h${h[1].length}`, label: h[2] });
		}
	}
	return entries;
}

function extractTopLevelKeys(lines: readonly string[], ext: string): OutlineEntry[] {
	const entries: OutlineEntry[] = [];
	const re = ext === ".json" ? /^ {2}"([^"]+)"\s*:/ : /^([A-Za-z0-9_.-]+)\s*:/;
	for (let i = 0; i < lines.length; i += 1) {
		const m = re.exec(lines[i]);
		if (m?.[1]) {
			entries.push({ line: i + 1, kind: "key", label: m[1] });
		}
	}
	return entries;
}

export function extractOutlineFromSource(filePath: string, content: string): OutlineEntry[] {
	const ext = path.extname(filePath).toLowerCase();
	const lines = content.split(/\r?\n/);

	if (TS_JS_EXTS.has(ext)) return extractTsJsOutline(lines);
	if (ext === ".go") return extractGoOutline(lines);
	if (ext === ".py") return extractPythonOutline(lines);
	if (ext === ".rs") return extractRustOutline(lines);
	if (ext === ".md" || ext === ".markdown" || ext === ".mdx") return extractMarkdownOutline(lines);
	if (ext === ".json" || ext === ".yaml" || ext === ".yml") return extractTopLevelKeys(lines, ext);
	return extractTsJsOutline(lines);
}

export async function outlineFiles(
	paths: readonly string[],
	cwd: string,
	maxSymbolsPerFile = 80,
): Promise<string> {
	const blocks = await Promise.all(
		paths.map(async (rawPath) => {
			const expanded = expandHomePath(rawPath);
			const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
			try {
				const content = await readFile(resolved, "utf8");
				const totalLines = content.split(/\r?\n/).length;
				const entries = extractOutlineFromSource(resolved, content);
				const clipped = entries.slice(0, maxSymbolsPerFile);
				const body =
					clipped.length > 0
						? clipped.map((e) => `  L${e.line} [${e.kind}] ${e.label}`).join("\n")
						: "  (no structural symbols detected)";
				const suffix =
					entries.length > clipped.length
						? `\n  ... (${entries.length - clipped.length} more symbols omitted)`
						: "";
				return `=== ${rawPath} (${totalLines} lines, ${entries.length} symbols) ===\n${body}${suffix}`;
			} catch (error) {
				return `=== ${rawPath} (error) ===\n  ${error instanceof Error ? error.message : String(error)}`;
			}
		}),
	);

	return blocks.join("\n\n");
}
